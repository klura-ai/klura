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

test('a captured GET matches its address whether a space was written as + or %20', () => {
  const capture = (url) => ({ url, method: 'GET', headers: {}, status: 200, responseBody: '<html></html>', timestamp: 1 });
  const wanted = new URL('https://news.example.test/search?q=climate%20change&page=2');
  assert.equal(matchAnonymousGetCapture([capture('https://news.example.test/search?q=climate+change&page=2')], wanted).reason, 'captured');
  assert.equal(matchAnonymousGetCapture([capture('https://news.example.test/search?q=climate%20change&page=2')], wanted).reason, 'captured');
  // A different value, order, path or origin is still a different request.
  for (const other of [
    'https://news.example.test/search?q=climate+changes&page=2',
    'https://news.example.test/search?page=2&q=climate+change',
    'https://news.example.test/find?q=climate+change&page=2',
    'https://other.example.test/search?q=climate+change&page=2',
    'https://news.example.test/search?q=climate+change',
  ]) assert.equal(matchAnonymousGetCapture([capture(other)], wanted).reason, 'missing', other);
});

test('a redirecting example is reported as a redirect even when its hop was not anonymous', () => {
  const url = new URL('https://shop.example.test/item/old-slug/prd/42');
  const hop = { url: url.href, method: 'GET', headers: {}, status: 301, redirectUrl: 'https://shop.example.test/item/new-slug/prd/42',
    documentCredentialHeaders: 'unconfirmed', responseBody: null };
  const match = matchAnonymousGetCapture([hop], url);
  assert.deepEqual([match.reason, match.detail, match.status, match.redirect],
    ['missing', 'not_ok', 301, 'https://shop.example.test/item/new-slug/prd/42']);
});
