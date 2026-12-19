import { retainedDocumentReview } from '../factory/public-package/discovered-page';
import {
  publishedRowCandidates,
  observePublishedRows,
  jsonRowsSchema,
  publishedRowsForCapture,
  savedPublishedRowSelection,
  publishedRowCheckpoints,
} from '../response/published-json-rows';
import {
  listingForCapture,
  retainClippedListing,
  rowSelectionFields,
  observedListingRows,
  observedRowsSchema,
  parseObservedRows,
} from '../response/public-read-rows';
import { isDeepStrictEqual } from 'node:util';
import type { CaptureEvent, HttpRequestPayload } from '../working-dir/schema';
import type { JsonValueV1 } from '../public/contracts/json';
import {
  archivedPublicFields,
  fieldsForCapture,
  observePublicFields,
  pendingFieldExamples,
} from '../response/public-read-fields';
import {
  savedOrderListings,
  savedOrderFields,
  activePublicReadOrder,
  publicReadCaptures,
} from '../working-dir/public-read-order';
import {
  followAppendedQueryRedirects,
  matchAnonymousGetCapture,
  type AnonymousGetCaptureMatch,
} from '../response/captured-body';
import { previewProblem, retainedDocumentForCapture } from '../response/retained-document';
import {
  type OrderedReadEvidence,
  orderedReadEvidence,
} from '../factory/public-package/ordered-read-evidence';
import { isSecretLeafKey } from '../gate/credential-secrets';
import { randomBytes } from 'node:crypto';
import { pool } from '../runtime-state';
import { capturePageFingerprint } from '../strategies/page-fingerprint';
import { storageStatePath } from '../strategies/storage-state';
import { ensureAccumulator, ringPush, digestArgs } from '../strategies/discovery-artifact';
import { trimA11yTree, paginateA11yTree, DEFAULT_A11Y_BUDGET } from '../response/response-size';
import type { PaginatedA11yTree } from '../response/response-size';
import type {
  InterceptedRequest,
  NetworkLogOptions,
  NetworkLogResponse,
} from '../drivers/types/network';
import { shapeNetworkLog } from '../response/network-log-shape';
import { addCapturedJsonFields } from '../response/captured-json-fields';
import { WS_FRAMES_BUFFER_CAP_RE_MODE } from '../response/ws-pin';
import { classifyRequestShape } from '../response/lookup-classifier';
import {
  recordLookupCandidate,
  recordRawCapture,
  recordParamObservation,
  deriveUiClickObservations,
  harvestLinkUrlObservations,
  savedOrderResumeLinks,
  matchingPublicOrderLinks,
  datedListingHint,
} from '../response/session-observations';
import { correlateUiAction } from '../response/action-correlator';
import { asNonEmptyBoundedString, ValidationError } from '../validators';
import { captureAndAppendForms } from './_internals';
import { checkpointCaptureJournal } from '../phases/drive/build-capture-events';
import { graphConfig, currentPhase } from '../phases/registry';
import { detectSensitiveFieldNames } from '../gate/save-warnings-sensitive-shape';
import { maybeFireSurfaceChanged } from '../phases/surface-changed';
import { readInitialNavStatus } from './start-session';
import { detectOriginBlocked } from '../phases/origin-blocked-detector';
import {
  humanVerificationField,
  type HumanVerificationRequired,
} from '../interruptions/human-verification';
import { recordOriginBlockedObservation } from '../phases/origin-blocked-observations';
import { snapVisibilityAnomalies } from '../phases/visibility';
import type { OriginBlockedAdvisory } from '../phases/origin-blocked-detector';
import type { BrowserDriver, PageOpts } from '../drivers/interface';
import type { Session } from '../drivers/types/session';
import type { SessionPhase } from '../phases/types';
import type { CheckpointEnvelope } from '../checkpoints';

/** Run the origin-blocked detector on a freshly-navigated page. Extracted
 *  from `performAction` to keep that function under the cognitive-complexity
 *  cap; returns `{}` (no field) when the detector cleared, or
 *  `{origin_blocked}` to spread into the response. A firing advisory is also
 *  recorded on the session — it is the runtime's own structural evidence that
 *  this host refused us, and `abort_session` reads it to stamp the ledger
 *  entry's provenance. */
async function snapNavigateOriginBlocked(
  driver: BrowserDriver,
  session: Session,
  pageOpts: PageOpts | undefined,
  requestedUrl: string,
  finalUrl: string,
  navStatus: number | null,
  a11yTree: string,
): Promise<{ origin_blocked?: OriginBlockedAdvisory }> {
  let iframes: ReadonlyArray<{ src: string }> = [];
  if (typeof driver.listTopLevelIframes === 'function') {
    iframes = await driver.listTopLevelIframes(session, pageOpts).catch(() => []);
  }
  const advisory = detectOriginBlocked({
    requestedUrl,
    finalUrl,
    navStatus,
    a11yTree,
    iframes,
    connectEnabled: pool.connectEnabled,
  });
  if (!advisory) return {};
  recordOriginBlockedObservation(session, advisory);
  return { origin_blocked: advisory };
}

export interface ActionResult {
  ordered_public_read?: Awaited<ReturnType<typeof inspectOrderedReadUrls>>;
  ordered_read_hint?: string;
  links_matching_requested_inputs?: ReturnType<typeof matchingPublicOrderLinks>;
  dated_listing_hint?: ReturnType<typeof datedListingHint>;
  linked_detail_hint?: string;
  listing_observation?: { status: 'retained'; rows: number } | { status: 'incomplete' };
  typing_hint?: string;
  a11yTree: string;
  a11y_total_chars: number;
  a11y_truncated: boolean;
  url: string;
  /**
   * Open sub-pages observed for this session at response time, in the order
   * they opened. Each entry is `{id, url, title?, openerId, openedAt,
   * closedAt?}`. A click that triggered a popup shows up here as a new entry;
   * the agent reads `id` to address the popup in subsequent calls
   * (`perform_action(..., page: 'popup-1')`). Closed popups stay in the list
   * with `closedAt` set so handle ids stay stable, but the agent should not
   * target them — the runtime will reject the call.
   *
   * Omitted from the response when no popup has ever been observed (the
   * common case), to keep the typical perform_action response unchanged.
   */
  subPages?: Array<{
    id: string;
    url: string;
    title?: string;
    openerId: string;
    openedAt: number;
    closedAt?: number;
  }>;
  _storage_state?: {
    persisted: false;
    code: 'storage_state_save_failed';
  };
  /**
   * Pending-checkpoint envelope when the action's resulting navigation
   * crossed to a path-distinct surface that no triage plan covers.
   * The next tool call must echo `checkpoint_token` via `ack_checkpoint`
   * (gate framework). Resolution path: agent re-enters triage and submits
   * a defense-surface plan for the new surface.
   */
  _checkpoint?: CheckpointEnvelope;
  /** HTTP status of the navigate response. Present only on
   *  `action: "navigate"` calls when the driver captured a status for
   *  the new URL. Mirrors `start_session.nav_status` so agents don't
   *  need a follow-up `get_network_log` to learn the navigate landed on
   *  a 4xx/5xx — the `origin_blocked` decision is one round earlier. */
  nav_status?: number | null;
  /** Origin-blocked advisory for the post-navigate landing. Mirrors
   *  `start_session.origin_blocked`. Surfaced inline at the moment the
   *  agent decides whether to abort or pivot — without it the agent
   *  burns a session arriving at a conclusion start_session would have
   *  short-circuited. Only fires on `action: "navigate"`. */
  human_verification?: HumanVerificationRequired;
  origin_blocked?: OriginBlockedAdvisory;
  /** Annotate-by-exception list of interactive nodes that aren't plainly
   *  visible on the post-action page. Always populated when the action
   *  returns a tree (`returnTree !== false`); empty when every interactive
   *  element is cleanly clickable. Same shape as `start_session.visibility_anomalies`.
   *  See `runtime/src/phases/visibility.ts` for the codes. */
  visibility_anomalies?: ReadonlyArray<{
    role: string;
    name: string;
    _v: 'o' | 'f' | 's';
  }>;
  /** Current FSM phase after this action. A click can auto-transition
   *  DRIVE→TRIAGE (a navigation crossing to an unplanned surface); stamping
   *  the phase here lets the agent see the move on the action that triggered
   *  it, instead of discovering it via the next call's tool_not_admissible. */
  phase?: SessionPhase;
}

/**
 * Resolve a `page` parameter against the session's tracked sub-pages. Returns
 * the canonical handle (`'main'` or a `popup-N` id) on success; throws an
 * `invalid_action` error citing the open handles when the requested handle is
 * unknown or already closed. Used by `performAction` (and other page-aware
 * tools) so the agent gets a single consistent rejection shape.
 */
/**
 * Second-stage map-mode consent for SENSITIVE-shape surfaces. The session-wide
 * `mapGateAcked` covers ordinary mutating actions, but a surface whose captured
 * form carries card / cvv / ssn / bank / password fields must re-prompt even
 * after that ack — submitting a real payment / credential / account change is
 * exactly what observe-only map mode must not do silently. Returns the rejection
 * message to throw (and stages the consent nonce), or null when there's nothing
 * sensitive in scope / consent was already granted. Detection is over structural
 * FIELD NAMES (crisp), never page prose.
 */
function buildSensitiveActionConsent(
  session: Session,
  action: string,
  selector: string,
  sessionId: string,
): string | null {
  if (!graphConfig(session).gateMutatingActions) return null;
  if (!MUTATING_MAP_GATE_ACTIONS.has(action)) return null;
  if (session.sensitiveActionAcked === true) return null;
  const formFields = (session.domFormsObserved ?? []).flatMap((f) => f.fields);
  const sensitive = detectSensitiveFieldNames(formFields);
  if (sensitive.length === 0) return null;

  if (!session.pendingActionConsents) session.pendingActionConsents = new Map();
  const nonce = randomBytes(2).toString('hex');
  session.pendingActionConsents.set(nonce, { action, selector, sensitive: true });
  return [
    'invalid_action: sensitive_action_consent_required',
    '',
    `This map surface carries sensitive-shape form fields (${sensitive.join(', ')}). A mutating ` +
      `action here could submit a real payment / credential / account change on the user's behalf — ` +
      `which observe-only map mode must NOT do silently, even though general map consent was already ` +
      `granted. This second-stage gate is separate from the session-wide ack.`,
    '',
    'Only ack if the user explicitly authorized acting on this sensitive surface:',
    '  ack_checkpoint({',
    `    session_id: "${sessionId}",`,
    `    checkpoint_token: "${nonce}",`,
    '    user_response: "<one sentence: the user authorized THIS specific sensitive action>"',
    '  })',
    '',
    'To decline (the safe default for exploration): ' +
      'ack_checkpoint({session_id, checkpoint_token, cancelled: true, reason: "<why>"}).',
  ].join('\n');
}

