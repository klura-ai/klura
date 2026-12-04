import { pool } from '../runtime-state';
import { currentPhase } from '../phases/registry';
import { draftForNote, readDrafts } from '../working-dir/read-draft';
import { wrapAgentExpression } from '../response/js-eval-wrapper';
import { recordObservedCapability as recordObservedCapabilityLogbook } from '../working-dir/logbook';
import {
  ensureAccumulator,
  ringPush,
  readArtifactFromDisk,
  RESUME_POINTER_KINDS,
  DISCOVERY_NOTE_KINDS,
  VERIFIED_EXPR_RETURNS,
  MAX_NOTE_LEN,
  MAX_REF_LEN,
  MAX_DISCOVERY_NOTE_BODY,
  MAX_VERIFIED_EXPR_LEN,
  MAX_VERIFIED_EXPRESSIONS,
  type DiscoveryArtifact,
  type ResumePointerKind,
  type DiscoveryNoteKind,
} from '../strategies/discovery-artifact';
import { asEnum, ValidationError } from '../validators';

export interface AddResumePointerArgs {
  session_id: string;
  capability: string;
  kind: ResumePointerKind;
  ref: string;
  line?: number;
  note?: string;
}

/**
 * Agent-initiated forward-looking pointer. Appends a typed reference (js_source
 * URL+line, request_index, frame_index, page_url, other) to the session's
 * artifact accumulator, scoped to the named capability so end_drive knows
 * which artifact to persist it on even when no `save_strategy` succeeded during
 * this session.
 */
export function addResumePointer(args: AddResumePointerArgs): { ok: true } {
  if (!args.session_id) throw new Error('session_id is required');
  if (typeof args.capability !== 'string' || args.capability.length === 0) {
    throw new Error('capability is required (the capability slug this pointer applies to)');
  }
  if (!RESUME_POINTER_KINDS.includes(args.kind)) {
    try {
      asEnum(args.kind, 'kind', RESUME_POINTER_KINDS);
    } catch (e) {
      if (e instanceof ValidationError) {
        throw new Error(`invalid_resume_pointer: ${e.message}`, { cause: e });
      }
      throw e;
    }
  }
  const ref = typeof args.ref === 'string' ? args.ref : '';
  if (ref.length === 0 || ref.length > MAX_REF_LEN) {
    throw new Error(`ref must be a non-empty string ≤ ${MAX_REF_LEN} chars`);
  }
  if (args.line !== undefined) {
    if (args.kind !== 'js_source') {
      throw new Error(`line is only valid when kind === "js_source" (got ${args.kind})`);
    }
    if (!Number.isInteger(args.line) || args.line <= 0) {
      throw new Error('line must be a positive integer');
    }
  }
  if (args.note !== undefined && typeof args.note !== 'string') {
    throw new Error('note must be a string');
  }
  if (args.note !== undefined && args.note.length > MAX_NOTE_LEN) {
    throw new Error(`note must be ≤ ${MAX_NOTE_LEN} chars`);
  }
  const session = pool.getSession(args.session_id);
  const acc = ensureAccumulator(session);
  const bucket = acc.agentResumePointers[args.capability] ?? [];
  acc.agentResumePointers[args.capability] = bucket;
  ringPush(bucket, {
    kind: args.kind,
    ref,
    line: args.line,
    note: args.note,
    at: new Date().toISOString(),
  });
  return { ok: true };
}

export interface AddDiscoveryNoteArgs {
  session_id: string;
  capability: string;
  kind: string;
  body: string;
  verified?: boolean;
}

/**
 * Drop a typed, prose-length hint for the next session's agent to read from the
 * discovery artifact. Unlike `add_resume_pointer` (pointers to bytes), notes
 * carry reasoning: function hints, module paths, field rotation rules,
 * byte-layout observations, verified-expression summaries, open questions. The
 * `kind` is descriptive, not prescriptive — agents categorize their own hints.
 */
