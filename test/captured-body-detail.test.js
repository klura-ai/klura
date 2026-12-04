import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchAnonymousGetCapture } from '../dist/response/captured-body.js';

test('an unusable capture keeps reason missing and names why', () => {
  const url = new URL('https://conf.example.test/EU/ai');
  const base = { url: url.href, method: 'GET', headers: {}, status: 200, responseBody: '<html></html>' };
  assert.equal(matchAnonymousGetCapture([base], url).reason, 'captured');
  const cookie = matchAnonymousGetCapture([{ ...base, documentCredentialHeaders: 'present' }], url);
  assert.deepEqual([cookie.reason, cookie.detail], ['missing', 'credentialed']);
  const moved = matchAnonymousGetCapture([{ ...base, status: 301, redirectUrl: url.href + '/' }], url);
  assert.deepEqual([moved.reason, moved.detail, moved.status], ['missing', 'not_ok', 301]);
  assert.equal(matchAnonymousGetCapture([], url).detail, undefined);
});