/**
 * Fold framenavigated-buffer entries (click / submit / SPA route changes the
 * explicit-navigate path doesn't see) into both `domNavigations` (url_graph edge
 * attribution) and `visitedUrls` (so `paths_visited_this_session` reflects
 * click-driven navigation, not just explicit `navigate` calls).
 */
function recordPendingNavigations(
  session: Session,
  pending: ReadonlyArray<{
    at: number;
    url: string;
    title?: string;
    via?: 'pushState' | 'replaceState' | 'popstate' | 'hashchange';
  }>,
  action: string,
): void {
  if (pending.length === 0) return;
  if (!session.domNavigations) session.domNavigations = [];
  let derivedVia: 'click' | 'submit' | 'nav';
  if (action === 'click') derivedVia = 'click';
  else if (action === 'type' || action === 'key_press' || action === 'fill_editor')
    derivedVia = 'submit';
  else derivedVia = 'nav';
  session.visitedUrls ??= [];
  for (const p of pending) {
    session.domNavigations.push({
      at: p.at,
      url: p.url,
      ...(p.title ? { title: p.title } : {}),
      via: p.via ?? derivedVia,
    });
    if (typeof p.url === 'string' && p.url && p.url !== 'about:blank') {
      session.visitedUrls.push(p.url);
    }
  }
}

export function resolvePageHandle(
  session: import('../drivers/types/session').Session,
  page?: string,
): string {
  if (page === undefined || page === '' || page === 'main') return 'main';
  const list = session.subPages ?? [];
  const entry = list.find((p) => p.id === page);
  if (!entry) {
    const openIds = list.filter((p) => !p.closedAt).map((p) => p.id);
    const known = openIds.length > 0 ? openIds.join(', ') : '<none open>';
    throw new Error(
      `invalid_action: unknown page handle ${JSON.stringify(page)}. ` +
        `Allowed: "main" (the page the session opened with) or one of [${known}]. ` +
        `Sub-page handles appear in tool responses as session.subPages[].id when a click ` +
        `or navigation opens a popup or new tab.`,
    );
  }
  if (entry.closedAt !== undefined) {
    throw new Error(
      `invalid_action: page handle ${JSON.stringify(page)} is closed (closedAt=${entry.closedAt}). ` +
        `Closed popups are kept in session.subPages so handle ids stay stable, but cannot be ` +
        `addressed. Pick another open page or "main".`,
    );
  }
  return entry.id;
}

// Mine candidate selectors from a Playwright ariaSnapshot string. The
// snapshot uses YAML-ish lines like `- searchbox "Search members by name"`
// or `- button "Submit"`; we extract role+name pairs (or bare roles) and
// rank by token overlap with the failed selector so the most relevant
// candidates float to the top. Returned in klura's a11y dialect so the
// agent can paste a hint line straight into the next perform_action call.
// Mutating action kinds that trigger the map-mode consent gate. Excludes
// read-only actions (navigate, scroll, wait) and the keyboard-shortcut
// surface (key_press fires after focus, doesn't directly select what changes
// — but it CAN submit a form via Enter, so it stays in). Mirrors the set in
// session-obligations.ts MUTATING_ACTIONS.
const MUTATING_MAP_GATE_ACTIONS = new Set(['click', 'type', 'fill_editor', 'key_press', 'select']);

// Plain text-shaped input types where typing only mutates local DOM state
// (the browser holds the value in memory until form submit). Excludes
// password (sensitive — keep the gate so the agent acknowledges intent),
// file (selecting a file is a real action), hidden (typing into hidden
// fields is an injection-shaped move), checkbox/radio (these flip state),
// and submit/image/button/reset (these aren't typed into anyway).
const SAFE_TEXT_INPUT_TYPES = new Set([
  'text',
  'search',
  'email',
  'url',
  'tel',
  'number',
  'date',
  'datetime-local',
  'time',
  'week',
  'month',
  'color',
  'range',
]);

// Decide whether a mutating action's HTML semantics make it structurally
// safe enough to skip the map-mode consent gate. Structural signals only
// (tag, input.type, form.method, href shape) — NOT name/text/aria patterns,
// which would re-introduce the brittle keyword matching the gate moved away
// from. When the driver can't introspect (returns null), default to gating
// (safer to ask than to silently mutate).
async function isStructurallySafeMapAction(
  driver: import('../drivers/interface').BrowserDriver,
  session: import('../drivers/types/session').Session,
  action: string,
  selector: string,
): Promise<boolean> {
  let target: Awaited<
    ReturnType<import('../drivers/interface').BrowserDriver['inspectActionTarget']>
  >;
  try {
    target = await driver.inspectActionTarget(session, selector);
  } catch {
    return false;
  }
  if (!target) return false;
  if (action === 'click') {
    if (target.submitLike) return false;
    if (target.formaction !== null) return false;
    // Disclosure toggles (aria-expanded / aria-controls / <summary>) flip
    // local UI state, never commit server state — exempt so map-mode agents
    // can expand sections without per-toggle acks. submitLike / formaction
    // guards above run first.
    if (target.isDisclosureToggle) return true;
    if (target.tag !== 'a') return false;
    if (target.onclick !== null) return false;
    const href = target.href;
    if (!href) return false;
    const hrefLower = href.trim().toLowerCase();
    if (hrefLower.startsWith('javascript:')) return false;
    return true;
  }
  if (action === 'type' || action === 'fill_editor') {
    // Typing only mutates local DOM state; the actual server-side mutation
    // happens at form submit, which fires through `click` on a submit-like
    // element (or `key_press: "Enter"`) — both of which gate separately.
    if (target.tag === 'textarea') return true;
    if (target.tag === 'input' && SAFE_TEXT_INPUT_TYPES.has(target.inputType)) return true;
    return false;
  }
  return false;
}

/**
 * When the supplied selector is neither valid CSS nor a klura a11y form,
 * playwright surfaces "is not a valid selector" inside a SyntaxError.
 * Agents have been inventing pseudo-shorthands like `link:Inbox`
 * thinking it's a klura dialect — this hint names the structural
 * mismatch and points at the closest valid form. Empty string when
 * the trace doesn't carry the pattern. Exported for unit tests.
 */
export function buildInvalidSelectorDialectHint(msg: string, selector: string): string {
  if (!/is not a valid selector/i.test(msg)) return '';
  return (
    `\n\nYour selector \`${selector}\` is not valid CSS AND not a klura a11y form. ` +
    `klura accepts two dialects:\n` +
    `  - **a11y role+name** (the canonical klura form): \`role "name"\` — e.g. \`button "Submit"\`, \`link "Inbox"\`, \`textbox "Search"\` (note the space and double-quotes around the name).\n` +
    `  - **a11y role+attr**: \`role[attr="value"]\` — e.g. \`searchbox[name="q"]\`, \`button[aria-label="Close"]\`.\n` +
    `  - **standard CSS**: same shapes you'd use in querySelector — \`button.primary\`, \`#login\`, \`[data-testid="submit"]\`.\n` +
    `If you wrote \`role:name\` or \`role-name\`, that's not valid in either dialect. Pick the role+name form (role + space + double-quoted name) from the closest-candidates list below.`
  );
}

/**
 * When playwright's click trace ends in "...from <X> subtree intercepts
 * pointer events", a page overlay is sitting on top of the target — a
 * cookie banner, modal, or fullscreen consent dialog. Returns a structural
 * hint naming the intercepting element and the dismiss-first move order;
 * empty string when the trace doesn't carry that pattern. Exported for
 * unit tests; also called inline by the click failure path.
 */
export function buildOverlayInterceptHint(msg: string): string {
  // The trace usually carries a closing tag + truncation between the opening
  // tag and the "subtree intercepts" marker (e.g. `<div class="overlay">…</div> subtree…`),
  // so allow arbitrary content (including newlines) between the captured tag
  // and the marker. Lazy match so we stop at the first marker, not the last.
  const m = /from\s+<([^>]+)>[\s\S]*?subtree intercepts pointer events/.exec(msg);
  if (!m) return '';
  const interceptor = m[1] ?? '<unknown overlay>';
  return (
    `\n\nA page overlay is intercepting clicks (intercepting element: \`<${interceptor}>\`). ` +
    `If this is a regular dismissible banner or dialog, try in order:\n` +
    `  1. \`perform_action({session_id: "<session>", action: "key_press", selector: "", text: "Escape"})\` — closes most modals.\n` +
    `  2. If Escape doesn't dismiss: scan the a11y tree for a Decline / Close / Reject / Got it / Allow button and click it.\n` +
    `  3. Then retry your original click.\n` +
    `\nIf the overlay asks for login or security verification, use the normal interactive flow with a human or report the blocker.`
  );
}

function mineSelectorCandidatesFromA11yTree(tree: string, failedSelector: string): string[] {
  const ROLE_TOKENS = new Set([
    'button',
    'textbox',
    'searchbox',
    'link',
    'checkbox',
    'radio',
    'combobox',
    'heading',
    'img',
    'tab',
    'switch',
    'slider',
    'spinbutton',
    'menuitem',
    'option',
    'dialog',
    'navigation',
    'main',
    'form',
    'list',
    'listitem',
    'table',
    'row',
    'cell',
    'menu',
    'tablist',
    'tabpanel',
    'tree',
    'treeitem',
    'group',
    'article',
    'log',
    'tooltip',
    'status',
  ]);
  const failedTokens = new Set(
    failedSelector
      .toLowerCase()
      .match(/[a-z0-9]+/g)
      ?.filter((t) => t.length >= 2) ?? [],
  );
  const candidates: { selector: string; score: number; order: number }[] = [];
  const seen = new Set<string>();
  let order = 0;
  for (const rawLine of tree.split('\n')) {
    const line = rawLine.replace(/^[\s-]+/, '').trim();
    if (!line) continue;
    const m = /^([a-z]+)(?:\s+"([^"]+)")?/.exec(line);
    if (!m || !m[1] || !ROLE_TOKENS.has(m[1])) continue;
    const role = m[1];
    const name = m[2];
    const sel = name ? `${role} "${name}"` : role;
    if (seen.has(sel)) continue;
    seen.add(sel);
    let score = 0;
    const candTokens = sel.toLowerCase().match(/[a-z0-9]+/g) ?? [];
    for (const t of candTokens) if (failedTokens.has(t)) score += 1;
    candidates.push({ selector: sel, score, order: order++ });
  }
  candidates.sort((a, b) => b.score - a.score || a.order - b.order);
  return candidates.map((c) => c.selector);
}

