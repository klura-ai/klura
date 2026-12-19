import { retainedDocumentSave } from '../factory/public-package/discovered-page';
import { retainedDocumentForCapture } from '../response/retained-document';
// `submit_triage_plan` — the agent's exit from triage. Persists a defense-
// surface plan (per `surface_label`) to the per-platform / per-capability
// logbook, fires the `triage_plan` checkpoint, and transitions to LIFT.
// Callable from triage (first plan) and from lift (re-plan — drops back
// to triage with a fresh budget, then re-enters lift on the next call).
//
// Single forward path. The user's reply to the checkpoint prompt comes
// in via `ack_checkpoint({user_response})` AFTER this tool returns; the
// agent reads it and classifies approve / reject / approve-with-comment
// themselves. To "reject" a plan the agent simply calls
// `submit_triage_plan` again with a revised plan. The runtime does not
// keyword-match human replies — that's the LLM's job.
//
// Tier suggestion is informational, not gating. The agent still aims
// T0 (fetch) → T1 (page-script) → T2 (recorded-path) in lift; the
// triage verdict shapes user expectation + escalation hygiene.
//
// Validation gate: `tier_justification` must cite at least one verbatim
// artifact actually present in the session's captured traffic — an origin
// from `intercepted[].url`, a script URL, a cookie name from
// `setCookieNames`, or a URL from `domNavigations`. Empty justification
// or zero matches → reject with the candidate list.

import { z } from 'zod';
import { pool } from '../runtime-state';
import { publicDocument } from '../response/public-read-rows';
import { isSecretLeafKey } from '../gate/credential-secrets';
import { documentPattern } from '../factory/public-package/document-pattern';
import { activePublicReadOrder, type PublicReadOrder } from '../working-dir/public-read-order';
import { retainedReadDraftId } from '../working-dir/read-draft';
import { updateLogbook } from '../working-dir/logbook';
import type { TriagePlan, DefenseSurface } from '../working-dir/schema';
import { dispatch } from '../phases/state-machine';
import { currentPhase } from '../phases/registry';
import { checkpointEvent, invokeCheckpointAndGate, type CheckpointEnvelope } from '../checkpoints';
import { parseOrThrow } from '../strategies/schemas/zod-helpers';
import { bindUrlsToSurface, urlKey } from '../phases/surface-binding';
import type { Session } from '../drivers/types/session';
import { loadConfig } from '../config/handler';
import {
  composeSaveAuthoringContract,
  inferTier,
  tierRank,
  type SaveAuthoringContract,
} from '../phases/lift/save-authoring-contract';
import {
  triagePlanAudit,
  extractUrlToken,
  resolveAgainstOrigin,
} from '../audit/triage/triage-plan';
import { classifyTriageSurface } from '../audit/triage/triage-surface-classifier';
import { resetSaveRejectionFamilies } from '../audit/lift/save-rejection-bounce';
import { rejectionToErrorMessage, type Issue } from '../audit/index';
import { renderSaveStrategySchemaMarkdown, type StrategyTier } from '../strategies/schema-catalog';
import { STRATEGY_TIERS } from '../vocab';

// observed_origins entries must round-trip through `new URL()` because
// `originOf()` downstream relies on it. Bare hostnames like "x.com" get
// `https://` auto-prepended and accepted — the runtime can compute the
// canonical form harmlessly, and "prefer-runtime-enforcement" cuts both
// ways: when the runtime CAN auto-fix, it should, instead of bouncing the
// agent. Non-http(s) schemes (file:, javascript:, data:) reject — those
// aren't a missing-scheme typo.
const observedOriginSchema = z.string().transform((entry, ctx) => {
  const trimmed = entry.trim();
  if (trimmed.length === 0) {
    ctx.addIssue({ code: 'custom', message: 'observed_origins entry must not be empty.' });
    return z.NEVER;
  }
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    ctx.addIssue({
      code: 'custom',
      message: `observed_origins entry "${entry}" is not parseable as a URL even after prepending "https://".`,
    });
    return z.NEVER;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    ctx.addIssue({
      code: 'custom',
      message: `observed_origins entry "${entry}" must use http: or https: (got ${parsed.protocol}).`,
    });
    return z.NEVER;
  }
  return candidate;
});