export function addDiscoveryNote(args: AddDiscoveryNoteArgs): { ok: true } {
  if (!args.session_id) throw new Error('session_id is required');
  if (typeof args.capability !== 'string' || args.capability.length === 0) {
    throw new Error('capability is required');
  }
  if (
    typeof args.kind !== 'string' ||
    !DISCOVERY_NOTE_KINDS.includes(args.kind as DiscoveryNoteKind)
  ) {
    try {
      asEnum(args.kind, 'kind', DISCOVERY_NOTE_KINDS);
    } catch (e) {
      if (e instanceof ValidationError) {
        throw new Error(`invalid_discovery_note: ${e.message}`, { cause: e });
      }
      throw e;
    }
  }
  if (typeof args.body !== 'string' || args.body.length === 0) {
    throw new Error('body is required (non-empty string)');
  }
  if (args.body.length > MAX_DISCOVERY_NOTE_BODY) {
    throw new Error(`body must be ≤ ${MAX_DISCOVERY_NOTE_BODY} chars`);
  }
  const session = pool.getSession(args.session_id);
  const acc = ensureAccumulator(session);
  const bucket = acc.notes[args.capability] ?? [];
  acc.notes[args.capability] = bucket;
  ringPush(bucket, {
    kind: args.kind,
    body: args.body,
    at: new Date().toISOString(),
    ...(args.verified !== undefined ? { verified: args.verified } : {}),
  });
  return { ok: true };
}

export interface RecordObservedCapabilityArgs {
  platform: string;
  name: string;
  evidence: { source: string; [k: string]: unknown };
  why_not_lifted: string;
  hypothesis?: string;
  session_id?: string;
}

/**
 * Record a companion capability the agent observed during discovery but didn't
 * lift to its own saved strategy. The pointer persists on the platform logbook
 * (`observed_capabilities[]`) and is surfaced by `list_platform_skills` so the next
 * session sees the candidate. Dedup-by-name: re-observing the same capability
 * updates `last_observed_at` and bumps `observed_in_sessions` once per session.
 *
 * In-session lift nudge: when the recorded evidence has a 2xx status AND the
 * session is in the map graph (where `lift_observed_capability` is the
 * graduation path), attach a `_hint` suggesting graduating in-session instead
 * of leaving the slug as a breadcrumb. Agents commonly observe + walk away,
 * which forces a fresh session next time to re-discover from cold state. The
 * hint fires at the moment of the mistake (per principles.md §"teach at
 * moment of mistake") — same teach-at-the-rejection pattern as the
 * `observed_capabilities_not_lifted` end-drive detector but earlier in the
 * lifecycle.
 */
export function recordObservedCapability(args: RecordObservedCapabilityArgs): {
  ok: true;
  _hint?: string;
} {
  const input: import('../working-dir/logbook').ObservedCapabilityInput = {
    name: args.name,
    evidence: args.evidence,
    why_not_lifted: args.why_not_lifted,
  };
  if (args.hypothesis !== undefined) input.hypothesis = args.hypothesis;
  if (args.session_id !== undefined) input.session_id = args.session_id;
  recordObservedCapabilityLogbook(args.platform, input);
  const hint = composeLiftNudgeHint(args);
  return hint ? { ok: true, _hint: hint } : { ok: true };
}

/**
 * A recorded observation is a graduation candidate when its capture shows a
 * successful read. Two structural signals qualify, because agents record
 * evidence in two shapes:
 *  - a numeric 2xx `status` (the explicit success signal), or
 *  - an `endpoint` plus a captured `response_shape` with no error status —
 *    the common `{source, request_i, endpoint, headers, response_shape}` shape
 *    that omits `status` entirely. A failed capture wouldn't carry a body
 *    `response_shape`, so its presence alongside an endpoint stands in for the
 *    2xx the agent didn't transcribe.
 * A numeric `status` outside 2xx always disqualifies, even when a
 * `response_shape` is present (4xx/5xx bodies have shapes too).
 */