// key_press fires on the focused element and has no target selector — its key
// name rides `value`. Validate it's present and isn't a selector pasted into
// the key slot (e.g. `textbox[placeholder="Search"]`): keyboard.press would
// otherwise throw a cryptic "Unknown key" downstream. Throws with a concrete
// fix-path on misuse.
function assertKeyName(value: string | undefined): asserts value is string {
  if (!value)
    throw new Error(
      'key_press requires text with the key name, e.g. {action: "key_press", selector: "", text: "Escape"}',
    );
  if (/[[\]=]/.test(value) || /\s\s+/.test(value)) {
    throw new Error(
      `key_press takes a keyboard name (e.g. "Enter", "Tab", "Escape", "Control+End") and fires on the currently-focused element — it has no target-element arg. You passed ${JSON.stringify(value)} as the key, which looks like a selector.\n\nIf you want to send a key to a specific field, use two steps:\n  1. perform_action({action: "click", selector: ${JSON.stringify(value)}})   // focuses it\n  2. perform_action({action: "key_press", selector: "", text: "Enter"})    // presses on focused field\n\nOr if you meant to type text into it:\n  perform_action({action: "type", selector: ${JSON.stringify(value)}, value: "<text>"})\n\nOr to just click it:\n  perform_action({action: "click", selector: ${JSON.stringify(value)}})`,
    );
  }
}

function validateActionInput(action: string, selector: string, value: string | undefined): void {
  // Validate inputs through the centralized validator layer
  try {
    // Action must be a known string (validated against switch cases below)
    if (typeof action !== 'string' || action.length === 0) {
      throw new ValidationError('action', 'must be a non-empty string');
    }
    // key_press fires on the focused element and has no target selector — its
    // key name rides `value`. Every other action needs a non-empty selector.
    if (action !== 'key_press') {
      asNonEmptyBoundedString(selector, 'selector');
    }
    if (value !== undefined) {
      asNonEmptyBoundedString(value, 'value');
    }
  } catch (e) {
    if (e instanceof ValidationError) {
      throw new Error(`invalid_action: ${e.message}`, { cause: e });
    }
    throw e;
  }
}

function assertDebuggerNotPaused(driver: BrowserDriver, session: Session): void {
  const pause = driver.getDebuggerPauseState(session);
  if (pause) {
    let loc = '<unknown location>';
    if (pause.location) {
      const functionName = pause.location.function_name
        ? ` in ${pause.location.function_name}`
        : '';
      loc = `${pause.location.file}:${pause.location.line}${functionName}`;
    }
    const bps =
      pause.breakpoint_ids.length > 0 ? ` (breakpoint ${pause.breakpoint_ids.join(', ')})` : '';
    throw new Error(
      `debugger_paused: cannot perform_action while the main thread is paused at ${loc}${bps}. ` +
        `Inspect with get_frame_scope / evaluate_on_frame (these work while paused), then call resume or step to continue, ` +
        `or remove_breakpoint + resume to disarm before driving the page again.`,
    );
  }
}

function mapGateConsentMessage(
  sessionId: string,
  nonce: string,
  action: string,
  selector: string,
  value: string | undefined,
): string {
  const targetDescription =
    value && value.length > 0 && action !== 'click'
      ? `${action} ${JSON.stringify(value)} into ${JSON.stringify(selector)}`
      : `${action} on ${JSON.stringify(selector)}`;
  const lines: string[] = [];
  lines.push('invalid_action: action_consent_required');
  lines.push('');
  lines.push(
    `Map-mode requires a one-time consent before any mutating action this session. ` +
      `You're about to ${targetDescription}.`,
  );
  lines.push('');
  lines.push(
    "Map mode is for observing what a platform can do, not acting on the user's account. " +
      'Before acking, confirm this site is one you intend to map (no transactions, no account ' +
      "state changes, no sends on the user's behalf). The ack covers the WHOLE session — " +
      'subsequent clicks / types / submits will fire without re-prompting.',
  );
  lines.push('');
  lines.push('To approve and unlock the session for mapping:');
  lines.push('  ack_checkpoint({');
  lines.push(`    session_id: "${sessionId}",`);
  lines.push(`    checkpoint_token: "${nonce}",`);
  lines.push(
    '    user_response: "<one sentence: what you intend to map and why this is exploratory>"',
  );
  lines.push('  })');
  lines.push('');
  lines.push(
    "If this action would mutate state in a way you don't want to authorize, cancel: " +
      'ack_checkpoint({session_id, checkpoint_token, cancelled: true, reason: "<why>"}). ' +
      'The session-wide ack is NOT granted; the next mutating action will prompt again.',
  );
  return lines.join('\n');
}

interface PerformedAction {
  action: string;
  selector: string;
  value: string | undefined;
  actionAt: number;
  textFormSubmit: true | undefined;
  clickA11yName: string | null;
}

function recordPerformedAction(session: Session, performed: PerformedAction): void {
  const { action, selector, value, actionAt, textFormSubmit, clickA11yName } = performed;
  if (
    action === 'navigate' ||
    action === 'click' ||
    action === 'type' ||
    action === 'fill_editor' ||
    action === 'select' ||
    action === 'key_press'
  ) {
    if (!session.performActionHistory) session.performActionHistory = [];
    const record: import('../drivers/types/session').PerformActionRecord = {
      at: actionAt,
      action,
    };
    if (action === 'navigate') {
      record.url = selector;
    } else if (action === 'key_press') {
      record.key = selector;
    } else {
      record.selector = selector;
    }
    if (value !== undefined) record.value = value;
    if (textFormSubmit) record.textFormSubmit = true;
    // Stash the clicked element's accessible name on the record so the
    // action-correlator can surface a human-visible label when it pairs
    // this click with a subsequent XHR. Falls through to selector-string
    // when a11y-name resolution returned null.
    if (clickA11yName !== null) {
      record.locators = { name: clickA11yName };
    }
    session.performActionHistory.push(record);
    // Track whether the agent did real mutating work on the current
    // (path-tracked) surface. Drives the DRIVE-phase `surface_changed`
    // detection so the agent gets re-triaged ONLY when leaving a surface
    // they actually interacted with — pure landing→linked-page navigation
    // doesn't kick anyone into TRIAGE.
    if (action !== 'navigate' && MUTATING_MAP_GATE_ACTIONS.has(action)) {
      session.priorSurfaceHadMutation = true;
    }
  }
}

