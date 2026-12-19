import { previewProblem, retainedDocumentForCapture } from '../response/retained-document';
import { jsonRowsSchema, publishedRowsForCapture } from '../response/published-json-rows';
import { listingForCapture, observedRowsSchema } from '../response/public-read-rows';
import { discoverObservedPage } from '../factory/public-package/discovered-page';
import {
  DERIVED_READERS,
  type DerivedReader,
  evidenceRejection,
  orderedReadEvidence,
} from '../factory/public-package/ordered-read-evidence';
import type { ReadDraftInput } from '../factory/public-package/saved-read-review';
import { fieldsForCapture } from '../response/public-read-fields';
import { observedBrowserExamples } from '../factory/public-package/observed-browser-examples';
import {
  activePublicReadOrder,
  publicReadCaptures,
  type PublicReadOrder,
} from '../working-dir/public-read-order';
import { parseExportReview } from '../factory/public-package/export-review';
import {
  discoverPublicRead,
  namedPublicReadExamples,
} from '../factory/public-package/discovered-read';
import type { InterceptedRequest } from '../drivers/types/network';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { lookupToken } from '../gate/store';
import { pool } from '../runtime-state';
import {
  asNonEmptyBoundedString,
  asPlatformSlug,
  asIdentifierSlug,
  ValidationError,
} from '../validators';
import { checkpointEvent, invokeCheckpointAndGate, type CheckpointEnvelope } from '../checkpoints';
import { probeStrategySelectors } from '../strategies/probe';
import { paramExampleValues } from '../strategies/probe-helpers';
import { collectPlaceholderUses } from '../strategies/placeholder-semantics';
import { isMutatingStrategy } from '../gate/save-warnings-mutating-verification';
import { isSecretLeafKey } from '../gate/credential-secrets';
import {
  verifySavedStrategy,
  verifyStrategyCandidate,
  type VerifySavedStrategyResult,
} from '../strategies/verify-saved-strategy';
import { verifyWsUrlObserved, verifyRecordedPathOverBinaryWs } from '../strategies/verify-observed';
import * as skills from '../strategies/skills';
import type { Strategy, AuditAnswers } from '../strategies/skills';
import { commitValidatedStrategy, commitValidatedStrategyWithProof } from '../strategies/skills';
import { ensureAccumulator } from '../strategies/discovery-artifact';
import {
  saveStrategyAudit,
  extractAcksFromNotes,
  persistWarningsOnRuntimeMeta,
} from '../audit/lift/save-strategy';
import {
  evaluateSavePolicy,
  applySaveRejectionBounce,
  type SaveEvidence,
} from '../audit/lift/save-policy';
import type { Session } from '../drivers/types/session';
import { REF_LINKS, SAVE_ORIGINS, TOOL_NAMES, refUrl } from '../vocab';
import { rejectionToErrorMessage } from '../audit';
import type { AuditRejection } from '../audit';
import { getRegisteredSaveConfirmationDecider } from '../audit/lift/save-confirmation-decider';
import { composeUserPrompt } from '../audit/lift/save-confirmation-prompt';
import {
  getRegisteredSaveWarningAcker,
  type SaveWarningAck,
} from '../audit/lift/save-warning-acker';
import {
  recordParamObservation,
  getAllParamObservations,
  harvestUrlVarianceObservations,
  harvestUiClickObservationsForEntry,
  derivePathSegmentObservations,
  type ParamObservation,
} from '../response/session-observations';
import { enumerateStringParams, readCurrentUrl } from './_internals';
import { collectScannedFields } from '../strategies/validate/helpers';
import { assessReadCandidateEligibility } from '../strategies/read-candidate-eligibility';
import { readDrafts } from '../working-dir/read-draft';
import {
  reviewedReadDraftInput,
  stageAndVerifyReviewedRead,
} from '../factory/public-package/save-draft-verification';
import type { LiteralClassification, ObservedSiblingItem } from '../gate/save-audit';
import { collectUnsavedHotXhrEndpoints } from '../audit/drive/xhr-noise';
import { detectAuthGatedWithoutAuthPrereq } from '../gate/save-warnings';
import { composeBudgetWarning } from '../session-obligations/budget-warning';
import {
  createPostSaveVerificationProof,
  type PostSaveVerificationProofV1,
} from '../strategies/post-save-verification-proof';

/** Per-phase wall-clock timings for one save_strategy call. Returned on
 *  success; attached to the thrown error on rejection (see
 *  `SaveStrategyRejection`). Lets the runner / harness see where time goes
 *  per attempt — most notably, that `probe_ms` is 0 on the rejected-attempt
 *  fast path. Mirrors the `result.elapsedMs` pattern in
 *  `runtime/src/execution/index.ts`. */
export interface SaveStrategyTimings {
  total_ms: number;
  validators_ms: number;
  audit_precheck_ms: number;
  probe_ms: number;
  audit_postcheck_ms: number;
  probe_skipped: boolean;
  audit_postcheck_skipped: boolean;
}

/** Path templates the strategy itself targets, as `/`-split segment lists. A
 *  `{{placeholder}}` segment matches any concrete segment. */
function ownPathTemplates(data: Strategy): string[][] {
  const out: string[][] = [];
  const push = (raw: string): void => {
    const withoutMethod = raw.includes(' ') ? raw.split(' ').slice(1).join(' ') : raw;
    const withoutOrigin = withoutMethod.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, '');
    const path = withoutOrigin.split('?')[0] ?? '';
    if (path.length === 0) return;
    out.push(path.split('/'));
  };
  const s = data as Record<string, unknown>;
  if (typeof s.endpoint === 'string') push(s.endpoint);
  const prereqs = Array.isArray(s.prerequisites) ? s.prerequisites : [];
  for (const raw of prereqs) {
    if (!raw || typeof raw !== 'object') continue;
    const url = (raw as { url?: unknown }).url;
    if (typeof url === 'string') push(url);
  }
  return out;
}

function pathMatchesTemplate(urlPath: string, template: readonly string[]): boolean {
  const segments = urlPath.split('/');
  if (segments.length !== template.length) return false;
  return template.every((t, i) => t.includes('{{') || t === segments[i]);
}

/** Captured 2xx endpoints this session hit that NO saved strategy covers and
 *  that the strategy being saved does not itself target. Feeds the
 *  `observed_siblings` classifier: the agent commits to `recorded` or
 *  `not_worth_recording:<reason>` per endpoint, so a session that surfaced
 *  several distinct operations can't quietly lift one and drop the rest.
 *
 *  Subtracting the strategy's own path templates is what makes the checklist
 *  answerable: on a first save the capability isn't on disk yet, so without
 *  this the agent would be asked to classify the very endpoint the call is
 *  saving. A path segment templated with `{{...}}` matches any concrete
 *  segment; anything else is an exact segment match.
 *
 *  Exported so the wiring between the capture inventory and the classifier's
 *  checklist is directly assertable — it is the whole content of the
 *  `observed_siblings` dimension, and a silently-empty list makes the
 *  classifier inert without failing anything. */
/** Longest URL echoed into an audit checklist line.
 *
 *  A rejection is only useful if the agent can read it. Embedding whole sample
 *  URLs is unbounded in both directions — one YouTube save produced a 2,067,711
 *  character rejection from base64 prefetch URLs, which exceeded the tool-output
 *  budget, reached the agent truncated, and burned every remaining turn on
 *  retries against an error it could not see. A URL identifies an endpoint long
 *  before its 200th character.
 *
 *  Length is the only unbounded dimension here: collectUnsavedHotXhrEndpoints
 *  already caps the endpoint count. */
const MAX_CHECKLIST_URL_CHARS = 200;

// A reviewed call example counts only as an object carrying this input and a result.
function isObservedExampleFor(example: unknown, input: unknown): boolean {
  if (!example || typeof example !== 'object') return false;
  const { input: exampleInput, data } = example as { input?: unknown; data?: unknown };
  return isDeepStrictEqual(exampleInput, input) && data !== undefined;
}

function truncateForChecklist(value: string): string {
  if (typeof value !== 'string' || value.length <= MAX_CHECKLIST_URL_CHARS) return value;
  const fingerprint = createHash('sha256').update(value).digest('hex').slice(0, 12);
  return `${value.slice(0, MAX_CHECKLIST_URL_CHARS)}…[${value.length} chars; sha256:${fingerprint}]`;
}

function fullPathForChecklist(sampleUrl: string, fallback: string): string {
  try {
    return new URL(sampleUrl).pathname;
  } catch {
    return fallback;
  }
}

export function collectObservedSiblingsForAudit(
  session: Session | null,
  platform: string,
  data: Strategy,
): ObservedSiblingItem[] {
  if (!session || !platform) return [];
  const hot = collectUnsavedHotXhrEndpoints(
    session.intercepted,
    session.savedCapabilities,
    platform,
  );
  if (hot.length === 0) return [];
  const own = ownPathTemplates(data);
  const out: ObservedSiblingItem[] = [];
  for (const endpoint of hot) {
    if (own.some((t) => pathMatchesTemplate(endpoint.urlPath, t))) continue;
    const fullPath = fullPathForChecklist(endpoint.sampleUrl, endpoint.urlPath);
    out.push({
      method: endpoint.method,
      url: truncateForChecklist(endpoint.sampleUrl),
      key: `${endpoint.method} ${truncateForChecklist(fullPath)}`,
    });
  }
  return out;
}

/** Error subclass that carries `SaveStrategyTimings` on rejected save
 *  attempts. Catchers that match by `err.message.startsWith('invalid_strategy:')`
 *  continue to work; the runner unwraps `err.timings` to capture cost data. */
export class SaveStrategyRejection extends Error {
  timings: SaveStrategyTimings;
  constructor(
    message: string,
    timings: SaveStrategyTimings,
    readonly auditToken?: string,
  ) {
    super(message);
    this.name = 'SaveStrategyRejection';
    this.timings = timings;
  }
}

/** When every warning on a save_strategy audit rejection is
 *  `endpoint_collides_with_saved_capability`, the agent isn't failing to save —
 *  the runtime is refusing to overwrite an already-working strategy. Counting
 *  the attempt would force the end_drive `save_attempted_none_landed` Detector
 *  to refuse close on a session that did no new work. Rolls back the
 *  increment so the counter reflects "save attempts that could have landed". */
function decrementOnDuplicateOnlyRejection(
  sessionId: string,
  warnings: ReadonlyArray<{ kind: string }>,
): void {
  if (warnings.length === 0) return;
  const everyWarningDuplicate = warnings.every(
    (w) => w.kind === 'endpoint_collides_with_saved_capability',
  );
  if (!everyWarningDuplicate) return;
  try {
    const session = pool.getSession(sessionId);
    const current = session.saveAttemptCount ?? 0;
    if (current > 0) session.saveAttemptCount = current - 1;
  } catch {
    // Session may already be torn down; counter is best-effort.
  }
}

function newTimings(): SaveStrategyTimings {
  return {
    total_ms: 0,
    validators_ms: 0,
    audit_precheck_ms: 0,
    probe_ms: 0,
    audit_postcheck_ms: 0,
    probe_skipped: true,
    audit_postcheck_skipped: true,
  };
}

/** True when the strategy carries any prereq the save-time probe would walk —
 *  page-extract, fetch-extract, js-eval, recorded-path steps, or wsOpen.steps.
 *  Mirrors the early-exit guard inside `probeStrategySelectors` (probe/index.ts:70-79)
 *  but lifts it to the tool layer so we can skip the session-create overhead
 *  too when there's nothing to probe. */
function hasProbeablePrereqs(data: Strategy): boolean {
  const obj = data as Record<string, unknown>;
  const prereqs = obj.prerequisites;
  if (Array.isArray(prereqs)) {
    for (const p of prereqs) {
      if (!p || typeof p !== 'object') continue;
      const kind = (p as { kind?: unknown }).kind;
      if (kind === 'page-extract' || kind === 'fetch-extract' || kind === 'js-eval') return true;
    }
  }
  if (Array.isArray(obj.steps) && obj.steps.length > 0) return true;
  const wsOpen = obj.wsOpen as { steps?: unknown } | undefined;
  if (wsOpen && Array.isArray(wsOpen.steps) && wsOpen.steps.length > 0) return true;
  const response = obj.response as { format?: unknown; from?: unknown } | undefined;
  if (response?.format === 'html') return true;
  // An explicit `format: "json"` on a GET is a claim about the response body,
  // and the probe verifies it. Without the declaration there is no claim to
  // check, so an undeclared fetch stays unprobed.
  if (
    response?.format === 'json' &&
    typeof response.from !== 'string' &&
    (typeof obj.method !== 'string' || obj.method.toUpperCase() === 'GET') &&
    typeof obj.baseUrl === 'string' &&
    typeof obj.endpoint === 'string'
  ) {
    return true;
  }
  return false;
}

// Pull the `save_probe_target_crashed` entry off `notes.save_warnings_acked`
// when present. Returns null if the agent didn't ack. Same on-disk shape as
// every other `save_warnings_acked` entry: `{kind, reason}`.
function extractCrashAck(data: Strategy): { reason: string } | null {
  const notes = (data as { notes?: Record<string, unknown> }).notes;
  if (!notes || typeof notes !== 'object') return null;
  const acks = notes.save_warnings_acked;
  if (!Array.isArray(acks)) return null;
  for (const entry of acks) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    if (e.kind === 'save_probe_target_crashed' && typeof e.reason === 'string') {
      return { reason: e.reason };
    }
  }
  return null;
}

/**
 * Save a strategy directly from a captured HTTP request by index. The one-call
 * path from "here are the candidates" to a persisted strategy — agent picks the
 * `intercepted_i` that matches what they reported to the user, runtime builds
 * the strategy shape from the captured request (baseUrl / endpoint / method /
 * headers, plus tier-decision from the Cookie header), saves.
 *
 * Saves without response.extract rules (agent supplies them on a re-save with
 * the refined strategy). Default tier is `page-script` when the captured
 * request had cookies, `fetch` otherwise.
 *
 * The decline-gate from close_session's refusal flow: this tool doesn't count
 * as "inspection", it counts as "save". Agents pick a candidate only AFTER
 * inspecting via get_network_log / body_preview in the refusal; this tool is
 * the save shortcut that removes the friction of authoring the strategy schema
 * from scratch.
 */
