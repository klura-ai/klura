// An ordered public read is saved only by save_strategy from retained
// evidence. Closing its session must not synthesize a fetch from whatever
// request carried the example value (luma: a page-view analytics POST).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-synth-ordered-test-'));
process.env.KLURA_HOME = TMP;
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best-effort */ } });

const { synthesizeFallbacksOnClose } = await import('../dist/strategies/synthesize-on-close/index.js');
const { createPublicReadOrder, withPublicReadOrder } = await import('../dist/working-dir/public-read-order.js');

function session(platform, orderKey) {
  return {
    id: 'sess_' + platform, platform,
    declaredCapabilities: [{ capability: 'list_city_events', args: { city: 'stockholm' } }],
    savedCapabilities: [],
    performActionHistory: [{ at: Date.now() - 1000, action: 'type', selector: 'input#q', value: 'stockholm' }],
    intercepted: [{
      url: 'https://api.events.example.test/insights/events', method: 'POST',
      headers: { 'content-type': 'application/json' },
      postData: JSON.stringify({ events: [{ url: 'https://events.example.test/stockholm', name: 'page-view' }] }),
      responseStatus: 200, responseHeaders: { 'content-type': 'application/json' }, responseBody: '{}',
    }],
    intercepting: false, visitedUrls: ['https://events.example.test/stockholm'],
    ...(orderKey ? { publicReadOrderKey: orderKey, graph: 'discover' } : {}),
  };
}

test('closing an ordered public read session synthesizes nothing for that capability', async () => {
  const order = createPublicReadOrder('synth-ordered', { list_city_events: [{ city: 'stockholm' }, { city: 'berlin' }] },
    'https://events.example.test/stockholm', 'List events in a city.');
  const diag = [];
  const out = await withPublicReadOrder(order, () =>
    synthesizeFallbacksOnClose(session('synth-ordered', order.key), 'synth-ordered', null, diag));
  assert.equal(out.filter(r => r.tier === 'fetch').length, 0, JSON.stringify(out));
  assert.ok(diag.some(d => d.outcome === 'ordered_public_read' && d.capability === 'list_city_events'));
  assert.equal(fs.existsSync(path.join(TMP, 'skills', 'synth-ordered', 'fetch', 'list_city_events.json')), false);
});

test('an ordered session reached without its order context still synthesizes nothing', async () => {
  const diag = [];
  const out = await synthesizeFallbacksOnClose(session('synth-ordered-2', 'some-order-key'), 'synth-ordered-2', null, diag);
  assert.equal(out.filter(r => r.tier === 'fetch').length, 0);
  assert.ok(diag.some(d => d.outcome === 'ordered_public_read'));
});

test('the same capture outside an ordered read is still synthesized (control)', async () => {
  const diag = [];
  await synthesizeFallbacksOnClose(session('synth-unordered'), 'synth-unordered', null, diag);
  assert.equal(diag.some(d => d.outcome === 'ordered_public_read'), false);
  assert.ok(diag.some(d => d.pass === 'synth_fetch' && d.phase !== 'skip' && d.outcome !== 'entry'), JSON.stringify(diag));
});