const defenseSurfaceSchema = z
  .object({
    observed_origins: z.array(observedOriginSchema),
    observed_scripts: z.array(z.string()),
    cookies_set: z.array(z.string()),
    request_patterns: z.array(z.string()),
    mechanism_hypothesis: z.string().optional(),
  })
  .strict();

const submitTriagePlanArgsSchema = z
  .object({
    session_id: z.string(),
    capability: z.string(),
    surface_label: z.string(),
    defense_surface: defenseSurfaceSchema,
    expected_tier: z.enum(STRATEGY_TIERS),
    tier_justification: z.string(),
    summary_for_user: z.string(),
    acks: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export interface SubmitTriagePlanArgs {
  session_id: string;
  capability: string;
  surface_label: string;
  defense_surface: DefenseSurface;
  expected_tier: StrategyTier;
  tier_justification: string;
  summary_for_user: string;
  /** Per-Detector acknowledgements: keyed by detector kind, value is the
   *  agent's one-sentence reason. Required when an `ackReason: 'required'`
   *  Detector emits a warning (e.g. `enum_value_baked_into_slug`); the audit
   *  rejection echoes the kind so the agent knows what to ack on retry. */
  acks?: Record<string, string>;
}

function parseArgs(raw: unknown): SubmitTriagePlanArgs {
  return parseOrThrow(submitTriagePlanArgsSchema, raw, {
    where: 'submit_triage_plan args',
  });
}

const TRIAGE_PLAN_HISTORY_CAP = 5;

function getPlatform(args: SubmitTriagePlanArgs, sessionPlatform: string | undefined): string {
  if (sessionPlatform) return sessionPlatform;
  throw new Error(
    `submit_triage_plan: session has no \`platform\` set — pass \`platform\` to start_session or attach it before calling submit_triage_plan. capability=${args.capability}`,
  );
}

/** Server-derive `observed_at_urls` from the runtime-observed current URL
 *  plus `session.domNavigations` between triage entry and now. The current
 *  URL is load-bearing for `surface_changed`: the navigation that triggered
 *  triage is recorded before the state transition stamps `triage.enteredAt`,
 *  so the post-entry navigation slice alone cannot bind the surface the
 *  agent is classifying. The agent doesn't supply either source. */
function deriveObservedAtUrls(session: Session): string[] {
  const since = session.triage?.enteredAt ?? 0;
  const navs = session.domNavigations ?? [];
  const seen = new Set<string>();
  const ordered: string[] = [];
  const append = (url: string | undefined): void => {
    if (!url || seen.has(url)) return;
    seen.add(url);
    ordered.push(url);
  };
  append(session.lastSurfaceUrl);
  for (const nav of navs) {
    if (nav.at < since) continue;
    append(nav.url);
  }
  return ordered;
}

// This suggests a navigation for a retained DOM reader. The normal save audit
// and installed verifier still decide whether the package can use the route.
function observedDocumentInput(
  order: PublicReadOrder,
  session: Session,
): { document_url_input: string; url: string } | undefined {
  const examples = order.examples[order.capability] ?? [];
  const urls: string[] = [];
  let name: string | undefined;
  for (const example of examples) {
    if (!example || typeof example !== 'object' || Array.isArray(example)) return;
    const [entry, extra] = Object.entries(example);
    if (!entry || extra || (name && entry[0] !== name) || typeof entry[1] !== 'string') return;
    name = entry[0];
    urls.push(entry[1]);
  }
  if (
    !name ||
    !/^[a-zA-Z]\w{0,63}$/.test(name) ||
    isSecretLeafKey(name) ||
    ['constructor', 'prototype'].includes(name) ||
    urls.length < 2
  )
    return;
  for (const url of urls) {
    const doc = session.intercepted.filter((r) => r.url === url && r.isNavigation).at(-1);
    if (!publicDocument(doc) || doc?.documentCredentialHeaders !== 'absent') return;
  }
  const pattern = documentPattern(order.origin, urls);
  if (pattern) return { document_url_input: name, url: pattern };
}

function retainedReaderHint(
  retainedSave: boolean,
  draftId: string | undefined,
  hasNavigation: boolean,
): string | undefined {
  if (retainedSave)
    return 'Use suggested_save_arguments with this session_id in save_strategy. Klura already has both the reader and its ordered examples. ';
  if (!draftId) return undefined;
  const route = hasNavigation
    ? 'Use retained_read_draft.document_navigation for the js-eval prerequisite to open the caller’s document and evaluate the retained expression there. '
    : 'For a caller-supplied document URL, the page must vary with the input. A fixed home page or one fixed example cannot establish that route. ';
  return (
    'A browser reader returned data on this page and its source is retained as read_draft_id ' +
    draftId +
    '. If the result covers the requested fields, submit that reader for save verification after any required approval. ' +
    route
  );
}

export interface SubmitTriagePlanResult {
  ok: true;
  phase: 'lift';
  /** User-facing summary verbatim when the checkpoint handler requested a
   *  handover. Absent when the plan continued without user intervention. */
  relay_to_user_before_proceeding?: string;
  /** Always 'lift' on success — the only return shape. */
  next_phase: 'lift';
  message: string;
  /** Pending-checkpoint envelope when the registry resolved `handover`.
   *  The next tool call MUST include the checkpoint_token via
   *  `ack_checkpoint`; the agent then reads `user_response` and decides
   *  whether to call submit_triage_plan again (re-plan) or proceed
   *  with RE moves. */
  _checkpoint?: CheckpointEnvelope;
  /** Structured save-authoring brief composed from session state. Lists
   *  every save_strategy constraint that would fire if violated, with
   *  the specific session evidence already substituted, and the order
   *  the capabilities should be saved in. The agent reads this once at
   *  LIFT entry and authors save_strategy correctly on the first
   *  attempt — no audit-cycle thrash. The audit stays as the safety
   *  net for what the agent missed. */
  save_authoring_contract?: SaveAuthoringContract;
  retained_read_draft?: {
    id: string;
    document_navigation?: { document_url_input: string; url: string };
  };
  /** Detector warnings the audit emitted that the agent acked through.
   *  Present when the audit committed despite emitting one or more
   *  `ackReason: 'required'` issues — the runtime echoes the resolved
   *  warnings so the agent (and any post-hoc reviewer) can see what was
   *  acked and why. Empty / undefined when no warnings fired. */
  triage_warnings?: Issue[];
  /** Save-strategy schema scoped to the agent's declared `expected_tier`,
   *  rendered from the canonical Zod validators. Lets the agent enter LIFT
   *  with the exact required + optional fields for the tier they're about
   *  to author — every field the validator enforces is enumerated, so
   *  drift between docs and runtime is structurally impossible. */
  save_strategy_schema?: string;
}

export async function submitTriagePlan(rawArgs: unknown): Promise<SubmitTriagePlanResult> {
  const args = parseArgs(rawArgs);
  const session = pool.getSession(args.session_id);
  const phase = currentPhase(session);

  if (phase !== 'triage' && phase !== 'lift') {
    throw new Error(
      `submit_triage_plan is only valid in triage or lift phases (currently '${phase}'). ` +
        `From drive: call \`end_drive\` first to enter triage.`,
    );
  }

  const platform = getPlatform(args, session.platform);

  const observedAtUrls = deriveObservedAtUrls(session);

  // Run the triage-plan audit before any state changes. Detectors cover
  // (a) request_pattern URL ground-truthing, (b) capability declaration,
  // (c) tier_justification citation, and (d) slug-baked query values
  // (Level-2 ackable; mirrors save-time `enum_value_baked_into_slug`).
  // The structured rejection envelope is identical in shape to
  // save_strategy's so the agent reads one error format across both gates.
  // See `runtime/src/audit/triage/triage-plan.ts`.
  const triageAuditResult = triagePlanAudit.process(
    {
      surface_label: args.surface_label,
      defense_surface: args.defense_surface,
      tier_justification: args.tier_justification,
      expected_tier: args.expected_tier,
    },
    { session, capability: args.capability },
    { acks: args.acks },
  );
  if (triageAuditResult.status === 'rejected') {
    throw new Error(
      rejectionToErrorMessage('submit_triage_plan', triageAuditResult.rejection, {
        toolName: 'submit_triage_plan',
      }),
    );
  }
  const triageWarnings = [...triageAuditResult.warnings];

  // Tier-above-inferred-floor advisory. The cookie-based `inferTier` floor is
  // the cheapest mechanism the captures suggest will work; nothing gates a plan
  // that declares a HEAVIER tier than that floor, so an over-classified
  // expected_tier (page-script when fetch would do) silently became the saved
  // tier — the drift the cross-session-resume / drift-function-move fixtures
  // stage. Surface the discrepancy as a non-blocking warning so the agent
  // attempts the lighter tier first. Advisory, not a gate: the floor is a weak
  // cookie-only signal; a signed token in a JS bundle legitimately needs
  // page-script even with no cookie present.
  const inferredTier = inferTier(session.intercepted);
  const tierAboveFloor = tierRank(args.expected_tier) > tierRank(inferredTier);
  const order = activePublicReadOrder();
  const draftId =
    args.expected_tier === 'page-script' &&
    order &&
    order.key === session.publicReadOrderKey &&
    order.platform === platform &&
    order.capability === args.capability
      ? retainedReadDraftId(session, args.capability)
      : undefined;
  const navigation = draftId && order ? observedDocumentInput(order, session) : undefined;
  const retainedSave =
    draftId && order && navigation
      ? retainedDocumentSave(
          order,
          session.intercepted.map((doc) => ({
            ...doc,
            observed_retained_document: retainedDocumentForCapture(session, doc),
          })),
        )
      : undefined;
  const retainedDraft = draftId
    ? { id: draftId, ...(navigation ? { document_navigation: navigation } : {}) }
    : undefined;
  const retainedHint = retainedReaderHint(
    retainedSave !== undefined,
    draftId,
    navigation !== undefined,
  );
  if (tierAboveFloor && !retainedHint) {
    triageWarnings.push({
      kind: 'tier_above_inferred_floor',
      message:
        `Your triage declared expected_tier="${args.expected_tier}", but the captures infer a "${inferredTier}" ` +
        `floor (the lightest mechanism that should work — no auth cookie was seen on the relevant captures). ` +
        `Nothing blocks saving the heavier tier, so an over-classified tier silently becomes the saved strategy ` +
        `and a later session re-derives it instead of upgrading.`,
      hint:
        `Attempt the "${inferredTier}" tier FIRST in LIFT. If it genuinely doesn't work (e.g. a signed token ` +
        `lives in a JS bundle, or the request 401/403s without page context), the heavier tier is justified — ` +
        `proceed with "${args.expected_tier}". This is advisory, not a gate.`,
      context: { expected_tier: args.expected_tier, inferred_tier: inferredTier },
    });
  }

  // Persist plan to logbook. Prior plan for the same surface moves into
  // per-surface history.
  const plan: TriagePlan = {
    recorded_at: new Date().toISOString(),
    session_id: session.id,
    surface_label: args.surface_label,
    observed_at_urls: observedAtUrls,
    defense_surface: args.defense_surface,
    expected_tier: args.expected_tier,
    tier_justification: args.tier_justification,
    summary_for_user: args.summary_for_user,
  };

  updateLogbook(platform, (logbook) => {
    let entry = logbook.per_capability[args.capability];
    if (!entry) {
      entry = {
        sessions_contributed: 0,
        last_session_at: new Date().toISOString(),
        last_session_id: session.id,
        lift_attempts: [],
        strategy_events: [],
        current_tier: 'none',
      };
      logbook.per_capability[args.capability] = entry;
    }
    if (!entry.triage_plans_by_surface) entry.triage_plans_by_surface = {};
    if (!entry.triage_plan_history_by_surface) entry.triage_plan_history_by_surface = {};
    const prior = entry.triage_plans_by_surface[args.surface_label];
    if (prior) {
      const history = entry.triage_plan_history_by_surface[args.surface_label] ?? [];
      history.push(prior);
      while (history.length > TRIAGE_PLAN_HISTORY_CAP) history.shift();
      entry.triage_plan_history_by_surface[args.surface_label] = history;
    }
    entry.triage_plans_by_surface[args.surface_label] = plan;
    return logbook;
  });

  // An accepted plan is a fresh generation of intent for this capability —
  // restart the save-rejection structural-dead-end budgets so post-pivot
  // saves aren't charged for pre-pivot rejections. See
  // `runtime/src/audit/lift/save-rejection-bounce.ts`.
  resetSaveRejectionFamilies(session, args.capability);

  // Bind URLs to the surface label so future navigations don't re-fire
  // `surface_changed`. The triage audit above has already validated that
  // every `request_patterns` entry has an extractable URL token and that
  // each token sits on an observed_origin or matches a captured URL — so
  // this loop is a simple extract+resolve pass with no validation
  // duplication.
  const patternUrls = args.defense_surface.request_patterns
    .map((pattern) => {
      const token = extractUrlToken(pattern);
      if (token === null) return null;
      return resolveAgainstOrigin(token, args.defense_surface.observed_origins);
    })
    .filter((u): u is string => typeof u === 'string' && u.length > 0);

  // Auto-augment: any XHR / form-action POST captured during this session
  // whose origin+pathname is a child of one of the named URLs above belongs
  // to the same surface. Without this, form-action POSTs (which never get
  // navigated to directly — the browser POSTs and immediately follows the
  // 302) and async fetches that the agent never explicitly listed land on
  // `surface_triage_missing` at save time even though they're structurally
  // part of the surface this plan describes. The path-prefix check keeps
  // multi-surface flows honest: a plan for `/search` claims `/search/*` but
  // not `/checkout`. A plan whose only named URL is the origin root (`/`)
  // claims every path on that origin — the legacy-form-post pattern where
  // the form lives on the homepage and POSTs to a sibling path.
  const namedKeys = [...observedAtUrls, ...patternUrls]
    .map((u) => urlKey(u))
    .filter((k): k is string => k !== null);
  const isChildOfNamed = (rawUrl: string): boolean => {
    const childKey = urlKey(rawUrl);
    if (childKey === null) return false;
    for (const namedKey of namedKeys) {
      if (childKey === namedKey) return true;
      // Root path (urlKey preserves the single slash for pathname "/") —
      // every path on that origin is a child.
      if (namedKey.endsWith('/') && childKey.startsWith(namedKey)) return true;
      // Non-root subpath match: `/search` claims `/search/api` but not
      // `/searchresults`.
      if (childKey.startsWith(`${namedKey}/`)) return true;
    }
    return false;
  };
  const capturedChildUrls: string[] = [];
  const seenChildKeys = new Set<string>();
  for (const req of session.intercepted) {
    if (!req.url) continue;
    if (!isChildOfNamed(req.url)) continue;
    const k = urlKey(req.url);
    if (k === null || seenChildKeys.has(k)) continue;
    seenChildKeys.add(k);
    capturedChildUrls.push(req.url);
  }
  bindUrlsToSurface(session, args.surface_label, [
    ...observedAtUrls,
    ...patternUrls,
    ...capturedChildUrls,
  ]);

  const cameFromLift = phase === 'lift';

  // Step A — drop back to triage. From triage, this is a self-loop that
  // resets the counter; from lift, it transitions back to triage.
  dispatch(session, { kind: 'plan_submitted' });

  // Trivial-surface fast-path: when the captured network activity for
  // this surface matches "open GET / JSON or text / no Set-Cookie /
  // no auth-shaped request headers / no request bodies," the user-relay
  // checkpoint is friction without value (interactive users almost
  // always approve, autonomous runs auto-continue anyway). Classifier
  // is read-only and additive: skips the checkpoint, leaves the audit
  // pipeline untouched. Non-trivial surfaces (any signed / mutating /
  // session-bearing signal) still fire the checkpoint as before.
  const surfaceVerdict = classifyTriageSurface(args.defense_surface, session.intercepted);
  let envelope: CheckpointEnvelope | undefined;
  let fastPathHint: string | undefined;
  const mapPreauthorized = session.graph === 'map';
  if (surfaceVerdict.trivial || mapPreauthorized) {
    fastPathHint = mapPreauthorized
      ? `Map graph is user-pre-authorized platform onboarding — committing the plan and entering ` +
        `LIFT directly without a per-capability user handover. Mutating actions remain protected by ` +
        `the map graph's action-consent gates.`
      : `Trivial surface detected (${surfaceVerdict.reason}) — auto-approving the plan and ` +
        `entering LIFT directly without user-relay. Save_strategy still passes through its full ` +
        `audit pipeline; if you want explicit user gating on a future re-plan, change the surface ` +
        `(e.g. add a mutating request_pattern) and the checkpoint reactivates.`;
  } else {
    // Step B — fire the triage_plan checkpoint. The default handler
    // surfaces the user-facing summary as a handover prompt; the
    // autonomous benchmark stub resolves `continue`. In both cases the
    // tool transitions to LIFT — the agent reads the user's reply via
    // `ack_checkpoint({user_response})` after this returns and decides
    // whether to re-submit (rejected) or proceed (approved). The runtime
    // does not classify the reply itself.
    const result = await invokeCheckpointAndGate(
      checkpointEvent.triage_plan({
        session_id: session.id,
        capability: args.capability,
        context: {
          capability: args.capability,
          surface_label: args.surface_label,
          summary_for_user: args.summary_for_user,
          expected_tier: args.expected_tier,
          tier_justification: args.tier_justification,
          defense_surface: args.defense_surface,
          is_replan: cameFromLift,
        },
      }),
    );
    envelope = result.envelope;
  }

  dispatch(session, { kind: 'plan_handoff' });

  // Positive-frame the actual lift budget at entry. Triage is bounded (10
  // rounds default) on purpose — short deliberation, then act. LIFT is
  // typically unconstrained but the user can configure `lift.max_rounds`
  // > 0; report whatever's actually configured rather than asserting
  // "unlimited" categorically. The reason for surfacing the budget here
  // (and not only via a rejection later) is to invert the agent's
  // implicit "this system rations rounds" prior — without a positive
  // budget framing the agent under-invests. Grounded in:
  //   - "ContextBudget" (arxiv 2604.01664) — agents perform shallow
  //     searches and saturate under perceived constraints.
  //   - "Curriculum-Aware Budget Scheduling for LLMs" (arxiv 2604.19780)
  //     — explicit per-phase budget declaration outperforms inferred
  //     budgets for both overthinking and underthinking.
  const liftBudget = session.lift?.budget ?? loadConfig().lift.max_rounds;
  const liftBudgetLine =
    liftBudget === 0
      ? `**LIFT has no round limit** — work as long as the capability needs.`
      : `**LIFT round budget: ${liftBudget}** (per your \`lift.max_rounds\` config). Plan accordingly.`;
  // Tell the agent it is the classifier of the user's ack reply. The
  // user replies in any language; the agent calls `ack_checkpoint` with
  // the reply as `user_response` and then reads it to decide approve /
  // reject / approve-with-adjustments. The runtime never keyword-matches
  // the reply — that's the LLM's job.
  const ackInstructionLine = envelope
    ? `**You are the classifier of the user's reply.** After relaying \`relay_to_user_before_proceeding\` to the user, the next tool call is \`ack_checkpoint({checkpoint_token, user_response: <user's verbatim reply>})\`. Then read the reply yourself — any language, any wording — and decide: (a) clean approve → proceed with RE moves; (b) reject (user wants a different tier / method / approach) → call \`submit_triage_plan\` again with their guidance baked into the revised plan; (c) approve-with-adjustments → incorporate the user's suggestions before the first RE call. The runtime does not keyword-match the reply — you do. `
    : '';
  return {
    ok: true,
    phase: 'lift',
    next_phase: 'lift',
    ...(retainedSave
      ? { suggested_save_arguments: { ...retainedSave, session_id: session.id } }
      : {}),
    ...(retainedDraft ? { retained_read_draft: retainedDraft } : {}),
    message:
      `Triage plan committed and approved — entering LIFT for surface \`${args.surface_label}\`. ` +
      ackInstructionLine +
      `${liftBudgetLine} ` +
      (retainedHint ??
        (tierAboveFloor
          ? `Your triage said expected_tier=${args.expected_tier}; the captures infer a lighter ${inferredTier} floor — try ${inferredTier} FIRST, fall back to ${args.expected_tier} only if it doesn't work. `
          : `Tier suggestion (${args.expected_tier}) is informational; aim T0 (fetch) → T1 (page-script) → T2 (recorded-path) in order anyway. `)) +
      `RE-active tools (try_generator, set_breakpoint, evaluate_on_frame, install_page_init_script) ` +
      `are now unlocked. ` +
      `If reality contradicts the verdict (e.g. T0 (fetch) attempts silently 403 on a "looks clean" surface), ` +
      `call submit_triage_plan again with updated defense_surface — re-plans drop you back to triage with a fresh budget.` +
      (envelope
        ? ` Relay this summary to the user before proceeding: "${args.summary_for_user}"`
        : ''),
    ...(envelope
      ? {
          _checkpoint: envelope,
          relay_to_user_before_proceeding: args.summary_for_user,
        }
      : {}),
    ...(fastPathHint ? { _hint: fastPathHint } : {}),
    ...(triageWarnings.length > 0 ? { triage_warnings: triageWarnings } : {}),
    ...((): { save_authoring_contract?: SaveAuthoringContract } => {
      // Compose + cache the save-authoring contract on the session. The
      // agent reads this once at LIFT entry and authors save_strategy
      // correctly upfront — every constraint projects a save-strategy
      // audit concern but is surfaced before commitment instead of after
      // the first rejection. Cached on session.saveAuthoringContract; the
      // end_drive triage handoff echoes the same cached contract, so the
      // agent re-reads it from either response without recomposing.
      try {
        const declaredArgs = ((): Record<string, unknown> => {
          const dc = (session.declaredCapabilities ?? []).find(
            (c) => c.capability === args.capability,
          );
          return dc && typeof dc.args === 'object' ? dc.args : {};
        })();
        const contract = composeSaveAuthoringContract(
          session,
          args.capability,
          declaredArgs,
          platform,
        );
        (
          session as unknown as { saveAuthoringContract?: SaveAuthoringContract }
        ).saveAuthoringContract = contract;
        return { save_authoring_contract: contract };
      } catch {
        return {};
      }
    })(),
    save_strategy_schema: renderSaveStrategySchemaMarkdown({
      tier: args.expected_tier,
    }),
  };
}

// ---------------------------------------------------------------------------
// Tool registry metadata
// ---------------------------------------------------------------------------

import { TOOL_NAMES } from '../vocab';
import type { ToolDef } from '../tools/types';

export const TOOL_DEF: ToolDef = {
  name: TOOL_NAMES.submitTriagePlan,
  phasePolicy: {
    category: 'triage_and_lift_write',
    allowedWhenExhaustedIn: ['triage', 'lift'],
  },
  description:
    'Commit a defense-surface triage plan (per `surface_label`) and request user ack to enter LIFT. Inspect third-party origins / scripts / cookies / request patterns on the page; optionally include a mechanism hypothesis when evidence supports one. Inputs: surface_label, defense_surface, expected_tier, tier_justification (must cite an observed origin / script / cookie / URL verbatim — runtime rejects empty or uncited justifications), summary_for_user. Tier suggestion is informational; the agent still aims T0 → T1 → T2 in lift. Multi-surface flows submit one plan per surface; the runtime fires a `surface_changed` checkpoint when navigation crosses to an un-triaged surface.',
  inputSchema: {
    type: 'object',
    properties: {
      session_id: { type: 'string' },
      capability: { type: 'string' },
      surface_label: {
        type: 'string',
        description:
          'Semantic name for this surface (e.g. "checkout", "search", "settings/billing"). One plan per surface; later saves whose target URL binds to this label gate on this plan.',
      },
      defense_surface: {
        type: 'object',
        properties: {
          observed_origins: { type: 'array', items: { type: 'string' } },
          observed_scripts: { type: 'array', items: { type: 'string' } },
          cookies_set: { type: 'array', items: { type: 'string' } },
          request_patterns: { type: 'array', items: { type: 'string' } },
          mechanism_hypothesis: { type: 'string' },
        },
        required: ['observed_origins', 'observed_scripts', 'cookies_set', 'request_patterns'],
      },
      expected_tier: { type: 'string', enum: [...STRATEGY_TIERS] },
      tier_justification: {
        type: 'string',
        description:
          'Free-text justification — must cite at least one verbatim observed origin / script / cookie / URL.',
      },
      summary_for_user: {
        type: 'string',
        description:
          '1-3 sentence non-technical summary the user reads via the triage_plan checkpoint.',
      },
      acks: {
        type: 'object',
        additionalProperties: { type: 'string' },
        description:
          'Acknowledgements for ackable warnings from a rejected plan, keyed by warning kind, value a one-sentence reason (e.g. {"enum_value_baked_into_slug": "listings is the entity this capability searches"}).',
      },
    },
    required: [
      'session_id',
      'capability',
      'surface_label',
      'defense_surface',
      'expected_tier',
      'tier_justification',
      'summary_for_user',
    ],
  },
  handler: (args: any) => submitTriagePlan(args),
};
