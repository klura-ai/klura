import fs from 'fs';
import path from 'path';
import { pool } from '../../runtime-state';
import * as skills from '../../strategies/skills';
import {
  synthesizeFallbacksOnClose,
  type AutoSynthResult as SynthLedgerEntry,
} from '../../strategies/synthesize-on-close';
import type { SynthDiagnosticEntry } from '../../strategies/synthesize-on-close/types';
import { ingestCaptureEvents } from '../../working-dir/writer';
import {
  readObservedCapabilities,
  recordObservedCapability,
  appendAckedNoiseEndpoints,
} from '../../working-dir/logbook';
import {
  inferObservedCapabilitiesFromGraph,
  normalizeUrlForGraph,
} from '../../working-dir/url-graph';
import { buildSessionSummary, countPerformActionCalls } from './session-summary';
import { inferObservedCapabilitiesFromTriage } from './triage-inference';
import { buildCaptureEvents } from './build-capture-events';
import { loadCapabilityPolicy as loadCapabilityPolicyFull } from '../../strategies/policy';
import {
  accumulatorAuthoredCapabilities,
  flushAccumulatorArtifacts,
} from '../../strategies/discovery-artifact';
import {
  computeReverseEngineerHandoff,
  wouldReverseEngineerHandoffFire,
} from './drive-to-triage-handoff';
import { endDriveAudit, buildEndDrivePayload } from '../../audit/drive/end-drive';
import { collectRecurringCoveredReads } from '../../audit/drive/xhr-noise';
import { collectDataLoadCandidates } from '../../strategies/synthesize-on-close/data-loads';
import { verifySavedStrategy } from '../../strategies/verify-saved-strategy';
import { paramExampleValues } from '../../strategies/probe-helpers';
import { findUnsatisfiedPlaceholders } from '../../tools/save-strategy';
import { isMutatingStrategy } from '../../gate/save-warnings-mutating-verification';
import { rejectionToErrorMessage } from '../../audit';
import { graphConfig, currentGraph } from '../registry';
import { TOOL_NAMES } from '../../vocab';

/**
 * Adapter between the live agent-driven session and the working-dir's
 * CaptureEvent stream. Runs at end_drive. Pulls the driver-held network log +
 * WS frames, hands them with the session to `buildCaptureEvents` (the single
 * reshape shared with the capture-journal checkpoint), and folds the result via
 * `ingestCaptureEvents`. This is the ONLY place session/pool state touches
 * runtime/src/working-dir/ at close — the working-dir modules accept the
 * capture-event stream and know nothing about live sessions.
 *
 * Best-effort: any error here is swallowed by the caller. A flush failure must
 * not turn a clean close into an error.
 */
async function flushSessionToWorkingDir(
  session: ReturnType<typeof pool.getSession>,
  platform: string,
  autoSynthesized: SynthLedgerEntry[],
): Promise<void> {
  const sessionId = session.id;
  const driver = pool.driverFor(sessionId);
  const [requests, wsFrames] = await Promise.all([
    driver.getInterceptedRequests(session).catch(() => []),
    driver.getInterceptedWebSocketFrames(session).catch(() => []),
  ]);

  const events = buildCaptureEvents(session, requests, wsFrames, autoSynthesized);

  ingestCaptureEvents(platform, sessionId, events);
}

// Diagnostic-only env-var hatch (intentional exception to the
// config-over-env-vars convention). External benchmark harnesses set
// KLURA_DUMP_LOGS_TO to write the full intercepted-request list + captured
// WebSocket frames to <dir>/<session_id>.json, for post-run inspection on sites
// whose real work happens over WS (chat apps, real-time dashboards,
// MQTT-over-WS channels). Not a user preference — not exposed in config.json —
// so per-run harnesses can opt in without mutating the shared config. Opt-in
// because captured bodies and frames may contain PII (message contents, user
// IDs, tokens); enabling callers are responsible for the destination path's
// privacy.
//
// Called on every end_drive entry — including LIFT handoffs, which do
// not tear down the browser but may be the last call before the session goes
// idle. Overwriting the per-session file is intentional: a later close sees
// more captures, and last-write-wins preserves the final state for inspectors.
async function maybeDumpCapturedLogs(
  sessionId: string,
  platform: string | undefined,
): Promise<void> {
  const dumpDir = process.env.KLURA_DUMP_LOGS_TO;
  if (!dumpDir) return;
  try {
    const session = pool.getSession(sessionId);
    const driver = pool.driverFor(sessionId);
    const requests = await driver.getInterceptedRequests(session);
    const wsFrames = await driver.getInterceptedWebSocketFrames(session);
    const dumpFile = path.join(dumpDir, `${sessionId}.json`);
    fs.mkdirSync(path.dirname(dumpFile), { recursive: true });
    fs.writeFileSync(
      dumpFile,
      JSON.stringify({ sessionId, platform, capturedAt: Date.now(), requests, wsFrames }, null, 2),
    );
  } catch {
    // Best-effort — a dump failure must not turn a clean close into an error.
  }
}