export async function performAction(
  sessionId: string,
  action: string,
  selector: string,
  value?: string,
  opts: { returnTree?: boolean; replace?: boolean; page?: string } = {},
): Promise<ActionResult> {
  validateActionInput(action, selector, value);
  const session = pool.getSession(sessionId);
  const driver = pool.driverFor(sessionId);
  // Resolve the optional `page` handle against `session.subPages` first so
  // an unknown popup id rejects with a clean shape error before the action
  // dispatch path runs. Default ('main') leaves all calls untouched.
  const pageHandle = resolvePageHandle(session, opts.page);
  const pageOpts = pageHandle === 'main' ? undefined : { page: pageHandle };

  // Fail-fast when the debugger is paused. Playwright locator ops need the main
  // thread; a paused-at-breakpoint page blocks every fill / click / type until
  // the 5s timeout fires, and the agent loops against that error instead of
  // realizing the pause is the cause. Surface the pause location + resolution
  // options in the error so the next tool call is evaluate_on_frame / resume /
  // remove_breakpoint rather than another doomed perform_action.
  assertDebuggerNotPaused(driver, session);

  // Map-mode pre-action consent gate. Map-mode sessions are surface-discovery
  // — the agent should observe what a platform CAN do, not act on the user's
  // account. Once-per-session ack: the FIRST mutating perform_action raises
  // the consent prompt; on approve, the session flips `mapGateAcked = true`
  // and every subsequent mutating action admits without re-prompting. Single
  // commitment moment, no per-(action, selector) bookkeeping — the prior
  // shape produced ack-loops on sites with cookie banners + product clicks
  // + UI exploration where each new selector re-prompted.
  //
  // Mechanics: 4-char hex nonce when prompting. ack_checkpoint validates,
  // demands a non-empty user_response, flips the session bool. Cancel path:
  // ack_checkpoint({cancelled: true, reason}) — no flip; bool stays false
  // and the next mutating action prompts fresh.
  if (graphConfig(session).gateMutatingActions && MUTATING_MAP_GATE_ACTIONS.has(action)) {
    if (!session.pendingActionConsents) session.pendingActionConsents = new Map();
    if (
      session.mapGateAcked !== true &&
      !(await isStructurallySafeMapAction(driver, session, action, selector))
    ) {
      const nonce = randomBytes(2).toString('hex'); // 4 hex chars
      session.pendingActionConsents.set(nonce, { action, selector });
      throw new Error(mapGateConsentMessage(sessionId, nonce, action, selector, value));
    }
  }

  // Second-stage consent: a sensitive-shape surface re-prompts even after the
  // session-wide map ack (see buildSensitiveActionConsent).
  const sensitiveConsent = buildSensitiveActionConsent(session, action, selector, sessionId);
  if (sensitiveConsent !== null) throw new Error(sensitiveConsent);

  // Stamp the action's wall-clock time BEFORE dispatching — drivers await
  // navigation / settle inside click/type/etc, and captured XHRs land with
  // timestamps earlier than the driver call returns. If we stamped `at`
  // after await, every click→XHR correlation would see `click.at >
  // request.timestamp` and skip. Sampling before dispatch puts the click
  // timestamp strictly before any XHR it triggers.
  const actionAt = Date.now();
  let clickA11yName: string | null = null;
  let textFormSubmit: true | undefined;
  let typingResult: 'appended' | undefined = undefined;
  // Wrap selector-based driver calls so a Playwright locator timeout
  // surfaces the actual a11y candidates on the page. Without this, weak
  // models loop on the same wrong selector — they have no signal to
  // self-correct beyond "Timeout 5000ms exceeded waiting for locator(...)".
  // Paired with a repeat-selector guard: re-issuing a recently-failed
  // (action, selector) is rejected before dispatch so a stuck model can't
  // burn a fresh 5s timeout per attempt.
  const REPEAT_SELECTOR_WINDOW_MS = 60_000;
  const REPEAT_SELECTOR_MAX_ENTRIES = 5;
  const recordFailedSelector = (): void => {
    if (!session.recentFailedSelectors) session.recentFailedSelectors = [];
    session.recentFailedSelectors.push({ action, selector, at: Date.now() });
    if (session.recentFailedSelectors.length > REPEAT_SELECTOR_MAX_ENTRIES) {
      session.recentFailedSelectors.splice(
        0,
        session.recentFailedSelectors.length - REPEAT_SELECTOR_MAX_ENTRIES,
      );
    }
  };
  const buildSelectorHint = async (): Promise<string> => {
    try {
      const tree = await driver.getAccessibilityTree(session, pageOpts);
      const candidates = mineSelectorCandidatesFromA11yTree(tree, selector);
      if (!candidates.length) return '';
      return (
        `\n\nselector ${JSON.stringify(selector)} matched nothing on this page. ` +
        `Closest a11y-tree candidates (use the role+name form directly):\n` +
        candidates
          .slice(0, 5)
          .map((c) => `  - ${c}`)
          .join('\n') +
        `\n\nklura selector dialects: a11y role syntax (\`textbox\`, \`button "Submit"\`), ` +
        `role+attr (\`searchbox[name="..."]\`), CSS, and \`:!nth(N)\` to disambiguate.`
      );
    } catch {
      return '';
    }
  };
  const SELECTOR_ACTIONS = new Set(['click', 'type', 'fill_editor', 'select']);
  if (SELECTOR_ACTIONS.has(action) && session.recentFailedSelectors?.length) {
    const now = Date.now();
    const dupe = session.recentFailedSelectors.find(
      (e) =>
        e.action === action && e.selector === selector && now - e.at < REPEAT_SELECTOR_WINDOW_MS,
    );
    if (dupe) {
      const hint = await buildSelectorHint();
      throw new Error(
        `repeat_failed_selector: ${action}(${JSON.stringify(selector)}) failed ` +
          `${Math.round((now - dupe.at) / 1000)}s ago and is being re-issued without change. ` +
          `Pick a different selector — re-issuing the same one will keep failing the same way.${hint}`,
      );
    }
  }
  const withSelectorHelp = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/Timeout.*exceeded|waiting for locator|is not a valid selector/i.test(msg)) throw err;
      recordFailedSelector();
      const dialectHint = buildInvalidSelectorDialectHint(msg, selector);
      const overlay = buildOverlayInterceptHint(msg);
      // Dialect mismatch is highest priority — fixes the root cause. Then
      // overlay-intercept (the click was valid but blocked). Otherwise fall
      // back to closest-candidates from the a11y tree.
      let hint: string;
      if (dialectHint) hint = dialectHint + (await buildSelectorHint());
      else if (overlay) hint = overlay;
      else hint = await buildSelectorHint();
      // Visibility evidence: always append concrete visibility info from a
      // post-failure snap. Even when one of the other hints fired (overlay-
      // intercept named the cover, dialect was off, selector was stale), the
      // visible-only list tells the agent what else they CAN click right now
      // — saves a follow-up get_a11y_tree call when the right move is to
      // dismiss-then-retry against a visible element. Costs ~10-30 ms on a
      // failure path that's already slow; worth it.
      const visibilityHint = await buildVisibilityFailureHint();
      throw new Error(msg + hint + visibilityHint, { cause: err });
    }
  };
  const buildVisibilityFailureHint = async (): Promise<string> => {
    try {
      const anomalies = await snapVisibilityAnomalies(driver, session);
      // No data → silent. Visibility info is best-effort context, never a
      // hard failure axis.
      if (anomalies.length === 0) return '';
      const overlapped = anomalies.filter((a) => a._v === 'o');
      const belowFold = anomalies.filter((a) => a._v === 'f' || a._v === 's');
      const lines: string[] = [];
      lines.push(`\n\nVisibility snap (post-failure):`);
      lines.push(
        `  ${overlapped.length} overlapped (covered by another element), ` +
          `${belowFold.length} below-fold / off-screen.`,
      );
      if (overlapped.length > 0) {
        const sample = overlapped.slice(0, 5).map((a) => {
          const name = a.name ? ` "${a.name}"` : '';
          return `    - ${a.role}${name} _v: o`;
        });
        lines.push(`  Sample overlapped:`);
        lines.push(...sample);
      }
      lines.push(
        `  If your target appears overlapped, dismiss the covering element first. If your ` +
          `target appears below-fold, scroll it into view. Full visibility info is on every ` +
          `get_a11y_tree response under \`visibility_anomalies\`.`,
      );
      return lines.join('\n');
    } catch {
      return '';
    }
  };
  switch (action) {
    case 'navigate':
      // Top-level navigation always targets the main page — popups don't
      // navigate via this tool path; agents drive popup URL changes by
      // clicking links in the popup, not by replacing its document.
      await clearOrderedReadCookies(driver, session, selector, pageOpts);
      await driver.navigate(session, selector);
      break;
    case 'click': {
      const clickResult = await withSelectorHelp(() => driver.click(session, selector, pageOpts));
      textFormSubmit = clickResult?.textFormSubmit;
      if (clickResult && typeof clickResult === 'object' && typeof clickResult.name === 'string') {
        clickA11yName = clickResult.name;
      }
      break;
    }
    case 'type':
      if (!value) throw new Error('type action requires a value');
      typingResult = await withSelectorHelp(() =>
        driver.type(session, selector, value, {
          replace: opts.replace === true,
          ...(pageOpts ?? {}),
        }),
      );
      break;
    case 'fill_editor':
      if (!value) throw new Error('fill_editor action requires a value');
      await withSelectorHelp(() => driver.fillEditor(session, selector, value, pageOpts));
      break;
    case 'select':
      if (!value) throw new Error('select action requires a value');
      await withSelectorHelp(() => driver.select(session, selector, value, pageOpts));
      break;
    case 'mouse_click': {
      const mc = selector.split(',').map(Number);
      await driver.mouseClick(session, mc[0] ?? 0, mc[1] ?? 0, pageOpts);
      break;
    }
    case 'mouse_drag': {
      const from = selector.split(',').map(Number);
      const to = (value ?? '').split(',').map(Number);
      await driver.mouseDrag(session, from[0] ?? 0, from[1] ?? 0, to[0] ?? 0, to[1] ?? 0, pageOpts);
      break;
    }
    case 'key_press':
      assertKeyName(value);
      await driver.keyPress(session, value, pageOpts);
      break;
    case 'scroll': {
      const sp = selector.split(',').map(Number);
      const sd = (value ?? '0,0').split(',').map(Number);
      await driver.scroll(session, sp[0] ?? 0, sp[1] ?? 0, sd[0] ?? 0, sd[1] ?? 0, pageOpts);
      break;
    }
    default:
      throw new Error(`Unknown action: ${action}`);
  }

  // Persist this action on the session so end_drive auto-synthesis can
  // replay it as a recorded-path step. Only record actions that map cleanly to
  // recorded-path steps — skip mouse-level primitives (mouse_click, mouse_drag,
  // scroll) which have no durable replay value on warm runs since they depend
  // on pixel coordinates.
  recordPerformedAction(session, {
    action,
    selector,
    value,
    actionAt,
    textFormSubmit,
    clickA11yName,
  });

  // Short settle — action-event handlers that mutate the DOM (React state
  // flushes, click handlers that fire off an XHR, etc.) typically finish in
  // well under 200ms. The old 500ms default was a safety margin that cost ~10s
  // across a 20-round discovery flow. Most sites are fine on 150ms; tests still
  // pass, warm execute latency drops meaningfully.
  await driver.delay(session, 150);

  // a11y tree is typically 2-4s on heavy DOMs (large SPA chats / dashboards) — a
  // meaningful chunk of per-round latency when the agent's next call is going
  // to be `get_network_log` or `get_screenshot` anyway. Callers that know they
  // won't use the tree can pass `returnTree: false` to skip the tree read; url
  // is cheap and always returned.
  const currentUrl = await driver.getUrl(session, pageOpts).catch(() => '');

  // Surface-map: explicit navigate produces a dom_navigation event tagged
  // `via:'nav'`. Click-driven SPA route changes and form-submit navigations
  // are captured by `driver.consumePendingNavs` below — the playwright
  // driver listens on `framenavigated` and buffers main-frame URL changes
  // that weren't already attributed to an explicit `driver.navigate`.
  if (action === 'navigate') {
    if (!session.domNavigations) session.domNavigations = [];
    session.domNavigations.push({
      at: actionAt,
      url: currentUrl || selector,
      via: 'nav',
    });
  }

  // Drain the framenavigated buffer regardless of action — clicks, form
  // submits, and key_press(Enter) on a form all routinely trigger SPA route
  // changes that the explicit-navigate path doesn't see. Tag each entry
  // with a `via` derived from the action that triggered the surrounding
  // tool call so the url_graph edge attribution reflects what the agent
  // actually did.
  const pending = await driver.consumePendingNavs(session).catch(() => []);
  recordPendingNavigations(session, pending, action);

  // Snapshot any <form> currently in the DOM. Per-action capture covers
  // SPA route changes that introduced new forms (modal open, navigation,
  // dynamic form injection). foldFormsIntoLogbook dedups at flush time
  // by (url, action, method).
  await captureAndAppendForms(session, driver);

  // Durability checkpoint: snapshot the (now response-enriched) capture stream
  // to the session journal so a crash/max_turns before end_drive still recovers
  // this session's archive. No-op on graphs that don't journal (warm/execute).
  // When an ordered listing is opened again, only its new document may supply
  // rows. Refresh the selected anchors before the normal journal checkpoint.
  let listingObservation: ActionResult['listing_observation'];
  let selectedListing: Awaited<ReturnType<typeof retainClippedListing>>;
  const requestedRows = session.publicRowRequest;
  const rowOrder = requestedRows && activePublicReadOrder();
  if (
    requestedRows &&
    rowOrder &&
    !pageOpts?.page &&
    requestedRows.urls.includes(currentUrl) &&
    (action === 'navigate' || pending.length > 0) &&
    session.graph === 'discover' &&
    session.publicReadOrderKey === rowOrder.key &&
    !session.originBlockedObservations?.length
  ) {
    try {
      selectedListing = await retainClippedListing(
        session,
        driver,
        rowOrder,
        parseObservedRows(requestedRows.selection),
        requestedRows.urls,
        await driver.getInterceptedRequests(session),
      );
    } catch {
      // The action already happened. An unreadable new listing must never cause
      // a repeated click or supply a previous document's anchors as evidence.
      listingObservation = { status: 'incomplete' };
    }
  }
  const checkpoint = await checkpointCaptureJournal(session);
  if (selectedListing) {
    listingObservation = listingWasCheckpointed(checkpoint, currentUrl, selectedListing)
      ? { status: 'retained', rows: selectedListing.anchors.length }
      : { status: 'incomplete' };
  }

  // Browser actions can update cookies or local storage before the authoring
  // session closes. Persist at this natural lifecycle edge so a subsequent
  // session for the same platform/identity inherits the just-observed browser
  // state even if the agent opens it before end_drive. A persistence failure
  // must not turn a successfully-dispatched action into a thrown error, which
  // could make the caller repeat a mutation; surface a typed advisory instead.
  let storageStateField: ActionResult['_storage_state'];
  if (session.platform) {
    try {
      await driver.saveStorageState(session, storageStatePath(session.platform, session.identity));
    } catch {
      storageStateField = {
        persisted: false,
        code: 'storage_state_save_failed',
      };
    }
  }
  const storageStateResponseField = storageStateField ? { _storage_state: storageStateField } : {};

  // Surface-changed checkpoint: when the page is now on a path-distinct
  // URL that no triage plan covers and the session is past triage entry,
  // fire the checkpoint so the agent re-enters triage and produces a
  // defense-surface read for the new surface. Only fires from lift /
  // triage; in drive there are no plans to be missing yet, and the agent
  // is still navigating into the goal. Always update lastSurfaceUrl so
  // future checks compare against the most recent visit.
  const surfaceCheckpoint = await maybeFireSurfaceChanged(session, currentUrl);

  // Snapshot of currently-tracked sub-pages, included on every response so
  // the agent sees popups appear and disappear without a separate list call.
  // Empty array elided so the typical (no-popup) response shape stays
  // unchanged.
  const subPagesSnapshot = (session.subPages ?? []).map((p) => ({ ...p }));
  const subPagesField = subPagesSnapshot.length > 0 ? { subPages: subPagesSnapshot } : {};
  const checkpointField = surfaceCheckpoint ? { _checkpoint: surfaceCheckpoint } : {};

  const navStatusForResponse =
    action === 'navigate' ? readInitialNavStatus(session, selector, currentUrl) : null;
  const typingField =
    typingResult === 'appended'
      ? {
          typing_hint:
            'Text was appended to an existing value. Use replace:true to replace the field contents.',
        }
      : {};
  const navStatusField = action === 'navigate' ? { nav_status: navStatusForResponse } : {};
  const order = activePublicReadOrder();
  const canShowLinks =
    order &&
    session.publicReadOrderKey === order.key &&
    !pageOpts?.page &&
    !session.originBlockedObservations?.length &&
    session.platform === order.platform &&
    (!session.identity || session.identity === 'default');
  const listing =
    canShowLinks && action === 'navigate' && !surfaceCheckpoint && navStatusForResponse === 200
      ? datedListingHint(session.intercepted, currentUrl, order.origin)
      : undefined;

  if (opts.returnTree === false) {
    return {
      ...(listing ? { dated_listing_hint: listing } : {}),
      a11yTree: '',
      a11y_total_chars: 0,
      a11y_truncated: false,
      url: currentUrl,
      phase: currentPhase(session),
      ...typingField,
      ...navStatusField,
      ...subPagesField,
      ...checkpointField,
      ...(listingObservation && { listing_observation: listingObservation }),
      ...storageStateResponseField,
    };
  }
  const rawTree = await driver.getAccessibilityTree(session, pageOpts);
  // Harvest page_link enum observations from the RAW tree — covers values that
  // only appear as link tiles rendered after a fetch (e.g. dynamic-enum's
  // client-rendered categories) without requiring the agent to click each one.
  harvestLinkUrlObservations(sessionId, rawTree, currentUrl);
  const trimmed = trimA11yTree(rawTree, DEFAULT_A11Y_BUDGET);
  session.extractedContentBytes = (session.extractedContentBytes ?? 0) + trimmed.tree.length;

  // Stamp a structural page fingerprint on the just-pushed action record for
  // mutating actions. Runtime-internal drift detection: on warm replay the
  // recorded-path step loop compares this against a live re-capture and
  // aborts before the click fires if the page drifted (nag overlay, interstitial,
  // target form gone). See strategies/page-fingerprint.ts.
  if (
    (action === 'click' || action === 'type' || action === 'fill_editor' || action === 'select') &&
    session.performActionHistory &&
    session.performActionHistory.length > 0
  ) {
    const last = session.performActionHistory[session.performActionHistory.length - 1];
    if (last) {
      last.page_fingerprint = capturePageFingerprint(rawTree, currentUrl);
    }
  }
  // Origin-blocked detector on navigate: catches 4xx / cross-host-redirect /
  // challenge-shape landings inline so the agent's decision happens at the
  // exact moment of the failed navigate, not one round later via
  // get_network_log.
  const originBlockedField =
    action === 'navigate'
      ? await snapNavigateOriginBlocked(
          driver,
          session,
          pageOpts,
          selector,
          currentUrl,
          navStatusForResponse,
          trimmed.tree,
        )
      : {};

  const links = canShowLinks
    ? matchingPublicOrderLinks(
        rawTree,
        currentUrl,
        order.origin,
        order.examples[order.capability] ?? [],
      )
    : [];
  const pendingRead = session.pendingPublicReadUrls;
  let orderedRead: ActionResult['ordered_public_read'];
  let orderedReadHint: string | undefined;
  if (
    canShowLinks &&
    !surfaceCheckpoint &&
    (action === 'navigate' || action === 'click') &&
    pendingRead?.orderKey === order.key &&
    pendingRead.urls.includes(currentUrl)
  ) {
    try {
      const coverage = await inspectOrderedReadUrls(sessionId, pendingRead.urls);
      if (coverage.published_row_candidates?.length || coverage.observed_json_rows)
        orderedRead = coverage;
    } catch {
      delete session.pendingPublicReadUrls;
      orderedReadHint =
        'The page opened. Check the existing capture with get_network_log(public_read_urls) before using its fields.';
    }
  }
  const visibilityAnomalies = await snapVisibilityAnomalies(driver, session);
  return {
    ...(orderedRead ? { ordered_public_read: orderedRead } : {}),
    ...(listing ? { dated_listing_hint: listing } : {}),
    ...(orderedReadHint ? { ordered_read_hint: orderedReadHint } : {}),
    ...(links.length
      ? {
          links_matching_requested_inputs: links,
          linked_detail_hint:
            (surfaceCheckpoint ? 'Handle the pending checkpoint first. ' : '') +
            'If a requested field is missing from the listing, inspect one matching detail for that field. Reuse an archived detail first if available.',
        }
      : {}),
    a11yTree: trimmed.tree,
    a11y_total_chars: trimmed.total_chars,
    a11y_truncated: trimmed.truncated,
    url: currentUrl,
    phase: currentPhase(session),
    ...typingField,
    ...navStatusField,
    ...originBlockedField,
    ...humanVerificationField(session, rawTree, navStatusForResponse, pageHandle),
    visibility_anomalies: visibilityAnomalies,
    ...subPagesField,
    ...checkpointField,
    ...(listingObservation && { listing_observation: listingObservation }),
    ...storageStateResponseField,
  };
}