// eslint-disable-next-line sonarjs/cognitive-complexity
export async function saveStrategyFromCapture(args: {
  session_id: string;
  platform: string;
  capability: string;
  intercepted_i: number;
  extract?: Record<string, string>;
}): Promise<{
  ok: true;
  path: string;
  tier: 'fetch' | 'page-script';
  cleanups: string[];
}> {
  // Reject missing required args at the boundary instead of letting
  // pool.getSession crash with "Session not found: undefined" — Nemotron
  // (and probably other open models) sometimes drops session_id from the
  // call. Validator surfaces a fixable error; the runtime crash didn't.
  try {
    asNonEmptyBoundedString(args.session_id, 'session_id', 200);
    asPlatformSlug(args.platform, 'platform');
    asIdentifierSlug(args.capability, 'capability');
    if (
      typeof args.intercepted_i !== 'number' ||
      !Number.isInteger(args.intercepted_i) ||
      args.intercepted_i < 0
    ) {
      throw new ValidationError(
        'intercepted_i',
        'must be a non-negative integer (the candidate_xhrs[*].i value from close_session)',
      );
    }
  } catch (e) {
    if (e instanceof ValidationError) {
      throw new Error(`invalid_save_strategy_from_capture: ${e.message}`, { cause: e });
    }
    throw e;
  }
  const session = pool.getSession(args.session_id);
  const req = session.intercepted[args.intercepted_i];
  if (!req) {
    throw new Error(
      `saveStrategyFromCapture: no captured request at intercepted_i=${args.intercepted_i}. Session has ${session.intercepted.length} captured request(s).`,
    );
  }
  let baseUrl: string;
  let endpoint: string;
  try {
    const u = new URL(req.url);
    baseUrl = `${u.protocol}//${u.host}`;
    endpoint = `${u.pathname}${u.search}`;
  } catch {
    throw new Error(`saveStrategyFromCapture: captured URL is not parseable: ${req.url}`);
  }

  // The captured URL is saved verbatim. If it has session-scoped query params
  // (signing tokens, device ids, timestamps), the validator will reject the
  // save — at which point the agent uses the RE toolkit to understand what
  // needs templating. The runtime does NOT guess which params are
  // session-scoped via hardcoded names or value-shape regex; that decision
  // belongs to the agent who can diff multiple captured fires of the same path
  // to see what varies. See SKILL.md's LIFT handoff for the
  // workflow.
  const cleanups: string[] = [];

  const headers = req.headers;
  let hasCookie = false;
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === 'cookie' && headers[k] && headers[k].length > 0) {
      hasCookie = true;
      break;
    }
  }
  const tier: 'fetch' | 'page-script' = hasCookie ? 'page-script' : 'fetch';

  // Detect JSON response shape — agent-supplied `extract` rules only apply to
  // HTML (per the strategy validator). Drop them silently for JSON responses
  // with an explicit cleanup message; the JSON body is returned verbatim and
  // callers project fields themselves.
  const ct = (() => {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === 'content-type') return v;
    }
    const rb = req.responseBody;
    if (typeof rb === 'string' && rb.trim().startsWith('{')) return 'application/json';
    if (rb && typeof rb === 'object') return 'application/json';
    return '';
  })();
  const isJson = /\bapplication\/json\b/i.test(ct);
  let extractForSave = args.extract;
  if (isJson && args.extract && Object.keys(args.extract).length > 0) {
    extractForSave = undefined;
    cleanups.push(
      `dropped response.extract (JSON endpoint — extract rules are HTML-only; warm execute returns parsed JSON verbatim, caller projects fields).`,
    );
  }

  // Stamp where the capability was discovered so a later session can re-open it
  // directly instead of re-discovering from root. Prefer the captured request's
  // own Referer (the page the mechanism lived on) over the current page URL,
  // which at save time is often a post-submit redirect / landing page. Best-
  // effort — if neither resolves, the field stays unstamped and revisit flows
  // fall back to root + re-discovery.
  const discoveredFromUrl =
    refererFromHeaders(req.headers) ?? (await readCurrentUrl(args.session_id));
  const notesBlock: Record<string, unknown> = {};
  const runtimeMetaBlock: Record<string, unknown> = {};
  if (discoveredFromUrl) runtimeMetaBlock.discovered_from_url = discoveredFromUrl;
  // If a sibling recorded-path already exists for this capability, stamp
  // its last-step id as the partial-replay anchor. When no sibling exists
  // yet (the common case — save_strategy_from_capture often runs before
  // the recorded-path synth on close), the field stays absent and the
  // revisit-fallback ladder skips to full-replay.
  const anchorId = lookupLastRecordedPathStepId(args.platform, args.capability);
  if (anchorId) runtimeMetaBlock.discovered_at_step_id = anchorId;

  // Pre-record param observations from the full session.intercepted history
  // so the auto-lift below can read them. Routes through
  // `harvestUiClickObservationsForEntry` — same pure helper getNetworkLog
  // calls — so the typed-value filter (caller-input suppression) fires here
  // too. recordParamObservation dedupes on (value, label, source.kind), so
  // running this at save time is idempotent with anything getNetworkLog
  // already recorded during drive.
  for (let i = 0; i < session.intercepted.length; i += 1) {
    const entry = session.intercepted[i];
    if (!entry) continue;
    try {
      const derived = harvestUiClickObservationsForEntry(
        entry,
        session.performActionHistory ?? [],
        i,
      );
      for (const obs of derived) recordParamObservation(args.session_id, obs);
    } catch {
      // best-effort; observation must not break saves
    }
  }

  // Auto-lift: walk the captured request being saved; for any string query
  // param whose (name, value) has at least one ui_click observation in this
  // session, template the value to {{name}} in the endpoint and pre-populate
  // notes.params.<name> with {kind:"enum", observed_values:[...]} from every
  // ui_click observation for that name. This is structural derivation from
  // runtime ground truth (the click→XHR correlator), not a heuristic.
  const allObs = getAllParamObservations(args.session_id);
  const liftedParams: Record<
    string,
    { kind: 'enum'; observed_values: Array<{ value: string; label: string }> }
  > = {};
  let liftedEndpoint = endpoint;
  try {
    const u = new URL(req.url);
    const lifted = new Set<string>();
    for (const [paramName, paramValue] of enumerateStringParams(req)) {
      if (lifted.has(paramName)) continue;
      const obsList: ParamObservation[] = allObs[paramName] ?? [];
      const matchingClick = obsList.find(
        (o) => o.value === paramValue && o.source.kind === 'ui_click',
      );
      if (!matchingClick) continue;
      // Only lift query params here; body lifting would require splitting
      // by content-type and is out of scope for the shortcut path. Audit
      // still scans body literals via the verbose path.
      if (u.searchParams.get(paramName) !== paramValue) continue;
      lifted.add(paramName);

      const observed_values: Array<{ value: string; label: string }> = [];
      const seen = new Set<string>();
      for (const o of obsList) {
        if (o.source.kind !== 'ui_click') continue;
        const key = `${o.value}\0${o.source.label}`;
        if (seen.has(key)) continue;
        seen.add(key);
        observed_values.push({ value: o.value, label: o.source.label });
      }
      liftedParams[paramName] = { kind: 'enum', observed_values };
    }
    if (lifted.size > 0) {
      const parts: string[] = [];
      for (const [k, v] of u.searchParams.entries()) {
        const ek = encodeURIComponent(k);
        parts.push(lifted.has(k) ? `${ek}={{${k}}}` : `${ek}=${encodeURIComponent(v)}`);
      }
      liftedEndpoint = parts.length > 0 ? `${u.pathname}?${parts.join('&')}` : u.pathname;
      cleanups.push(
        `auto-lifted ${lifted.size} enum param(s) (${[...lifted].join(', ')}) from click→XHR observations into {{${[...lifted].join('}}/{{')}}} placeholder(s); populated notes.params.* with grounded observed_values.`,
      );
    }
  } catch {
    // non-URL or unexpected shape — fall through with literal endpoint
  }
  // Body capture + auto-template: legacy HTML form POSTs (and JSON-bodied
  // APIs) carry caller-supplied values verbatim in req.postData. Without
  // including a `body` here, warm-execute fires the request with NO body —
  // the server still returns 2xx (e.g. creates an empty record + redirects),
  // the agent thinks it succeeded, but downstream the data is wrong. So:
  // parse postData by content-type, template every string field as
  // {{<fieldName>}} (HTML form convention: field name = caller arg name),
  // declare each field in notes.params as kind:"text" (no observation =>
  // no enum grounding possible), and add corresponding literal_provenance
  // entries below.
  const bodyParams: Record<string, string> = {};
  const bodyTemplate: Record<string, string> = {};
  if (
    req.postData !== null &&
    req.postData !== undefined &&
    req.method &&
    req.method.toUpperCase() !== 'GET'
  ) {
    const ct = (() => {
      for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === 'content-type') return v;
      }
      return '';
    })();
    const isFormBody = /\bapplication\/x-www-form-urlencoded\b/i.test(ct);
    const isJsonBody = /\bapplication\/json\b/i.test(ct);
    let parsedFields: Record<string, string> | null = null;
    if (typeof req.postData === 'object' && !Array.isArray(req.postData)) {
      parsedFields = {};
      for (const [k, v] of Object.entries(req.postData as Record<string, unknown>)) {
        if (typeof v === 'string') parsedFields[k] = v;
      }
    } else if (typeof req.postData === 'string' && req.postData.length > 0) {
      if (isFormBody || /^[^=&\s]+=[^&]*(?:&[^=&\s]+=[^&]*)*$/.test(req.postData)) {
        try {
          parsedFields = {};
          for (const [k, v] of new URLSearchParams(req.postData)) parsedFields[k] = v;
        } catch {
          parsedFields = null;
        }
      } else if (isJsonBody || req.postData.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(req.postData) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            parsedFields = {};
            for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
              if (typeof v === 'string') parsedFields[k] = v;
            }
          }
        } catch {
          parsedFields = null;
        }
      }
    }
    if (parsedFields) {
      for (const [k, v] of Object.entries(parsedFields)) {
        if (k.length === 0 || v.length === 0) continue;
        // Credential inputs are never promoted into caller examples or
        // save-audit contracts. The capture retains the field shape with a
        // redacted value; the author must model authentication separately.
        if (isSecretLeafKey(k)) {
          if (!cleanups.includes('omitted credential fields from the captured request body')) {
            cleanups.push('omitted credential fields from the captured request body');
          }
          continue;
        }
        // Skip if the field name collides with an auto-lifted query param —
        // its templating already covers this name.
        if (liftedParams[k]) continue;
        bodyParams[k] = v;
        bodyTemplate[k] = `{{${k}}}`;
      }
    }
  }

  if (Object.keys(liftedParams).length > 0) {
    notesBlock.params = liftedParams;
  }
  // Add notes.params entries for body-templated fields. Default kind:"text"
  // (no UI-click observation backs typed-into-form values; the agent can
  // upgrade to enum on edit if appropriate, e.g. a <select> field).
  if (Object.keys(bodyTemplate).length > 0) {
    const params = (notesBlock.params as Record<string, unknown> | undefined) ?? {};
    for (const k of Object.keys(bodyTemplate)) {
      if (params[k]) continue;
      params[k] = { kind: 'text' };
    }
    notesBlock.params = params;
    cleanups.push(
      `auto-templated ${Object.keys(bodyTemplate).length} body field(s) (${Object.keys(bodyTemplate).join(', ')}) into {{<name>}} placeholder(s); declared as kind: "text" in notes.params.`,
    );
  }

  const strategy: Record<string, unknown> = {
    strategy: tier,
    baseUrl,
    endpoint: liftedEndpoint,
    method: req.method,
    headers,
    ...(Object.keys(bodyTemplate).length > 0 ? { body: bodyTemplate } : {}),
    notes: notesBlock,
    ...(Object.keys(runtimeMetaBlock).length > 0 ? { runtime_meta: runtimeMetaBlock } : {}),
    ...(extractForSave ? { response: { extract: extractForSave } } : {}),
  };

  // Auto-classify literal_provenance for the scanned fields the runtime can
  // mechanically derive: a single {{name}} placeholder where `name` was
  // auto-lifted (query enum) or auto-templated (body field) is unambiguously
  // {caller_input: name}; a field with no placeholders is "static". Mixed
  // shapes (multiple placeholders, or partial templating) are left
  // unclassified — the audit will reject and the agent will classify on retry.
  const knownCallerInputs = new Set([...Object.keys(liftedParams), ...Object.keys(bodyTemplate)]);
  const literalAnswers: Record<string, LiteralClassification> = {};
  for (const field of collectScannedFields(strategy as Strategy)) {
    // eslint-disable-next-line sonarjs/slow-regex
    const placeholders = [...field.value.matchAll(/\{\{([^}]+)\}\}/g)].map((m) => m[1]);
    if (placeholders.length === 0) {
      literalAnswers[field.path] = 'static';
      continue;
    }
    const only = placeholders[0];
    if (placeholders.length === 1 && only && knownCallerInputs.has(only)) {
      literalAnswers[field.path] = { caller_input: only };
    }
    // else: leave unclassified; audit will surface and agent will resolve.
  }

  // Route through the verbose saveStrategy so the consolidated audit fires
  // (literal_provenance + grounding check, observed_property_keys, unobserved
  // URLs, etc.). Mint the audit token first via a dry process() call, then
  // commit with our auto-classified answers — the runtime is supplying the
  // classifications because they're structurally derived (not LLM judgment),
  // so the token-gate's anti-canned-ack property still holds at the agent
  // boundary. If the audit emits classifiers we can't auto-fill (multiple
  // placeholders, observed_siblings, capability_name_justification), the
  // verbose path's normal rejection surfaces to the agent for resolution.
  const observedUrlsForAudit: string[] = [];
  for (const e of session.intercepted) {
    if (typeof e.url === 'string') observedUrlsForAudit.push(e.url);
  }
  const capturedEndpointPaths = new Set<string>();
  for (const e of session.intercepted) {
    if (typeof e.url !== 'string') continue;
    try {
      const u = new URL(e.url);
      capturedEndpointPaths.add(`${u.origin}${u.pathname}`);
    } catch {
      // skip non-URL entries
    }
  }
  const evidenceForAudit: SaveEvidence = {
    sessionId: args.session_id,
    session,
    observedSiblings: collectObservedSiblingsForAudit(session, args.platform, strategy as Strategy),
    observedParamValues: getAllParamObservations(args.session_id),
    capturedEndpointPaths,
    observedUrls: observedUrlsForAudit,
  };
  const probeResult = evaluateSavePolicy({
    origin: SAVE_ORIGINS.agentExplicit,
    platform: args.platform,
    capability: args.capability,
    strategy: strategy as Strategy,
    evidence: evidenceForAudit,
    auditInput: {},
  });
  let auditInput: { token?: string; answers?: AuditAnswers } | undefined;
  if (probeResult.status === 'rejected' && probeResult.rejection.token) {
    auditInput = {
      token: probeResult.rejection.token,
      answers: { literal_provenance: literalAnswers, observed_siblings: {} },
    };
  }
  const verboseResult = await saveStrategy(
    args.platform,
    args.capability,
    strategy as Strategy,
    undefined,
    args.session_id,
    auditInput,
  );
  return {
    ok: true,
    path: verboseResult.path,
    tier,
    cleanups,
  };
}

function lookupLastRecordedPathStepId(platform: string, capability: string): string | undefined {
  const strategies = skills.loadStrategies(platform, capability);
  const recorded = strategies.find((s) => s.strategy === 'recorded-path');
  if (!recorded) return undefined;
  const steps = (recorded as { steps?: Array<{ id?: unknown }> }).steps ?? [];
  if (steps.length === 0) return undefined;
  const last = steps[steps.length - 1];
  const id = last?.id;
  return typeof id === 'string' ? id : undefined;
}

/**
 * True when the strategy declares an auth-providing prerequisite — `{kind:
 * "tag", tag: "auth"}` or `{kind: "capability"}` pointing at a capability that
 * `provides: ["auth"]`. The save-time post-save probe re-fires the full prereq
 * chain cold; an auth prereq's login needs credentials the probe can't supply
 * (they're caller-input on the login, not on this dependent capability's args),
 * so the chain 401s and a WORKING strategy gets archived — which trains the
 * agent to drop the auth prereq as a workaround. We skip the probe for these
 * (stamping unverified) instead, the same way unsatisfied placeholders skip it.
 */
export function strategyHasAuthPrereq(data: Strategy, platform: string): boolean {
  const prereqs = (data as { prerequisites?: unknown }).prerequisites;
  if (!Array.isArray(prereqs)) return false;
  let authCaps: Set<string> | null = null;
  for (const p of prereqs) {
    if (!p || typeof p !== 'object') continue;
    const pp = p as { kind?: unknown; tag?: unknown; capability?: unknown };
    if (pp.kind === 'tag' && pp.tag === 'auth') return true;
    if (pp.kind === 'capability' && typeof pp.capability === 'string') {
      if (authCaps === null) authCaps = new Set(skills.findCapabilitiesProviding(platform, 'auth'));
      if (authCaps.has(pp.capability)) return true;
    }
  }
  return false;
}

/** Extract a usable http(s) Referer URL from a captured request's headers
 *  (header name casing varies by transport). Returns undefined otherwise. */
export function refererFromHeaders(headers: unknown): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const h = headers as Record<string, unknown>;
  const ref = h.referer ?? h.Referer ?? h.REFERER;
  return typeof ref === 'string' && /^https?:\/\//i.test(ref) ? ref : undefined;
}

/**
 * Pick the URL a saved strategy was "discovered from" by evidence rather than by
 * whatever page the browser happens to sit on at save time. The Referer of the
 * captured request that fired the strategy's own endpoint is the page the
 * mechanism actually lived on — for a form-POST that's the form page, not the
 * post-submit redirect landing; for an XHR it's the real page, not the
 * start_session URL. Matches by origin + the static (pre-`{{token}}`) path
 * prefix so a templated endpoint still finds its capture. Returns undefined when
 * no captured request matches (caller falls back to the current page URL).
 */
