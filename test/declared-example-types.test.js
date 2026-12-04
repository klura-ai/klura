import test from 'node:test';
import assert from 'node:assert/strict';
import { pool } from '../dist/runtime-state/index.js';
import { declareCapability } from '../dist/tools/declare-capability.js';
import { paramExampleValues, collectParamExamples } from '../dist/strategies/probe-helpers.js';

test('inputs declared after start_session replace its empty declaration', () => {
  const session = pool.createNodeOnlySession({ platform: 'example' });
  session.declaredCapabilities = [{ capability: 'list_trending', args: {}, declared_at: 1 }];
  declareCapability({ session_id: session.id, capability: 'list_trending', args: { limit: 5 } });
  const first = session.declaredCapabilities.find((d) => d.capability === 'list_trending');
  assert.deepEqual(first.args, { limit: 5 });
  assert.equal(session.declaredCapabilities.length, 1);
});

test('verification examples keep their JSON types; template examples are text', () => {
  const data = { notes: { params: { limit: { example: 5 }, open: { example: true }, q: { example: 'a b' }, none: {} } } };
  assert.deepEqual(paramExampleValues(data), { limit: 5, open: true, q: 'a b' });
  assert.deepEqual(collectParamExamples(data), { limit: '5', open: 'true', q: 'a b' });
});
