import { PublicContractError } from '../public/contracts/common';
import type { EnsureStateControlV1 } from '../public/contracts/action-control';
import { canonicalJson, type JsonValueV1 } from '../public/contracts/json';
import { resolveJsonPointer } from '../public/contracts/value-expression';
import type { PublicCallResultV1 } from './call';

interface StepLimits {
  timeout_ms: number;
  max_requests: number;
}

type Step = (
  limits: StepLimits,
  bindings: Record<string, JsonValueV1>,
) => Promise<PublicCallResultV1>;

export async function ensureActionState(
  control: EnsureStateControlV1,
  limits: StepLimits,
  inspectionLimit: number,
  inspect: Step,
  dispatch: Step,
): Promise<PublicCallResultV1> {
  const deadline = Date.now() + limits.timeout_ms;
  let attempts = 0;
  const run = async (
    operation: Step,
    maximum: number,
    bindings: Record<string, JsonValueV1> = {},
  ): Promise<PublicCallResultV1> => {
    const timeout = deadline - Date.now();
    if (timeout < 1) return { kind: 'failure', code: 'request_timeout', attempts: 0 };
    if (maximum < 1) return { kind: 'failure', code: 'request_budget_exhausted', attempts: 0 };
    const result = await operation({ timeout_ms: timeout, max_requests: maximum }, bindings);
    attempts += result.attempts;
    return result;
  };
  const before = await run(inspect, inspectionLimit);
  if (before.kind !== 'outcome' || before.outcome_class !== 'success') return before;
  let bindings: Record<string, JsonValueV1>;
  try {
    bindings = readBindings(before.data, control);
    if (readBoolean(before.data, control) === control.desired) {
      return {
        kind: 'action_state_confirmed',
        state: control.desired,
        dispatch: 'skipped',
        attempts,
      };
    }
  } catch (error) {
    return { kind: 'failure', code: 'response_contract_mismatch', attempts, reason: String(error) };
  }
  // Keep enough requests for an independent readback even if the mutation reply is lost.
  const written = await run(dispatch, limits.max_requests - attempts - inspectionLimit, bindings);
  if (
    written.kind === 'failure' &&
    written.attempts === 0 &&
    written.code !== 'action_unconfirmed'
  ) {
    return { ...written, attempts };
  }
  const after = await run(inspect, Math.min(inspectionLimit, limits.max_requests - attempts));
  if (after.kind === 'outcome' && after.outcome_class === 'success') {
    try {
      if (
        readBoolean(after.data, control) === control.desired &&
        canonicalJson(readBindings(after.data, control)) === canonicalJson(bindings)
      ) {
        return {
          kind: 'action_state_confirmed',
          state: control.desired,
          dispatch: 'attempted',
          attempts,
        };
      }
    } catch {
      /* A malformed readback cannot confirm a mutation. */
    }
  }
  if (written.kind === 'outcome' && written.outcome_class !== 'success')
    return { ...written, attempts };
  return {
    kind: 'failure',
    code: 'action_unconfirmed',
    attempts,
    reason:
      'Readback did not confirm the requested state. Inspect the current state before another action.',
  };
}

function readBoolean(data: JsonValueV1, control: EnsureStateControlV1): boolean {
  const value = resolveJsonPointer(data, control.state_pointer, 'state inspection');
  if (typeof value !== 'boolean')
    throw new PublicContractError('state inspection', 'expected a boolean');
  return value;
}

function readBindings(
  data: JsonValueV1,
  control: EnsureStateControlV1,
): Record<string, JsonValueV1> {
  return Object.fromEntries(
    Object.entries(control.bindings).map(([name, pointer]) => [
      name,
      resolveJsonPointer(data, pointer, 'state inspection binding'),
    ]),
  );
}
