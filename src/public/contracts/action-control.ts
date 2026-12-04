import {
  parseBoundedRecord,
  parseCapabilityId,
  parseExactRecord,
  parseJsonPointer,
  parseStableContractId,
  PublicContractError,
  type CapabilityIdV1,
  type JsonPointerV1,
} from './common';
import { canonicalJson, type JsonValueV1 } from './json';
import type { PublicReadCapabilityV1 } from './package';

export interface EnsureStateControlV1 {
  kind: 'ensure_state';
  capability: CapabilityIdV1;
  state_pointer: JsonPointerV1;
  desired: boolean;
  bindings: Record<string, JsonPointerV1>;
}

export function parseActionControl(value: unknown, field: string): EnsureStateControlV1 {
  const record = parseExactRecord(value, field, [
    'kind',
    'capability',
    'state_pointer',
    'desired',
    'bindings',
  ]);
  if (record.kind !== 'ensure_state' || typeof record.desired !== 'boolean') {
    throw new PublicContractError(field, 'must declare ensure_state with a boolean desired state');
  }
  const entries = Object.entries(parseBoundedRecord(record.bindings, field + '.bindings', 16));
  return {
    kind: 'ensure_state',
    capability: parseCapabilityId(record.capability, field + '.capability'),
    state_pointer: parseJsonPointer(record.state_pointer, field + '.state_pointer'),
    desired: record.desired,
    bindings: Object.fromEntries(
      entries.map(([name, pointer]) => [
        parseStableContractId(name, field + '.bindings key'),
        parseJsonPointer(pointer, field + '.bindings.' + name),
      ]),
    ),
  };
}

export function validateActionControls(
  capabilities: Record<CapabilityIdV1, PublicReadCapabilityV1>,
): void {
  for (const [name, action] of Object.entries(capabilities)) {
    if (!action.control) continue;
    const field = 'package.capabilities.' + name + '.control';
    const read = capabilities[action.control.capability];
    if (
      !read ||
      read.effect !== 'read' ||
      read.authentication.mode !== 'required' ||
      action.authentication.mode !== 'required' ||
      read.authentication.authentication_contract_id !==
        action.authentication.authentication_contract_id
    ) {
      throw new PublicContractError(
        field,
        'state inspection must read from the same required login realm',
      );
    }
    if (
      read.strategies.some(
        (s) =>
          s.replay !== 'safe_read' || (s.kind === 'http_request' && s.request.method !== 'GET'),
      ) ||
      read.browser_resources?.egress_rules.some((rule) =>
        rule.methods.some((m) => m !== 'GET' && m !== 'HEAD'),
      )
    ) {
      throw new PublicContractError(
        field,
        'state inspection permits only safe GET and HEAD requests',
      );
    }
    if (
      canonicalJson(read.input_schema as JsonValueV1) !==
      canonicalJson(action.input_schema as JsonValueV1)
    ) {
      throw new PublicContractError(
        field,
        'state inspection must accept the same input as the action',
      );
    }
    if (action.max_target_requests_per_call < 2 * read.max_target_requests_per_call + 2) {
      throw new PublicContractError(
        field,
        'action budget must cover two inspections and one browser dispatch',
      );
    }
  }
}