/** "Heavy" reverse-engineering tool calls — the trigger count for the
 *  end_drive re_persistence Detector (full rationale: shouldRunRePersistence
 *  in audit/drive/end-drive.ts). Code-inspection / breakpoint / frame-eval
 *  tools + full-body get_network_log (inline `<script>` source ≈ get_js_source);
 *  filter-only network reads don't count, nor full reads in an ordered public
 *  read session. `js_eval` is counted separately
 *  (countJsEvalCalls) — the everyday DOM-read tool, not an RE signal alone. */
function countHeavyReToolCalls(session: ReturnType<typeof pool.getSession>): number {
  const acc = session.artifactAccumulator;
  if (!acc) return 0;
  return (
    acc.setBreakpointCalls.length +
    acc.getJsSourceCalls.length +
    acc.searchJsSourceCalls.length +
    acc.readJsFunctionCalls.length +
    acc.evaluateOnFrameCalls.length +
    // An ordered public read reads whole public documents as its evidence;
    // the order on disk already records what is being read, so nothing is orphaned.
    (session.publicReadOrderKey ? 0 : acc.getNetworkLogCalls.filter((c) => c.full).length)
  );
}

/** js_eval calls this session — named alongside the heavy-RE count in the
 *  re_persistence rejection for context, but never the trigger on its own. */
function countJsEvalCalls(session: ReturnType<typeof pool.getSession>): number {
  return session.artifactAccumulator?.jsEvalCalls.length ?? 0;
}

/**
 * Filter the agent's acked `unsaved_xhr_endpoints` paths down to the ones safe
 * to persist as platform-wide noise. A path that is a DECLARED capability's
 * data-load candidate is a real endpoint the agent is about to save in LIFT —
 * NEVER noise, even when named in the ack ("this IS the X capability").
 * Persisting it would poison the acked_noise ledger and blind future sessions
 * to a real capability endpoint, so it's subtracted here.
 */
function ackedNoisePathsToPersist(
  session: ReturnType<typeof pool.getSession>,
  noiseAck: string,
  unsavedHotXhrEndpoints: ReadonlyArray<{ urlPath: string }>,
): string[] {
  const declaredCandidatePaths = new Set<string>();
  for (const d of session.declaredCapabilities ?? []) {
    for (const c of collectDataLoadCandidates(session, d.capability, session.intercepted, 10)) {
      try {
        declaredCandidatePaths.add(new URL(c.url).pathname);
      } catch {
        /* skip unparseable */
      }
    }
  }
  return unsavedHotXhrEndpoints
    .map((e) => e.urlPath)
    .filter((urlPath) => noiseAck.includes(urlPath) && !declaredCandidatePaths.has(urlPath));
}

/**
 * Count persistence-tool calls made this session: save_verified_expression
 * (writes `verifiedExpressions`), add_discovery_note (writes `notes`), and
 * add_resume_pointer (writes `agentResumePointers`). Summed across all
 * capabilities — a persist against any capability clears the gate.
 */
function countPersistCalls(session: ReturnType<typeof pool.getSession>): number {
  const acc = session.artifactAccumulator;
  if (!acc) return 0;
  const sumBuckets = (m: Record<string, readonly unknown[]> | undefined): number =>
    m ? Object.values(m).reduce((n, arr) => n + arr.length, 0) : 0;
  return (
    sumBuckets(acc.verifiedExpressions) +
    sumBuckets(acc.notes) +
    sumBuckets(acc.agentResumePointers)
  );
}

/** Format the recurring-read graduation advisory for the end_drive ok-response.
 *  Returns one line per covered gateway hit >= threshold this session (see
 *  collectRecurringCoveredReads), capped to 3. Empty when nothing qualifies or
 *  no platform. */
function buildRecurringReadAdvisory(
  session: ReturnType<typeof pool.getSession>,
  platform: string | undefined,
): string[] | undefined {
  if (!platform) return undefined;
  const lines = collectRecurringCoveredReads(
    session.intercepted,
    platform,
    session.savedCapabilities,
  )
    .slice(0, 3)
    .map(
      (r) =>
        `Recurring read: ${r.method} ${r.urlPath} hit ${r.count}× this session, already covered by saved capability "${r.coveredBy}". ` +
        `If your operation is the same, call execute("${r.coveredBy}", …) next time instead of js_eval. ` +
        `If it differs (a distinct query/shape multiplexed onto the same path), it's a new capability — declare_capability + save_strategy for it so future runs execute() instead of re-deriving the read.`,
    );
  return lines.length > 0 ? lines : undefined;
}

export type EndDriveAuditRejection = {
  ok: false;
  phase: 'end_drive_audit';
  session_id: string;
  message: string;
  /** Echoed for the orchestrator's caller — the runtime side has these as
   *  payload fields, but agents reading the rejection JSON (rather than the
   *  formatted message) want them visible. */
  re_call_count: number;
  persist_call_count: number;
  end_drive_attempts: number;
};

/** Normalized URLs whose captured response was a 4xx/5xx — dead-URL probes that
 *  must not be inferred as observed capabilities. */
function collectFailedNavUrls(
  intercepted: ReadonlyArray<{ url?: string; status?: number | null }>,
): Set<string> {
  const failedUrls = new Set<string>();
  for (const req of intercepted) {
    if (typeof req.status === 'number' && req.status >= 400 && typeof req.url === 'string') {
      failedUrls.add(normalizeUrlForGraph(req.url));
    }
  }
  return failedUrls;
}