export function discoveredFromUrlForStrategy(
  data: Strategy,
  intercepted: ReadonlyArray<{ url?: string; headers?: unknown }>,
): string | undefined {
  const obj = data as Record<string, unknown>;
  const baseUrl = typeof obj.baseUrl === 'string' ? obj.baseUrl : '';
  const endpoint = typeof obj.endpoint === 'string' ? obj.endpoint : '';
  if (!baseUrl || !endpoint) return undefined;
  const endpointPath = endpoint.split('?')[0] ?? endpoint;
  let targetOrigin: string;
  let targetPathPrefix: string;
  try {
    const u = new URL(baseUrl);
    targetOrigin = u.origin;
    const combined = u.pathname.replace(/\/$/, '') + endpointPath;
    const ph = combined.indexOf('{{');
    targetPathPrefix = ph >= 0 ? combined.slice(0, ph) : combined;
  } catch {
    return undefined;
  }
  for (const entry of intercepted) {
    if (typeof entry.url !== 'string') continue;
    let parsed: URL;
    try {
      parsed = new URL(entry.url);
    } catch {
      continue;
    }
    if (parsed.origin !== targetOrigin) continue;
    if (!parsed.pathname.startsWith(targetPathPrefix)) continue;
    const ref = refererFromHeaders(entry.headers);
    if (ref) return ref;
  }
  return undefined;
}

