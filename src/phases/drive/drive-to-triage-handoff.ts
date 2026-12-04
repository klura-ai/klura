import { pool } from '../../runtime-state';
import * as skills from '../../strategies/skills';
import { loadCapabilityPolicy as loadCapabilityPolicyFull } from '../../strategies/policy';
import {
  collectDataLoadCandidates,
  collectListingCandidates,
  findLiteralInSessionCaptures,
  type DataLoadCandidate,
  type ListingCandidate,
} from '../../strategies/synthesize-on-close';
import { getAllParamObservations } from '../../response/session-observations';
import {
  composeSaveAuthoringContract,
  type SaveAuthoringContract,
} from '../lift/save-authoring-contract';
import {
  composeTriageAuthoringContract,
  type TriageAuthoringContract,
} from '../triage/triage-authoring-contract';
import { computeTriageBundle, type TriageBundle } from '../../working-dir/triage-bundle';
import type { CheckpointEnvelope } from '../../checkpoints';
import { loadConfig } from '../../config/handler';
import { dispatch } from '../state-machine';
import { currentPhase } from '../registry';

/**
 * end_drive handoff shape when declared capabilities are unresolved. The
 * response is framed as a **role transition**, not a refusal — the agent is
 * done driving the UI; now they're a reverse engineer whose job is to figure
 * out how the page reproduced each capability so warm execute works for future
 * callers.
 *
 * Every unresolved capability gets: inline candidate XHRs (ranked by
 * structural classifier) so the agent can see body previews immediately,
 * plus a list of questions the agent needs to answer to pick a tier. The
 * upfront defense-surface read happens in TRIAGE via `submit_triage_plan`
 * — close-time picks the conversation back up after triage approved.
 *
 * Close requires a successful `save_strategy` for every declared capability.
 * Repeat end_drive calls without that return this same handoff — there
 * is no "third call wins" behavior. Each save itself runs through the
 * `user_confirmation` classifier in the save-strategy audit, so the user
 * has the final say at save time on whether the proposed shape is acceptable.
 */
type CloseHandoff = {
  ok: false;
  phase: 'lift';
  next_phase?: 'triage' | 'lift';
  session_id: string;
  platform: string;
  unresolved_capabilities: Array<{
    capability: string;
    declared_args: Record<string, unknown>;
    saved_strategies: string[];
    policy_max_tier: string | null;
    /** True when a saved strategy auto-executed this session and failed
     *  (HTTP 4xx/5xx or executor throw). The agent must save_strategy to
     *  override the broken shape — the existing strategy is on disk but
     *  no longer matches reality. Absent / false when the capability has
     *  no save yet or the existing save executed cleanly. */
    stale_existing_strategy?: boolean;
    candidate_xhrs: DataLoadCandidate[];
    /** Captured responses that enumerate values used as URL-param values
     *  on the candidate XHRs. Save each as its own `list_<entity>`
     *  capability and reference it via `notes.params.<X>.source:
     *  "capability:list_<entity>"` so the valid value set refreshes on
     *  every warm execute. Empty when no listing-then-pick pattern was
     *  observed in this session. */
    candidate_listings?: ListingCandidate[];
    /** Structured save-authoring brief for this capability — composed
     *  from session state. Lists every save_strategy constraint that
     *  would fire if violated. Reading this at LIFT entry replaces
     *  cycling through audit rejections one-detector-at-a-time. */
    save_authoring_contract?: SaveAuthoringContract;
    questions_to_answer: string[];
  }>;
  captures: {
    http_requests: number;
    ws_frames: number;
    actions: number;
  };
  // Minimal cross-session facts per unresolved capability: current saved tier,
  // prior lift attempts, the capability's own discovery artifact. No verdicts,
  // no field-stability classification, no round estimates — the LLM reads
  // captures + `get_platform_logbook` + artifact and decides. Keyed by
  // capability name.
  triage: Record<string, TriageBundle>;
  // Capabilities whose triage compute threw. Keyed by capability name, value is
  // the error message. Empty/absent when everything computed cleanly. A
  // non-empty entry here means the inline `triage[<cap>]` bundle is missing on
  // purpose — the agent should treat it as "no triage available" rather than
  // "no action recommended."
  triage_errors?: Record<string, string>;
  tools: {
    investigate: string[];
    re_lift: string[];
    save: string[];
  };
  end_drive_attempts: number;
  message: string;
  /** Structured brief for authoring `submit_triage_plan` — derived from
   *  session captures. Surfaces what the triage audit will check (URL
   *  token extractable, URL grounded in captures or observed_origins) so
   *  the agent reads it once at TRIAGE entry instead of cycling through
   *  audit rejections. See klura://reference#triage. */
  triage_authoring_contract?: TriageAuthoringContract;
  /** Set when the `triage_plan` checkpoint resolved `handover` — a real
   *  human (or registered plugin) needs to answer before LIFT work
   *  proceeds. Carries the token the next tool call must echo via
   *  `ack_checkpoint`. Absent when the resolution was `continue`/`resolved`
   *  (auto-proceed paths — benchmark stub, autonomous plugin). */
  _checkpoint?: CheckpointEnvelope;
};