export interface PendingCandidatesAdvisory {
  candidates: Array<{ capability: string; tier: string; candidate_id: string }>;
  advisory: string;
}

/**
 * Name the candidates this session staged that never reached the active slot.
 *
 * For a verifiable tier the save path ends at `review_strategy_candidate`, not
 * at `save_strategy` — staging writes the bytes, a typed verdict promotes them.
 * Close stays admissible with one pending (`save_attempted_none_landed` counts a
 * candidate as landed, correctly — something did reach disk), so the agent gets
 * no rejection to read. A session that stops at the stage step therefore closes
 * clean while the capability has nothing to execute and the work sits one call
 * away.
 *
 * An existing active strategy does NOT make a staged candidate uninteresting.
 * Promotion stamps `runtime_meta`, so the promoted bytes no longer hash to the
 * candidate's id and there is no cheap exact signal for "this candidate is the
 * active one". Suppressing on "something is active" was the wrong way to spend
 * that uncertainty: a session was observed saving one strategy that went active
 * without its pagination cursor, then staging eight corrected candidates that
 * were never reviewed — every one suppressed, because the first save had left
 * something active. The caller silently kept the worse strategy.
 *
 * So candidates are reported, and the advisory says whether an active strategy
 * exists rather than deciding on the agent's behalf. A redundant reminder costs
 * a sentence; a dropped one costs the session's work.
 */
export function collectPendingCandidates(
  session: Pick<ReturnType<typeof pool.getSession>, 'savedCandidates'>,
  platform: string | undefined,
): PendingCandidatesAdvisory | undefined {
  if (!platform) return undefined;
  const staged = session.savedCandidates ?? [];
  if (staged.length === 0) return undefined;

  const withActive = staged.filter((c) => skills.loadStrategy(platform, c.capability)).length;
  const subject = staged.length === 1 ? 'it' : 'them';
  const holder = staged.length === 1 ? 'the capability has' : 'those capabilities have';
  const everyOneHasActive = withActive === staged.length;
  const consequence = everyOneHasActive
    ? `An active strategy already exists for ${subject} — if it is the one you meant to leave ` +
      `behind, nothing more is needed; if these candidates were the correction, they are not live ` +
      `and callers still get the older strategy.`
    : `Without a promotion ${holder} no active strategy to execute.`;

  return {
    candidates: staged.map((c) => ({
      capability: c.capability,
      tier: c.tier,
      candidate_id: c.candidateId,
    })),
    advisory:
      `${staged.length} strategy candidate(s) were staged this session and are still inactive. ` +
      `${consequence} Staging writes the bytes; ${TOOL_NAMES.reviewStrategyCandidate} promotes ` +
      `them on a typed verdict. Review each candidate_id above to finish the save.`,
  };
}

/**
 * Run post-save verification over what auto-synthesis just wrote.
 *
 * Auto-synth persists through the low-level writer, so its output lands in the
 * active slot without passing the verification every agent save goes through.
 * Nothing downstream re-checks it: the strategy is active, unattended, and the
 * next caller executes it. A fallback that was never run once is a guess, and a
 * guess in the active slot is indistinguishable from a working capability until
 * someone reads the rows.
 *
 * `verifySavedStrategy` owns the outcome — a transport failure or an explicit
 * `body.ok:false` archives the file to `.broken.json`. An archived entry leaves
 * the returned ledger because it is no longer on disk, so the close response and
 * the no-silent-close guard both see what actually survived.
 *
 * Two shapes are written but deliberately not run. A `recorded-path` replays UI
 * actions, so verifying one at close would re-drive the browser against whatever
 * the flow does. A mutating-shaped strategy would re-fire its side effect, which
 * is the same reason the agent save path declines it non-interactively.
 */
