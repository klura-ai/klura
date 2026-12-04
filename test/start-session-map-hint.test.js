// start_session graph: 'map' hint.
//
// Per-graph teaching for the map flow — fires once at start_session when
// graph: 'map' is active and no higher-priority _hint has claimed the slot
// (auto-execute, etc.). The hint comes from the active graph's
// `startSessionHint` GraphConfig knob.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-map-hint-'));
process.env.KLURA_HOME = TMP;
process.on('exit', () => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {}
});

const { startSession } = await import('../dist/index.js');
const { pool } = await import('../dist/runtime-state/index.js');

function patchPoolForFakeBrowser(finalUrl = 'https://x.example/') {
  const fakeDriver = {
    navigate: async () => {},
    getAccessibilityTree: async () => '<root />',
    getUrl: async () => finalUrl,
    consumePendingNavs: async () => [],
    captureFormSummary: async () => [],
  };
  const fakeSession = {
    id: 'sess-map-hint-' + Math.random().toString(36).slice(2, 8),
    domNavigations: [],
    domFormsObserved: [],
    visitedUrls: [],
  };
  const origCreate = pool.createSession;
  const origDriver = pool.driverFor;
  pool.createSession = async () => fakeSession;
  pool.driverFor = (id) => (id === fakeSession.id ? fakeDriver : origDriver.call(pool, id));
  return {
    fakeSession,
    restore: () => {
      pool.createSession = origCreate;
      pool.driverFor = origDriver;
    },
  };
}

test("graph: 'map' → response carries the map-graph start hint", async () => {
  const { restore } = patchPoolForFakeBrowser();
  try {
    const result = await startSession('https://x.example/', { graph: 'map' });
    assert.ok(result._hint, 'map graph has a hint');
    assert.match(result._hint, /Map mode/i);
    assert.match(result._hint, /mutating actions/);
    assert.match(result._hint, /Default target/i);
    assert.ok(result._hint.length < 800, `hint should be terse, got ${result._hint.length} chars`);
  } finally {
    restore();
  }
});

test("graph: 'discover' → no map-graph hint", async () => {
  const { restore } = patchPoolForFakeBrowser();
  try {
    const result = await startSession('https://x.example/', { graph: 'discover' });
    if (result._hint) {
      assert.doesNotMatch(result._hint, /Map mode/);
    }
  } finally {
    restore();
  }
});

test('graph omitted → no map-graph hint (defaults to discover)', async () => {
  const { restore } = patchPoolForFakeBrowser();
  try {
    const result = await startSession('https://x.example/');
    if (result._hint) {
      assert.doesNotMatch(result._hint, /Map mode/);
    }
  } finally {
    restore();
  }
});

test('start_session tracks the actual landing URL after navigation redirects', async () => {
  const finalUrl = 'https://x.example/landing';
  const { fakeSession, restore } = patchPoolForFakeBrowser(finalUrl);
  try {
    const result = await startSession('https://x.example/start');
    assert.equal(result.url, finalUrl);
    assert.equal(fakeSession.lastSurfaceUrl, finalUrl);
  } finally {
    restore();
  }
});

test('the MCP host carries its public order into the map session', async () => {
  const {fakeSession, restore} = patchPoolForFakeBrowser();
  const {createKluraServer, bridgeServer} = await import('../agent/lib/mcp-bridge.js');
  let bridge;
  try {
    const server = await createKluraServer({allowedToolNames:['start_session'],
      publicReadOrder:{platform:'radio',capabilities:{search_recordings:['Quartz','tangerine']}}});
    bridge = await bridgeServer(server);
    const reply = await bridge.dispatch('start_session',{url:'https://x.example/',graph:'map',platform:'radio'});
    assert.equal(reply.parsed?.sessionId, fakeSession.id, reply.text);
    assert.deepEqual(fakeSession.publicReadExamples,{search_recordings:['Quartz','tangerine']});
  } finally {
    await bridge?.close();
    restore();
  }
});
