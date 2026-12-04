import { isDeepStrictEqual } from 'node:util';
import { activePublicReadOrder } from '../working-dir/public-read-order';
import { currentPhase } from '../phases/registry';
import type { SessionPhase } from '../phases/types';
import { publicDocumentProblem } from '../response/public-read-rows';
import { containsCredential, isSecretLeafKey } from '../gate/credential-secrets';
import { pool } from '../runtime-state';
import { checkCapabilityArgs } from '../tools/well-known-capabilities';

export interface DeclareCapabilityArgs {
  session_id: string;
  capability: string;
  args?: Record<string, unknown>;
}

/**
 * Declare a capability the agent is about to discover on this session. Used by
 * the runtime at end_drive to partition perform_action history per
 * capability and auto-derive page-script/fetch strategies by joining typed
 * literals to captured traffic. Also the declaration surface for
 * multi-capability sessions (call once per capability). For single-capability
 * sessions, pass `{capability, args}` to start_session directly and skip this
 * tool.
 */
export function declareCapability(args: DeclareCapabilityArgs): { ok: true; _hint?: string } {
  if (!args.session_id) throw new Error('session_id is required');
  if (typeof args.capability !== 'string' || args.capability.length === 0) {
    throw new Error('capability is required (slug)');
  }
  const argMap = args.args && typeof args.args === 'object' ? args.args : {};
  const session = pool.getSession(args.session_id);

  // If start_session already declared this capability with more args, the
  // agent is dropping params on the redeclare — name the lost keys so the
  // next call restores them.
  const priorHints: string[] = [];
  const prior = session.declaredCapabilities?.find((d) => d.capability === args.capability);
  if (prior?.args) {
    const droppedKeys = Object.keys(prior.args).filter((k) => !(k in argMap));
    if (droppedKeys.length > 0) {
      priorHints.push(
        `start_session declared '${args.capability}' with args {${Object.keys(prior.args).join(', ')}} but this declare_capability call only supplies {${Object.keys(argMap).join(', ') || '<none>'}}. ` +
          `Dropped: ${droppedKeys.join(', ')}. ` +
          `Auto-save needs every user-supplied literal to template the strategy — restore the missing keys with their original values.`,
      );
    }
  }

  if (!session.declaredCapabilities) session.declaredCapabilities = [];
  // start_session registers the capability with no inputs; readers take the
  // first declaration, so the inputs declared now must take its place.
  const declaration = { capability: args.capability, args: argMap, declared_at: Date.now() };
  const empty =
    prior && Object.keys(prior.args).length === 0
      ? session.declaredCapabilities.indexOf(prior)
      : -1;
  if (empty >= 0) session.declaredCapabilities[empty] = declaration;
  else session.declaredCapabilities.push(declaration);

  const wellKnownHint = checkCapabilityArgs(args.capability, argMap);
  if (wellKnownHint) priorHints.push(wellKnownHint);
  if (priorHints.length === 0) return { ok: true };
  return { ok: true, _hint: priorHints.join('\n\n') };
}

// A scoped server can register its exact first document on a catalogue
// session that already opened it. This performs no navigation or verification.
interface BoundOpenDocument {
  ok: true;
  sessionId: string;
  url: string;
  phase: SessionPhase;
  reused_open_document: true;
}