// eslint-disable-next-line sonarjs/cognitive-complexity
export async function saveStrategy(
  platform: string,
  capability: string,
  data: Strategy,
  changelog?: string,
  sessionId?: string,
  audit?: {
    token?: string;
    answers?: import('../strategies/skills').AuditAnswers;
    previousStrategy?: Strategy;
    publicRead?: unknown;
    observedPageDraft?: ReadDraftInput;
    observedNavigationUrl?: string;
    observedRows?: unknown;
    observedJsonRows?: unknown;
  },
): Promise<{
  ok: true;
  path: string;
  active?: boolean;
  state?: 'candidate' | 'active';
  candidate_id?: string;
  post_save_validation?: VerifySavedStrategyResult;
  advisory?: string;
  _checkpoint?: CheckpointEnvelope;
  validation_target?: { method: string; url: string };
  save_warnings?: Array<{ kind: string; message: string; hint?: string }>;
  save_warnings_acked?: Array<{ kind: string; reason: string }>;
  /** Surfaced when the runtime added a prereq the agent didn't supply.
   *  Currently fires for the auth-gated → typed-auth prereq injection (see
   *  runtime/src/tools/save-strategy.ts). */
  auto_injected?: {
    prerequisites: Array<{ name: string; kind: 'tag'; tag: string }>;
    reason: string;
  };
  /** Long-lived-session budget warning. Decorates save responses past
   *  the soft session-age cap so agents see the budget before getting
   *  SIGKILLed mid-thrash by an orchestrator wall-clock cap. See
   *  `runtime/src/session-obligations/budget-warning.ts`. */
  _budget_warning?: string;
  /** Per-phase wall-clock timings. Lets the harness see where time goes;
   *  in particular, `probe_ms` is 0 (and `probe_skipped: true`) on rejected
   *  attempts that failed shape validation or the audit pre-check. */
  timings?: SaveStrategyTimings;
}> {
  const t0 = Date.now();
  const timings = newTimings();
  // Helper to throw `invalid_strategy:` errors with timings attached so the
  // runner can read where time went on rejected attempts.
  const rejectWithTimings = (message: string, auditToken?: string): never => {
    timings.total_ms = Date.now() - t0;
    throw new SaveStrategyRejection(message, { ...timings }, auditToken);
  };

  // Funnel for SURFACED audit rejections. Renders the envelope, then applies
  // the save-rejection bounce policy: after the 3rd same-family rejection for
  // this capability the thrown message escalates to a structural_dead_end
  // whose exit menu leads with the rejection's own remedy (see
  // `runtime/src/audit/lift/save-rejection-bounce.ts`). Internal policy
  // evaluations that never throw to the agent bypass this funnel and don't
  // spend the dead-end budget.
  const rejectAudit = (rejection: AuditRejection): never => {
    const rendered = rejectionToErrorMessage(TOOL_NAMES.saveStrategy, rejection);
    let session: Session | null = null;
    if (sessionId) {
      try {
        session = pool.getSession(sessionId);
      } catch {
        session = null;
      }
    }
    return rejectWithTimings(
      applySaveRejectionBounce({
        origin: SAVE_ORIGINS.agentExplicit,
        capability,
        strategy: data,
        session,
        rejection,
        renderedMessage: rendered,
      }),
      rejection.token,
    );
  };

  // Track every save attempt on the session — including ones that throw on
  // audit rejection or validation. close-session reads this counter against
  // savedCapabilities to refuse a clean close when the agent hammered save
  // without ever landing a successful one. Best-effort: programmatic saves
  // with no session skip the counter entirely.
  if (sessionId) {
    try {
      const trackingSession = pool.getSession(sessionId);
      trackingSession.saveAttemptCount = (trackingSession.saveAttemptCount ?? 0) + 1;
      // Session-platform cross-check. When the agent passes a `platform` that
      // disagrees with the slug start_session opened on, the save commits
      // under a fresh `~/.klura/skills/<wrong-slug>/` dir invisible to the
      // session's prior on-disk strategies — observations and saves split
      // across parallel namespaces. Reject before committing.
      if (
        typeof trackingSession.platform === 'string' &&
        trackingSession.platform.length > 0 &&
        trackingSession.platform !== platform
      ) {
        rejectWithTimings(
          `invalid_strategy: platform mismatch — session ${JSON.stringify(sessionId)} opened on ` +
            `platform ${JSON.stringify(trackingSession.platform)}, but save_strategy was called ` +
            `with platform ${JSON.stringify(platform)}. Saving here would write under the wrong ` +
            `~/.klura/skills/${platform}/ dir, invisible to the session's prior observations + ` +
            `on-disk strategies. Pass platform ${JSON.stringify(trackingSession.platform)} (the ` +
            `slug start_session opened on) so the save lands in the canonical namespace.`,
        );
      }
    } catch (e) {
      if (e instanceof SaveStrategyRejection) throw e;
      // Session may already be torn down; counter is best-effort.
    }
  }

  const submittedBody: unknown = data;
  if (submittedBody === null || typeof submittedBody !== 'object' || Array.isArray(submittedBody)) {
    rejectWithTimings('invalid_strategy: strategy must be a complete strategy object.');
  }
  // A body returned by get_strategy may include proofs or observations.
  // Discard the entire caller-supplied block before any audit reads it.
  if (Object.hasOwn(data, 'runtime_meta')) {
    data = { ...data };
    delete data.runtime_meta;
  }

  // ---- Build observation inputs (shared by validators, audit, probe) ----
  // Single `getInterceptedRequests` read; reuse for capturedUrls,
  // capturedEndpointPaths, and ws-frame verification.
  let observedUrlsForAudit: readonly string[] = [];
  let observedRequests: readonly InterceptedRequest[] = [];
  let sessionForAudit: import('../drivers/types/session').Session | null = null;
  let capturedEndpointPaths: Set<string> | undefined;
  if (sessionId) {
    try {
      const session = pool.getSession(sessionId);
      const driver = pool.driverFor(session.id);
      const current = await driver.getInterceptedRequests(session).catch(() => null);
      const captured = current ?? [];
      if (
        current &&
        data.strategy === 'page-script' &&
        session.publicReadOrderKey &&
        activePublicReadOrder()?.key === session.publicReadOrderKey
      ) {
        const annotated = current.map((r) => ({
          ...r,
          observed_public_listing: listingForCapture(session, r),
          observed_public_fields: fieldsForCapture(session, r),
        }));
        observedRequests = publicReadCaptures(session, annotated, capability);
      } else {
        observedRequests =
          current &&
          audit?.publicRead !== undefined &&
          data.strategy === 'fetch' &&
          data.method === 'GET'
            ? publicReadCaptures(session, current, capability)
            : captured;
      }
      const capturedUrls = observedRequests
        .map((r) => (typeof r.url === 'string' ? r.url : null))
        .filter((u): u is string => !!u);
      const visited = Array.isArray(session.visitedUrls) ? session.visitedUrls : [];
      observedUrlsForAudit = [...capturedUrls, ...visited];
      sessionForAudit = session;
      harvestUrlVarianceObservations(sessionId, captured);
      const wsFrames = await driver.getInterceptedWebSocketFrames(session).catch(() => []);
      // WS-shape verifications — these throw `invalid_strategy:` for
      // structural rejections (wsUrl not observed, recorded-path-over-WS),
      // which short-circuit before probe.
      verifyWsUrlObserved(data as unknown as Record<string, unknown>, wsFrames);
      verifyRecordedPathOverBinaryWs(
        data as unknown as Record<string, unknown>,
        captured,
        wsFrames,
        sessionId,
      );
      // Build capturedEndpointPaths and record click→XHR observations from
      // the same captured array.
      capturedEndpointPaths = new Set<string>();
      for (let i = 0; i < captured.length; i += 1) {
        const entry = captured[i];
        if (!entry) continue;
        try {
          const u = new URL(entry.url);
          capturedEndpointPaths.add(`${u.origin}${u.pathname}`);
        } catch {
          // skip non-URL entries
        }
        try {
          const derived = harvestUiClickObservationsForEntry(
            entry,
            session.performActionHistory ?? [],
            i,
          );
          for (const obs of derived) recordParamObservation(sessionId, obs);
        } catch {
          // best-effort; observation must not break saves
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('invalid_strategy:')) {
        rejectWithTimings(err.message);
      }
      // best-effort guard — leave observation inputs empty on driver errors
    }
  }

  // ---- Stamp runtime_meta.discovered_from_url ----
  // Audit's unobserved_url detector reads this — set before audit runs. Prefer
  // the Referer of the captured request that fired this strategy's endpoint (the
  // page the mechanism lived on) over the current page URL, which at save time
  // is frequently a post-submit redirect / the start_session URL.
  if (sessionId) {
    try {
      const intercepted = pool.getSession(sessionId).intercepted;
      const url =
        discoveredFromUrlForStrategy(data, intercepted) ?? (await readCurrentUrl(sessionId));
      if (url) {
        const meta = (data as { runtime_meta?: Record<string, unknown> }).runtime_meta ?? {};
        meta.discovered_from_url = url;
        (data as { runtime_meta?: Record<string, unknown> }).runtime_meta = meta;
      }
    } catch {
      // best-effort
    }
  }

  // ---- Auto-inject typed-auth prereq (moved earlier in the pipeline) ----
  // Mutates `data.prerequisites`. `capabilityNameJustificationClassifier.hashFields`
  // binds against `data.prerequisites`, so this MUST run before the audit
  // pre-check; otherwise a token minted on the un-injected payload would hash-
  // mismatch on the post-injection retry.
  let authPrereqAutoInjected = false;
  const selfProvidesAuth = Array.isArray((data as { provides?: unknown }).provides)
    ? (data as { provides: unknown[] }).provides.includes('auth')
    : false;
  if (
    !selfProvidesAuth &&
    sessionId &&
    ((data as { strategy?: unknown }).strategy === 'fetch' ||
      (data as { strategy?: unknown }).strategy === 'page-script')
  ) {
    const existing = (data as { prerequisites?: unknown[] }).prerequisites;
    const hasCapOrTagPrereq =
      Array.isArray(existing) &&
      existing.some((p) => {
        if (!p || typeof p !== 'object') return false;
        const kind = (p as { kind?: unknown }).kind;
        return kind === 'capability' || kind === 'tag';
      });
    const authProviders = skills.findCapabilitiesProviding(platform, 'auth');
    if (!hasCapOrTagPrereq && authProviders.length > 0) {
      const authGatedWarnings = detectAuthGatedWithoutAuthPrereq(data, sessionId);
      if (authGatedWarnings.length > 0) {
        const next = Array.isArray(existing) ? [...existing] : [];
        next.push({ name: 'auth', kind: 'tag', tag: 'auth' });
        (data as { prerequisites?: unknown[] }).prerequisites = next;
        authPrereqAutoInjected = true;
      }
    }
  }

  // ---- Build audit context ----
  const previousStrategy =
    audit?.previousStrategy ??
    skills.loadPreviousStrategyForTier(platform, capability, data.strategy);
  let observedParamValues = sessionId ? getAllParamObservations(sessionId) : undefined;
  // Enrich with PATH-SEGMENT enum observations: query-slot grounding already
  // rode `getAllParamObservations`, but a `{{param}}` living in a path segment
  // (`/users/{{recipient}}/reply`) is grounded by matching the session's
  // captured URLs against the endpoint template here. See
  // derivePathSegmentObservations.
  const resolveDerivedAnswers =
    audit?.publicRead !== undefined ||
    audit?.observedPageDraft !== undefined ||
    Boolean(
      data.strategy === 'page-script' &&
      sessionForAudit?.publicReadOrderKey &&
      sessionForAudit.publicReadOrderKey === activePublicReadOrder()?.key &&
      observedRequests.some((request) => request.observed_public_fields?.length),
    );
  if (observedParamValues && sessionForAudit) {
    const dataObj = data as Record<string, unknown>;
    const endpoint = typeof dataObj.endpoint === 'string' ? dataObj.endpoint : '';
    if (endpoint) {
      const capturedUrls: string[] = [];
      for (const r of sessionForAudit.intercepted) {
        if (typeof r.url === 'string') capturedUrls.push(r.url);
      }
      for (const n of sessionForAudit.domNavigations ?? []) {
        if (typeof n.url === 'string') capturedUrls.push(n.url);
      }
      const baseUrl = typeof dataObj.baseUrl === 'string' ? dataObj.baseUrl : '';
      const pathObs = derivePathSegmentObservations(endpoint, capturedUrls, baseUrl);
      if (pathObs.length > 0) {
        const merged: Record<string, typeof pathObs> = {};
        for (const [k, v] of Object.entries(observedParamValues)) merged[k] = [...v];
        for (const obs of pathObs) {
          const bucket = merged[obs.param_name] ?? [];
          bucket.push(obs);
          merged[obs.param_name] = bucket;
        }
        observedParamValues = merged;
      }
    }
  }
  const auditEvidence: SaveEvidence = {
    observedNavigationUrl: audit?.observedNavigationUrl,
    sessionId: sessionId ?? '',
    session: sessionForAudit,
    observedSiblings: collectObservedSiblingsForAudit(sessionForAudit, platform, data),
    observedParamValues: observedParamValues ?? {},
    capturedEndpointPaths: capturedEndpointPaths ?? new Set<string>(),
    observedUrls: observedUrlsForAudit,
    previousStrategy,
  };
  const auditCtx = {
    platform,
    capability,
    sessionId: sessionId ?? '',
    session: sessionForAudit,
    observedSiblings: auditEvidence.observedSiblings ?? [],
    observedParamValues: auditEvidence.observedParamValues ?? {},
    capturedEndpointPaths: auditEvidence.capturedEndpointPaths ?? new Set<string>(),
    observedUrls: observedUrlsForAudit,
    previousStrategy,
  };

  // ---- Stage 0 shape checks ----
  // Throws an `invalid_strategy:` rejection bundling every shape issue at
  // once. Runs unconditionally so programmatic-shape saves still get
  // validated even when the audit pipeline is gated on sessionId below.
  const tValStart = Date.now();
  try {
    saveStrategyAudit.runShapeChecks(data, auditCtx);
  } catch (e) {
    timings.validators_ms = Date.now() - tValStart;
    if (e instanceof Error) rejectWithTimings(e.message);
    throw e;
  }
  timings.validators_ms = Date.now() - tValStart;

  // ---- Pre-check audit (dryRun) ----
  // Catches all rejections that don't depend on probe-side mutations.
  // When this rejects, we throw immediately — probe never runs. This is
  // the main latency win for the rejected-attempt path.
  // SaveConfirmationDecider injection mirrors `skills.saveStrategy` so the
  // unattended-bench path auto-resolves user_confirmation.
  const buildAuditAnswers = (): Record<string, unknown> => {
    const agentAnswers = (audit?.answers as Record<string, unknown> | undefined) ?? {};
    const decider = getRegisteredSaveConfirmationDecider();
    if (decider) {
      const synthesized = decider.decide(data, auditCtx);
      // Inject a deterministic composeUserPrompt rendering as agent_prompt —
      // mirrors `skills.saveStrategy` — so the user_confirmation Classifier's
      // fact-check passes on the branches where it stays active (decider
      // rejects, or approves with an empty quote) instead of surfacing a
      // spurious missing-agent_prompt bullet ahead of the decider's verdict.
      return {
        ...agentAnswers,
        user_confirmation: {
          agent_prompt: composeUserPrompt(data, auditCtx),
          user_decision: synthesized.decision,
          user_quote: synthesized.quote,
        },
      };
    }
    return agentAnswers;
  };

  // Resolve save-warning acks via the harness acker when registered —
  // hijacks `notes.save_warnings_acked` so the LLM's inline reasons are
  // ignored in favor of harness-attested user replies. Falls back to
  // `extractAcksFromNotes` when no acker. Done OUTSIDE the audit
  // pipeline so the audit class stays sync; the acker is async because
  // harnesses (CLI stdin, GUI dialog, etc.) need that.
  const harnessAcker = getRegisteredSaveWarningAcker();
  let resolvedAcks: Record<string, string> = extractAcksFromNotes(data);
  if (harnessAcker && sessionId) {
    // First dry-run audit (with whatever acks the LLM had) to discover
    // which ackable warnings emit. Then ack each one via the harness,
    // override `resolvedAcks` with the user-attested verdicts, and let
    // the canonical preAudit below see the harness-attested values.
    const discoveryAudit = evaluateSavePolicy({
      origin: SAVE_ORIGINS.agentExplicit,
      platform,
      capability,
      strategy: data,
      evidence: auditEvidence,
      auditInput: {
        resolveDerivedAnswers,
        token: audit?.token,
        answers: buildAuditAnswers(),
        acks: {},
        dryRun: true,
      },
    });
    if (discoveryAudit.status === 'rejected') {
      const emitted = discoveryAudit.rejection.warnings;
      const harnessAcks: Record<string, string> = {};
      const tier =
        typeof (data as { strategy?: string }).strategy === 'string'
          ? (data as { strategy: string }).strategy
          : undefined;
      for (const warning of emitted) {
        const verdict = await invokeWarningAcker(harnessAcker, warning, {
          platform,
          capability,
          tier,
        }).catch((err: unknown) => {
          rejectWithTimings(
            `save_warning_acker_threw:${warning.kind}: ${err instanceof Error ? err.message : String(err)}`,
          );
          return null as never;
        });
        if (verdict.decision === 'reject') {
          rejectWithTimings(
            `user_rejected_save_warning:${warning.kind} — user reply: ${JSON.stringify(verdict.reason.slice(0, 200))}`,
          );
        }
        if (verdict.reason.trim().length === 0) {
          rejectWithTimings(
            `save_warning_acker_empty_reason:${warning.kind} — harness must return a non-empty reason on approve`,
          );
        }
        harnessAcks[warning.kind] = verdict.reason;
      }
      resolvedAcks = harnessAcks;
      // Persist harness-attested acks to the strategy so the saved file
      // records what the USER said (not the LLM's prior canned text).
      const notes = ((data as { notes?: Record<string, unknown> }).notes ??= {});
      notes.save_warnings_acked = Object.entries(harnessAcks).map(([kind, reason]) => ({
        kind,
        reason,
      }));
    }
  }

  // Warnings the programmatic policy pass returns on sessionId-less saves.
  // That origin persists nothing on runtime_meta, so the tool response is
  // the only surface that can carry them to the caller.
  let programmaticPolicyWarnings: Array<{ kind: string; message: string; hint?: string }> = [];
  if (sessionId) {
    const tAuditPreStart = Date.now();
    const preAudit = evaluateSavePolicy({
      origin: SAVE_ORIGINS.agentExplicit,
      platform,
      capability,
      strategy: data,
      evidence: auditEvidence,
      auditInput: {
        resolveDerivedAnswers,
        token: audit?.token,
        answers: buildAuditAnswers(),
        acks: resolvedAcks,
        dryRun: true,
      },
    });
    timings.audit_precheck_ms = Date.now() - tAuditPreStart;
    if (preAudit.status === 'rejected') {
      // Decrement saveAttemptCount when the ONLY rejection cause is
      // `endpoint_collides_with_saved_capability` — that warning is
      // "duplicate correctly rejected" (the platform already has a
      // working strategy for this endpoint), not "save attempt failed".
      // Counting it as a failed attempt would force the end_drive
      // `save_attempted_none_landed` Detector to refuse close, leaving
      // the agent with no clean exit on a session that did no new work.
      decrementOnDuplicateOnlyRejection(sessionId, preAudit.rejection.warnings);
      rejectAudit(preAudit.rejection);
    }
  } else {
    // No session (daemon HTTP / programmatic API callers): the save still
    // routes through the policy at the programmatic origin. That origin is
    // embedder-owned code persisting a hand-constructed strategy, so
    // UNATTENDED_RULES (save-policy.ts) demotes blocking invariants to
    // warnings instead of refusing the caller's deliberate write — surfaced
    // below on the tool response. Agent-driven saves always carry
    // session_id (the MCP handler enforces it) and take the attended
    // branch above, where blocking applies. Evidence is limited to what
    // exists without a session.
    try {
      const policyResult = evaluateSavePolicy({
        origin: SAVE_ORIGINS.programmatic,
        platform,
        capability,
        strategy: data,
        evidence: { previousStrategy },
      });
      if (policyResult.status === 'committed') {
        programmaticPolicyWarnings = policyResult.warnings.map(({ kind, message, hint }) => ({
          kind,
          message,
          ...(hint !== undefined ? { hint } : {}),
        }));
      }
    } catch (e) {
      if (e instanceof Error) rejectWithTimings(e.message);
      throw e;
    }
  }

  // ---- DOM probe ----
  // Runs ONLY when (a) audit pre-check committed, AND (b) the strategy
  // carries probe-able prereqs. Most rejected-attempt paths never reach
  // this block.
  // The reviewed package executes this read through its compiled consumer
  // strategy or replays its exact evidence. A second selector probe would
  // visit the same page before the package verification below.
  let reviewedDraft =
    sessionId && !audit?.publicRead ? reviewedReadDraftInput(platform, capability) : undefined;
  if (audit?.observedPageDraft) {
    if (
      reviewedDraft &&
      !isDeepStrictEqual(
        reviewedDraft.review.capabilities[capability],
        audit.observedPageDraft.review.capabilities[capability],
      )
    ) {
      throw Error(
        'invalid_strategy: an existing contract differs from the observed page reader. Use the existing reviewed contract or review this change explicitly.',
      );
    }
    if (
      audit.observedJsonRows !== undefined &&
      reviewedDraft?.examples &&
      !isDeepStrictEqual(reviewedDraft.examples, audit.observedPageDraft.examples)
    )
      throw Error(
        'invalid_strategy: the captured JSON rows differ from the reviewed expected results.',
      );
    if (audit.observedJsonRows !== undefined && reviewedDraft)
      reviewedDraft = { ...reviewedDraft, examples: audit.observedPageDraft.examples };
    reviewedDraft ??= audit.observedPageDraft;
  }
  const requestedExamples = sessionForAudit?.publicReadExamples;
  const requiredExamples =
    requestedExamples && Object.hasOwn(requestedExamples, capability)
      ? requestedExamples[capability]
      : undefined;
  if (
    audit?.observedRows !== undefined &&
    (!requiredExamples ||
      !sessionForAudit?.publicReadOrderKey ||
      sessionForAudit.publicReadOrderKey !== activePublicReadOrder()?.key ||
      sessionForAudit.graph !== 'discover' ||
      sessionForAudit.originBlockedObservations?.length ||
      (sessionForAudit.identity && sessionForAudit.identity !== 'default') ||
      data.strategy !== 'page-script' ||
      !reviewedDraft ||
      audit.publicRead !== undefined)
  ) {
    throw Error(
      'invalid_strategy: observed_rows needs the matching anonymous discovery order and a reviewed browser list strategy.',
    );
  }
  if (requiredExamples && audit?.publicRead === undefined) {
    if (!reviewedDraft) {
      throw Error(
        data.strategy === 'page-script'
          ? 'invalid_strategy: an ordered browser read is not saved from a hand-written body. Call save_strategy with only ' +
              'platform, capability and session_id: Klura derives the reader from the evidence this session retained and ' +
              'reports what is missing. When the data came from a public GET response, save a `fetch` strategy with ' +
              'public_read.fields instead.'
          : 'invalid_strategy: public_read fields are required to verify this discovery order’s public example inputs.',
      );
    }
    const spec = parseExportReview(reviewedDraft.review).capabilities[capability];
    const order = activePublicReadOrder();
    if (
      !spec ||
      spec.contract.effect !== 'read' ||
      spec.contract.authentication.mode !== 'none' ||
      reviewedDraft.memberScope ||
      (order &&
        (order.platform !== platform ||
          order.capability !== capability ||
          spec.contract.description !== order.purpose))
    ) {
      throw Error(
        'invalid_strategy: the saved review does not describe this anonymous read order.',
      );
    }
    const fixtures = spec.fixtures;
    const inputs = namedPublicReadExamples(requiredExamples, Object.keys(data.notes?.params ?? {}));
    if (
      !inputs.every((input) =>
        fixtures.some((f) => f.kind === 'call' && isDeepStrictEqual(f.input, input)),
      )
    ) {
      throw Error(
        'invalid_strategy: the reviewed call fixtures omit a requested public input. Add the missing observation before verification.',
      );
    }
    if (
      order &&
      sessionForAudit?.publicReadOrderKey === order.key &&
      audit?.observedJsonRows === undefined
    ) {
      const observed = observedBrowserExamples(
        spec,
        data,
        observedRequests,
        inputs,
        audit?.observedRows === undefined
          ? undefined
          : { selection: audit.observedRows, origin: order.origin },
      );
      if (observed) {
        const supplied = reviewedDraft.examples;
        if (
          supplied &&
          (supplied.length !== observed.length ||
            !observed.every((sample) => supplied.some((prior) => isDeepStrictEqual(prior, sample))))
        ) {
          throw Error(
            'invalid_strategy: the configured expected results differ from the observed public fields.',
          );
        }
        reviewedDraft = { ...reviewedDraft, examples: observed };
      }
    }
    const observations = reviewedDraft.examples;
    if (observations === undefined) {
      reviewedDraft = { ...reviewedDraft, requireSavedEvidence: true };
    } else if (
      !Array.isArray(observations) ||
      observations.length !== fixtures.length ||
      fixtures.some(
        (f) =>
          f.kind !== 'call' ||
          observations.filter((ex: unknown) => isObservedExampleFor(ex, f.input)).length !== 1,
      )
    ) {
      throw Error(
        'invalid_strategy: each reviewed call fixture needs an observed expected result before verification.',
      );
    }
  }
  if (!reviewedDraft && audit?.publicRead === undefined && hasProbeablePrereqs(data)) {
    timings.probe_skipped = false;
    const tProbeStart = Date.now();
    // Snapshot the LIVE session's storage state to its identity path so the
    // probe's internal session loads the cookies the agent established (e.g. a
    // login earlier this same drive) instead of the stale on-disk state from a
    // prior end_drive flush. Best-effort; the probe falls back to on-disk state.
    let probeIdentity: string | undefined;
    let probeDeclaredArgs: Record<string, unknown> | undefined;
    if (sessionId) {
      try {
        const liveSession = pool.getSession(sessionId);
        probeIdentity = liveSession.identity;
        const declaration = liveSession.declaredCapabilities?.find(
          (entry) => entry.capability === capability,
        );
        if (declaration?.args && Object.keys(declaration.args).length > 0) {
          // Ephemeral only: probeStrategySelectors uses these values to
          // exercise caller-dependent read expressions, then discards them.
          // Secret-shaped fields are replaced with stand-ins before entering
          // the probe page and are never included in errors or runtime_meta.
          probeDeclaredArgs = declaration.args;
        }
        await pool
          .driverFor(sessionId)
          .saveStorageState(liveSession, skills.storageStatePath(platform, liveSession.identity));
      } catch {
        /* best-effort — probe falls back to the last-flushed storage state */
      }
    }
    try {
      await probeStrategySelectors({
        data: data as unknown as Record<string, unknown>,
        platform,
        pool,
        ...(probeIdentity ? { identity: probeIdentity } : {}),
        ...(probeDeclaredArgs ? { declaredArgs: probeDeclaredArgs } : {}),
      });
    } catch (err) {
      timings.probe_ms = Date.now() - tProbeStart;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('invalid_strategy: save_probe_target_crashed:')) {
        // Crash-during-probe escape hatch. The save still proceeds when
        // `notes.save_warnings_acked` includes a `save_probe_target_crashed`
        // ack whose reason quotes ≥40 chars of a prior session js_eval
        // expression — the runtime structurally validates the quoted
        // substring against `session.jsEvalCalls`.
        const acked = extractCrashAck(data);
        const session = sessionId ? pool.getSession(sessionId) : null;
        const priorCalls = (session?.artifactAccumulator?.jsEvalCalls ?? [])
          .map((c) => (typeof c.expression === 'string' ? c.expression : ''))
          .filter((e) => e.length >= 40);
        const reason = acked?.reason ?? '';
        const validated =
          acked &&
          reason.length >= 40 &&
          priorCalls.some((expr: string) => {
            for (let i = 0; i + 40 <= reason.length; i += 1) {
              const candidate = reason.slice(i, i + 40);
              if (expr.includes(candidate)) return true;
            }
            return false;
          });
        if (!validated) rejectWithTimings(msg);
        // Ack validated structurally — let the save through.
      } else {
        rejectWithTimings(msg);
      }
    }
    timings.probe_ms = Date.now() - tProbeStart;
  }

  // ---- Post-probe audit (canonical pass — consumes token + persists warnings) ----
  // Probe may have demoted `data.strategy` (fetch → page-script). The
  // user_confirmation classifier's hash binds to the strategy's identity
  // slice, which includes tier, so a tier change re-rejects with
  // payload_changed — correct behavior, the agent approved a fetch but
  // we're saving page-script. The post-check
  // also runs when tier is unchanged so the token gets consumed and any
  // emitted warnings persist on `runtime_meta.save_warnings`.
  if (sessionId) {
    timings.audit_postcheck_skipped = false;
    const tAuditPostStart = Date.now();
    const finalAudit = evaluateSavePolicy({
      origin: SAVE_ORIGINS.agentExplicit,
      platform,
      capability,
      strategy: data,
      evidence: auditEvidence,
      auditInput: {
        resolveDerivedAnswers,
        token: audit?.token,
        answers: buildAuditAnswers(),
        // resolvedAcks already reflects harness-attested verdicts when an
        // acker was registered, or falls back to the LLM's notes when not.
        // Re-read from notes here to pick up any post-probe mutations to
        // save_warnings_acked (the harness-mode write above is already in
        // place at this point).
        acks: harnessAcker ? resolvedAcks : extractAcksFromNotes(data),
      },
    });
    timings.audit_postcheck_ms = Date.now() - tAuditPostStart;
    if (finalAudit.status === 'rejected') {
      rejectAudit(finalAudit.rejection);
    } else {
      persistWarningsOnRuntimeMeta(data, finalAudit.warnings);
    }
  }

  const validation = buildValidationTarget(data);
  const verifiableTier =
    (data as { strategy?: string }).strategy === 'fetch' ||
    (data as { strategy?: string }).strategy === 'page-script';
  const mutatingStrategy = isMutatingStrategy(data);
  let validationCheckpoint: CheckpointEnvelope | undefined;
  let postSaveValidation: VerifySavedStrategyResult | undefined;
  let candidateId: string | undefined;
  let activeVerificationProof: PostSaveVerificationProofV1 | undefined;
  let active = true;
  let filePath: string;

  let readVerificationArgs: Record<string, unknown> | null = null;
  let readCandidateEligible = false;
  let readCandidateReason: 'eligible' | 'safe_read_unproven' | 'unsatisfied_placeholders' | null =
    null;
  let readCandidateMissing: string[] = [];
  if (verifiableTier && sessionId) {
    try {
      const session = pool.getSession(sessionId);
      const declared = session.declaredCapabilities?.find((d) => d.capability === capability);
      readVerificationArgs =
        declared?.args && Object.keys(declared.args).length > 0
          ? declared.args
          : paramExampleValues(data);
      const assessment = assessReadCandidateEligibility(
        data,
        platform,
        capability,
        readVerificationArgs,
      );
      readCandidateEligible = assessment.eligible;
      readCandidateReason = assessment.reason;
      readCandidateMissing = assessment.unsatisfied_placeholders;
    } catch {
      readVerificationArgs = null;
    }
  }

  if (audit?.publicRead !== undefined) {
    if (
      !sessionForAudit ||
      !readCandidateEligible ||
      !readVerificationArgs ||
      (sessionForAudit.identity && sessionForAudit.identity !== 'default')
    ) {
      // Name the one condition that failed: the three share no remedy, and a
      // lumped message was answered by resending the same strategy.
      let why = 'this save has no discovery session';
      if (sessionForAudit?.identity && sessionForAudit.identity !== 'default') {
        why = `the session uses the ${JSON.stringify(sessionForAudit.identity)} identity; public_read needs the anonymous default session`;
      } else if (readCandidateReason === 'unsatisfied_placeholders') {
        why =
          'the example inputs do not fill ' +
          readCandidateMissing.map((name) => '{{' + name + '}}').join(', ') +
          '. Every placeholder in the strategy must be a caller input the examples give: write values that never ' +
          'change as literals in the endpoint, and keep only the caller inputs as placeholders';
      } else if (readCandidateReason === 'safe_read_unproven') {
        why =
          'the strategy cannot be proven a read: it must be a GET fetch whose prerequisites are themselves reads';
      } else if (sessionForAudit && !readVerificationArgs) {
        why = 'no example inputs are known for this capability';
      }
      throw new Error(
        'invalid_strategy: public_read needs an anonymous session, a safe read and complete example inputs; ' +
          why +
          '.',
      );
    }
    reviewedDraft = discoverPublicRead(
      platform,
      capability,
      data,
      audit.publicRead,
      readVerificationArgs,
      observedRequests,
      requiredExamples,
    );
  }
  if (reviewedDraft) {
    if (!readCandidateEligible) {
      throw new Error(
        'invalid_strategy: package preflight requires a verified-safe read and complete example inputs.',
      );
    }
    const member =
      parseExportReview(reviewedDraft.review).capabilities[capability]?.contract.authentication
        .mode === 'required';
    const namedSession = Boolean(
      sessionForAudit?.identity && sessionForAudit.identity !== 'default',
    );
    if (member !== namedSession) {
      throw new Error(
        'invalid_strategy: the discovery session must match the reviewed access mode (anonymous or named member).',
      );
    }
  }
  if (readCandidateEligible && readVerificationArgs) {
    const verified = reviewedDraft
      ? await stageAndVerifyReviewedRead(reviewedDraft, capability, data, sessionId, changelog)
      : await verifyStrategyCandidate(
          skills.stageValidatedStrategyCandidate(platform, capability, data, sessionId),
          readVerificationArgs,
          pool,
          changelog,
          sessionForAudit?.identity,
        );
    candidateId = verified.candidate_id;
    postSaveValidation = verified;
    active = verified.active;
    filePath = verified.path;
  } else if (verifiableTier && sessionId && skills.loadStrategy(platform, capability)) {
    const candidate = skills.stageValidatedStrategyCandidate(platform, capability, data, sessionId);
    candidateId = candidate.candidate_id;
    active = false;
    filePath = candidate.path;
    if (readCandidateReason === 'safe_read_unproven' && readVerificationArgs) {
      const session = pool.getSession(sessionId);
      session.pendingPostSaveValidation = {
        platform,
        capability,
        args: readVerificationArgs,
        proof: createPostSaveVerificationProof(platform, capability, data),
        candidate_id: candidate.candidate_id,
        ...(changelog ? { changelog } : {}),
      };
      const { resolution, envelope } = await invokeCheckpointAndGate(
        checkpointEvent.post_save_validation_consent({
          session_id: sessionId,
          capability,
          context: {
            capability,
            candidate_id: candidate.candidate_id,
            pendingAction: `the runtime executing the inactive \`${capability}\` replacement once, end-to-end, before promotion`,
            contextSummary: `Automatic read-safety proof is unavailable because the candidate's dependency graph includes stateful or otherwise indeterminate execution. The prior active strategy remains untouched unless this exact candidate returns explicit body.ok === true`,
            declineHandler: `the candidate remains inactive and the prior active strategy remains unchanged`,
            ...(validation ? { validation_target: validation } : {}),
          },
        }),
      );
      if (envelope) {
        validationCheckpoint = envelope;
      } else if (resolution.status === 'resolved') {
        session.pendingPostSaveValidation = undefined;
        const verified = await verifyStrategyCandidate(
          candidate,
          readVerificationArgs,
          pool,
          changelog,
          session.identity,
        );
        postSaveValidation = verified;
        active = verified.active;
        filePath = verified.path;
      } else {
        session.pendingPostSaveValidation = undefined;
        postSaveValidation = {
          ok: false,
          classification: 'not_run',
          status: 0,
          archived: false,
          message:
            `strategy_candidate_not_run: ${capability} remains inactive because the registered ` +
            `checkpoint handler did not explicitly authorize indeterminate candidate execution. ` +
            `The prior active strategy is unchanged.`,
        };
      }
    } else {
      const missingTokens = readCandidateMissing.map((name) => `{{${name}}}`).join(', ');
      const detail = `verification args do not resolve ${missingTokens}`;
      postSaveValidation = {
        ok: false,
        classification: 'not_run',
        status: 0,
        archived: false,
        message:
          `strategy_candidate_not_run: ${capability} was staged inactive because ${detail}. ` +
          `The prior active strategy is unchanged. Re-save from a session declaring complete args ` +
          `or add notes.params examples so the candidate can be executed and promoted transactionally.`,
      };
    }
  } else {
    if (verifiableTier) {
      const committed = commitValidatedStrategyWithProof(
        platform,
        capability,
        data,
        changelog,
        sessionId,
      );
      filePath = committed.path;
      activeVerificationProof = committed.proof;
    } else {
      filePath = commitValidatedStrategy(platform, capability, data, changelog, sessionId);
    }
  }

  // Track the save on the session so close_session auto-synthesis knows which
  // capabilities to build fallbacks for. Only the capability name + tier +
  // timestamp are kept here — the synthesizer re-loads the saved strategy from
  // disk when it needs the full body.
  if (sessionId && !active && candidateId) {
    // An inactive candidate is still a strategy this session put on disk. It
    // is recorded separately from savedCapabilities so auto-synthesis keeps
    // ignoring it, but close-time can see that the save path reached disk —
    // promotion runs in review_strategy_candidate, which holds no session.
    try {
      const session = pool.getSession(sessionId);
      if (!session.savedCandidates) session.savedCandidates = [];
      const tier =
        typeof (data as { strategy?: unknown }).strategy === 'string'
          ? (data as { strategy: string }).strategy
          : 'unknown';
      session.savedCandidates.push({
        capability,
        at: Date.now(),
        tier,
        candidateId,
      });
    } catch {
      // Session may already be torn down (programmatic save from a test, etc.)
    }
  }

  if (sessionId && active) {
    try {
      const session = pool.getSession(sessionId);
      if (!session.savedCapabilities) session.savedCapabilities = [];
      const tier =
        typeof (data as { strategy?: unknown }).strategy === 'string'
          ? (data as { strategy: string }).strategy
          : 'unknown';
      session.savedCapabilities.push({ capability, at: Date.now(), tier });
      // A committed save/update supersedes the stale-strategy flag set when
      // auto-execute failed at start_session. Without this clear, the flag
      // persists and the end_drive reverse-engineer handoff keeps routing the
      // capability through LIFT even though a fresh strategy just landed —
      // contradicting the strategy_amend drive-tier amend contract (the agent
      // sees both "saved" and "stale_existing_strategy: true" at once).
      session.staleStrategyCapabilities?.delete(capability);
    } catch {
      // Session may already be torn down (programmatic save from a test, etc.)
    }
  }
  // Auto-clear any prior AGENT decline hypothesis for this capability on a
  // successful save. Invariant: a saved strategy supersedes a decline
  // hypothesis. close_session already short-circuits on `hasAny:true` before
  // consulting the hypothesis path, so leaving the hypothesis on disk makes it
  // dead data — a future strategy cleanup could delete the strategy and
  // resurrect a stale hypothesis. Keep the two states in sync on disk. USER
  // POLICY is untouched — only the user can change that. Post-save validation
  // handoff. The save's URL-observation + DOM-probe guards catch hallucinated
  // URLs and missing selectors, but they don't catch "the composed endpoint
  // returns 4xx at warm-execute" — observed failure mode: agent saves a
  // page-script with an endpoint that works in one probe fetch but misses
  // required signing/session params, and the save lands broken. Hand off to the
  // agent: compose a one-call validation, classify per pre_action_consent Tier
  // 1/2, fire (Tier 1) or ask user (Tier 2), confirm the response shape
  // matches. The runtime can't classify Tier safely — it lacks recipient /
  // monetary-flow context — so this is a consent handoff, same shape as
  // start_session's mutating-args advisory. See
  // klura://reference#checkpoints.
  // Post-save verification fires for every HTTP-tier save. It is gated on the
  // TIER, not on `buildValidationTarget` — a page-script strategy whose request
  // lives entirely inside a js-eval prereq has no top-level baseUrl/endpoint, so
  // no `{method,url}` can be derived, yet that is exactly the shape that most
  // needs verifying. `verifySavedStrategy` runs the whole exact committed
  // strategy through `execute()` and resolves the full prereq chain — it never
  // needs a pre-derived target. `validation_target` rides along only as
  // informational context for the agent's Tier classification.
  if (verifiableTier && sessionId && !candidateId) {
    try {
      // Stage the deferred verification on the session. `ack_checkpoint` reads
      // `pendingPostSaveValidation` on consented resolution and runs
      // `verifySavedStrategy` — the runtime owns the execute+2xx+archive, the
      // agent only relays consent. Args come from the session's declared
      // capability, falling back to notes.params examples.
      const session = pool.getSession(sessionId);
      const declared = session.declaredCapabilities?.find((d) => d.capability === capability);
      const verifyArgs: Record<string, unknown> =
        declared?.args && Object.keys(declared.args).length > 0
          ? declared.args
          : paramExampleValues(data);

      // If the saved strategy templates any {{placeholder}} that verifyArgs
      // doesn't satisfy, running execute() with the unsatisfied keys produces
      // `undefined` substitutions — prereqs see `args.X = undefined`, expressions
      // emit `JSON.stringify(undefined)`-shaped garbage, return-shape validation
      // fails with noise like "string of length 14". That noise is structural,
      // not a real strategy bug. Skip the verification entirely; the strategy
      // stands unverified and the response carries the skip reason.
      const unsatisfied = findUnsatisfiedPlaceholders(data, verifyArgs);
      if (unsatisfied.size > 0) {
        if (activeVerificationProof) {
          skills.stampPostSaveValidationProof(activeVerificationProof, 'skipped', false);
        }
        const placeholderList = [...unsatisfied].map((n) => '{{' + n + '}}').join(', ');
        postSaveValidation = {
          ok: false,
          classification: 'not_run',
          status: 0,
          archived: false,
          message:
            `post_save_validation skipped: strategy templates ${unsatisfied.size} placeholder(s) ` +
            `(${placeholderList}) that neither session-declared ` +
            `args nor notes.params.*.example can satisfy. Re-running with undefined args would produce ` +
            `false-negative failures. Either declare these args via start_session({args}) or add ` +
            `notes.params.<name>.example values; then re-save.` +
            optionalPlacementHint(data, unsatisfied),
        };
      } else if (strategyHasAuthPrereq(data, platform)) {
        // Auth-prereq strategies can't be probed cold — the login the prereq
        // resolves to needs credentials that aren't on this capability's args.
        // Re-firing it would 401 and archive a working strategy, training the
        // agent to drop the auth prereq. Stamp unverified; a later authed
        // session (live cookie jar) validates it.
        session.pendingPostSaveValidation = undefined;
        if (activeVerificationProof) {
          skills.stampPostSaveValidationProof(activeVerificationProof, 'skipped', false);
        }
        postSaveValidation = {
          ok: false,
          classification: 'not_run',
          status: 0,
          archived: false,
          message:
            `post_save_validation skipped: \`${capability}\` declares an auth prerequisite whose ` +
            `credentials can't be supplied at save-time probe (they're caller-input on the login, ` +
            `not on this capability). Re-running cold would 401 and wrongly archive a working ` +
            `strategy. Saved unverified (runtime_meta.post_save_validation: "skipped") — it ` +
            `validates on the next execute in an authenticated session.`,
        };
      } else {
        if (!activeVerificationProof) {
          throw new Error(
            `post_save_validation_target_missing: ${platform}/${capability} has no exact committed binding`,
          );
        }
        session.pendingPostSaveValidation = {
          platform,
          capability,
          args: verifyArgs,
          proof: activeVerificationProof,
        };

        const { resolution, envelope } = await invokeCheckpointAndGate(
          checkpointEvent.post_save_validation_consent({
            session_id: sessionId,
            capability,
            context: {
              capability,
              pendingAction: `the runtime re-running the saved \`${capability}\` strategy once, end-to-end, to verify transport and any explicit body.ok result`,
              contextSummary: `Strategy tier: ${(data as { strategy?: string }).strategy ?? 'unknown'}${mutatingStrategy ? ', mutating-shaped — re-running repeats a real side effect, classify Tier 2 unless the action is genuinely idempotent' : ' — likely Tier 1 if the request is idempotent'}. On your consent (ack_checkpoint, non-cancelled) the RUNTIME itself re-runs the saved strategy end-to-end. A non-2xx or explicit body.ok:false archives it as broken; 2xx without boolean body.ok is recorded as transport-only, not semantic success. You do not fire anything yourself; classify Tier 1 (idempotent/read — ack immediately) vs Tier 2 (mutation / real-account side-effect / third-party recipient — explain, then ack only on user OK)`,
              declineHandler: `the save stands but is recorded unverified (runtime_meta.post_save_validation: "declined"); a later session can re-validate. Add a discovery note saying why consent was withheld.`,
              ...(validation ? { validation_target: validation } : {}),
            },
          }),
        );
        if (envelope) {
          // Interactive host: the agent acks the checkpoint and `ackCheckpoint`
          // runs `verifySavedStrategy`. The deferred payload stays staged.
          validationCheckpoint = envelope;
        } else if (resolution.status === 'continue') {
          // Unattended host (no interactive consenter) pre-consented by
          // resolving the checkpoint to `continue` instead of handing over.
          session.pendingPostSaveValidation = undefined;
          if (mutatingStrategy) {
            // A blanket `continue` from a non-interactive decider is NOT the
            // Tier-2 user OK the consent prompt requires for a mutating action.
            // Re-running the saved strategy end-to-end repeats the real side
            // effect (a second form submit / message / order / email). Record
            // the save as unverified instead of double-firing; an interactive
            // session can re-validate later.
            skills.stampPostSaveValidationProof(activeVerificationProof, 'declined', false);
            postSaveValidation = {
              ok: false,
              classification: 'not_run',
              status: 0,
              archived: false,
              message:
                `post_save_validation skipped: \`${capability}\` is mutating-shaped and the host ` +
                `pre-consented non-interactively. Re-running end-to-end would repeat the real ` +
                `side effect, so the runtime did not re-fire it. The save stands, recorded ` +
                `unverified (runtime_meta.post_save_validation: "declined") — re-validate in an ` +
                `interactive session.`,
            };
          } else {
            // Read/idempotent (Tier 1): run the verification inline now — there
            // is no later ack — and fold the result into this response. A
            // non-2xx archives the strategy.
            postSaveValidation = await verifySavedStrategy(
              platform,
              capability,
              verifyArgs,
              pool,
              activeVerificationProof,
              session.identity,
            );
          }
        }
      }
    } catch (error) {
      postSaveValidation = {
        ok: false,
        classification: 'not_run',
        status: 0,
        archived: false,
        message:
          `post_save_validation_not_run: the strategy remains saved locally, but runtime could ` +
          `not complete its verification handoff: ${
            error instanceof Error ? error.message : String(error)
          }`,
      };
    }
  }
  // Surface save-time warnings + agent acks on the immediate response so the
  // agent sees them on the turn it saved — not behind a subsequent
  // list_skills() lookup. Close-to-execution priming per principles.md
  // §"Priming agents": the advisory sits on the response the agent is already
  // reading. runtime_meta.save_warnings is runtime-emitted (audit advisories);
  // notes.save_warnings_acked is the agent's own override that unblocked the
  // save, echoed back so the agent can double-check its ack text.
  const notes = (data as { notes?: Record<string, unknown> }).notes ?? {};
  const runtimeMetaForResponse =
    (data as { runtime_meta?: Record<string, unknown> }).runtime_meta ?? {};
  const persistedWarnings = Array.isArray(runtimeMetaForResponse.save_warnings)
    ? (runtimeMetaForResponse.save_warnings as Array<{
        kind: string;
        message: string;
        hint?: string;
      }>)
    : [];
  // Programmatic-origin policy warnings (sessionId-less saves) ride the
  // response only — that origin leaves runtime_meta undecorated.
  const responseWarnings = [...persistedWarnings, ...programmaticPolicyWarnings];
  const persistedAcks = Array.isArray(notes.save_warnings_acked)
    ? (notes.save_warnings_acked as Array<{ kind: string; reason: string }>)
    : [];

  // Cross-session-resume hint: when the strategy includes a non-trivial
  // js-eval prereq (the agent reverse-engineered something — chained crypto,
  // signing routine, request-builder walk) AND the session hasn't dropped a
  // single artifact breadcrumb yet (no verified_expression, no discovery_note,
  // no resume_pointer), surface a one-line nudge to ALSO persist the
  // expression via save_verified_expression. The strategy file is the
  // runtime; the artifact is the breadcrumb trail that lets graduation,
  // resume, and cross-session re-derivation skip the discovery work entirely.
  // Without this nudge the agent commonly ships a strategy with the RE
  // baked into the prereq and leaves the artifact empty — same content, but
  // only retrievable by `get_strategy`, not by `list_platform_skills.
  // discovery_artifact`. Fires only when *all three* artifact channels are
  // empty for this capability (we don't second-guess an agent who's already
  // breadcrumbing).
  const substantiveJsEvalExpr = findSubstantiveJsEvalPrereqExpression(data);
  let artifactBreadcrumbHint: string | undefined;
  if (substantiveJsEvalExpr && sessionId) {
    try {
      const session = pool.getSession(sessionId);
      const acc = ensureAccumulator(session);
      const hasVerified =
        Array.isArray(acc.verifiedExpressions[capability]) &&
        acc.verifiedExpressions[capability].length > 0;
      const hasNotes = Array.isArray(acc.notes[capability]) && acc.notes[capability].length > 0;
      const hasPointers =
        Array.isArray(acc.agentResumePointers[capability]) &&
        acc.agentResumePointers[capability].length > 0;
      if (!hasVerified && !hasNotes && !hasPointers) {
        const exprPreview = substantiveJsEvalExpr.slice(0, 60).replace(/\s+/g, ' ');
        artifactBreadcrumbHint =
          `Saved strategy includes a substantive js-eval prereq (~${substantiveJsEvalExpr.length} chars: "${exprPreview}…"). ` +
          `Also call \`save_verified_expression({session_id, capability: "${capability}", expression, returns, binds_args})\` ` +
          `so the RE work is independently queryable via the discovery artifact — future sessions read it from ` +
          `\`list_platform_skills().discovery_artifact.verified_expressions\` and can skip re-deriving when graduating ` +
          `the strategy or resuming partway through. The strategy file is the runtime; the artifact is the breadcrumb trail.`;
      }
    } catch {
      // Session may already be torn down (programmatic save from a test);
      // hint is best-effort.
    }
  }

  timings.total_ms = Date.now() - t0;

  // Long-lived-session budget warning. When the session has been driving
  // past the soft cap, decorate the save response so the agent sees the
  // budget before getting SIGKILLed by an orchestrator wall-clock cap.
  // See loop pattern #15 (session-timeout-no-end-drive-no-retrospective).
  let budgetWarning: string | undefined;
  if (sessionId) {
    try {
      budgetWarning = composeBudgetWarning(pool.getSession(sessionId)) ?? undefined;
    } catch {
      // session may be torn down — warning is best-effort
    }
  }

  return {
    ok: true,
    path: filePath,
    active,
    state: active ? 'active' : 'candidate',
    ...(candidateId ? { candidate_id: candidateId } : {}),
    ...(validationCheckpoint
      ? { _checkpoint: validationCheckpoint, validation_target: validation }
      : {}),
    ...(postSaveValidation ? { post_save_validation: postSaveValidation } : {}),
    ...(responseWarnings.length > 0 ? { save_warnings: responseWarnings } : {}),
    ...(persistedAcks.length > 0 ? { save_warnings_acked: persistedAcks } : {}),
    ...(authPrereqAutoInjected
      ? {
          auto_injected: {
            prerequisites: [{ name: 'auth', kind: 'tag', tag: 'auth' }],
            reason:
              'auth-gated strategy save on a platform with a saved capability advertising `provides: ["auth"]` — runtime added the typed auth prereq so warm execute will refresh the auth context first when storage_state is empty/stale.',
          },
        }
      : {}),
    ...(artifactBreadcrumbHint ? { _hint: artifactBreadcrumbHint } : {}),
    ...(budgetWarning !== undefined ? { _budget_warning: budgetWarning } : {}),
    timings: { ...timings },
  };
}