export async function verifyAutoSynthesizedFallbacks(
  session: ReturnType<typeof pool.getSession>,
  platform: string | undefined,
  synthesized: SynthLedgerEntry[],
  diag: SynthDiagnosticEntry[],
): Promise<SynthLedgerEntry[]> {
  if (!platform) return synthesized;
  const survived: SynthLedgerEntry[] = [];
  for (const entry of synthesized) {
    const skip = (outcome: string, detail: Record<string, unknown> = {}): void => {
      diag.push({
        pass: 'synth_fetch',
        capability: entry.capability,
        phase: 'skip',
        outcome,
        detail: { tier: entry.tier, ...detail },
      });
      survived.push(entry);
    };

    if (entry.tier !== 'fetch' && entry.tier !== 'page-script') {
      skip('auto_synth_verification_tier_not_verifiable');
      continue;
    }
    const saved = skills.loadStrategy(platform, entry.capability);
    if (!saved) {
      skip('auto_synth_verification_strategy_absent');
      continue;
    }
    if (isMutatingStrategy(saved)) {
      skip('auto_synth_verification_declined_mutating');
      continue;
    }

    const declared = session.declaredCapabilities?.find((d) => d.capability === entry.capability);
    const args: Record<string, unknown> =
      declared?.args && Object.keys(declared.args).length > 0
        ? declared.args
        : paramExampleValues(saved as never);
    const unsatisfied = findUnsatisfiedPlaceholders(saved, args);
    if (unsatisfied.size > 0) {
      skip('auto_synth_verification_args_unsatisfied', {
        unsatisfied: [...unsatisfied],
      });
      continue;
    }

    try {
      const result = await verifySavedStrategy(platform, entry.capability, args, pool);
      diag.push({
        pass: 'synth_fetch',
        capability: entry.capability,
        phase: 'save',
        outcome: result.archived
          ? 'auto_synth_verification_archived'
          : 'auto_synth_verification_ran',
        detail: {
          tier: entry.tier,
          ok: result.ok,
          status: result.status,
          classification: result.classification,
          archived: result.archived,
        },
      });
      if (!result.archived) survived.push(entry);
    } catch (err) {
      // A verification that throws leaves the strategy exactly as written; the
      // fallback stays and the next session's health data reports on it.
      skip('auto_synth_verification_threw', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return survived;
}

export async function endDrive(
  sessionId: string,
  opts: {
    platform?: string;
    auditToken?: string;
    auditAnswers?: Record<string, unknown>;
    /** Acks for Detector-emitted warnings (kind → reason). */
    acks?: Record<string, string>;
    /** Set by the runtime when it ends the drive for an ordered public read's save. */
    orderedSave?: boolean;
  } = {},
  ctx: { progress?: (params: { stage: string }) => void } = {},
): Promise<
  | { ok: true; auto_synthesized?: SynthLedgerEntry[]; already_closed?: boolean }
  | NonNullable<ReturnType<typeof computeReverseEngineerHandoff>>
  | EndDriveAuditRejection
> {
  const progress = ctx.progress ?? ((): void => {});
  const session = pool.getSession(sessionId);

  // Idempotent on an already-closed session: the warm fast-path auto-closes the
  // session, then the auto-execute success hint tells the agent to call
  // end_drive. The audit/synth already ran on the original close, so re-running
  // it would be wrong (and would expect a strategy that's already committed).
  // Return a clean no-op instead of rejecting a tool the runtime told the agent
  // to call. (registry.checkAdmissibility lets end_drive through when closed.)
  // The pool release still runs: the execute-graph FSM stamps terminal{closed}
  // without touching the pool, so this call is where the id actually dies —
  // warm-stash/destroy of the browser context, session-scope disposal, and
  // the `busy()` predicate going quiet all hang off it.
  if (session.status === 'closed') {
    await pool.endDrive(sessionId);
    return { ok: true, already_closed: true };
  }

  // Resolve platform once. Explicit opts.platform wins; otherwise fall back
  // to whatever the session was opened with so callers don't have to remember
  // to re-pass it on end_drive. Every platform-dependent decision below
  // (capability inference, triage handoff predicate, LIFT handoff branch,
  // storage-state save, auto-synth) reads from this single binding so an
  // omitted opts.platform can no longer silently reroute the flow into the
  // terminal-close path while a session-bound platform sits unused.
  const platform = opts.platform ?? session.platform;

  // Reject obviously-fabricated audit_token values up-front. The string
  // `"undefined"` / `"null"` shape comes from a JS-serialization
  // hallucination — the agent constructed the args object with a JS
  // `undefined` value that got coerced to the literal string. There is no
  // legitimate audit token equal to those literals, and accepting them lets
  // the audit machinery quietly evaluate to a non-rejection state because
  // the token never matches anything. Reject loudly so the agent sees what
  // happened.
  if (
    typeof opts.auditToken === 'string' &&
    (opts.auditToken === 'undefined' || opts.auditToken === 'null' || opts.auditToken === '')
  ) {
    throw new Error(
      `invalid_args: end_drive received audit_token: ${JSON.stringify(opts.auditToken)} — ` +
        `that is not a valid token. Audit tokens are minted ONLY by a prior end_drive audit ` +
        `rejection that returned one; Detector warnings are answered via \`acks\`, not a token. ` +
        `If no prior call returned a token, drop the audit_token field entirely. end_drive is gated ` +
        `on save_strategy success, not on audit answers — fabricating an audit token will not ` +
        `unblock the LIFT handoff.`,
    );
  }

  progress({ stage: 'inferring observed capabilities from triage' });
  // Triaged-but-not-lifted inference. Runs BEFORE the audit because it's
  // pure logbook->logbook derivation — translates triage plans the agent
  // already submitted into observed_capabilities entries when no saved
  // strategy covers the surface. Idempotent (record_observed_capability
  // dedups by name); safe to run on every close attempt regardless of
  // whether the audit subsequently blocks. Without running here, an
  // audit-blocked auto-close would prevent the inference from ever
  // landing in the logbook.
  if (platform) {
    try {
      const inferred = inferObservedCapabilitiesFromTriage(platform);
      for (const entry of inferred) {
        try {
          recordObservedCapability(platform, entry);
        } catch {
          /* per-entry rejection shouldn't block the others */
        }
      }
    } catch {
      /* swallow */
    }
  }

  progress({ stage: 'running end-drive audit' });
  // Close-session audit runs BEFORE any state mutation (incl. the
  // endDriveAttempts bump). One Audit instance: three Detectors
  // (declaration-required, save-attempted-none-landed, re-persistence) + the
  // triage_acknowledgment Classifier. Any fires → unified rejection envelope.
  const heavyReCallCount = countHeavyReToolCalls(session);
  const jsEvalCallCount = countJsEvalCalls(session);
  const persistCallCount = countPersistCalls(session);
  const actionCallCount = (session.performActionHistory ?? []).length;
  // Pre-compute whether the post-audit triage handoff would fire. The
  // triage_acknowledgment classifier in the end-drive audit reads this to
  // decide whether to gate: when the runtime would otherwise skip triage
  // (everything resolved, no stale strategies), the agent must echo an ack
  // token instead of silently bypassing the triage step.
  const triageWouldFire = platform ? wouldReverseEngineerHandoffFire(session, platform) : false;
  const auditPayload = buildEndDrivePayload(
    session,
    {
      heavyReCallCount: opts.orderedSave ? 0 : heavyReCallCount,
      jsEvalCallCount,
      persistCallCount,
      actionCallCount,
    },
    { platform, triageWouldFire, orderedSave: opts.orderedSave },
  );
  const auditResult = endDriveAudit.process(
    auditPayload,
    {},
    {
      token: opts.auditToken,
      answers: opts.auditAnswers,
      acks: opts.acks,
    },
  );
  if (auditResult.status === 'rejected') {
    return {
      ok: false,
      phase: 'end_drive_audit',
      session_id: sessionId,
      message: rejectionToErrorMessage('end_drive', auditResult.rejection, {
        toolName: 'end_drive',
      }),
      re_call_count: heavyReCallCount + jsEvalCallCount,
      persist_call_count: persistCallCount,
      end_drive_attempts: session.endDriveAttempts ?? 0,
    };
  }

  session.endDriveAttempts = (session.endDriveAttempts ?? 0) + 1;

  // The unsaved_xhr_endpoints gate cleared — if the agent acked some paths as
  // noise, persist them per platform so future sessions don't re-prompt for the
  // same telemetry. Only paths the agent named verbatim in the ack reason are
  // suppressed (matches the detector's anti-canned naming requirement); unnamed
  // paths re-surface next session.
  if (platform) {
    const noiseAck = opts.acks?.unsaved_xhr_endpoints;
    if (typeof noiseAck === 'string' && noiseAck.length > 0) {
      const acked = ackedNoisePathsToPersist(
        session,
        noiseAck,
        auditPayload.unsavedHotXhrEndpoints ?? [],
      );
      if (acked.length > 0) appendAckedNoiseEndpoints(platform, acked);
    }
  }

  // Debugger cleanup runs FIRST, before any driver work that touches the page.
  // A session that left the debugger paused (breakpoint hit, pauseOnExceptions,
  // auto-pause-on-XHR) has every CDP operation on the main execution context
  // suspended — saveStorageState blocks forever because cookie queries need the
  // paused thread to service them. The cleanup is idempotent (no-op when the
  // Debugger domain was never enabled) and best-effort: a cleanup failure must
  // not block close.
  try {
    await pool.driverFor(sessionId).cleanupDebuggerState(session);
  } catch {
    /* non-fatal */
  }

  // Close-session handoff into LIFT (phase: "lift"): any declared capability
  // must either have a saved strategy OR an explicit policy decline before
  // close succeeds. The first end_drive call from drive (`session.liftHandoffAt`
  // not yet stamped) returns the LIFT handoff response — the agent becomes a
  // reverse engineer, works through candidate XHRs + RE signals, saves a
  // strategy OR declines with evidence.
  //
  // Subsequent end_drive calls FROM lift (`session.liftHandoffAt` stamped,
  // meaning the prior handoff already fired) take the abandon path: skip the
  // handoff, fall through to auto-synth + close. This is the agent's escape
  // hatch for audit loops that fail to converge — the lift phase admits
  // end_drive exactly so the agent can bail without leaking the session.
  // Auto-synth still runs over the captured action history, so a salvageable
  // recorded-path can land from drive history even when the agent couldn't
  // compose a manual save.
  //
  // The rule for the first call is unchanged: if any declared capability is
  // unresolved, close requires a successful save_strategy (handoff returns
  // null when every capability has a save). The save itself is gated by the
  // user_confirmation classifier in the save-strategy audit, so the user has
  // the final say at save time on whether the proposed strategy lands.
  //
  // The orchestrator never writes `session.lift` — LIFT_SPEC.onEnter (the
  // state machine) is the phase struct's sole initializer, which is what
  // keeps the lift budget sourced from config and the counter untouched by
  // triage-phase activity. Abandon has two triggers: the handoff already
  // fired this session (`liftHandoffAt`), or the session is literally in
  // the lift phase (covers the execute graph's fail→triage→lift route,
  // where lift is entered without an end_drive handoff and a close from
  // lift must still be the escape hatch, not a fresh handoff).
  const isAbandonFromLift = session.liftHandoffAt !== undefined || session.phase === 'lift';
  // Only graphs that include a lift phase can run the LIFT handoff. Map's
  // topology is `drive → terminal{closed}`; start_session already rejects
  // `capability + map`, so this guard is a defensive backstop — no in-process
  // programmatic caller should reach this branch on a graph without a lift
  // phase.
  const graphHasLift = currentGraph(session).nodes.has('lift');
  if (platform && !isAbandonFromLift && graphHasLift) {
    progress({ stage: 'composing drive→triage handoff' });
    const handoff = computeReverseEngineerHandoff(session, platform);
    if (handoff) {
      try {
        const statePath = skills.storageStatePath(platform, session.identity);
        await pool.driverFor(sessionId).saveStorageState(session, statePath);
      } catch {
        /* non-fatal — handoff still returned */
      }
      // Dump captured requests/frames even on LIFT handoff. The session is
      // not torn down here, but the handoff may be the last end_drive call
      // (agent declines LIFT, field-report transcript cuts, benchmark
      // aborts). Without a dump on this path, post-hoc inspectors see an empty
      // network-logs dir despite the runtime having full captures in memory.
      await maybeDumpCapturedLogs(sessionId, platform);
      // Mark the handoff as fired and snapshot the user-round count so the
      // repeat-close detector can tell "agent did nothing between closes"
      // from real intervening work.
      if (session.liftHandoffAt === undefined) session.liftHandoffAt = Date.now();
      session.roundCountAtLastCloseAttempt = pool.getSessionRoundCount?.(sessionId) ?? 0;
      return handoff;
    }
  }

  // Persist storage state if the session is bound to a platform.
  if (platform) {
    // Identity travels on the session — set when start_session was called
    // with `identity`. Default-when-omitted writes the historical
    // <platform>.json path; named identities write <platform>--<identity>.json
    // so two accounts on the same platform don't overwrite each other.
    const statePath = skills.storageStatePath(platform, session.identity);
    await pool.driverFor(sessionId).saveStorageState(session, statePath);
  }

  progress({ stage: 'auto-synthesizing fallback strategies' });
  // Auto-synthesize fallback strategies from session history. Runs BEFORE the
  // session is torn down so the synthesizer can read `performActionHistory` +
  // `savedCapabilities` off the live session. Best-effort: a synthesis failure
  // must not prevent teardown.
  let autoSynthesized: SynthLedgerEntry[] = [];
  const synthDiag: Array<{
    pass: string;
    capability?: string;
    phase: string;
    outcome: string;
    detail?: Record<string, unknown>;
  }> = [];
  try {
    if (graphConfig(session).skipAutoSynth) {
      // Surface-mapping graphs are not goal-directed; auto-synth would write
      // strategy fallbacks the user never asked for. Logbook writes (further
      // down) still run so url_graph + forms_seen capture the mapping work.
      synthDiag.push({
        pass: 'synth_fetch',
        phase: 'skip',
        outcome: 'auto_synth_disabled',
        detail: {},
      });
      synthDiag.push({
        pass: 'synth_recorded',
        phase: 'skip',
        outcome: 'auto_synth_disabled',
        detail: {},
      });
    } else {
      let synthDriver: ReturnType<typeof pool.driverFor> | null = null;
      try {
        synthDriver = pool.driverFor(sessionId);
      } catch {
        // Session may have torn down its driver binding before close completes.
      }
      autoSynthesized = await synthesizeFallbacksOnClose(
        session,
        platform,
        synthDriver,
        synthDiag as never,
      );
      autoSynthesized = await verifyAutoSynthesizedFallbacks(
        session,
        platform,
        autoSynthesized,
        synthDiag as never,
      );
    }
  } catch (err) {
    synthDiag.push({
      pass: 'synth_dispatch',
      phase: 'skip',
      outcome: 'threw',
      detail: { error: err instanceof Error ? err.message : String(err) },
    });
  }

  // No-silent-close guard. klura is always-save-by-default: a session with a
  // genuinely unresolved declared capability must not close having persisted
  // nothing. The guard fires when `triageWouldFire` is true — some declared
  // capability has no non-stale saved strategy on disk and isn't user-capped —
  // AND the agent saved nothing manually AND auto-synth derived no fallback.
  // The agent must save manually, retry to give auto-synth more captures, or
  // call `abort_session(reason)` for the honest exit. When `triageWouldFire` is
  // false every declared capability is already resolved on disk, so closing
  // leaves a valid strategy behind — the guard stays silent and the session
  // closes (e.g. a warm session that re-drove a capability it already has). The
  // third end_drive attempt force-tears-down regardless, an escape hatch for
  // genuinely stuck sessions.
  const skipAutoSynthForGuard = graphConfig(session).skipAutoSynth;
  const saveSuccessCount = (session.savedCapabilities ?? []).length;
  const endDriveAttemptsPreBump = session.endDriveAttempts ?? 1; // we bumped above
  if (
    !skipAutoSynthForGuard &&
    triageWouldFire &&
    saveSuccessCount === 0 &&
    autoSynthesized.length === 0 &&
    endDriveAttemptsPreBump < 3
  ) {
    return {
      ok: false,
      phase: 'end_drive_audit',
      session_id: sessionId,
      message:
        `invalid_strategy: end_drive_rejected (silent_no_save)\n` +
        `  → CANNOT CLOSE: this session declared a capability but no strategy landed — neither a ` +
        `manual \`save_strategy\` nor an auto-synthesized fallback (auto-synth produced 0 entries; ` +
        `the captured traffic didn't carry the user's typed literals in a templatable shape, OR no ` +
        `mutating action correlated to a request body).\n` +
        `  → klura is always-save-by-default. Closing here would leave nothing on disk for the next ` +
        `run. Two valid next moves:\n` +
        `    1. SAVE manually: call \`save_strategy\` against the captured request you intended to ` +
        `       lift (use \`get_network_log\` to find it, then submit_triage_plan + save_strategy ` +
        `       in lift). The save-time audit will guide you through any rejections.\n` +
        `    2. ABORT: if this session shouldn't have been driving in the first place ` +
        `       (existing capability covers the task, user said abort, site dead), call ` +
        `       \`abort_session(session_id, "<reason ≥20 chars>")\` for the honest exit.\n` +
        `  → "I judged this as nothing worth saving" is NOT a legitimate verdict — that judgment ` +
        `isn't yours to make.`,
      re_call_count: countHeavyReToolCalls(session) + countJsEvalCalls(session),
      persist_call_count: countPersistCalls(session),
      end_drive_attempts: endDriveAttemptsPreBump,
    };
  }

  progress({ stage: 'merging discovery artifacts' });
  // Discovery-artifact flush: for every capability saved in this session (or
  // auto-synthesized just now), merge the session accumulator with any prior
  // on-disk artifact and write the result. Protocol-neutral — the runtime just
  // persists WHICH tool calls happened and WHAT pointers the agent recorded; no
  // classification.
  let artifactWrites: Array<{
    capability: string;
    sessions_contributed: number;
  }> = [];
  if (platform && session.artifactAccumulator) {
    const acc = session.artifactAccumulator;
    const caps = new Set<string>();
    for (const rec of session.savedCapabilities ?? []) caps.add(rec.capability);
    for (const synth of autoSynthesized) caps.add(synth.capability);
    // Agent-authored handoff content (resume pointers, notes, verified
    // expressions) names its own capability. Include those so a session where no
    // save succeeded still persists what the agent left for next time.
    for (const cap of accumulatorAuthoredCapabilities(acc)) caps.add(cap);
    // Declared-capability intents also produce artifacts, even when no save
    // succeeded and no explicit handoff was added. The declaration itself is a
    // next-run pickup point.
    for (const dc of session.declaredCapabilities ?? []) caps.add(dc.capability);
    const stats =
      typeof pool.getTryGeneratorStats === 'function'
        ? (pool.getTryGeneratorStats(sessionId) as {
            verify_iterations: number;
            verified_ok: number;
            with_verify_against: number;
            ok_true: number;
          } | null)
        : null;
    const normalizedStats = stats
      ? { verify_iterations: stats.verify_iterations, verified_ok: stats.verified_ok }
      : null;
    artifactWrites = flushAccumulatorArtifacts(
      platform,
      caps,
      acc,
      normalizedStats,
      new Date().toISOString(),
    );
  }

  await maybeDumpCapturedLogs(sessionId, platform);

  // Surface-mapping observed-capability inference. When the active graph
  // sets `inferObservedCapabilitiesAtClose`, derive observed_capabilities
  // from the runtime-collected navigations + forms WITHOUT requiring the
  // agent to call `record_observed_capability`. The runtime computes
  // server-side instead of asking the agent to maintain state (principles.md
  // "compute server-side"). Manual entries already in the logbook win — the
  // inference dedups against them by name. Best-effort: a failure here must
  // not block teardown.
  if (platform && graphConfig(session).inferObservedCapabilitiesAtClose) {
    try {
      const existing = readObservedCapabilities(platform);
      // Navigations whose captured response was 4xx/5xx are dead-URL probes,
      // not capabilities — exclude them so exploration 404s don't pollute the
      // platform map with phantom `view_*` entries.
      const inferred = inferObservedCapabilitiesFromGraph(
        session.domNavigations ?? [],
        session.domFormsObserved ?? [],
        existing,
        collectFailedNavUrls(session.intercepted),
      );
      for (const entry of inferred) {
        try {
          // No session_id: these are runtime-derived nav/form breadcrumbs
          // (`view_*`, form_post), not agent-made observations. They persist
          // to the logbook for the next session's candidate list, but must not
          // bump the per-session observed map — otherwise nav-noise like
          // `view_index_js` / `view_sitemap_xml` floods
          // session_summary.observed_unlifted_this_session, diluting the
          // genuine under-saving signal (only agent `record_observed_capability`
          // calls belong there). Mirrors inferObservedCapabilitiesFromTriage.
          recordObservedCapability(platform, {
            name: entry.name,
            evidence: entry.evidence,
            why_not_lifted: entry.why_not_lifted,
          });
        } catch {
          /* per-entry rejection (e.g. slug shape) shouldn't block the others */
        }
      }
    } catch {
      /* swallow */
    }
  }

  progress({ stage: 'flushing working dir + closing session' });
  // Platform working dir flush: translate the live session state into
  // CaptureEvent[] and hand to the working-dir writer. This builds the
  // per-platform logbook + session archive that cross-run analysis
  // (field-stability, bundle-drift, signer-history) reads from. Zero
  // runtime/driver dependency from the working-dir side — this adapter is the
  // only place the two layers touch. Best-effort: a flush failure must not turn
  // a clean close into an error.
  if (platform) {
    try {
      await flushSessionToWorkingDir(session, platform, autoSynthesized);
    } catch {
      /* swallow */
    }
    // The clean-close fold above is authoritative and complete, so the
    // durability journal is now redundant. Its session-scope disposer
    // (registered at the journal write site) deletes it when `pool.endDrive`
    // below kills the session id, so orphan-recovery on a later
    // start_session never re-folds a session that closed cleanly.
  }

  // session_summary: verbatim ground truth for the agent's retrospective.
  // Without this the retro is reconstructed from list_platform_skills + the
  // logbook + recent_aborts — all of which mix prior-session state into
  // this-session prose. Agents quote `recent_aborts[*].reason` strings as
  // "tested this session", inflating the abort ledger with fabricated path
  // coverage that future sessions then paraphrase. Each field below is
  // observable from session state only. Built BEFORE `pool.endDrive` below:
  // observed_unlifted_this_session reads the per-session observed-names map
  // that the session-scope disposal inside endDrive wipes.
  const sessionSummary = buildSessionSummary(
    session,
    autoSynthesized,
    countPerformActionCalls(session),
  );

  // Recurring-read advisory — computed before teardown clears session state.
  // Non-blocking nudge for covered gateways the session re-read via js_eval.
  const recurringReadAdvisory = buildRecurringReadAdvisory(session, platform);

  // The single teardown call. Every module holding session-keyed state
  // (starter cache, session observations, logbook dedupe, capture journal,
  // pending checkpoints/interruptions, paused executions, remote viewers,
  // adopted child sessions) registered a session-scope disposer at its write
  // site; `pool.endDrive` runs them all when the id dies. See
  // `runtime/src/pool/session-scope.ts`.
  await pool.endDrive(sessionId);

  const result: {
    ok: true;
    session_summary: typeof sessionSummary;
    auto_synthesized?: SynthLedgerEntry[];
    artifacts_updated?: typeof artifactWrites;
    prior_decline_applied?: Array<{
      capability: string;
      source: 'user_policy';
      reason?: string;
      retry_hint: string;
    }>;
    recurring_read_advisory?: string[];
    pending_candidates?: {
      candidates: Array<{ capability: string; tier: string; candidate_id: string }>;
      advisory: string;
    };
    _diagnostics?: {
      synth: typeof synthDiag;
      declared_capabilities?: Array<{ capability: string; args: Record<string, unknown> }>;
    };
  } = { ok: true, session_summary: sessionSummary };
  if (autoSynthesized.length > 0) result.auto_synthesized = autoSynthesized;
  if (artifactWrites.length > 0) result.artifacts_updated = artifactWrites;
  // Unconditional assign (undefined when none) — JSON omits it, no extra branch.
  result.recurring_read_advisory = recurringReadAdvisory;

  // For a verifiable tier the save path ends at `review_strategy_candidate`, not
  // at `save_strategy` — the candidate is written but inactive until a typed
  // verdict promotes it. Close is admissible with one pending, so the agent gets
  // no rejection to read, and a session that stops at the stage step leaves the
  // capability with nothing active while the work sits on disk one call away.
  // Name them on the response the agent is already reading at that exact moment.
  const pendingCandidates = collectPendingCandidates(session, platform);
  if (pendingCandidates) result.pending_candidates = pendingCandidates;

  // If end-drive skipped RE mode because user policy caps the tier, tell
  // the agent WHY close succeeded without a handoff.
  if (platform) {
    const platformForPolicy = platform;
    const applied = (session.declaredCapabilities ?? [])
      .map((d) => {
        const policy = loadCapabilityPolicyFull(platformForPolicy, d.capability);
        if (policy?.max_strategy_tier === 'recorded-path') {
          const reasonSuffix = policy.reason ? ` (reason: "${policy.reason}")` : '';
          return {
            capability: d.capability,
            source: 'user_policy' as const,
            ...(policy.reason ? { reason: policy.reason } : {}),
            retry_hint:
              `User policy caps ${platformForPolicy}/${d.capability} at recorded-path` +
              `${reasonSuffix}. Permanent — ` +
              `only the user/operator can clear via \`klura policy clear ${platformForPolicy} ${d.capability}\` ` +
              `or editing ~/.klura/skills/${platformForPolicy}/policy.json.`,
          };
        }
        return null;
      })
      .filter((e): e is NonNullable<typeof e> => e !== null);
    if (applied.length > 0) result.prior_decline_applied = applied;
  }
  // Always surface diagnostics when synth ran — cheap, and critical for
  // debugging why auto-save produced nothing. Capped to 30 entries to stay
  // inside MCP budget on chatty sessions.
  if (synthDiag.length > 0) {
    result._diagnostics = {
      synth: synthDiag.slice(0, 30),
      declared_capabilities: (session.declaredCapabilities ?? []).map((d) => ({
        capability: d.capability,
        args: d.args,
      })),
    };
  }
  return result;
}