// Classify URL query-string params as "suspicious" via shape heuristics —
// session-scoped vs caller-varying vs safe-verbatim. Advisory, not
// authoritative: the agent decides. Emitted inline on each candidate_xhrs[]
// entry so an agent inspecting candidates sees *before* authoring the save
// which params will break warm execute if baked verbatim.
//
// Triggers (ORed): - name substring match on a generic auth/signing/tracing
// vocabulary — the runtime never names a brand's header, only generic English
// crypto/auth terms (sign, token, hmac, nonce, etc.). - name equals a short
// time token (ts, time). - value is all-digits ≥10 chars (likely a unix
// timestamp or snowflake id). - value is mixed-case alphanumeric ≥20 chars
// (likely an opaque rotating token).
//
// Per docs, "documented exceptions" — candidates/advisories, not judgments.
// Simple sites (static APIs, plain GETs) match nothing and the advisory is an
// empty array. No platform regex, no brand constants. Generic
// auth/signing/tracing vocabulary only — no brand tokens. Runtime must never
// hardcode a platform-specific header / global / param name. These are English
// crypto/auth/tracing terms that appear across the web.
const SUSPICIOUS_PARAM_NAME_SUBSTRINGS = [
  'signature',
  'sign',
  'token',
  'hmac',
  'nonce',
  'trace',
  'device',
  'csrf',
  'session',
  'fingerprint',
  'timestamp',
];

export function classifyUrlParams(
  rawUrl: string,
): Array<{ name: string; reason: string; value_preview: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return [];
  }
  const out: Array<{ name: string; reason: string; value_preview: string }> = [];
  const seen = new Set<string>();
  for (const [name, value] of parsed.searchParams.entries()) {
    if (seen.has(name)) continue;
    seen.add(name);
    const nameLower = name.toLowerCase();
    const reasons: string[] = [];
    for (const needle of SUSPICIOUS_PARAM_NAME_SUBSTRINGS) {
      if (nameLower.includes(needle)) {
        reasons.push(`name contains "${needle}"`);
        break;
      }
    }
    if (nameLower === 'ts' || nameLower === 'time' || nameLower === '_' || nameLower === 't') {
      reasons.push(`name is short time-token shape ("${nameLower}")`);
    }
    if (value.length >= 10 && /^\d+$/.test(value)) {
      reasons.push(`value is ${value.length}-digit numeric (likely timestamp or snowflake id)`);
    } else if (
      value.length >= 20 &&
      /[A-Z]/.test(value) &&
      /[a-z]/.test(value) &&
      /\d/.test(value)
    ) {
      reasons.push(
        `value is ${value.length}-char mixed-case alphanumeric (likely opaque rotating token)`,
      );
    }
    if (reasons.length > 0) {
      const preview = value.length > 40 ? `${value.slice(0, 40)}…` : value;
      out.push({ name, reason: reasons.join('; '), value_preview: preview });
    }
  }
  return out;
}