/** Thin wrapper around `harnessAcker.ack` that returns a Promise — lets
 *  the call-site use `.catch(...)` for a typed rejectWithTimings path
 *  instead of try/catch with non-null-assertions on the verdict variable. */
function invokeWarningAcker(
  acker: import('../audit/lift/save-warning-acker').SaveWarningAcker,
  warning: import('../audit/index').Issue,
  ctx: import('../audit/lift/save-warning-acker').SaveWarningAckCtx,
): Promise<SaveWarningAck> {
  return acker.ack(warning, ctx);
}

/**
 * Names of `{{name}}` placeholders that appear in scanned strategy fields
 * (URL / headers / body / recorded-path step values) but aren't keys in
 * `args` with a non-empty value. Used by post-save validation staging to
 * skip the verification rather than run it with `undefined` substitutions
 * that produce false-negative failures. Generator placeholders
 * (`{{__gen.X}}`) are excluded — those resolve from `generated` definitions
 * at execute time, not from caller args.
 */
const PLACEHOLDER_RE = /\{\{(\w+(?:\.\w+)*)\}\}/g;

/** Collect `{{placeholder}}` names (excluding `__gen.*`) from any string nested
 *  inside `value` (string / array / object). Used to read a prereq's inputs. */
function collectPlaceholderNames(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    let m: RegExpExecArray | null;
    PLACEHOLDER_RE.lastIndex = 0;
    while ((m = PLACEHOLDER_RE.exec(value)) !== null) {
      const n = m[1];
      if (n && !n.startsWith('__gen.')) out.add(n);
    }
  } else if (Array.isArray(value)) {
    for (const v of value) collectPlaceholderNames(v, out);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>))
      collectPlaceholderNames(v, out);
  }
}

