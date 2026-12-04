import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
const require = createRequire(import.meta.url);
const { PublicCallerV1 } = require('../dist/consumer/call.js');
const { PublicHttpExecutionError } = require('../dist/consumer/execution/node-http.js');
const { ConsumerDaemonRoutesV1 } = require('../dist/consumer/daemon-routes.js');
const { KluraConsumerClientV1 } = require('../dist/consumer/client.js');
const { createConsumerMcpTools } = require('../dist/consumer/mcp-tools.js');
const { TOOL_NAMES } = require('../dist/vocab/index.js');

const selector = { package_id: 'local-example', capability: 'save_favorite' };
const session = { session_name: 'test-account' };
const input = { ad_id: '1234' };

test('write MCP tool requires a named session and dispatches through the separate action route', async () => {
  const requests = [];
  const client = new KluraConsumerClientV1({
    invoke_daemon: async (route, body) => {
      requests.push({ route, body });
      return { ...selector, result: { kind: 'outcome', outcome_class: 'success' } };
    },
  });
  const tools = createConsumerMcpTools(client);
  const action = tools.find((tool) => tool.name === TOOL_NAMES.callPackageAction);
  assert.equal(action.annotations.readOnlyHint, false);
  assert.equal(action.annotations.idempotentHint, false);
  assert.equal(action.annotations.destructiveHint, true);
  const missing = await action.handler({ ...selector, input });
  assert.equal(missing.code, 'invalid_options');
  assert.equal(requests.length, 0);
  const success = await action.handler({ ...selector, input, ...session });
  assert.equal(success.result.outcome_class, 'success');
  assert.deepEqual(requests, [
    { route: '/consumer/action', body: { ...selector, input, ...session, timeout_ms: null } },
  ]);
});

test('action rejects a lost daemon reply as unconfirmed without repeating the request', async () => {
  let invocations = 0;
  const client = new KluraConsumerClientV1({
    invoke_daemon: async () => {
      invocations++;
      throw new Error('connection lost');
    },
  });
  const result = await client.callAction(selector, input, session);
  assert.equal(result.code, 'action_unconfirmed');
  assert.equal(result.retryable, false);
  assert.equal(invocations, 1);
});

test('a read cannot execute an action; a possibly delivered write stops after one browser dispatch', async () => {
  let requests = 0;
  const caller = new PublicCallerV1(undefined, undefined, undefined, async () => {
    requests++;
    throw new Error('connection lost after server received the request');
  });
  // Deliberately use an uncompiled object with a retry policy: the dispatcher
  // must not retry a write even if the caller has bypassed the package parser.
  const action = {
    effect: 'write',
    authentication: { mode: 'required', authentication_contract_id: 'account' },
    call_timeouts: { total_timeout_ms: 1000, per_request_timeout_ms: 1000 },
    max_target_requests_per_call: 3,
    call_retry_policy: { on: ['transport_failure'], max_retries: 2 },
    strategies: [
      {
        kind: 'http_request',
        context: 'browser',
        replay: 'indeterminate',
        request: { strategy_id: 'save', method: 'PUT' },
      },
    ],
  };
  const options = { browser_storage_state: { cookies: [], origins: [] } };
  assert.equal((await caller.call(action, input, options)).code, 'wrong_capability_effect');
  assert.equal(
    (await caller.callAction({ ...action, effect: 'read' }, input, options)).code,
    'wrong_capability_effect',
  );
  assert.equal((await caller.callAction(action, input, {})).code, 'session_required');
  assert.equal(requests, 0);
  const result = await caller.callAction(action, input, options);
  assert.equal(result.code, 'action_unconfirmed');
  assert.equal(requests, 1);

  // A cancellation signal may race with the server applying the change.
  const cancelled = new AbortController();
  const abortingCaller = new PublicCallerV1(undefined, undefined, undefined, async () => {
    requests++;
    cancelled.abort();
    throw new PublicHttpExecutionError('cancelled', 'caller disappeared', 2);
  });
  const interrupted = await abortingCaller.callAction(action, input, {
    ...options,
    signal: cancelled.signal,
  });
  assert.equal(interrupted.code, 'action_unconfirmed');
  assert.equal(requests, 2);
});

test('a daemon caller cannot promote an ordinary read tool invocation to an action', async () => {
  const calls = [];
  const routes = new ConsumerDaemonRoutesV1({
    call: async () => calls.push('read'),
    callAction: async () => calls.push('write'),
  });
  const body = { ...selector, ...session, input, timeout_ms: null };
  await assert.rejects(routes.invoke('POST', '/consumer/call', { ...body, effect: 'write' }));
  await assert.rejects(routes.invoke('POST', '/consumer/action', { ...body, session_name: null }));
  assert.deepEqual(calls, []);
  await routes.invoke('POST', '/consumer/action', body);
  await routes.invoke('POST', '/consumer/call', body);
  assert.deepEqual(calls, ['write', 'read']);
});

test('ensure-state binds the inspected target and confirms the effect after a lost reply', async () => {
  const { ensureActionState } = require('../dist/consumer/ensure-state.js');
  const control = { desired: true, state_pointer: '/member', bindings: { target: '/id' } };
  const limits = { timeout_ms: 1000, max_requests: 8 };
  const observed = data => ({ kind: 'outcome', outcome_class: 'success', data, attempts: 3 });
  async function run(first, last) {
    const calls = [];
    const result = await ensureActionState(control, limits, 3, async budget => {
      calls.push(['read', budget.max_requests]);
      return observed(calls.length === 1 ? first : last);
    }, async (budget, bindings) => {
      calls.push(['write', budget.max_requests, bindings]);
      return { kind: 'failure', code: 'action_unconfirmed', attempts: 2 };
    });
    return { calls, result };
  }
  const before = { id: 'item', member: false };
  const after = { id: 'item', member: true };
  const verified = await run(before, after);
  assert.deepEqual(verified.calls, [['read', 3], ['write', 2, { target: 'item' }], ['read', 3]]);
  assert.deepEqual(verified.result, { kind: 'action_state_confirmed', dispatch: 'attempted', state: true, attempts: 8 });
  const noOp = await run(after);
  assert.deepEqual(noOp.calls, [['read', 3]]);
  assert.equal(noOp.result.dispatch, 'skipped');
  for (const unreadable of [{ member: true }, { id: 'item', member: 'false' }]) {
    const refused = await run(unreadable);
    assert.deepEqual(refused.calls, [['read', 3]]);
    assert.equal(refused.result.code, 'response_contract_mismatch');
  }
  for (const ambiguous of [before, { ...after, id: 'different' }, { id: 'item' }]) {
    const uncertain = await run(before, ambiguous);
    assert.deepEqual(uncertain.calls, verified.calls);
    assert.equal(uncertain.result.code, 'action_unconfirmed');
  }
});