function evidenceLooksLiftable(evidence: { source: string; [k: string]: unknown }): boolean {
  const status = evidence.status;
  if (typeof status === 'number') return status >= 200 && status < 300;
  const hasEndpoint = typeof evidence.endpoint === 'string' && evidence.endpoint.length > 0;
  const responseShape = evidence.response_shape;
  const hasResponseShape = !!responseShape && typeof responseShape === 'object';
  return hasEndpoint && hasResponseShape;
}

/**
 * Compose the in-session lift nudge when the evidence shape + session
 * graph make graduation a real next move. Returns `null` (no hint) when:
 *  - no session_id (programmatic / unattended call without session context)
 *  - evidence shows a non-success capture (graduation candidates need a
 *    working capture to lift) — see `evidenceLooksLiftable`
 *  - session is not on the map graph (`lift_observed_capability` is the
 *    map-graph-only tool — see runtime/src/tools/lift-observed-capability.ts)
 *  - the session has already terminated (no remaining lift budget)
 */
function composeLiftNudgeHint(args: RecordObservedCapabilityArgs): string | null {
  if (!args.session_id) return null;
  if (!evidenceLooksLiftable(args.evidence)) return null;
  let session: import('../drivers/types/session').Session;
  try {
    session = pool.getSession(args.session_id);
  } catch {
    return null;
  }
  if (session.graph !== 'map') return null;
  if (session.status === 'closed') return null;
  return (
    `Captured a successful read for observed slug "${args.name}" — you can graduate it in-session ` +
    `via \`lift_observed_capability({session_id: "${args.session_id}", name: "${args.name}"})\` ` +
    `now, rather than leaving it as a breadcrumb. Lifting walks the slug through triage + ` +
    `save_strategy in this session; closing without lifting forces the next session to ` +
    `re-discover from cold state and trips the \`observed_capabilities_not_lifted\` ` +
    `end_drive detector.`
  );
}

export interface SaveVerifiedExpressionArgs {
  session_id: string;
  capability: string;
  expression: string;
  binds_args: string[];
  returns: 'hex' | 'base64' | 'string' | 'object';
  sample_byte_length?: number;
  notes?: string;
}

/**
 * Persist an expression the agent has verified works this session. The runtime
 * evaluates the expression once via driver.evaluateExpression to confirm it
 * doesn't throw and its return type matches the declared `returns` shape; only
 * then is it persisted. Next session reads these from the discovery artifact
 * and can try them first before re-deriving.
 */