/**
 * The set of prereq-bound placeholder names that the prereq chain can actually
 * mint at execute() time given `baseSatisfiable` (the keys verifyArgs supplies).
 *
 * A prereq output is *runnable* when every `{{...}}` input token in its
 * producing prereq (url / expression / args) is itself satisfiable — from
 * baseSatisfiable or from another runnable prereq's output. Fixpoint closure,
 * bounded by node count (cycle-safe). A capability/lookup prereq whose input
 * (e.g. `{{query}}`) is neither declared nor exampled is NOT runnable, so its
 * output stays "unsatisfied" and post-save validation still skips — we never
 * inject a stub value to force a false pass.
 */
function computeRunnablePrereqBinds(data: Strategy, baseSatisfiable: Set<string>): Set<string> {
  const prereqs = (data as { prerequisites?: unknown }).prerequisites;
  if (!Array.isArray(prereqs)) return new Set();
  const nodes = prereqs
    .filter((p): p is Record<string, unknown> => !!p && typeof p === 'object')
    .map((p) => {
      const outputs = new Set<string>();
      if (typeof p.binds === 'string' && p.binds) outputs.add(p.binds);
      if (p.vars && typeof p.vars === 'object' && !Array.isArray(p.vars)) {
        for (const k of Object.keys(p.vars as Record<string, unknown>)) outputs.add(k);
      }
      const inputs = new Set<string>();
      collectPlaceholderNames(p.url, inputs);
      collectPlaceholderNames(p.expression, inputs);
      collectPlaceholderNames(p.args, inputs);
      for (const o of outputs) inputs.delete(o); // a prereq doesn't feed itself
      return { outputs, inputs };
    });
  const satisfiable = new Set(baseSatisfiable);
  const runnable = new Set<string>();
  let changed = true;
  let guard = 0;
  while (changed && guard++ <= nodes.length) {
    changed = false;
    for (const node of nodes) {
      if ([...node.outputs].every((o) => runnable.has(o))) continue;
      if ([...node.inputs].every((i) => satisfiable.has(i))) {
        for (const o of node.outputs) {
          if (!runnable.has(o)) {
            runnable.add(o);
            satisfiable.add(o);
            changed = true;
          }
        }
      }
    }
  }
  return runnable;
}

/** Names an optional parameter the executor cannot omit where it sits. */
function optionalPlacementHint(data: Strategy, unsatisfied: Set<string>): string {
  const params =
    (data as { notes?: { params?: Record<string, { optional?: unknown }> } }).notes?.params ?? {};
  const optional = [...unsatisfied].filter((name) => params[name]?.optional === true);
  if (!optional.length) return '';
  return (
    ` ${optional.map((n) => '{{' + n + '}}').join(', ')} ${optional.length === 1 ? 'is' : 'are'} declared optional ` +
    'but sit(s) in a path segment or inside a body string, where an omitted value cannot be dropped: make it ' +
    'required with an example, or move it to a whole query value (key={{name}}) that the runtime can omit.'
  );
}

export function findUnsatisfiedPlaceholders(
  data: Strategy,
  args: Record<string, unknown>,
): Set<string> {
  const argKeys = new Set(
    Object.keys(args).filter((k) => {
      const v = args[k];
      return v !== undefined && v !== null && v !== '';
    }),
  );
  // Prereq-bound placeholders the chain can mint for real at execute() time are
  // not "unsatisfied" — excluding them lets verifySavedStrategy actually run the
  // chain (the canonical signed-fetch / lookup shape). Bound to argKeys (the same
  // set verifyArgs supplies) so a prereq whose own inputs are undeclared stays
  // unsatisfied and validation still skips. See computeRunnablePrereqBinds.
  const runnableBinds = computeRunnablePrereqBinds(data, argKeys);
  // Params declared `optional: true` are droppable at execute time (resolveEndpoint
  // drops an empty/omitted optional query param), so an absent optional value is
  // not "unsatisfied" — excluding it lets post-save validation run instead of skip.
  const optionalParams = new Set<string>();
  const paramsBlock = (data as { notes?: { params?: Record<string, unknown> } }).notes?.params;
  if (paramsBlock && typeof paramsBlock === 'object') {
    for (const [k, doc] of Object.entries(paramsBlock)) {
      if (doc && typeof doc === 'object' && (doc as { optional?: unknown }).optional === true) {
        optionalParams.add(k);
      }
    }
  }
  const uses = collectPlaceholderUses(data);
  const omittable = (name: string): boolean => {
    const own = uses.filter((use) => use.ref === name);
    return own.length === 0 || own.every((use) => use.optionalOmittable);
  };
  const missing = new Set<string>();
  // \w+ avoids the unbounded-non-close-brace pattern that sonarjs flags as
  // backtracking-friendly. Placeholder names in klura are
  // `[A-Za-z0-9_]+`-shaped per the TEMPLATE_RE in `probe-helpers.ts`.
  const re = /\{\{(\w+(?:\.\w+)*)\}\}/g;
  for (const field of collectScannedFields(data)) {
    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(field.value)) !== null) {
      const name = m[1];
      if (!name) continue;
      if (name.startsWith('__gen.')) continue;
      if (runnableBinds.has(name)) continue;
      // An optional value is droppable only where the executor can omit it
      // (a whole query value or object value); in a path segment or inside a
      // body string an omitted value leaves the placeholder unfilled.
      if (optionalParams.has(name) && omittable(name)) continue;
      if (!argKeys.has(name)) missing.add(name);
    }
  }
  return missing;
}

/**
 * Detect whether the saved strategy carries a `js-eval` prereq whose
 * `expression` is substantive — i.e. long enough to suggest the agent did
 * non-trivial RE work to produce it. The 120-char threshold catches multi-
 * line crypto / signing / decoder routines while skipping one-liner DOM
 * reads (e.g. `document.cookie`, `window.X.id`). Returns the first matching
 * expression so the hint can quote a preview.
 */
const SUBSTANTIVE_JS_EVAL_MIN_CHARS = 120;
function findSubstantiveJsEvalPrereqExpression(data: Strategy): string | null {
  const prereqs = (data as { prerequisites?: unknown }).prerequisites;
  if (!Array.isArray(prereqs)) return null;
  for (const p of prereqs) {
    if (!p || typeof p !== 'object') continue;
    const pr = p as { kind?: unknown; expression?: unknown };
    if (pr.kind !== 'js-eval') continue;
    if (typeof pr.expression !== 'string') continue;
    if (pr.expression.length < SUBSTANTIVE_JS_EVAL_MIN_CHARS) continue;
    return pr.expression;
  }
  return null;
}

/**
 * Compose the concrete method + example URL for the post-save validation
 * handoff. Returns null when the strategy doesn't have a single-call HTTP shape
 * (e.g. ws-only strategies, recorded-path — those need different validation
 * patterns the agent can derive from the saved shape itself).
 *
 * Best-effort template substitution with notes.params.*.example values. If
 * templates don't resolve, we still return the unresolved URL — the agent can
 * see the {{placeholder}}s and reason about what to fill.
 */
function buildValidationTarget(data: Strategy): { method: string; url: string } | undefined {
  const d = data as unknown as Record<string, unknown>;
  const strategy = d.strategy;
  if (strategy !== 'fetch' && strategy !== 'page-script') return undefined;
  const baseUrl = typeof d.baseUrl === 'string' ? d.baseUrl : '';
  const endpointRaw = typeof d.endpoint === 'string' ? d.endpoint : '';
  if (!baseUrl || !endpointRaw) return undefined;
  const firstSpace = endpointRaw.indexOf(' ');
  const methodToken = firstSpace > 0 ? endpointRaw.slice(0, firstSpace) : '';
  let methodMatch = methodToken.length > 0;
  for (const ch of methodToken) {
    if (ch < 'A' || ch > 'Z') {
      methodMatch = false;
      break;
    }
  }
  let method = 'GET';
  if (methodMatch) {
    method = methodToken;
  } else if (typeof d.method === 'string') {
    method = d.method;
  }
  const endpointPath = methodMatch ? endpointRaw.slice(firstSpace + 1) : endpointRaw;
  // Substitute notes.params.<name>.example into the template, best-effort.
  const notes = d.notes;
  const params =
    (notes && typeof notes === 'object' && 'params' in notes
      ? (notes as { params?: Record<string, { example?: unknown }> }).params
      : undefined) ?? {};
  let url = `${baseUrl}${endpointPath}`;
  for (const [name, spec] of Object.entries(params)) {
    if (typeof spec.example === 'string') {
      url = url.replaceAll(`{{${name}}}`, encodeURIComponent(spec.example));
    }
  }
  return { method, url };
}

/**
 * Amend an already-saved strategy. klura's lifecycle has *create* (discover →
 * lift → save) and *repair* (auto-execute fails → stale → re-lift) but no way
 * to improve a *healthy* saved strategy — editing the JSON on disk would
 * bypass the save audit. `update_strategy` closes that gap: it re-runs the
 * SAME full `saveStrategyAudit` + probe + commit as `save_strategy` (delegates
 * to it), so an amend clears exactly the bar a create does. The only
 * difference is the precondition — a saved strategy must already exist — and
 * that it's admissible from the normal driving phases (drive/execute), not
 * lift-only, so the agent can improve a working strategy without forcing a
 * re-discovery. Triage-coupled gates skip naturally off the live session phase
 * (the surface was already triaged at create time); the payload-level gates
 * (literal_provenance, enum grounding, mutating verification, user_confirmation)
 * all run against the amended body.
 */
