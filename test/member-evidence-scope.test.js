import assert from 'node:assert/strict';
import test from 'node:test';
import { memberEvidenceScope } from '../dist/factory/public-package/member-read-evidence.js';
import { memberStateForOrigins } from '../dist/factory/public-package/smoke-session.js';

test('an order and discovery select the same login state for the exact reviewed origins', () => {
  const origin = 'https://shelf.example.test';
  const state = {
    cookies: ['shelf.example.test', '.example.test', 'example.test', '.other.test'].map(domain => ({domain})),
    origins: [{ origin }, {origin:'https://account.example.test'}],
  };
  const selected = memberStateForOrigins(state, [origin]);
  assert.deepEqual(selected, {cookies:state.cookies.slice(0, 2), origins:[{origin}]});
  const scope = memberEvidenceScope('shelf', 'tester', selected);
  state.origins[1].data = 'unrelated change';
  assert.equal(memberEvidenceScope('shelf', 'tester', memberStateForOrigins(state,[origin])), scope);
  assert.notEqual(memberEvidenceScope('shelf', 'another', selected), scope);
  assert.notEqual(memberEvidenceScope('other-platform', 'tester', selected), scope);
  selected.cookies[0].value = 'new login';
  assert.notEqual(memberEvidenceScope('shelf', 'tester', selected), scope);
  assert.throws(() => memberEvidenceScope('shelf', 'default', selected), /named/);
});