export async function saveVerifiedExpression(
  args: SaveVerifiedExpressionArgs,
): Promise<{ ok: true; tested_byte_length?: number }> {
  if (!args.session_id) throw new Error('session_id is required');
  if (typeof args.capability !== 'string' || args.capability.length === 0) {
    throw new Error('capability is required');
  }
  if (typeof args.expression !== 'string' || args.expression.length === 0) {
    throw new Error('expression is required (non-empty string)');
  }
  if (args.expression.length > MAX_VERIFIED_EXPR_LEN) {
    throw new Error(`expression must be ≤ ${MAX_VERIFIED_EXPR_LEN} chars`);
  }
  if (!Array.isArray(args.binds_args)) {
    throw new Error('binds_args must be an array of declared-arg slug names');
  }
  if (!VERIFIED_EXPR_RETURNS.includes(args.returns)) {
    try {
      asEnum(args.returns, 'returns', VERIFIED_EXPR_RETURNS);
    } catch (e) {
      if (e instanceof ValidationError) {
        throw new Error(`invalid_verified_expression: ${e.message}`, { cause: e });
      }
      throw e;
    }
  }
  const session = pool.getSession(args.session_id);
  const driver = pool.driverFor(args.session_id);
  // Interpolate session-declared args into the expression's {{paramName}}
  // tokens before verifying. Without this, an expression that references a
  // declared binds_arg evaluates with the token unresolved (or `undefined`) and
  // the verify throws — a guaranteed false failure. Mirrors the try_generator
  // interpolation; only the declared binds_args are substituted.
  const declaredForCap = session.declaredCapabilities?.find(
    (d) => d.capability === args.capability,
  );
  const declaredArgs = declaredForCap?.args ?? {};
  let expressionToRun = args.expression;
  for (const name of args.binds_args) {
    const token = `{{${name}}}`;
    if (!expressionToRun.includes(token)) continue;
    const v = declaredArgs[name];
    let s = '';
    if (typeof v === 'string') s = v;
    else if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint')
      s = String(v);
    else if (v !== undefined && v !== null) s = JSON.stringify(v);
    expressionToRun = expressionToRun.split(token).join(s);
  }
  // Run the expression once to confirm it doesn't throw. We don't diff bytes
  // here (the agent has try_generator_in_page for that) — we just need "it's a
  // valid, non-throwing expression" before persisting.
  const wrapped = wrapAgentExpression(expressionToRun);
  let result: unknown;
  try {
    result = await driver.evaluateExpression(session, wrapped, { timeoutMs: 5000 });
  } catch (e) {
    // Verification failure here is a hard signal that the saved strategy (or
    // candidate expression) doesn't actually work. Observed failure mode: agent
    // saves a strategy that turns out to be broken, calls
    // save_verified_expression last as a formality, sees the verify throw, and
    // rationalizes (e.g. "page context changed"). The save on disk stays.
    // Surface the stakes so the agent doesn't walk away from a known-broken
    // save.
    throw new Error(
      `expression threw during save-time verification: ${e instanceof Error ? e.message : String(e)}. ` +
        `This means the expression does NOT work end-to-end. If you just saved a strategy whose execute path ` +
        `relies on this expression (js-eval prereq or the main endpoint), that saved strategy is broken — ` +
        `it will fail at warm execute. Either (a) re-open the session and fix the root cause (signed endpoint ` +
        `missing its signer, wrong response-body assumption, etc.) then re-save, OR (b) leave the save but add ` +
        `a discovery note via add_discovery_note({kind:"open_question", body:"<what failed>"}) so the next ` +
        `session knows to re-validate before trusting the strategy.`,
      { cause: e },
    );
  }
  let tested_byte_length: number | undefined;
  if (args.returns === 'hex' || args.returns === 'base64') {
    if (typeof result !== 'string') {
      throw new Error(
        `returns:"${args.returns}" expects a string, but expression returned ${typeof result}`,
      );
    }
    try {
      const bytes = Buffer.from(result, args.returns === 'base64' ? 'base64' : 'hex');
      tested_byte_length = bytes.length;
    } catch (e) {
      throw new Error(
        `returns:"${args.returns}" decode failed: ${e instanceof Error ? e.message : String(e)}`,
        { cause: e },
      );
    }
  }
  const acc = ensureAccumulator(session);
  const bucket = acc.verifiedExpressions[args.capability] ?? [];
  acc.verifiedExpressions[args.capability] = bucket;
  const entry: {
    expression: string;
    binds_args: string[];
    returns: 'hex' | 'base64' | 'string' | 'object';
    sample_byte_length?: number;
    notes?: string;
    tested_at: string;
  } = {
    expression: args.expression,
    binds_args: args.binds_args,
    returns: args.returns,
    tested_at: new Date().toISOString(),
  };
  if (tested_byte_length !== undefined) {
    entry.sample_byte_length = tested_byte_length;
  } else if (args.sample_byte_length !== undefined) {
    entry.sample_byte_length = args.sample_byte_length;
  }
  if (args.notes !== undefined) entry.notes = args.notes;
  bucket.push(entry);
  // Trim to cap (most recent wins).
  if (bucket.length > MAX_VERIFIED_EXPRESSIONS) {
    bucket.splice(0, bucket.length - MAX_VERIFIED_EXPRESSIONS);
  }
  return tested_byte_length !== undefined ? { ok: true, tested_byte_length } : { ok: true };
}