export async function updateStrategy(
  platform: string,
  capability: string,
  data: Strategy,
  changelog?: string,
  sessionId?: string,
  audit?: { token?: string; answers?: AuditAnswers; publicRead?: unknown },
): ReturnType<typeof saveStrategy> {
  const existing = skills.loadStrategies(platform, capability);
  if (existing.length === 0) {
    throw new SaveStrategyRejection(
      `no_saved_strategy_to_update: ${platform}/${capability} has no saved strategy to amend. ` +
        `update_strategy requires an active strategy. If the previous save returned an inactive candidate, ` +
        `use its candidate_id and saved evidence with review_strategy_candidate. To submit a corrected ` +
        `first strategy, use save_strategy in the existing lift session.`,
      newTimings(),
    );
  }
  // Typed `Strategy` for internal callers, but the MCP handler forwards whatever
  // arrived on the wire — so the shape is checked on a widened view rather than
  // trusted from the signature.
  const submittedPayload: unknown = data;
  if (
    submittedPayload === null ||
    typeof submittedPayload !== 'object' ||
    Array.isArray(submittedPayload)
  ) {
    throw new SaveStrategyRejection(
      `invalid_strategy: ${TOOL_NAMES.updateStrategy} received ${
        Array.isArray(submittedPayload) ? 'an array' : String(submittedPayload)
      } as \`strategy\`. The amend carries the FULL replacement strategy object — ` +
        `tier field plus the operational body for that tier — not a patch of the changed keys. ` +
        `Load the current one with ${TOOL_NAMES.getStrategy}, edit it, and send the whole object. ` +
        `Tier schemas: ${refUrl(REF_LINKS.fetchSchema)}, ${refUrl(REF_LINKS.pageScriptSchema)}, ` +
        `${refUrl(REF_LINKS.recordedPathSchema)}.`,
      newTimings(),
    );
  }
  // Tier-matched: an amend compares against (and inherits notes from) the
  // file on the SAME tier when the capability has files on several — the
  // unobserved_url grandfather set and the notes fallback both key off it.
  const submittedTier = (data as { strategy?: unknown }).strategy;
  const existingStrategy = ((typeof submittedTier === 'string'
    ? existing.find((s) => s.strategy === submittedTier)
    : undefined) ?? existing[0]) as Strategy | undefined;
  const updateData =
    !Object.prototype.hasOwnProperty.call(data, 'notes') && existingStrategy?.notes !== undefined
      ? ({
          ...data,
          notes: existingStrategy.notes,
        } as Strategy)
      : data;
  try {
    return await saveStrategy(
      platform,
      capability,
      updateData,
      changelog ?? `${TOOL_NAMES.updateStrategy} amend`,
      sessionId,
      { ...audit, previousStrategy: existingStrategy },
    );
  } catch (err) {
    if (!(err instanceof SaveStrategyRejection)) throw err;
    throw new SaveStrategyRejection(
      err.message.replaceAll(TOOL_NAMES.saveStrategy, TOOL_NAMES.updateStrategy),
      err.timings,
      err.auditToken,
    );
  }
}

// ---------------------------------------------------------------------------
// Tool registry metadata
// ---------------------------------------------------------------------------

import type { ToolDef } from '../tools/types';
import { patchStep } from '../public-api';

// A save token binds the review checklist, which can be shared by two
// different bodies. Enable a short retry only for an unambiguous original
// submission. Consumed/expired tokens cannot revive a draft.
type AgentSaveTool = typeof TOOL_NAMES.saveStrategy | typeof TOOL_NAMES.updateStrategy;
interface AgentSaveArgs {
  address?: string;
  reader?: string;
  read_draft_id?: string;
  observed_page_url?: string;
  observed_rows?: unknown;
  observed_json_rows?: unknown;
  public_read?: unknown;
  platform: string;
  capability: string;
  session_id: string;
  strategy?: Strategy;
  changelog?: string;
  audit_token?: string;
  audit_answers?: AuditAnswers;
}
interface PendingSave {
  readDraftId?: string;
  observedPageUrl?: string;
  observedRows?: unknown;
  observedJsonRows?: unknown;
  publicRead?: unknown;
  tool: AgentSaveTool;
  sessionId: string;
  platform: string;
  capability: string;
  strategy: Strategy;
  changelog?: string;
}
const pendingSaves = new WeakMap<NonNullable<ReturnType<typeof lookupToken>>, PendingSave | null>();

const ongoingSaveRetries = new WeakSet<NonNullable<ReturnType<typeof lookupToken>>>();

async function dispatchAgentSave(
  tool: AgentSaveTool,
  args: AgentSaveArgs,
): ReturnType<typeof saveStrategy> {
  if (typeof args.session_id !== 'string' || args.session_id.trim().length === 0) {
    throw new Error(
      `invalid_strategy: ${tool} requires session_id from start_session for the save audit and verification.`,
    );
  }
  const tokenEntry = args.audit_token ? lookupToken(args.audit_token) : null;
  let strategy = args.strategy === undefined ? undefined : structuredClone(args.strategy);
  let changelog = args.changelog;
  const pending = tokenEntry && pendingSaves.get(tokenEntry);
  const prior =
    pending &&
    pending.sessionId === args.session_id &&
    pending.tool === tool &&
    pending.platform === args.platform &&
    pending.capability === args.capability
      ? pending
      : undefined;
  args = await deriveOrderedReadArguments(tool, args, Boolean(prior));
  const shortDraftRetry = !strategy && prior?.readDraftId === args.read_draft_id && prior;
  if (
    args.observed_page_url === undefined &&
    prior?.observedPageUrl === undefined &&
    args.read_draft_id !== undefined &&
    !shortDraftRetry
  ) {
    const session = pool.getSession(args.session_id);
    const steps = strategy?.prerequisites;
    const step = Array.isArray(steps) && steps.length === 1 ? steps[0] : undefined;
    if (
      tool !== TOOL_NAMES.saveStrategy ||
      session.platform !== args.platform ||
      session.graph !== 'discover' ||
      (session.identity && session.identity !== 'default') ||
      session.originBlockedObservations?.length ||
      !session.declaredCapabilities?.some((d) => d.capability === args.capability) ||
      strategy?.strategy !== 'page-script' ||
      step?.kind !== 'js-eval' ||
      step.expression !== undefined ||
      typeof step.url !== 'string' ||
      !URL.canParse(step.url)
    ) {
      throw Error(
        'invalid_strategy: read_draft_id requires the same anonymous capability and one js-eval prerequisite with an HTTPS URL and no expression.',
      );
    }
    const draft = readDrafts(args.platform, args.capability).find(
      (row) => row.id === args.read_draft_id,
    );
    if (!draft || new URL(step.url).origin !== draft.origin) {
      throw Error('invalid_strategy: read draft missing or from another origin.');
    }
    step.expression = draft.expression;
  }
  // The requested package contract belongs to the pending save. A full-body
  // audit reply must verify it just as a short reply does, even after edits.
  const publicRead = args.public_read === undefined ? prior?.publicRead : args.public_read;
  const observedPageUrl = args.observed_page_url ?? prior?.observedPageUrl;
  const observedRows = args.observed_rows === undefined ? prior?.observedRows : args.observed_rows;
  const observedJsonRows =
    args.observed_json_rows === undefined ? prior?.observedJsonRows : args.observed_json_rows;
  if (
    observedJsonRows !== undefined &&
    (observedPageUrl === undefined || observedRows !== undefined)
  )
    throw Error(
      'invalid_strategy: use observed_json_rows with observed_page_url and without observed_rows.',
    );
  if (
    observedRows !== undefined &&
    (tool !== TOOL_NAMES.saveStrategy || publicRead !== undefined)
  ) {
    throw Error('invalid_strategy: use observed_rows with a reviewed public list strategy.');
  }
  let observedPageDraft: ReadDraftInput | undefined;
  let observedNavigationUrl: string | undefined;
  if (observedPageUrl !== undefined) {
    const order = activePublicReadOrder();
    const session = pool.getSession(args.session_id);
    if (
      tool !== TOOL_NAMES.saveStrategy ||
      args.strategy !== undefined ||
      publicRead !== undefined ||
      !order ||
      order.capability !== args.capability ||
      order.platform !== args.platform ||
      session.platform !== order.platform ||
      session.publicReadOrderKey !== order.key ||
      session.graph !== 'discover' ||
      session.originBlockedObservations?.length ||
      (session.identity && session.identity !== 'default')
    ) {
      throw Error(
        'invalid_strategy: observed_page_url ' +
          observedPageUrlProblem(
            tool,
            args.strategy !== undefined || publicRead !== undefined,
            order,
            args,
            session,
          ) +
          '.',
      );
    }
    const requests = await pool.driverFor(session.id).getInterceptedRequests(session);
    const captured = requests.map((r) => ({
      ...r,
      observed_retained_document: retainedDocumentForCapture(session, r),
      observed_public_json_rows: publishedRowsForCapture(session, r),
      observed_public_listing: listingForCapture(session, r),
      observed_public_fields: fieldsForCapture(session, r),
    }));
    const retainedId = args.read_draft_id ?? prior?.readDraftId;
    if (retainedId !== undefined && (observedRows !== undefined || observedJsonRows !== undefined))
      throw Error(
        'invalid_strategy: a retained document reader cannot be combined with a row selection.',
      );
    const orderedCaptures = publicReadCaptures(session, captured, order.capability);
    let derived: ReturnType<typeof discoverObservedPage>;
    try {
      let rows: Parameters<typeof discoverObservedPage>[3];
      if (retainedId !== undefined) rows = { readDraftId: retainedId };
      else if (observedJsonRows !== undefined) rows = { json: observedJsonRows };
      else if (observedRows !== undefined) {
        rows = {
          selection: observedRows,
          review: reviewedReadDraftInput(args.platform, args.capability),
        };
      }
      derived = discoverObservedPage(order, observedPageUrl, orderedCaptures, rows);
    } catch (error) {
      // Answer a failed path with the whole picture, so the next call fixes the evidence
      // instead of trying another path.
      const { evidence } = orderedReadEvidence({
        order,
        captures: orderedCaptures,
        rowSelection: session.publicRowRequest?.selection,
        rowUrls: session.publicRowRequest?.urls,
        review: reviewedReadDraftInput(args.platform, args.capability),
      });
      throw Error(
        (error instanceof Error ? error.message : String(error)) +
          '\nEvidence for this ordered read: ' +
          evidence.next_step +
          '\n' +
          JSON.stringify(evidence),
        { cause: error },
      );
    }
    strategy = derived.strategy;
    observedPageDraft = derived.draft;
    observedNavigationUrl = observedPageUrl;
  }
  if (strategy === undefined) {
    if (!prior) {
      throw new Error(
        `invalid_strategy: ${tool} needs the full strategy on the first call or when no matching unexpired draft is available.`,
      );
    }
    pool.getSession(args.session_id);
    strategy = prior.strategy;
    changelog ??= prior.changelog;
  }
  // Keep the original independent of any runtime stamping or normalization.
  const run = tool === TOOL_NAMES.saveStrategy ? saveStrategy : updateStrategy;
  if (tokenEntry && ongoingSaveRetries.has(tokenEntry)) {
    throw new Error(
      `invalid_strategy: ${tool} is already processing this audit token. Wait for that result.`,
    );
  }
  if (tokenEntry) ongoingSaveRetries.add(tokenEntry);
  try {
    const result = await run(
      args.platform,
      args.capability,
      structuredClone(strategy),
      changelog,
      args.session_id,
      {
        token: args.audit_token,
        answers: args.audit_answers,
        publicRead,
        observedPageDraft,
        observedNavigationUrl,
        observedRows,
        observedJsonRows,
      },
    );
    if (tokenEntry) pendingSaves.delete(tokenEntry);
    return result;
  } catch (err) {
    if (!(err instanceof SaveStrategyRejection) || !err.auditToken) throw err;
    const entry = lookupToken(err.auditToken);
    if (!entry) throw err;
    const draft = {
      readDraftId: args.read_draft_id ?? (!args.strategy ? prior?.readDraftId : undefined),
      observedPageUrl,
      observedRows,
      observedJsonRows,
      publicRead,
      tool,
      sessionId: args.session_id,
      platform: args.platform,
      capability: args.capability,
      strategy,
      changelog,
    };
    const existingDraft = pendingSaves.get(entry);
    if (existingDraft === undefined) pendingSaves.set(entry, draft);
    else if (!isDeepStrictEqual(existingDraft, draft)) pendingSaves.set(entry, null);
    if (pendingSaves.get(entry)) {
      throw new SaveStrategyRejection(
        err.message +
          '\nFor an unchanged strategy, omit its body and send the same target, session, audit_token and checklist answers. Send the full strategy for edits.',
        err.timings,
        err.auditToken,
      );
    }
    throw err;
  } finally {
    if (tokenEntry) ongoingSaveRetries.delete(tokenEntry);
  }
}

const publicReadSchema = {
  type: 'object',
  description:
    'To package an anonymous GET discovered in this session, give its purpose and the public fields the caller needs. Use a JSON pointer for a value. For HTML, point into response.extract output (title: "/title" for an extraction named title). For a list of records, give {items, fields}: items points to the list and each field points into one row. Klura builds the contract and verifies the installed read. Omit this option to reuse a saved review.',
  properties: {
    description: { type: 'string' },
    fields: {
      type: 'object',
      additionalProperties: {
        oneOf: [
          { type: 'string' },
          {
            type: 'object',
            properties: {
              items: { type: 'string', description: 'Pointer to the array' },
              fields: {
                type: 'object',
                additionalProperties: { type: 'string' },
                description: 'Output keys mapped to pointers within each row',
              },
            },
            required: ['items', 'fields'],
            additionalProperties: false,
          },
        ],
      },
    },
    examples: {
      type: 'array',
      items: { type: 'object' },
      maxItems: 4,
      description: 'Optional additional inputs already observed in this session.',
    },
  },
  required: ['description', 'fields'],
  additionalProperties: false,
};

const saveAuditAnswersSchema = {
  type: 'object',
  description:
    'Answers to the classifiers in the latest save rejection. Pass these beside audit_token.',
  properties: {
    literal_provenance: {
      type: 'object',
      description:
        'Keys are strategy field paths from the checklist (for example endpoint or body.title). Values are "static", "single_entity", {caller_input: "<param>"} or {prereq_output: "<binding>"}. Omit auto_classified fields.',
    },
    mutating_verification_required: {
      type: 'string',
      description:
        'How to verify the side effect. For a JSON receipt, use transaction-shape and name the observed confirmation field returned in the body.',
    },
    user_confirmation: {
      type: 'object',
      description:
        'When the checklist requests user confirmation, provide user_decision and the verbatim user_quote.',
    },
  },
  additionalProperties: true,
};