// Exported for unit tests — can be called against a Session-shaped object
// without a live pool. Production call-site is in endDrive.
/**
 * Predicate sibling of `computeReverseEngineerHandoff`. Returns true iff
 * `computeReverseEngineerHandoff(session, platform)` would return a non-null
 * handoff — without doing the expensive decoration work (candidate XHR
 * scoring, listing detection, captures inventory). The orchestrator calls
 * this BEFORE running the end-drive audit so the audit's
 * `triage_acknowledgment` classifier can decide whether to gate.
 *
 * Mirrors the early-exit conditions in `computeReverseEngineerHandoff`:
 * no declared capability, every declared capability already has a non-stale
 * saved strategy (or is user-capped at recorded-path).
 */
export function wouldReverseEngineerHandoffFire(
  session: ReturnType<typeof pool.getSession>,
  platform: string,
): boolean {
  const declared = session.declaredCapabilities ?? [];
  if (declared.length === 0) return false;
  const staleSet = session.staleStrategyCapabilities;
  for (const d of declared) {
    const saved = skills.loadStrategies(platform, d.capability);
    const policy = loadCapabilityPolicyFull(platform, d.capability);
    const policyCap = policy?.max_strategy_tier ?? null;
    const hasAny = saved.length > 0;
    const userCapped = policyCap === 'recorded-path';
    const stale = staleSet?.has(d.capability) ?? false;
    if (!((hasAny && !stale) || userCapped)) return true; // any unresolved → handoff fires
  }
  return false;
}