export interface GetDiscoveryArtifactFieldArgs {
  platform: string;
  capability: string;
  field:
    | 'tool_call_trace'
    | 'observations'
    | 'resume_pointers'
    | 'recommended_next_steps'
    | 'read_drafts';
}

/**
 * Fetch one named field from the on-disk discovery artifact when `list_platform_skills`
 * / `start_session` / `execute` elided it with an `_elided_fields` marker.
 * Use `read_drafts` for exact public preview source retained before an interruption.
 * Mirrors `get_network_log {full: true}`: default responses stay inside the MCP
 * budget, agent opts into detail on demand.
 */
export function getDiscoveryArtifactField(args: GetDiscoveryArtifactFieldArgs): {
  field: GetDiscoveryArtifactFieldArgs['field'];
  value: unknown;
} {
  if (!args.platform || !args.capability) {
    throw new Error('platform, capability, and field are required');
  }
  if (args.field === 'read_drafts')
    return { field: args.field, value: readDrafts(args.platform, args.capability) };
  const artifact: DiscoveryArtifact | null = readArtifactFromDisk(args.platform, args.capability);
  if (!artifact) {
    throw new Error(`no discovery artifact on disk for ${args.platform}:${args.capability}`);
  }
  const value = (artifact as unknown as Record<string, unknown>)[args.field];
  return { field: args.field, value: value ?? null };
}

// ---------------------------------------------------------------------------
// Tool registry metadata
// ---------------------------------------------------------------------------

import { TOOL_NAMES } from '../vocab';
import type { ToolDef } from '../tools/types';