/**
 * Fetch the full, untrimmed a11y tree for a live session. Use when the trimmed
 * tree returned by `start_session` / `perform_action` / a healable `execute`
 * error isn't enough to locate the element you need to interact with. Paginates
 * in character-sized windows; a single page is capped at the tool-output budget
 * so it always fits in one tool result.
 */
export async function getA11yTree(
  sessionId: string,
  opts: { page?: number; page_size?: number } = {},
): Promise<PaginatedA11yTree> {
  const session = pool.getSession(sessionId);
  const driver = pool.driverFor(sessionId);
  const rawTree = await driver.getAccessibilityTree(session);
  const paginated = paginateA11yTree(rawTree, opts);
  session.extractedContentBytes = (session.extractedContentBytes ?? 0) + paginated.tree.length;
  paginated.visibility_anomalies = await snapVisibilityAnomalies(driver, session);
  return paginated;
}

/**
 * Return the session's perform_action history with Unix-ms timestamps. Filter
 * by `since` / `until` to time-correlate actions with XHR timestamps from
 * `get_network_log` — e.g. "I clicked X at time T; which XHRs fired between T
 * and T+2s?" Compact response (no pagination); action histories are short
 * (10-30 entries typical).
 */
export function getActionHistory(
  sessionId: string,
  opts: { since?: number; until?: number } = {},
): {
  total: number;
  returned: number;
  actions: Array<{
    at: number;
    action: string;
    selector?: string;
    value?: string;
    key?: string;
    url?: string;
  }>;
} {
  const session = pool.getSession(sessionId);
  session.getActionHistoryCallCount = (session.getActionHistoryCallCount ?? 0) + 1;
  const history = session.performActionHistory ?? [];
  const { since, until } = opts;
  const filtered = history.filter((h) => {
    if (typeof since === 'number' && h.at < since) return false;
    if (typeof until === 'number' && h.at > until) return false;
    return true;
  });
  return {
    total: history.length,
    returned: filtered.length,
    actions: filtered.map((h) => ({
      at: h.at,
      action: h.action,
      ...(h.selector !== undefined ? { selector: h.selector } : {}),
      ...(h.value !== undefined ? { value: h.value } : {}),
      ...(h.key !== undefined ? { key: h.key } : {}),
      ...(h.url !== undefined ? { url: h.url } : {}),
    })),
  };
}

// Check the proposed addresses against the current ordered discovery session before
// another navigation or save. This reports capture coverage, never an approved read.
// An ordered public read is published as an anonymous package, so the pages
// it is derived from must be fetched the way the package will fetch them. A
// cookie a previous page set would make every later example a credentialed
// capture that save_strategy cannot use; clear the site's cookies before each
// explicit navigation to the order's site (its origin or a subdomain) instead.
// The order's own site: its origin, or an https host under the same name
// without a leading "www." (www.example.com orders reach search.example.com).
function onOrderSite(url: URL, origin: string): boolean {
  if (url.origin === origin) return true;
  let start: URL;
  try {
    start = new URL(origin);
  } catch {
    return false;
  }
  const base = start.hostname.replace(/^www\./, '');
  return (
    url.protocol === 'https:' &&
    start.protocol === 'https:' &&
    base.includes('.') &&
    (url.hostname === base || url.hostname.endsWith('.' + base))
  );
}

async function clearOrderedReadCookies(
  driver: ReturnType<typeof pool.driverFor>,
  session: Session,
  target: string,
  pageOpts: PageOpts | undefined,
): Promise<void> {
  const order = activePublicReadOrder();
  if (
    !order ||
    pageOpts ||
    session.graph !== 'discover' ||
    session.publicReadOrderKey !== order.key ||
    session.platform !== order.platform ||
    (session.identity && session.identity !== 'default')
  )
    return;
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return;
  }
  if (!onOrderSite(url, order.origin)) return;
  try {
    await driver.clearHostCookies(session, url.hostname, url.href);
  } catch {
    // A driver without a cookie jar leaves the capture to the anonymity check at save time.
  }
}

interface OrderedReadInspection {
  ordered_read_captures: Array<{
    input: JsonValueV1 | undefined;
    status: AnonymousGetCaptureMatch['reason'];
  }>;
  evidence?: Pick<OrderedReadEvidence, 'address' | 'readers' | 'ready' | 'next_step'>;
  published_row_candidates?: ReturnType<typeof publishedRowCandidates>;
  observed_json_rows?: NonNullable<ReturnType<typeof savedPublishedRowSelection>>;
  observed_page_url?: string;
  next_step: string;
}