export const TOOL_DEFS: ToolDef[] = [
  {
    name: TOOL_NAMES.saveStrategy,
    phasePolicy: { category: 'triage_and_lift_write', allowedWhenExhaustedIn: ['lift'] },
    description:
      'Save a discovered execution strategy for a platform capability. klura stores only complete, runnable strategies on disk; iterative progress goes into the capability\'s discovery_artifact via `save_verified_expression` / `add_discovery_note` / `add_resume_pointer`, and into the platform logbook via `record_observed_capability`. On `end_drive` with no complete save, auto-synth drops a recorded-path fallback from perform_action history.\n\n**Ordered public read:** call with only `platform`, `capability` and `session_id`. Klura derives the page address and the reader from the evidence the session retained (public_read_json_rows, public_read_fields, public_read_rows, or js_eval keep_read_draft per example) and saves when one reader covers every ordered example. Otherwise it answers `evidence_incomplete` with a report per example and one `next_step`; do that step and call again. Called while driving, it ends the drive itself; a derived reader needs no triage plan and no provenance answers.\n\n**save_strategy commits the strategy file only.** It does not close the session. The session stays open until you explicitly call `end_drive`. Multi-capability sessions: save each capability, then `end_drive` to finalize. Single-capability sessions: save, persist any RE findings via `add_discovery_note` / `add_resume_pointer`, then `end_drive`. The close-time audit (re_persistence, capability_declaration_required, auto-synth, logbook flush) all live on `end_drive`.\n\nCommon save-time rejections (error message names the field; catalog here to front-load):\n  - **Pre-save audit (two-phase, token-gated)** — when a checklist needs answers the tool returns `audit_token` and the outstanding items. Echo on next call with `audit_answers` classifying every literal. The rejection envelope enumerates every classifier inline.\n  - **`user_confirmation` audit** — every save requires the user\'s explicit approval. The first call returns `items.user_confirmation.prompt_for_user` — relay it verbatim to the user, get yes/no, retry with `audit_answers.user_confirmation: {user_decision: "approve"|"reject", user_quote: "<verbatim user reply>"}`. Token binds to the strategy\'s identity slice (capability, tier, target, prereq identity, request-shape keys) — identity changes force a fresh ask; selector/value edits during probe recovery do not.\n  - **Selector self-reference** — prereq extract that reads the id already in `endpoint`/`wsUrl`. Extract from a structural source (URL regex, page global, JSON script tag).\n  - **recorded-path over observed binary WS write** — capability is liftable above recorded-path; start with `inspect_ws_frame` + `try_generator`. Persist partial progress to discovery_artifact and let end_drive auto-synth the fallback.\n  - **fetch with empty `prerequisites: []` that needs in-page cookies** — set `transport: "browser"`.\n  - **`notes.<unknown_subkey>`** — allowlisted keys: `params`, `quirks`, `auth`, `discovery` (string), `observed_capabilities[]`, `changelog`, `anchor_type`, `save_warnings`, `save_warnings_acked`.\n  - **Save-time warnings** — `unparametrized_session_id`, `unresolved_name_to_id_gap`, `entity_pinned_infra_prereq`. Either fix the strategy or ack inline via `notes.save_warnings_acked: [{kind, reason}]`. Reason required.\n  - **URL not observed in discovery network log** — pass `session_id` so the cross-reference catches recalled-from-training-data endpoints.\n  - **Enum param without grounding** — `kind: "enum"` caller_input needs `observed_values: [{value, label}...]` from captured traffic, or `source: "capability:<slug>"`.\n  - **`status` field on strategy body** — not in the schema. Iterative progress lives in the discovery_artifact, not the strategy body.',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string' },
        capability: { type: 'string' },
        strategy: {
          type: 'object',
          description:
            'Complete hand-authored strategy body, required for edits. In an ordered public browser read, omit it: Klura derives the strategy from the evidence the session retained. Klura discards any submitted top-level `runtime_meta` and stamps its own observations. `strategy` field: "fetch" | "page-script" | "recorded-path". For fetch/page-script: method, baseUrl, endpoint, headers, body. Use page-script (with `origin`) when bot-protection cookies can\'t replay outside the browser — runtime fires the fetch from inside the page. For page-script, declare `notes.anchor_type`: "module" | "protocol" | "dom" | "unknown" (default; treated as fragile). HTML reads add `response: {format: "html", extract: {name: {selector, attr?, multiple?}}}`. Auto-generated values via `generated.<name>`; reference as {{__gen.<name>}}. The canonical schema catalog inlines on every `save_strategy` rejection; anchor durability details at klura://reference#page-script-anchors.',
        },
        changelog: {
          type: 'string',
          description: 'Human-readable summary of what changed (logged to history)',
        },
        session_id: {
          type: 'string',
          description:
            'Discovery session id (REQUIRED for agent-driven saves). The session anchors the pre-save audit — URL cross-check against the captured network log, literal_provenance classifier, user_confirmation decider integration. Without it, the audit is skipped (the audit-skip path is reserved for in-process programmatic callers like auto-synth and tests, which call `saveStrategy()` directly rather than going through MCP).',
        },
        audit_token: {
          type: 'string',
          description:
            'For an unchanged body, echo this save token and the requested answers with the same target and session. Omit strategy or send the complete edited body.',
        },
        address: {
          type: 'string',
          description:
            'Ordered public read only, optional. The HTTPS page address with each caller input as a whole {{name}} path segment or query value, or just {{page_url}} when the input is the full document URL. Klura infers it from the captured example pages; pass it only when the evidence report says the addresses share no template.',
        },
        reader: {
          type: 'string',
          enum: [...DERIVED_READERS],
          description:
            'Ordered public read only, optional. Which retained evidence to save when you want to override the default order (json_rows, fields, rows, expression). Each is retained by an observation tool: public_read_json_rows, public_read_fields, public_read_rows, js_eval keep_read_draft.',
        },
        read_draft_id: {
          type: 'string',
          pattern: '^[a-f0-9]{64}$',
          description:
            'Optional. Names one retained js_eval reader when several were kept. Without a strategy body in an ordered read, it selects the expression reader. With a page-script body whose single js-eval prerequisite has an HTTPS URL and no expression, it supplies that expression.',
        },
        observed_json_rows: {
          ...jsonRowsSchema,
          description:
            'Optional override of the retained public_read_json_rows selection for an ordered read. Omit strategy and public_read.',
        },
        observed_rows: {
          ...observedRowsSchema,
          description:
            'Optional override of the retained public_read_rows selection for an ordered read. A label/link list needs one document GET; additional detail GETs require an existing reviewed route. With a reviewed strategy body, verifies its returned rows.',
        },
        observed_page_url: {
          type: 'string',
          description: 'Earlier name of `address`; accepted with the same meaning.',
        },
        public_read: publicReadSchema,
        audit_answers: saveAuditAnswersSchema,
      },
      required: ['platform', 'capability', 'session_id'],
    },
    handler: (args) => dispatchAgentSave(TOOL_NAMES.saveStrategy, args as AgentSaveArgs),
  },

  {
    name: TOOL_NAMES.updateStrategy,
    phasePolicy: { category: 'strategy_amend' },
    description:
      "Improve an ALREADY-SAVED strategy without re-discovery. Use when you have a better/enriched expression for a healthy capability (e.g. add fields to a page-script). Loads the saved strategy, applies your full replacement `strategy` body, and re-runs the SAME save-time audit + probe + commit as save_strategy (incl. user_confirmation) — an amend is held to a create's bar, so editing the JSON by hand is never needed. Load the current body via get_strategy, edit, resubmit; update_strategy drops its runtime-owned `runtime_meta` field automatically. Rejects if no saved strategy exists yet (use save_strategy to create the first one). Admissible from drive/execute — no need to re-enter lift.",
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string' },
        capability: { type: 'string' },
        strategy: {
          type: 'object',
          description:
            'Required on the first call and for edits. Full replacement strategy body (same shape save_strategy takes). This REPLACES the saved strategy for {platform, capability}; supply the complete body (load the current one via get_strategy, then edit). Any runtime_meta returned by get_strategy is ignored. Same schema/audit as save_strategy.',
        },
        changelog: {
          type: 'string',
          description: 'Human-readable summary of what changed (logged to history)',
        },
        session_id: {
          type: 'string',
          description:
            'Active session id (REQUIRED). Supplies the live audit context + the pool the post-save probe needs — the amend runs the same audit a create does, so without it the save would be unverified.',
        },
        audit_token: {
          type: 'string',
          description:
            'For an unchanged body, echo this update token and the requested answers with the same target and session. Omit strategy or send the complete edited body.',
        },
        public_read: publicReadSchema,
        audit_answers: saveAuditAnswersSchema,
      },
      required: ['platform', 'capability', 'session_id'],
    },
    handler: (args) => dispatchAgentSave(TOOL_NAMES.updateStrategy, args as AgentSaveArgs),
  },

  {
    name: TOOL_NAMES.patchStep,
    // extraPhases: the recorded_step_failed heal flow (inspect → patch_step
    // → resume_execution) fires inside an auto-execute, so the tool must be
    // admissible in the phase where the checkpoint surfaced. Precondition-
    // guarded — rejects when there is no recorded-path step to patch.
    phasePolicy: { category: 'lift_re_active', extraPhases: ['execute'] },
    description:
      'Patch a single step in a recorded-path strategy by its stable slug id. Use for step-level healing when execution fails at a specific step — update the locators, action, or value without rewriting the whole strategy. Steps carry a required `id` field (e.g. "click_send", "type_message"); pass that id as `step_id`. 404 error names the known ids in the strategy.',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string' },
        capability: { type: 'string' },
        strategy_type: { type: 'string', description: 'Strategy type (e.g. "recorded-path")' },
        step_id: {
          type: 'string',
          description:
            'Slug id of the step to patch (matches the `id` field on the recorded-path step, e.g. "click_send"). See klura://reference#recorded-path-schema.',
        },
        patch: {
          type: 'object',
          description:
            'Fields to merge into the step (e.g. {"locators": {"css": "button.new-class"}})',
        },
      },
      required: ['platform', 'capability', 'strategy_type', 'step_id', 'patch'],
    },
    handler: (args: any) =>
      patchStep(args.platform, args.capability, args.strategy_type, args.step_id, args.patch),
  },
];

// In an ordered public read the author collects evidence and the runtime decides
// what it can be saved as. A save without a body, or with only `address` and
// `reader`, is answered from that evidence: either the derived arguments of the
// one reader that covers every example, or a report naming the next step.
/** Throws the save's own rejection when an ordered read cannot be saved yet, so
 *  the runtime does not end the drive for a save that still needs a page opened. */
export async function precheckOrderedSave(args: Record<string, unknown>): Promise<void> {
  await deriveOrderedReadArguments(
    TOOL_NAMES.saveStrategy,
    args as unknown as AgentSaveArgs,
    false,
  );
}

async function deriveOrderedReadArguments(
  tool: AgentSaveTool,
  args: AgentSaveArgs,
  retry: boolean,
): Promise<AgentSaveArgs> {
  if (
    tool !== TOOL_NAMES.saveStrategy ||
    retry ||
    args.observed_page_url !== undefined ||
    args.audit_token !== undefined
  )
    return args;
  const order = activePublicReadOrder();
  if (!order) return args;
  if (args.public_read !== undefined) {
    // public_read verifies a fetch body. Alone it is neither that nor a derived save.
    if (order.capability !== args.capability || order.platform !== args.platform) return args;
    if (args.strategy !== undefined) {
      // On a browser-tier body it can never verify: say so before the audit asks for answers.
      if ((args.strategy as { strategy?: unknown }).strategy === 'fetch') return args;
      throw Error(
        'invalid_strategy: public_read discovery from captured responses needs a public GET fetch (strategy ' +
          '"fetch", method "GET", Node transport). For a browser page read, drop public_read and `strategy` and call ' +
          'save_strategy with only platform, capability and session_id.',
      );
    }
    let next = '';
    try {
      next =
        ' Evidence so far: ' +
        (await orderedEvidence(order, { ...args, public_read: undefined })).evidence.next_step;
    } catch {
      /* the remedy stands without the evidence line */
    }
    throw Error(
      'invalid_strategy: public_read verifies a `fetch` strategy for a public GET response and needs that ' +
        'strategy body in the same call. To save what a page shows, omit public_read as well: call save_strategy with only ' +
        'platform, capability and session_id.' +
        next,
    );
  }
  let setAside = '';
  if (args.strategy !== undefined) {
    if (!unverifiableOrderedBody(order, args)) return args;
    // The body cannot be verified against the order's examples, and Klura
    // derives the reader from the session's evidence anyway. Authors sent the
    // body again after being told so (40 times in 14 sessions), so set it
    // aside and derive, saying what happened.
    setAside =
      'The hand-written strategy body was set aside: an ordered browser read is derived from the evidence ' +
      'this session retained, so save_strategy needs only platform, capability and session_id. ';
    args = { ...args, strategy: undefined, audit_token: undefined, audit_answers: undefined };
  }
  const session = pool.getSession(args.session_id);
  if (
    order.capability !== args.capability ||
    order.platform !== args.platform ||
    session.platform !== order.platform ||
    session.publicReadOrderKey !== order.key ||
    session.graph !== 'discover' ||
    session.originBlockedObservations?.length ||
    (session.identity && session.identity !== 'default')
  ) {
    throw Error(
      'invalid_strategy: save_strategy without a strategy body ' +
        observedPageUrlProblem(tool, false, order, args, session) +
        '.',
    );
  }
  if (args.reader !== undefined && !(DERIVED_READERS as readonly string[]).includes(args.reader)) {
    throw Error(
      'invalid_strategy: reader must be one of ' +
        DERIVED_READERS.join(', ') +
        '. For a public GET response, send a `fetch` strategy with public_read.fields.',
    );
  }
  const { evidence, derived } = await orderedEvidence(order, args);
  if (!derived) {
    const rejection = evidenceRejection(evidence);
    // Keep the "invalid_strategy:" prefix first: callers classify on it.
    throw Error(
      setAside
        ? rejection.replace(/^invalid_strategy: /, 'invalid_strategy: ' + setAside)
        : rejection,
    );
  }
  const rows = derived.rows;
  return {
    ...args,
    observed_page_url: derived.address,
    observed_rows: rows && 'selection' in rows ? rows.selection : undefined,
    observed_json_rows: rows && 'json' in rows ? rows.json : undefined,
    read_draft_id: rows && 'readDraftId' in rows ? rows.readDraftId : undefined,
  };
}

async function orderedEvidence(
  order: PublicReadOrder,
  args: AgentSaveArgs,
): Promise<ReturnType<typeof orderedReadEvidence>> {
  const session = pool.getSession(args.session_id);
  const requests = await pool.driverFor(session.id).getInterceptedRequests(session);
  const captured = requests.map((r) => ({
    ...r,
    observed_retained_document: retainedDocumentForCapture(session, r),
    observed_public_json_rows: publishedRowsForCapture(session, r),
    observed_public_listing: listingForCapture(session, r),
    observed_public_fields: fieldsForCapture(session, r),
  }));
  return orderedReadEvidence({
    order,
    captures: publicReadCaptures(session, captured, order.capability),
    rowSelection: session.publicRowRequest?.selection,
    rowUrls: session.publicRowRequest?.urls,
    review: reviewedReadDraftInput(args.platform, args.capability),
    previewProblem: previewProblem(session),
    address: args.address,
    reader: args.reader as DerivedReader | undefined,
    rows: args.observed_rows,
    jsonRows: args.observed_json_rows,
    readDraftId: args.read_draft_id,
  });
}

/** A body sent for an ordered read with neither public_read nor a reviewed
 *  draft can never be verified against the order's examples. A fetch body
 *  still needs public_read; any other body is set aside by the caller. */
function unverifiableOrderedBody(order: PublicReadOrder, args: AgentSaveArgs): boolean {
  let session;
  try {
    session = pool.getSession(args.session_id);
  } catch {
    return false;
  }
  if (
    order.capability !== args.capability ||
    order.platform !== args.platform ||
    session.platform !== order.platform ||
    session.publicReadOrderKey !== order.key ||
    session.graph !== 'discover' ||
    !session.publicReadExamples ||
    !Object.hasOwn(session.publicReadExamples, args.capability) ||
    reviewedReadDraftInput(args.platform, args.capability)
  )
    return false;
  const tier = (args.strategy as { strategy?: unknown } | undefined)?.strategy;
  if (tier === 'fetch') {
    throw Error(
      'invalid_strategy: public_read fields are required to verify this discovery order’s public example inputs.',
    );
  }
  return true;
}

// Name the condition that failed: the agent can fix a body it sent, but not an
// order or session it was never given.
function observedPageUrlProblem(
  tool: string,
  sentBody: boolean,
  order: { platform: string; capability: string; key: string } | null | undefined,
  args: { platform: string; capability: string },
  session: {
    platform?: string;
    publicReadOrderKey?: string;
    graph?: string;
    originBlockedObservations?: unknown[];
    identity?: string;
  },
): string {
  if (tool !== TOOL_NAMES.saveStrategy) return 'is only accepted by save_strategy';
  if (sentBody) {
    return (
      'replaces the strategy body — call save_strategy again with only platform, capability and session_id ' +
      '(omit `strategy`, `public_read` and observed_page_url); Klura derives the address and reader from the evidence ' +
      'this session retained'
    );
  }
  if (!order)
    return 'needs an ordered public read for this run, and none is active — save a hand-authored `strategy` instead';
  if (order.capability !== args.capability || order.platform !== args.platform) {
    return (
      `belongs to the ordered read ${order.platform}/${order.capability} — use that platform and capability, ` +
      'or save a hand-authored `strategy`'
    );
  }
  if (
    session.platform !== order.platform ||
    session.publicReadOrderKey !== order.key ||
    session.graph !== 'discover'
  ) {
    return 'needs the session that start_session opened for this ordered read — pass that session_id';
  }
  if (session.originBlockedObservations?.length) {
    return (
      'cannot use a session where the site refused a document (HTTP 401/403/429/451 or a challenge page), ' +
      'because its captured fields are incomplete — abort this session and start a new one that opens only the ' +
      'ordered example pages'
    );
  }
  return 'reads anonymous documents only — use the default identity';
}
