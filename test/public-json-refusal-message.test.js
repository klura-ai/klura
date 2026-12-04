import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePublicJsonResponse } from '../dist/consumer/execution/node-http.js';

const html = (status) => ({ status, headers: { 'content-type': 'text/html; charset=utf-8' }, bytes: new TextEncoder().encode('<html></html>') });

test('a refused JSON read names what arrived and that the site refused it', () => {
  assert.throws(() => parsePublicJsonResponse(html(403)), (error) =>
    error.code === 'response_invalid_json' && /status 403, text\/html/.test(error.message) && /refused or challenged/.test(error.message));
});

test('a plain HTML answer names what arrived without blaming the site', () => {
  assert.throws(() => parsePublicJsonResponse(html(200)), (error) =>
    /status 200, text\/html/.test(error.message) && !/refused/.test(error.message));
});