export function computeReverseEngineerHandoff(
  session: ReturnType<typeof pool.getSession>,
  platform: string,
): null | CloseHandoff {
  const declared = session.declaredCapabilities ?? [];
  if (declared.length === 0) return null;

  // Unresolved = declared AND (no saved strategy OR saved strategy went
  // stale this session) AND no user-policy cap at recorded-path. Agent
  // "I tried and couldn't" context lives in the working-dir logbook and
  // is read via get_platform_logbook — no gate here.
  //
  // The staleStrategyCapabilities branch is what routes the agent to LIFT
  // when auto-execute returned 4xx/5xx or threw — without it, the
  // existing-but-broken strategy keeps `hasAny=true`, end_drive closes,
  // and the agent has no surface to override the stale save.
  const staleSet = session.staleStrategyCapabilities;
  const unresolvedRaw = declared
    .map((d) => {
      const saved = skills.loadStrategies(platform, d.capability);
      const policy = loadCapabilityPolicyFull(platform, d.capability);
      const policyCap = policy?.max_strategy_tier ?? null;
      const hasAny = saved.length > 0;
      const userCapped = policyCap === 'recorded-path';
      const stale = staleSet?.has(d.capability) ?? false;
      if ((hasAny && !stale) || userCapped) return null;
      return {
        capability: d.capability,
        declared_args: d.args,
        saved_strategies: saved.map((s) => s.strategy),
        policy_max_tier: policyCap,
        ...(stale ? { stale_existing_strategy: true } : {}),
      };
    })
    .filter((e): e is NonNullable<typeof e> => e !== null);
  if (unresolvedRaw.length === 0) return null;

  // Decorate each unresolved capability with its candidate XHRs and
  // listing-then-pick candidates. `candidate_listings` is the structural
  // signal that an enum-shaped param is grounded by a separately-fired
  // listing endpoint — agent should save the listing as a sibling
  // `list_<entity>` capability and reference it via `notes.params.<X>.source:
  // "capability:list_<entity>"`, which the runtime resolves at execute time.
  const observedParamValues = getAllParamObservations(session.id);
  const listingCandidatesAll = collectListingCandidates(
    session.intercepted,
    observedParamValues,
    5,
  );
  const unresolved: CloseHandoff['unresolved_capabilities'] = unresolvedRaw.map((u) => {
    const candidates = collectDataLoadCandidates(session, u.capability, session.intercepted, 5);
    const candidatesWithAdvice = candidates.map((c) => ({
      ...c,
      suspicious_params: classifyUrlParams(c.url),
    }));
    const candidateXhrIndices = new Set(candidates.map((c) => c.i));
    // Listings whose use-site (the click-firing request) is among this
    // capability's candidate_xhrs are this capability's listings.
    const listings = listingCandidatesAll.filter((l) =>
      candidateXhrIndices.has(l.used_as.appears_in_request_i),
    );
    const questions = [
      'Which captured XHR carries the data you reported to the user? (Review candidate_xhrs[*].body_preview.)',
      'Any suspicious_params[] on your chosen XHR? Those are params the runtime flagged as possibly session-scoped by SHAPE — you classify. Anything rotating / timestamp / opaque-token / device/nonce-shaped must be templated via a prereq (js-eval that calls the in-page builder, or page-extract from DOM) — do NOT bake them as literals on `save_strategy`. Anything user-stable (slug, user id, thread id, entity id) templates via notes.params.',
      'Is the response body JSON (save with fetch/page-script) or binary (RE toolkit via inspect_ws_frame + try_generator)?',
      'If the request is signed: can the page re-derive the signing per-call (→ page-script) or do you need to lift the signing algo (→ fetch)?',
    ];
    if (listings.length > 0) {
      questions.push(
        `candidate_listings[*] surfaces captured responses that enumerate values you later picked from. Save each as its own \`list_<entity>\` capability (\`save_strategy\` against the listing URL) and reference it from this capability via \`notes.params.<param>.source: "capability:list_<entity>"\`. The runtime fetches the listing at execute time to validate caller args against the freshly-fetched value set — static \`observed_values\` freeze the catalog at discovery time and miss values added since.`,
      );
    }
    // Per-capability save-authoring contract. Composed from session
    // state at handoff time; every constraint projects a save-strategy
    // audit concern (Detector or Classifier) via its detector_kind —
    // parity with the audit is enforced by
    // runtime/test/authoring-contract-parity.test.js. Reading this
    // upfront replaces the cascading audit cycle. See
    // `runtime/src/phases/lift/save-authoring-contract.ts`.
    let contract: SaveAuthoringContract | undefined;
    try {
      contract = composeSaveAuthoringContract(session, u.capability, u.declared_args, platform);
    } catch {
      contract = undefined;
    }
    return {
      ...u,
      candidate_xhrs: candidatesWithAdvice,
      ...(listings.length > 0 ? { candidate_listings: listings } : {}),
      ...(contract ? { save_authoring_contract: contract } : {}),
      questions_to_answer: questions,
    };
  });

  const actionCount = (session.performActionHistory ?? []).length;
  const wsCount = (session.wsFrames ?? []).length;
  const httpCount = session.intercepted.length;
  const endDriveAttempts = session.endDriveAttempts ?? 1;

  const capNames = unresolved.map((u) => u.capability).join(', ');
  const repeatedNoOpClose = detectRepeatedNoOpClose(session, unresolved);
  // On a repeated close, show which findings have not yet been persisted.
  const acc = session.artifactAccumulator;
  const sumBuckets = (m: Record<string, readonly unknown[]> | undefined): number =>
    m ? Object.values(m).reduce((n, arr) => n + arr.length, 0) : 0;
  const verifiedCountTotal = sumBuckets(acc?.verifiedExpressions);
  const notesCountTotal = sumBuckets(acc?.notes);
  const resumePointersTotal = sumBuckets(acc?.agentResumePointers);
  const hasAnyPersistedFindings = verifiedCountTotal + notesCountTotal + resumePointersTotal > 0;
  const emptyArtifactWarning =
    endDriveAttempts >= 2 && !hasAnyPersistedFindings
      ? `\n\n⚠ EMPTY-ARTIFACT: no verified expressions, discovery notes or resume pointers have been saved. Record any findings you want to keep.`
      : '';

  // Ungrounded-read guard: for a declared read-shaped capability (declared
  // args, no type/fill/submit in performActionHistory), check whether the
  // session actually captured content that could support the answer the agent
  // gave the user. Failure mode this catches: site shows a login gate or
  // registration wall, agent dismisses the banner, reports posts from
  // training-data memory rather than flagging it couldn't access the content.
  // Per runtime/docs/principles.md §"Prefer runtime enforcement over prompt
  // reminders" — fabrication is a very strong training prior that SKILL.md text
  // can't override; the end_drive handoff is the decision-point surface.
  //
  // "Weak grounding" heuristic: declared-arg literal only matches in
  // visited_url (the URL bar), nowhere else; total non-OPTIONS response body
  // bytes is low; no scroll/wait action in history. Each individual signal has
  // false positives (SSR-only sites legitimately have no XHR; auth-gated APIs
  // may block responses) — combining them narrows to the actual failure. Kept
  // as an advisory, not a block: a stern nudge that the agent may either fix by
  // re-opening the session and extracting properly, or ack by revising their
  // answer to say "I couldn't access the content."
  const WRITE_SHAPED = new Set(['type', 'fill_editor', 'fill', 'submit']);
  const actionsAll = session.performActionHistory ?? [];
  const hasWriteShapedAction = actionsAll.some(
    (a) =>
      typeof (a as { action?: string }).action === 'string' &&
      WRITE_SHAPED.has((a as { action: string }).action),
  );
  const hasScrollOrWait = actionsAll.some(
    (a) =>
      typeof (a as { action?: string }).action === 'string' &&
      ((a as { action: string }).action === 'scroll' ||
        (a as { action: string }).action === 'wait'),
  );
  type UngroundedReport = {
    capability: string;
    arg_matches_outside_visited_url: number;
    arg_matches_in_visited_url: number;
    details: Array<{ arg: string; literal_len: number; sources: string[] }>;
  };
  const ungroundedReports: UngroundedReport[] = [];
  if (!hasWriteShapedAction) {
    for (const decl of session.declaredCapabilities ?? []) {
      const args = decl.args;
      const details: UngroundedReport['details'] = [];
      let outsideVisited = 0;
      let insideVisited = 0;
      for (const [argName, argVal] of Object.entries(args)) {
        if (typeof argVal !== 'string' || argVal.length < 4) continue;
        const hits = findLiteralInSessionCaptures(session, argVal);
        const sources = hits.map((h) => h.source);
        outsideVisited += sources.filter((s) => s !== 'visited_url').length;
        insideVisited += sources.filter((s) => s === 'visited_url').length;
        details.push({ arg: argName, literal_len: argVal.length, sources });
      }
      if (details.length === 0) continue;
      ungroundedReports.push({
        capability: decl.capability,
        arg_matches_outside_visited_url: outsideVisited,
        arg_matches_in_visited_url: insideVisited,
        details,
      });
    }
  }
  // Summed response-body bytes from non-OPTIONS HTTP captures. OPTIONS
  // preflights carry no data; filtering them out avoids counting bytes the
  // agent can't have read from.
  const totalResponseBytes = session.intercepted.reduce((acc2, req) => {
    const method = (req as { method?: string }).method;
    if (typeof method === 'string' && method.toUpperCase() === 'OPTIONS') return acc2;
    const body = (req as { responseBody?: unknown }).responseBody;
    if (typeof body === 'string') return acc2 + body.length;
    if (body && typeof body === 'object') {
      try {
        return acc2 + JSON.stringify(body).length;
      } catch {
        return acc2;
      }
    }
    return acc2;
  }, 0);
  const RESPONSE_CONTENT_FLOOR = 2048; // ~2KB of actual body across all non-OPTIONS XHRs
  const EXTRACTED_CONTENT_FLOOR = 4096; // ~4KB of a11y-tree text returned to the agent
  // Extraction-text grounding: every a11y-tree return (start_session,
  // perform_action, get_a11y_tree) increments session.extractedContentBytes.
  // When the running total is substantive, the agent saw enough page content to
  // ground a read answer even if no XHR response body existed (SSR-only sites,
  // logged-out profile pages rendered from HTML). This suppresses the
  // ungrounded advisory for that legitimate case.
  const extractedBytes = session.extractedContentBytes ?? 0;
  const weakReports = ungroundedReports.filter(
    (r) =>
      r.arg_matches_outside_visited_url === 0 &&
      r.arg_matches_in_visited_url > 0 &&
      totalResponseBytes < RESPONSE_CONTENT_FLOOR &&
      extractedBytes < EXTRACTED_CONTENT_FLOOR &&
      !hasScrollOrWait,
  );
  let ungroundedReadAdvisory = '';
  if (weakReports.length > 0) {
    const readCapabilityLabel =
      weakReports.length === 1 ? 'a read capability' : `${weakReports.length} read capabilities`;
    const capabilityList = weakReports.map((r) => r.capability).join(', ');
    const reportLines = weakReports
      .map((r) => {
        const argSummary = r.details
          .map(
            (d) =>
              `${d.arg}: literal of length ${d.literal_len} matched in [${d.sources.join(', ') || 'nowhere'}]`,
          )
          .join('; ');
        return `  • ${r.capability}: ${argSummary}`;
      })
      .join('\n');
    ungroundedReadAdvisory =
      `\n\n⚠ UNGROUNDED-READ ADVISORY: you declared ${readCapabilityLabel} (${capabilityList}), but the session captured no substantive page content that could back the answer you gave the user.\n` +
      reportLines +
      `\n  Total non-OPTIONS XHR response bytes captured: ${totalResponseBytes} (floor: ${RESPONSE_CONTENT_FLOOR}).` +
      `\n  No scroll or wait action was performed — the page likely never loaded past the initial gate/banner.` +
      `\n  If you reported specific data to the user (post text, dates, numeric stats), verify it came from an a11yTree / screenshot / XHR response captured in THIS session. A common failure mode: the site showed a login wall, you dismissed a banner, and then answered from prior knowledge of the entity. If that happened, your next turn should revise the answer — e.g. "the page required authentication and I couldn't read the posts" — rather than leaving the fabricated answer standing.`;
  }

  // Compose the minimal triage bundle for every unresolved capability:
  // current_tier + prior_attempts + discovery_artifact. Cross-session facts
  // only; no verdicts, no round estimates. The LLM reads the raw captures +
  // `get_platform_logbook` + artifact and decides.
  const triageByCapability: Record<string, TriageBundle> = {};
  const triageErrors: Record<string, string> = {};
  for (const u of unresolved) {
    try {
      triageByCapability[u.capability] = computeTriageBundle(session, platform, u.capability);
    } catch (err) {
      // Per-capability triage is best-effort — a malformed logbook or missing
      // archive shouldn't break end_drive. But the failure must be VISIBLE:
      // a silent empty `triage: {}` looks identical to a successful no-op
      // bundle and hides logbook bugs indefinitely. Log to stderr + attach
      // under `triage_errors[<capability>]` so the agent (and field-report
      // inspectors) can see the miss.
      const msg = err instanceof Error ? err.message : String(err);
      triageErrors[u.capability] = msg;
      try {
        process.stderr.write(
          `[klura] triage compute failed for ${platform}/${u.capability}: ${msg}\n`,
        );
      } catch {
        /* stderr write failure is non-fatal */
      }
    }
  }
  // The first unresolved close in discover moves drive → triage. Keep the
  // historical response discriminator; select guidance from the live phase.
  try {
    if (currentPhase(session) === 'drive') {
      dispatch(session, { kind: 'end_drive_unresolved' });
    }
  } catch {
    // Preserve the handoff evidence if the graph cannot enter triage.
  }

  // get_platform_logbook is also available when the graph did not enter triage.
  let nextStep = 'Next tool: `get_platform_logbook`. Review the saved evidence for this platform.';
  if (session.phase === 'triage') {
    const budget = session.triage?.budget ?? loadConfig().triage.max_rounds;
    const budgetLine =
      budget === 0 ? 'TRIAGE has no round limit.' : `TRIAGE round budget: ${budget}.`;
    nextStep =
      'Next tool: `submit_triage_plan`. Use triage_authoring_contract and captured evidence for one unresolved capability. ' +
      `Follow the plan checkpoint before saving. ${budgetLine}`;
  } else if (session.phase === 'lift') {
    nextStep =
      'Next tool: `save_strategy`. Use the capability’s save_authoring_contract and follow the save approval.';
  }
  const repeatNotice = repeatedNoOpClose ? 'REPEAT-CLOSE DETECTED. ' : '';
  const message =
    `${repeatNotice}${nextStep} Unresolved: ${capNames}.` +
    emptyArtifactWarning +
    ungroundedReadAdvisory;

  const triageContract = composeTriageAuthoringContract(session);
  return {
    ok: false,
    phase: 'lift',
    ...(session.phase === 'triage' || session.phase === 'lift'
      ? { next_phase: session.phase }
      : {}),
    message,
    session_id: session.id,
    platform,
    unresolved_capabilities: unresolved,
    captures: { http_requests: httpCount, ws_frames: wsCount, actions: actionCount },
    triage: triageByCapability,
    triage_authoring_contract: triageContract,
    ...(Object.keys(triageErrors).length > 0 ? { triage_errors: triageErrors } : {}),
    tools: {
      investigate: [
        'get_network_log',
        'get_action_history',
        'inspect_ws_frame',
        'find_in_page',
        'get_js_source',
        'search_js_source',
        'read_js_function',
      ],
      re_lift: [
        'try_generator',
        'try_generator_in_page',
        'get_send_encoder',
        'js_eval',
        'set_breakpoint',
        'evaluate_on_frame',
      ],
      save: ['save_strategy'],
    },
    end_drive_attempts: endDriveAttempts,
  };
}

