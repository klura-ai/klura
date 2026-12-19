import { test } from 'node:test';
import assert from 'node:assert/strict';
import { humanVerificationField } from '../dist/interruptions/human-verification.js';

test('a human verification observation belongs to the session and page that supplied it', () => {
  const tree = '- heading "Performing security verification" [level=2]\n- paragraph: This page verifies you are not a bot.';
  const first = { id: 'first' };
  const expected = {human_verification:{kind:'human_verification_required',session_id:'first',page:'main'}};
  assert.deepEqual(humanVerificationField(first,tree,403),expected);
  assert.deepEqual(humanVerificationField(first,tree,403),expected);
  assert.deepEqual(humanVerificationField({id:'second'},tree,403,'popup-1').human_verification,
    {...expected.human_verification,session_id:'second',page:'popup-1'});
  assert.deepEqual(humanVerificationField(first,tree,200),{});
  assert.deepEqual(humanVerificationField(first,'- heading "Sign in"',403),{});
});
