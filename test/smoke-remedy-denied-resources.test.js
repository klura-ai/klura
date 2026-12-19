import test from 'node:test';
import assert from 'node:assert/strict';
import { smokeRemedy } from '../dist/factory/public-package/platform-export.js';

test('a refused page program names the requests the page lost, without query values', () => {
  const remedy = smokeRemedy({ kind: 'page_program_rejected', target_requests: 1, denied_resources: [
    { url: 'https://api.events.example.test/discover/get-paginated-events?place=p-123&limit=25', method: 'GET', resource_type: 'fetch', cdp_resource_type: 'Fetch' },
    { url: 'https://api.events.example.test/discover/get-paginated-events?place=p-456', method: 'GET', resource_type: 'fetch', cdp_resource_type: 'Fetch' },
  ] });
  assert.match(remedy, /refused: GET https:\/\/api\.events\.example\.test\/discover\/get-paginated-events\./);
  assert.doesNotMatch(remedy, /p-123|limit=25/);
  assert.equal(remedy.match(/get-paginated-events/g).length, 1);
});

test('a refused page program with nothing denied keeps the plain remedy', () => {
  const remedy = smokeRemedy({ kind: 'page_program_rejected', target_requests: 1, denied_resources: [] });
  assert.doesNotMatch(remedy, /asked for and was refused/);
  assert.match(remedy, /signed contract refuses/);
});

test("the browser's own favicon fetch is not named as a request the program lost", () => {
  const remedy = smokeRemedy({ kind: 'page_program_rejected', target_requests: 2, denied_resources: [
    { url: 'https://api.records.example.test/favicon.ico', method: 'GET', resource_type: '', cdp_resource_type: 'Other' },
  ] });
  assert.doesNotMatch(remedy, /favicon|asked for and was refused/);
  assert.match(remedy, /signed contract refuses/);
});