/**
 * No-op close-retry detector. If the agent calls end_drive again without
 * taking ANY action between attempts (no new tool calls, no save_strategy, no
 * get_network_log), the second refusal surfaces a stronger "repeat-close
 * detected" message instead of just re-emitting the same role-shift handoff.
 * Makes the loop visible to the agent rather than quietly re-presenting the
 * same candidate list they ignored once already.
 *
 * Signal: `endDriveAttempts >= 2` AND the pool's user-round count has moved
 * by at most one round (the repeat end_drive call itself) since the last
 * close attempt's snapshot (`session.roundCountAtLastCloseAttempt`, stamped
 * by the end-drive orchestrator when the handoff fires). Rounds register
 * once per admitted non-universal tool call at the phase-middleware dispatch
 * boundary, so a delta ≤ 1 at attempt ≥ 2 means the agent did nothing
 * between closes.
 */
function detectRepeatedNoOpClose(
  session: ReturnType<typeof pool.getSession>,
  _unresolved: CloseHandoff['unresolved_capabilities'],
): boolean {
  if ((session.endDriveAttempts ?? 1) < 2) return false;
  const current = pool.getSessionRoundCount?.(session.id) ?? 0;
  return current - (session.roundCountAtLastCloseAttempt ?? 0) <= 1;
}