async function inspectOrderedReadUrls(
  sessionId: string,
  value: unknown,
): Promise<OrderedReadInspection> {
  const archive = sessionId === 'saved_order' ? activePublicReadOrder() : undefined;
  const session = archive ? undefined : pool.getSession(sessionId);
  const orders = Object.entries(archive?.examples ?? session?.publicReadExamples ?? {});
  const examples = orders.length === 1 ? orders[0]?.[1] : undefined;
  if (
    !examples ||
    (session?.identity && session.identity !== 'default') ||
    !Array.isArray(value) ||
    value.length !== examples.length ||
    value.length > 5
  ) {
    throw Error(
      'public_read_urls requires one anonymous read order and one URL per ordered input.',
    );
  }
  const addresses = value.map((candidate) => {
    if (typeof candidate !== 'string' || candidate.length > 8192)
      throw Error('Expected a public HTTP(S) URL.');
    const url = new URL(candidate);
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      [...url.searchParams.keys()].some(isSecretLeafKey)
    )
      throw Error('Expected an anonymous public URL.');
    return url;
  });
  let raw: InterceptedRequest[];
  if (session) {
    raw = publicReadCaptures(
      session,
      (await pool.driverFor(sessionId).getInterceptedRequests(session)).map((r) => ({
        ...r,
        observed_public_json_rows: publishedRowsForCapture(session, r),
      })),
    );
  } else if (archive) {
    raw = archive.captures();
  } else {
    throw Error(
      'public_read_urls requires one anonymous read order and one URL per ordered input.',
    );
  }
  // In an ordered read a requested address the site answered by appending query
  // pairs on one redirect is covered by the document it reached.
  const covered = activePublicReadOrder() ? followAppendedQueryRedirects(raw) : raw;
  const coverage = addresses.map((url, index) => ({
    input: examples[index],
    status: matchAnonymousGetCapture(covered, url).reason,
  }));
  let next =
    'Reuse captured documents. Compare missing addresses with the intended request and the log.';
  if (coverage.every((row) => row.status === 'captured')) {
    next =
      'Every requested address has a captured response. Check the requested output fields in those documents.';
    if (session?.graph === 'discover' && currentPhase(session) === 'drive') {
      next +=
        ' Once a reader is retained, call save_strategy with only platform, capability and session_id; Klura ends the drive itself. A fetch strategy with public_read.fields still needs submit_triage_plan first.';
    }
  }
  const order = activePublicReadOrder();
  const eligible =
    order &&
    addresses.length >= 2 &&
    new Set(addresses.map((url) => url.href)).size === addresses.length &&
    addresses.every((url) => url.protocol === 'https:' && url.origin === order.origin) &&
    (!session ||
      (session.publicReadOrderKey === order.key &&
        session.platform === order.platform &&
        session.graph === 'discover' &&
        !session.originBlockedObservations?.length &&
        (!session.identity || session.identity === 'default')));
  if (eligible && session && coverage.some((row) => row.status === 'captured')) {
    const unvisited = addresses.findIndex(
      (url, i) =>
        coverage[i]?.status === 'missing' && !raw.some((request) => request.url === url.href),
    );
    if (unvisited >= 0) {
      next = `Example ${unvisited + 1} has no recorded request. If its supplied address matches a visible link for that example, open the link once, then check public_read_urls again. Reuse the other captured pages.`;
    }
  }
  const urls = addresses.map((url) => url.href);
  if (eligible && session) {
    if (
      coverage.some(
        (row, i) => row.status === 'missing' && !raw.some((request) => request.url === urls[i]),
      )
    ) {
      session.pendingPublicReadUrls = { orderKey: order.key, urls };
    } else {
      delete session.pendingPublicReadUrls;
    }
  }
  const retained = eligible ? savedPublishedRowSelection(urls, raw) : undefined;
  const candidates =
    eligible && coverage.every((row) => row.status === 'captured')
      ? publishedRowCandidates(urls, raw)
      : [];
  const template =
    (candidates.length || retained) && order
      ? (await import('../factory/public-package/discovered-page')).inferObservedPageUrl(
          order.origin,
          urls,
          examples,
        )
      : undefined;
  if (candidates.length)
    next +=
      ' For a list published on each document, copy its source, group (if present) and items from published_row_candidates. Review numeric_examples for the converted numbers and bounds observed on each input. Map each requested result name to its numeric_fields entry or scalar pointer. Retain that selection with public_read_json_rows on each ordered document, then call save_strategy with only platform, capability and session_id.';
  if (retained)
    next =
      'The selected rows are checkpointed for every ordered input. Now call save_strategy with only platform, capability and session_id.';
  else if (eligible && coverage.some((row) => row.status === 'clipped'))
    next +=
      ' For rows in a published JSON script, get_network_log(public_read_json_rows) can keep the selected fields while an eligible document is open.';
  // The same report a save would answer with, so checking and saving agree.
  let evidence:
    | Pick<OrderedReadEvidence, 'address' | 'readers' | 'ready' | 'next_step'>
    | undefined;
  if (eligible && session) {
    const live = await pool.driverFor(sessionId).getInterceptedRequests(session);
    const enriched = live.map((r) => ({
      ...r,
      observed_retained_document: retainedDocumentForCapture(session, r),
      observed_public_json_rows: publishedRowsForCapture(session, r),
      observed_public_listing: listingForCapture(session, r),
      observed_public_fields: fieldsForCapture(session, r),
    }));
    const report = orderedReadEvidence({
      order,
      captures: publicReadCaptures(session, enriched, order.capability),
      rowSelection: session.publicRowRequest?.selection,
      rowUrls: urls,
      previewProblem: previewProblem(session),
    }).evidence;
    evidence = {
      address: report.address,
      readers: report.readers,
      ...(report.ready ? { ready: report.ready } : {}),
      next_step: report.next_step,
    };
    // One voice: the step a save would name is the step this check names.
    if (!retained && !candidates.length) {
      next =
        report.next_step +
        (session.graph === 'discover' &&
        currentPhase(session) === 'drive' &&
        /save_strategy/.test(report.next_step)
          ? ' Klura ends the drive itself.'
          : '');
    }
  }
  return {
    ordered_read_captures: coverage,
    ...(evidence ? { evidence } : {}),
    ...(candidates.length ? { published_row_candidates: candidates } : {}),
    ...(retained ? { observed_json_rows: retained } : {}),
    ...(template ? { observed_page_url: template } : {}),
    next_step: next + ' Save checks the full request headers, output and installed function.',
  };
}

function listingWasCheckpointed(
  events: CaptureEvent[] | undefined,
  url: string | undefined,
  listing: NonNullable<Awaited<ReturnType<typeof retainClippedListing>>>,
): boolean {
  if (!url) return false;
  const last = events
    ?.filter((event) => {
      const request = event.payload as HttpRequestPayload;
      return event.kind === 'http_request' && request.url === url && request.isNavigation;
    })
    .at(-1)?.payload as HttpRequestPayload | undefined;
  return !!last && isDeepStrictEqual(last.observed_public_listing, listing);
}

type ObservedRowCoverage =
  | { example_index: number; status: string; rows: number }
  | { example_index: number; status: string; reason: string };

interface ObservedRowsInspection {
  ordered_row_evidence: ObservedRowCoverage[];
  suggested_save_arguments?: {
    platform: string;
    capability: string;
    session_id?: string;
    observed_page_url: string;
    observed_rows: ReturnType<typeof rowSelectionFields>;
  };
  next_step: string;
}

async function inspectObservedRows(
  sessionId: string,
  selection: unknown,
  urls: unknown,
): Promise<ObservedRowsInspection> {
  const order = activePublicReadOrder();
  const spec = parseObservedRows(selection);
  if (
    !order ||
    !Array.isArray(urls) ||
    urls.length !== order.examples[order.capability]?.length ||
    !urls.every((url) => typeof url === 'string') ||
    new Set(urls).size !== (spec.directory ? 1 : urls.length)
  )
    throw Error(
      spec.directory
        ? 'Repeat the same shared directory URL for each ordered input.'
        : 'public_read_rows needs one distinct listing URL per ordered input.',
    );
  let documents;
  if (sessionId === 'saved_order') {
    documents = order.captures();
  } else {
    const session = pool.getSession(sessionId);
    if (
      session.publicReadOrderKey !== order.key ||
      session.platform !== order.platform ||
      session.graph !== 'discover' ||
      session.originBlockedObservations?.length ||
      (session.identity && session.identity !== 'default')
    )
      throw Error('Row observations require the active anonymous discovery order.');
    const driver = pool.driverFor(sessionId);
    const live = await driver.getInterceptedRequests(session);
    session.publicRowRequest = { selection: rowSelectionFields(spec), urls: [...urls] };
    const retained = await retainClippedListing(session, driver, order, spec, urls, live);
    if (retained) {
      const events = await checkpointCaptureJournal(session);
      if (!listingWasCheckpointed(events, urls[retained.example_index], retained))
        throw Error('The selected listing could not be checkpointed for this document.');
    }
    documents = publicReadCaptures(
      session,
      live.map((r) => ({
        ...r,
        observed_public_listing: listingForCapture(session, r),
        observed_public_fields: fieldsForCapture(session, r),
      })),
      order.capability,
    );
  }
  const followed = followAppendedQueryRedirects(documents);
  documents = followed;
  // A listing address given as the document a redirect reached stands for its request.
  const listed = urls.map((url) => followed.find((doc) => doc.redirectedTo === url)?.url ?? url);
  const coverage = listed.map((url, example_index) => {
    try {
      const data = observedListingRows(
        spec,
        order.origin,
        documents,
        url,
        undefined,
        order.examples[order.capability]?.[example_index],
      );
      const rows = data[spec.collection];
      if (!rows) throw Error('Unavailable observation');
      return { example_index, status: 'observed', rows: rows.length };
    } catch (error) {
      return {
        example_index,
        status: 'incomplete',
        reason: error instanceof Error ? error.message : 'Unavailable observation',
      };
    }
  });
  if (coverage.every((row) => row.status === 'observed')) {
    const { inferObservedPageUrl, discoverObservedPage } =
      await import('../factory/public-package/discovered-page');
    const template = spec.directory
      ? listed[0]
      : inferObservedPageUrl(order.origin, listed, order.examples[order.capability] ?? []);
    if (template) {
      const { reviewedReadDraftInput } =
        await import('../factory/public-package/saved-read-review');
      try {
        discoverObservedPage(order, template, documents, {
          selection,
          review: reviewedReadDraftInput(order.platform, order.capability),
        });
        return {
          ordered_row_evidence: coverage,
          suggested_save_arguments: {
            platform: order.platform,
            capability: order.capability,
            ...(sessionId === 'saved_order' ? {} : { session_id: sessionId }),
            observed_page_url: template,
            observed_rows: rowSelectionFields(spec),
          },
          next_step:
            'All ordered rows are captured. Now call save_strategy with only platform, capability and session_id (suggested_save_arguments shows what Klura will derive). Save performs the installed check.',
        };
      } catch (error) {
        return {
          ordered_row_evidence: coverage,
          next_step:
            'The captured rows are available. The generated reader still needs attention: ' +
            (error instanceof Error ? error.message : 'inspect the browser review.'),
        };
      }
    }
    return {
      ordered_row_evidence: coverage,
      next_step:
        'All ordered rows are captured. Now call save_strategy with only platform, capability and session_id; if it reports that the addresses share no template, pass `address`.',
    };
  }
  return {
    ordered_row_evidence: coverage,
    next_step:
      'Use the missing observations listed below. Recheck row coverage from captures when ready.',
  };
}