export const TOOL_DEFS: ToolDef[] = [
  {
    name: TOOL_NAMES.addDiscoveryNote,
    phasePolicy: { category: 'discovery_artifact' },
    description:
      'Drop a typed, prose-length hint for the next session to read from the discovery artifact. Unlike `add_resume_pointer` (pointers to bytes at specific offsets), notes carry reasoning — function hints, module paths, field-rotation rules, byte-layout observations, open questions. Next session\'s agent reads these inline in `list_platform_skills.discovery_artifact.notes` and picks up where you left off. When reverse-engineering a complex send, drop a note whenever you confirm something non-obvious: "appId is sourced from meta[name=app_id]", "epoch_id = (Date.now() << 22) | random22", "sync tasks use label 46 for SendMessage, label 21 for MarkRead", etc. Cap 20 entries per capability.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        capability: { type: 'string', description: 'Capability slug this note applies to.' },
        kind: {
          type: 'string',
          enum: [
            'function_hint',
            'module_path',
            'field_rotation',
            'byte_layout',
            'verified_expression',
            'open_question',
            'user_declined_send',
            'other',
          ],
          description:
            'Descriptive category. `function_hint`: "the encoder appears to be at window.X.Y". `module_path`: webpack/require path confirmed. `field_rotation`: how a session-scoped field changes per send. `byte_layout`: wire-format breakdown. `verified_expression`: a note about an expression that worked. On the same public discovery page its latest record-list preview can also be retained as a private read draft. `open_question`: something you didn\'t have time to confirm. `other`: catch-all.',
        },
        body: {
          type: 'string',
          description:
            'The note body (≤ 500 chars). Prose, not code. Structural claims — no pasted tokens.',
        },
        verified: {
          type: 'boolean',
          description:
            'True when the claim has been confirmed via js_eval / try_generator / similar. Resets the hardness-check counter.',
        },
      },
      required: ['session_id', 'capability', 'kind', 'body'],
    },
    handler: async (raw) => {
      const args = raw as AddDiscoveryNoteArgs;
      const note = addDiscoveryNote(args);
      if (args.kind !== 'verified_expression' || args.verified === false) return note;
      const session = pool.getSession(args.session_id);
      try {
        const draft = await draftForNote(session, args.capability, () =>
          pool.driverFor(session.id).getUrl(session),
        );
        if (!draft) return note;
        const phase = currentPhase(session);
        return {
          ...note,
          read_draft: draft,
          phase,
          ...(phase === 'drive' && {
            next_step:
              'If discovery covers the requested inputs, call end_drive now. Follow the returned phase before submitting a strategy.',
          }),
          ...(phase === 'triage' && {
            next_step: 'Submit the triage plan using the retained observations.',
          }),
        };
      } catch {
        return {
          ...note,
          read_draft_error: 'The note was kept. The preview source could not be retained.',
        };
      }
    },
  },

  {
    name: TOOL_NAMES.saveVerifiedExpression,
    phasePolicy: { category: 'discovery_artifact' },
    description:
      "Persist an expression the agent has confirmed works this session. The runtime evaluates the expression once via `evaluateExpression` (with the same hex-wrapping as `js_eval`) to confirm it doesn't throw and matches the declared `returns` shape; only then does it land in the discovery artifact. Next session reads these from `list_platform_skills.discovery_artifact.verified_expressions` and can try them first instead of re-deriving. For WS sends, a successful `try_generator_in_page` result is typically the expression you save here. Cap 5 entries per capability; expressions referencing {{paramName}} placeholders must list them in `binds_args`.",
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        capability: { type: 'string' },
        expression: {
          type: 'string',
          description:
            'JS expression (≤ 2048 chars). Interpolated with {{args}} placeholders at future reuse time.',
        },
        binds_args: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Names of declared args the expression references via {{name}}. Empty array allowed when the expression is parameter-free (rare).',
        },
        returns: {
          type: 'string',
          enum: ['hex', 'base64', 'string', 'object'],
          description: 'Declared return shape. `hex` / `base64` trigger a decode check after eval.',
        },
        sample_byte_length: {
          type: 'number',
          description:
            'Optional — byte length the expression produced on the test run. Useful for next-session sanity checks.',
        },
        notes: { type: 'string', description: 'Optional prose context (≤ 200 chars).' },
      },
      required: ['session_id', 'capability', 'expression', 'binds_args', 'returns'],
    },
    handler: (args: any) =>
      saveVerifiedExpression({
        session_id: args.session_id,
        capability: args.capability,
        expression: args.expression,
        binds_args: args.binds_args,
        returns: args.returns,
        sample_byte_length: args.sample_byte_length,
        notes: args.notes,
      }),
  },

  {
    name: TOOL_NAMES.addResumePointer,
    phasePolicy: { category: 'discovery_artifact' },
    description:
      "Record a forward-looking pointer on this session for `capability` — an intention the next run should read when deciding where to resume discovery. `kind` is one of: `js_source` (URL of a script to read; pair with `line` for a specific offset), `request_index` (captured HTTP request index), `frame_index` (captured WS frame index), `page_url` (a page worth re-visiting), `other` (free-form). `ref` carries the kind-specific reference string. Use when you identified a productive next step but the current session ran out of budget — the pointer lands on the capability's discovery artifact and the next session sees it inline in list_platform_skills / start_session / execute responses. Works even when no save_strategy succeeded this session.",
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        capability: { type: 'string', description: 'Capability slug this pointer applies to.' },
        kind: {
          type: 'string',
          enum: [
            'js_source',
            'request_index',
            'frame_index',
            'page_url',
            'context_bound_handle',
            'other',
          ],
          description:
            '`js_source` — file:line pointer for an encoder/signer the next session should re-read. ' +
            '`request_index` — index into platform_map.captured_requests. ' +
            '`frame_index` — WS frame index into session.wsFrames. ' +
            '`page_url` — URL that revealed a useful surface. ' +
            '`context_bound_handle` — iframe URL / worker source that produced a valid request token ' +
            'last session (third RE-toolkit axis; agent reuses via `evaluate_in_iframe` / `evaluate_in_worker`). ' +
            '`other` — anything else.',
        },
        ref: { type: 'string', description: 'The reference string; shape depends on `kind`.' },
        line: {
          type: 'number',
          description: 'Only valid when kind === "js_source" — the 1-indexed line.',
        },
        note: { type: 'string', description: 'Short disambiguation note (≤ 120 chars).' },
      },
      required: ['session_id', 'capability', 'kind', 'ref'],
    },
    handler: (args: any) =>
      addResumePointer({
        session_id: args.session_id,
        capability: args.capability,
        kind: args.kind,
        ref: args.ref,
        line: args.line,
        note: args.note,
      }),
  },

  {
    name: TOOL_NAMES.getDiscoveryArtifactField,
    phasePolicy: { category: 'universal' },
    description:
      'Fetch a single named field from an on-disk discovery artifact when `list_platform_skills` / `start_session` / `execute` elided it due to the MCP output budget. Check the `_elided_fields` marker on the inlined artifact to see which fields to request via this tool. Use `read_drafts` for exact public preview source retained before an interruption. Mirrors `get_network_log {full: true}`: default responses stay inside the budget, you opt into detail on demand. `field` is one of: `tool_call_trace`, `observations`, `resume_pointers`, `recommended_next_steps`, `read_drafts`.',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string' },
        capability: { type: 'string' },
        field: {
          type: 'string',
          enum: [
            'tool_call_trace',
            'observations',
            'resume_pointers',
            'recommended_next_steps',
            'read_drafts',
          ],
        },
      },
      required: ['platform', 'capability', 'field'],
    },
    handler: (args: any) =>
      getDiscoveryArtifactField({
        platform: args.platform,
        capability: args.capability,
        field: args.field,
      }),
  },

  {
    name: TOOL_NAMES.recordObservedCapability,
    phasePolicy: { category: 'logbook_write' },
    description:
      "Record a companion capability you noticed during discovery but didn't lift as its own saved strategy. Persists to the platform logbook under `observed_capabilities[]`. Next run's `list_platform_skills` surfaces these so the next agent sees known unfinished candidates and can lift them. Dedup-by-name: re-observing updates `last_observed_at` and bumps `observed_in_sessions` once per session.",
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string' },
        name: {
          type: 'string',
          description:
            'Canonical capability name, slug-shaped (≤60 chars, snake_case). e.g. "lookup_thread_by_name".',
        },
        evidence: {
          type: 'object',
          description:
            'Evidence pointer. Must include `source` (e.g. "network" or "ui"); carry whatever source-specific fields help the next agent re-find the observation (endpoint, request_i, ws_i, ui_selector, ui_hint, etc.).',
          properties: {
            source: {
              type: 'string',
              description:
                'Where the observation came from — "network", "ui", or another descriptor.',
            },
          },
          required: ['source'],
        },
        why_not_lifted: {
          type: 'string',
          description:
            'One of: "separate_capability", "turn_budget", "unverified", "blocked", "other".',
        },
        hypothesis: {
          type: 'string',
          description:
            'Optional structural prose (≤800 chars) — describe what the endpoint does, not the bytes it returned.',
        },
        session_id: {
          type: 'string',
          description:
            'Optional current session id; repeat calls within the same session only bump `observed_in_sessions` once.',
        },
      },
      required: ['platform', 'name', 'evidence', 'why_not_lifted'],
    },
    handler: (args: any) =>
      recordObservedCapability({
        platform: args.platform,
        name: args.name,
        evidence: args.evidence,
        why_not_lifted: args.why_not_lifted,
        hypothesis: args.hypothesis,
        session_id: args.session_id,
      }),
  },
];