async function bindOpenDocument(args: DeclareCapabilityArgs): Promise<BoundOpenDocument> {
  const order = activePublicReadOrder();
  const session = pool.getSession(args.session_id);
  const declared = session.declaredCapabilities;
  const inputs = order?.examples[args.capability];
  const first = inputs?.[0];
  const url = args.args && Object.values(args.args)[0];
  const key = Object.keys(args.args ?? {})[0];
  const safeExample = (input: unknown): boolean => {
    if (
      !key ||
      !/^[a-zA-Z]\w{0,63}$/.test(key) ||
      isSecretLeafKey(key) ||
      ['constructor', 'prototype'].includes(key) ||
      !input ||
      typeof input !== 'object' ||
      Object.keys(input).length !== 1 ||
      !Object.hasOwn(input, key)
    )
      return false;
    const value = Object.values(input)[0];
    if (typeof value !== 'string' || !URL.canParse(value) || containsCredential(value))
      return false;
    const doc = new URL(value);
    return (
      doc.href === value &&
      doc.protocol === 'https:' &&
      doc.origin === order?.origin &&
      value !== order.startUrl &&
      !doc.username &&
      !doc.password &&
      !doc.hash &&
      ![...doc.searchParams.keys()].some(isSecretLeafKey)
    );
  };
  const allowed = (): boolean =>
    session.platform === order?.platform &&
    session.graph === 'discover' &&
    session.status === 'active' &&
    currentPhase(session) === 'drive' &&
    (!session.identity || session.identity === 'default') &&
    !session.originBlockedObservations?.length &&
    !session.publicReadOrderKey &&
    !session.publicReadOrderOrigin &&
    !session.publicReadExamples &&
    session.declaredCapabilities === declared &&
    declared?.length === 1 &&
    declared[0]?.capability === args.capability &&
    !Object.keys(declared[0].args).length;
  if (
    !order ||
    order.capability !== args.capability ||
    !allowed() ||
    inputs?.length !== 2 ||
    !inputs.every(safeExample) ||
    isDeepStrictEqual(first, inputs[1]) ||
    !args.args ||
    Object.keys(args.args).length !== 1 ||
    !isDeepStrictEqual(first, args.args) ||
    typeof url !== 'string' ||
    !URL.canParse(url) ||
    new URL(url).origin !== order.origin ||
    url === order.startUrl ||
    containsCredential(url)
  )
    throw Error('The open session does not match the anonymous document order.');
  const driver = pool.driverFor(session.id);
  const requests = (await driver.getInterceptedRequests(session)).filter((row) => row.isNavigation);
  const target = requests.at(-1);
  if (
    requests[0]?.url !== order.startUrl ||
    target?.url !== url ||
    publicDocumentProblem(target) ||
    requests.some(
      (row) =>
        row.method !== 'GET' ||
        !URL.canParse(row.url) ||
        new URL(row.url).origin !== order.origin ||
        row.redirectUrl ||
        row.status !== 200 ||
        Object.keys(row.headers).some(isSecretLeafKey),
    ) ||
    (await driver.getUrl(session)) !== url ||
    !allowed()
  ) {
    throw Error('The original catalogue and open anonymous document could not be confirmed.');
  }
  const binding = declared?.[0];
  if (!binding) {
    throw Error('The original catalogue and open anonymous document could not be confirmed.');
  }
  binding.args = args.args;
  session.publicReadExamples = order.examples;
  session.publicReadOrderOrigin = order.origin;
  session.publicReadOrderKey = order.key;
  return {
    ok: true,
    sessionId: session.id,
    url,
    phase: currentPhase(session),
    reused_open_document: true,
  };
}

// ---------------------------------------------------------------------------
// Tool registry metadata
// ---------------------------------------------------------------------------

import { TOOL_NAMES } from '../vocab';
import type { ToolDef } from '../tools/types';

export const TOOL_DEF: ToolDef = {
  name: TOOL_NAMES.declareCapability,
  phasePolicy: { category: 'capability_declaration' },
  description:
    'Declare a capability the agent is about to discover on this session. Call once per capability the user asked for (e.g. "send_message", "search_contact"). `args` is a map `{paramName: value}` of user-supplied inputs; values may be strings, numbers, booleans, arrays, objects, or null. Scalar strings can template captured request bodies, and structured values remain available through nested placeholders. For single-capability sessions, pass `{capability, args}` to start_session and skip this tool.',
  inputSchema: {
    type: 'object',
    properties: {
      session_id: { type: 'string' },
      capability: {
        type: 'string',
        description: 'Capability slug the agent is about to discover.',
      },
      args: { type: 'object', description: 'Map of user-supplied input values.' },
      use_open_document: {
        type: 'boolean',
        description:
          'Bind the scoped anonymous document order to its already opened first example in this discovery session.',
      },
    },
    required: ['session_id', 'capability'],
  },
  handler: (args: any) =>
    args.use_open_document === true
      ? bindOpenDocument(args)
      : declareCapability({
          session_id: args.session_id,
          capability: args.capability,
          args: args.args,
        }),
};