export async function getNetworkLog(
  sessionId: string,
  opts: NetworkLogOptions = {},
): Promise<NetworkLogResponse> {
  const archived = sessionId === 'saved_order' ? activePublicReadOrder() : undefined;
  if (archived) {
    const captures = archived.captures();
    const result = shapeNetworkLog(captures, opts);
    if (opts.i !== undefined) addCapturedJsonFields(result, captures[opts.i]);
    if (Object.values(opts).every((value) => value === undefined)) {
      const links = savedOrderResumeLinks(archived);
      const observations = savedOrderFields(archived);
      const listings = savedOrderListings(archived);
      const projected = publishedRowCheckpoints(captures);
      const retained = retainedDocumentReview(archived, captures);
      return {
        ...result,
        ...(retained
          ? {
              suggested_save_arguments: retained.save_arguments,
              retained_document_review: retained,
            }
          : {}),
        ...(links.length ? { links_matching_requested_inputs: links } : {}),
        ...(projected.length ? { published_row_checkpoints: projected } : {}),
        ...(listings.length ? { observed_public_listings: listings } : {}),
        ...(observations.length ? { observed_public_fields: observations } : {}),
      };
    }
    return result;
  }
  const session = pool.getSession(sessionId);
  const driver = pool.driverFor(sessionId);
  ringPush(ensureAccumulator(session).getNetworkLogCalls, {
    filter_digest: digestArgs({
      url_contains: opts.url_contains ?? '',
      text_contains: opts.text_contains ?? '',
      last: opts.last ?? 0,
      full: !!opts.full,
    }),
    full: !!opts.full,
    at: new Date().toISOString(),
  });
  const [raw, wsFrames] = await Promise.all([
    driver.getInterceptedRequests(session),
    driver.getInterceptedWebSocketFrames(session).catch(() => [] as never[]),
  ]);
  // Per-session try_generator counter snapshot — feeds the binary-WS advisory's
  // progress nudge so the agent sees their own iteration count (or lack of it)
  // narrated back at them inline.
  const stats =
    typeof pool.getTryGeneratorStats === 'function'
      ? (pool.getTryGeneratorStats(sessionId) as {
          total: number;
          with_verify_against: number;
          ok_true: number;
          verified_ok: number;
        } | null)
      : null;
  const roundCount =
    typeof pool.getSessionRoundCount === 'function'
      ? pool.getSessionRoundCount(sessionId)
      : undefined;

  // Passive lookup accumulation: classify each captured request as potentially
  // lookup-shaped and append matches to a per-session candidate pool.
  //
  // The save-time provenance guard queries this pool when the agent tries
  // to hardcode an opaque id — so even when the agent never consciously "does a
  // search" (contacts pinned, slug-URL navigation, etc.) the background
  // inbox/typeahead/GraphQL traffic that resolved slugs → ids is already
  // indexed.
  //
  // Classification is idempotent: re-classifying the same request_i replaces
  // the prior entry (see session-observations recordLookupCandidate).
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!entry) continue;
    try {
      const candidate = classifyRequestShape(entry, { request_i: i });
      recordLookupCandidate(sessionId, candidate);
    } catch {
      // Classification is diagnostic — a single bad entry must not break the
      // caller's view of the network log.
    }
    // Mirror the raw response/post bytes into the per-session index used by the
    // save-time guard's exact-substring match. This is the ground-truth
    // fallback for responses the classifier can't parse (XSSI-prefixed JSON,
    // HTML, binary framing) — the literal the agent is trying to hardcode is
    // the filter.
    try {
      recordRawCapture(sessionId, {
        request_i: i,
        method: entry.method,
        url: entry.url,
        response_body: entry.responseBody,
        post_data: entry.postData,
      });
    } catch {
      // best-effort; a single oddly-shaped entry must not break anything
    }
    // Param-observation pipeline: for each short-string query/body param on
    // this captured request, correlate with the session's preceding UI click
    // (within 3 s) to extract the element's a11y-name as the "label" side of
    // the observation. Feeds the pre-save audit's enum-param consistency
    // check. Narrowly scoped: we record only what's observable. The audit
    // enforces *consistency* (declared observed_values ⊆ recorded) — runtime
    // never decides what IS an enum; the agent does via `kind: "enum"`.
    try {
      const history = session.performActionHistory ?? [];
      const ui = correlateUiAction(entry, history);
      if (process.env.KLURA_DEBUG_PARAM_OBS) {
        const lastAts = history
          .slice(-3)
          .map((h) => `${h.action}@${h.at}`)
          .join(',');
        const uiSummary = ui
          ? JSON.stringify({
              kind: ui.kind,
              text: ui.element_text.slice(0, 40),
              click_at: ui.action_at,
              req_at: ui.request_at,
            })
          : 'null';
        console.error(
          `[param-obs/hook] req.ts=${entry.timestamp} url=${entry.url} history.len=${history.length} history.lastAts=[${lastAts}] ui=${uiSummary}`,
        );
      }
      if (ui) {
        // Caller-input suppression + observation derivation lives in
        // `deriveUiClickObservations` so the same filter is pure-testable
        // (no pool, no driver, no live session needed). See its docstring
        // for the rationale + the 5-min `TYPED_LOOKBACK_MS` budget.
        const derived = deriveUiClickObservations(entry, history, ui, i);
        for (const obs of derived) recordParamObservation(sessionId, obs);
      }
    } catch (e) {
      if (process.env.KLURA_DEBUG_PARAM_OBS)
        console.error(`[param-obs/hook] threw: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const result = shapeNetworkLog(raw, opts, wsFrames, stats, roundCount);
  if (opts.i !== undefined) addCapturedJsonFields(result, raw[opts.i]);
  // When a structural advisory surfaces (binary WS, signed body, etc.),
  // raise the per-session WS ring-buffer cap so subsequent RE probe sends
  // don't evict reference frames before the agent pins them. Prior caller:
  // close-time complexity probe (deleted); same defensive behavior wired
  // here so the cap raise happens at exploration time, not too late.
  if (result._advisory && (session.wsFramesCap ?? 0) < WS_FRAMES_BUFFER_CAP_RE_MODE) {
    session.wsFramesCap = WS_FRAMES_BUFFER_CAP_RE_MODE;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Tool registry metadata
// ---------------------------------------------------------------------------

import { TOOL_NAMES } from '../vocab';
import type { ToolDef } from '../tools/types';

export const TOOL_DEFS: ToolDef[] = [
  {
    name: TOOL_NAMES.performAction,
    // extraPhases: lifting a read surface often requires another UI
    // interaction to generate the request or rendered state being inspected.
    phasePolicy: { category: 'drive_active', extraPhases: ['lift'] },
    description:
      'Interact with the page. Per-action args:\n  - click: selector (CSS / a11y / role-name)\n  - type: selector + text (the string to type — APPENDS by default; pass replace:true to clear first)\n  - fill_editor: selector + text (contenteditable rich-text editors — Lexical/Slate/Draft/ProseMirror — where type fails on zero-height bounding boxes)\n  - select: selector + text (the <option>\'s value attribute)\n  - key_press: selector="" + text (the key sent to the focused element, e.g. "Enter", "Escape", "ArrowDown")\n  - mouse_click: selector="x,y" (coordinates as a string)\n  - mouse_drag: selector="x,y" (start) + text="x,y" (end)\n  - scroll: selector="x,y" (anchor, optional) + text="deltaX,deltaY"\n  - navigate: selector=<url> (top-level page navigation)\n\n`text` is the canonical name for the string-to-send, matching the Claude-in-Chrome convention. `value` is accepted as a deprecated alias for `text` and produces an identical effect. Returns the updated accessibility tree (~2-4s on heavy DOMs); pass `return_tree: false` when the next tool call (get_network_log, get_screenshot, another perform_action) will supersede the tree anyway. Pass `page` to target a popup or `target=_blank` tab — `subPages[]` lists open handles.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        action: {
          type: 'string',
          enum: [
            'navigate',
            'click',
            'type',
            'select',
            'fill_editor',
            'mouse_click',
            'mouse_drag',
            'key_press',
            'scroll',
          ],
          description: 'Action to perform',
        },
        selector: {
          type: 'string',
          description:
            'CSS / a11y selector for click/type/fill_editor/select; empty string for key_press; coordinate pair "x,y" for mouse_click/mouse_drag/scroll; target URL for navigate.',
        },
        text: {
          type: 'string',
          description:
            'For type/fill_editor: the string to type. For select: the <option> value to pick. For key_press: the key name (e.g. "Enter"). For mouse_drag: end coordinate "x,y". For scroll: "deltaX,deltaY". Matches Claude-in-Chrome\'s convention. Either `text` or `value` works (text wins if both given).',
        },
        value: {
          type: 'string',
          description:
            'Deprecated alias for `text`. Same semantics. Kept for backwards compatibility; prefer `text`.',
        },
        replace: {
          type: 'boolean',
          description:
            'For type, replace the entire existing field value with text. The default appends.',
        },
        return_tree: {
          type: 'boolean',
          description:
            'Default true. Set false when the next tool call is going to supersede the tree anyway (network log, screenshot, another interaction) — skips the ~2-4s a11y read.',
        },
        page: {
          type: 'string',
          description:
            'Page handle. Default "main" (the page the session opened with). Pass a popup id from session.subPages[].id (e.g. "popup-1") to act on a tracked popup or target=_blank tab. Unknown handles reject with a list of the currently-open ones.',
        },
      },
      required: ['session_id', 'action', 'selector'],
    },
    handler: (args: any) =>
      performAction(args.session_id, args.action, args.selector, args.text ?? args.value, {
        returnTree: args.return_tree !== false,
        replace: args.replace === true,
        page: args.page,
      }),
  },

  {
    name: TOOL_NAMES.getNetworkLog,
    phasePolicy: { category: 'read_only_diagnostic' },
    description:
      'Captured network activity — **HTTP requests AND WebSocket frames** in one call. **For write-capability discovery, ALWAYS narrow with a filter on the first call** — do not scan the raw summary and then fetch {i, full: true} per entry, that is the slow anti-pattern. A narrowing filter auto-promotes HTTP entries to detail-lite mode (full request headers + full postData + 512-char responseBody preview per entry) AND surfaces matching WebSocket frames in the response\'s `wsFrames` field (url + direction + 512-char payload preview per frame). Three filter patterns, in order of specificity: (1) {text_contains: "<literal>"} — the best primitive when you know a string you just typed. Substring-searches URL + headers + postData + responseBody for HTTP AND payload for every captured WS frame; the request OR ws frame that carried or echoed your input is almost always the only match. **On realtime / chat sites the write is usually a sent WS frame, not an HTTP POST** — it appears in `wsFrames`, not `requests`. (2) {url_contains: "<path>"} — when the endpoint path is distinctive (e.g. /graphql, /api/orders). (3) {last: 20} — when neither of the above applies, tails the final entries of the session. For paginated HTTP results, merge next_page_override into the previous call to continue with the same session, filters and mode. The other modes: unfiltered call → summary (one tiny object per HTTP request + the last 30 WS frame previews); {i: N, full: true} → a single HTTP entry with a bounded response body (merge next_body_override into this call to read more); {ws_i: N, full: true} → a single untrimmed WS frame (use this to capture the exact payload bytes for a `protocol:"websocket"` strategy); {full: true} → paginated raw detail-list for HTTP, rarely needed.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        public_read_json_rows: {
          type: 'object',
          additionalProperties: false,
          required: ['url', 'example_index', 'selection'],
          description:
            'Keep the selected public rows on the current anonymous document for save_strategy, including when the archived HTML is clipped. Reads the open page without navigation.',
          properties: {
            url: { type: 'string' },
            example_index: { type: 'integer', minimum: 0, maximum: 4 },
            selection: jsonRowsSchema,
          },
        },
        public_read_fields: {
          type: 'object',
          additionalProperties: false,
          description:
            'Read selected fields from a JSON-LD script on the current anonymous public page and keep them for this order after interruption. Select all required fields for this script together. With session_id saved_order the same selection reads stored values offline.',
          properties: {
            url: { type: 'string', description: 'Exact address of the intended open document.' },
            example_index: { type: 'integer', minimum: 0, maximum: 4 },
            script_index: {
              type: 'integer',
              minimum: 0,
              maximum: 31,
              description: 'Published JSON-LD script in DOM order. Default 0.',
            },
            fields: {
              type: 'object',
              minProperties: 1,
              maxProperties: 12,
              additionalProperties: { type: 'string' },
              description: 'Result names mapped to JSON pointers within the script.',
            },
          },
          required: ['url', 'example_index', 'fields'],
        },
        public_read_rows: {
          ...observedRowsSchema,
          description:
            'With public_read_urls in input order, inspect already captured listing and detail coverage. Makes no page visit. A container and its link selector describe the full list. detail_fields maps output names to the published JSON-LD pointers already observed on each detail.',
        },
        public_read_urls: {
          type: 'array',
          minItems: 1,
          maxItems: 5,
          items: { type: 'string' },
          description:
            'Check one proposed GET address per ordered public input, in order. Reads the existing capture only. Use alone with session_id. The reply carries `evidence`: the same report save_strategy answers with (inferred address, which readers are retained, and the one next step).',
        },
        i: {
          type: 'number',
          description:
            'Absolute index into the HTTP requests array. With full:true returns one HTTP entry, bypassing list filters and pagination.',
        },
        ws_i: {
          type: 'number',
          description:
            'Absolute index into the WebSocket frames array. With full:true returns one frame verbatim (untrimmed payload). Use after scanning the clipped wsFrames previews to capture the exact payload of a specific frame for a protocol:"websocket" strategy.',
        },
        full: {
          type: 'boolean',
          description:
            'Return detailed captured entries. With i: one HTTP entry with a bounded response body. With ws_i: single untrimmed WS frame. Without either: paginated detail-list (default page_size 5, max 20). Suppresses detail-lite auto-promotion.',
        },
        body_offset: {
          type: 'integer',
          minimum: 0,
          description:
            'With i and full:true, start the response body at this UTF-16 offset. Merge next_body_override into the previous call to continue.',
        },
        body_length: {
          type: 'integer',
          minimum: 1,
          description:
            'With i and full:true, maximum number of UTF-16 code units to return from the captured response body.',
        },
        url_contains: {
          type: 'string',
          description:
            'Case-insensitive URL substring filter — applies to both HTTP entries and WS frames. Triggers detail-lite auto-promotion when the filtered set fits the budget.',
        },
        text_contains: {
          type: 'string',
          description:
            "Case-insensitive substring search across every field (URL, header names + values, postData, responseBody) of each HTTP entry AND every captured WebSocket frame's payload. Use when you know a literal string the request carried or the response / ws frame echoed — e.g. the message you just sent. Combines with url_contains. Triggers detail-lite auto-promotion.",
        },
        last: {
          type: 'number',
          description:
            'Tail the last N entries after filters (applies independently to HTTP requests and WS frames). Use to narrow to the window right after a submit action — the send/post/order request OR the sent WS frame is almost always in the final few entries. Triggers detail-lite auto-promotion.',
        },
        page: {
          type: 'number',
          description:
            '1-indexed page number. Default 1. Use next_page_override with the same arguments to continue.',
        },
        page_size: {
          type: 'number',
          description:
            'Override default page size. Summary default 50 (max 200); detail-list default 5 (max 20). Explicit page_size suppresses detail-lite auto-promotion.',
        },
      },
      required: ['session_id'],
    },
    handler: (args: any) => {
      if (args.public_read_json_rows !== undefined) {
        const order = activePublicReadOrder();
        if (
          !order ||
          Object.keys(args).some((key) => !['session_id', 'public_read_json_rows'].includes(key))
        )
          throw Error('Use public_read_json_rows alone in a scoped public read order.');
        const session = pool.getSession(args.session_id);
        return observePublishedRows(
          session,
          pool.driverFor(session.id),
          order,
          args.public_read_json_rows,
        ).then(async (observation) => {
          const events = await checkpointCaptureJournal(session);
          const latest = events
            ?.filter(
              (event) =>
                event.kind === 'http_request' &&
                (event.payload as HttpRequestPayload).isNavigation &&
                (event.payload as HttpRequestPayload).url === args.public_read_json_rows.url,
            )
            .at(-1);
          if (
            !isDeepStrictEqual(
              (latest?.payload as HttpRequestPayload | undefined)?.observed_public_json_rows,
              observation,
            )
          )
            throw Error('The selected public rows could not be checkpointed for this document.');
          const rows = observation.data[observation.selection.collection];
          if (!rows)
            throw Error('The selected public rows could not be checkpointed for this document.');
          return {
            example_index: observation.example_index,
            row_count: rows.length,
            next_step:
              'Use the same selection for each ordered example. Save with observed_json_rows and observed_page_url.',
          };
        });
      }
      if (args.public_read_fields !== undefined) {
        if (Object.keys(args).some((key) => key !== 'session_id' && key !== 'public_read_fields'))
          throw Error('Use public_read_fields alone with session_id.');
        const order = activePublicReadOrder();
        if (!order) throw Error('Use a scoped public discovery order.');
        if (args.session_id === 'saved_order')
          return archivedPublicFields(order, args.public_read_fields);
        const session = pool.getSession(args.session_id);
        return observePublicFields(
          session,
          pool.driverFor(session.id),
          order,
          args.public_read_fields,
        ).then(async (result) => {
          const { url } = result;
          const observation: Record<string, unknown> = { ...result };
          delete observation.source;
          delete observation.url;
          const events = await checkpointCaptureJournal(session);
          if (
            !events?.some((event) => {
              const doc = event.payload as HttpRequestPayload;
              return (
                event.kind === 'http_request' &&
                doc.url === url &&
                doc.observed_public_fields?.some((saved) => isDeepStrictEqual(saved, observation))
              );
            })
          )
            throw Error('The fields could not be checkpointed for this document.');
          const rows = session.publicRowRequest;
          if (rows && isDeepStrictEqual(rows.selection.detail_fields, result.fields)) {
            const coverage = await inspectObservedRows(session.id, rows.selection, rows.urls);
            return { ...result, ...coverage };
          }
          const pending = pendingFieldExamples(order, events, result.fields);
          const next = pending.length
            ? 'These named fields are still missing for the listed example indices. Reuse prior observations when available.'
            : 'These named fields were observed for every ordered input. If they cover the requested result, the read is ready: Klura derives the page address and the reader from these observations.';
          let phaseHint = '';
          if (!pending.length) {
            const ending =
              currentPhase(session) === 'drive' ? '; Klura ends the drive itself.' : '.';
            phaseHint = ` Call save_strategy with only platform, capability and session_id${ending}`;
          }
          return { ...result, pending_example_indices: pending, next_step: next + phaseHint };
        });
      }
      if (args.public_read_rows !== undefined) {
        if (
          Object.keys(args).some(
            (key) => !['session_id', 'public_read_rows', 'public_read_urls'].includes(key),
          )
        )
          throw Error('Use public_read_rows with session_id and public_read_urls alone.');
        return inspectObservedRows(args.session_id, args.public_read_rows, args.public_read_urls);
      }
      if (args.public_read_urls !== undefined) {
        if (Object.keys(args).some((key) => key !== 'session_id' && key !== 'public_read_urls')) {
          throw Error('Use public_read_urls alone with session_id.');
        }
        return inspectOrderedReadUrls(args.session_id, args.public_read_urls);
      }
      return getNetworkLog(args.session_id, {
        i: args.i,
        ws_i: args.ws_i,
        full: args.full,
        url_contains: args.url_contains,
        text_contains: args.text_contains,
        last: args.last,
        page: args.page,
        page_size: args.page_size,
        body_offset: args.body_offset,
        body_length: args.body_length,
      });
    },
  },

  {
    name: TOOL_NAMES.getA11yTree,
    phasePolicy: { category: 'read_only_diagnostic' },
    description:
      'Fetch the full, untrimmed accessibility tree for a live session, paginated. Use when the default trimmed tree from `start_session` / `perform_action` (or the healable-error body from `execute`) came back with `a11y_truncated: true` and you need to see the rest of the page to pick a selector. Response shape: `{tree, total_chars, page, page_size, total_pages, has_more}`. Most discovery turns do NOT need this — the trimmed defaults cover the top ~15 KB of the tree, which is enough for nearly every real-world page. Reach for this tool only when you have evidence the element you want is outside the trimmed window (e.g. deeply nested content, very long lists).',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        page: {
          type: 'number',
          description: '1-indexed page number. Default 1. Follow has_more to walk the whole tree.',
        },
        page_size: {
          type: 'number',
          description: 'Characters per page. Default 15000. Max 20000 (the tool-output budget).',
        },
      },
      required: ['session_id'],
    },
    handler: (args: any) =>
      getA11yTree(args.session_id, { page: args.page, page_size: args.page_size }),
  },

  {
    name: TOOL_NAMES.getActionHistory,
    phasePolicy: { category: 'read_only_diagnostic' },
    description:
      'Return the session\'s timestamped perform_action history. Each entry carries `at` (Unix ms), `action`, and whichever of `selector` / `value` / `key` / `url` apply. Filter with `since` / `until` to time-correlate against XHR timestamps from `get_network_log` — e.g. "I clicked X at time T; which XHR fired between T and T+2s was the data load for that click?" Compact response; no pagination needed (histories are typically 10-30 entries). Primary use case: at end_drive review time, when you need to figure out which captured request carried the data you reported to the user, scan action history for the last click/navigate + use that timestamp as a floor on `get_network_log` to narrow the candidate window.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        since: {
          type: 'number',
          description:
            'Unix-ms floor — include only actions at or after this timestamp. Default: no floor.',
        },
        until: {
          type: 'number',
          description:
            'Unix-ms ceiling — include only actions at or before this timestamp. Default: no ceiling.',
        },
      },
      required: ['session_id'],
    },
    handler: (args: any) =>
      getActionHistory(args.session_id, { since: args.since, until: args.until }),
  },
];
