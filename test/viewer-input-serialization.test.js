// Regression test: the viewer's WS message handler must process input
// messages strictly in arrival order. A click is a stream (pointer_move* →
// pointer_down → pointer_up) and each pointer_move expands to several
// sequential mouseMove calls (Catmull-Rom). When the handler ran each message
// in a non-awaited `void (async()=>{})()`, those handlers overlapped — the
// interpolated moves dragged the shared `page.mouse` off-target between
// mouse.down() and mouse.up(), so viewer clicks never landed.

import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { chromium } from 'playwright';

// Isolated KLURA_HOME so the remote-secret keyfile lands in a tmpdir.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-viewer-ser-'));
process.env.KLURA_HOME = tmpHome;

const { startViewer, stopViewer } = await import('../dist/remote/viewer.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('viewer serialises WS input handlers — pointer ops never interleave', async () => {
  const ops = [];
  let active = 0;
  let maxConcurrent = 0;
  // Each guarded driver op holds `active` for 10ms. If two handlers run
  // concurrently, `active` exceeds 1 and the test fails.
  const guard = (name) => async () => {
    active++;
    maxConcurrent = Math.max(maxConcurrent, active);
    ops.push(name);
    await sleep(10);
    active--;
  };
  const driver = /** @type {any} */ ({
    screenshotJpeg: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    onFocusChange: async () => () => {},
    onSubPagesChange: async () => () => {},
    viewportSize: () => ({ width: 1280, height: 720 }),
    setViewport: async () => {},
    mouseDown: guard('down'),
    mouseUp: guard('up'),
    mouseMove: guard('move'),
    mouseClick: guard('click'),
    touchStart: guard('tdown'),
    touchMove: guard('tmove'),
    touchEnd: guard('tup'),
    touchTap: guard('ttap'),
    keyPress: guard('key'),
    typeText: guard('type'),
    scroll: guard('scroll'),
  });
  const session = /** @type {any} */ ({ id: 's1', hasTouch: false, subPages: [] });

  const viewer = await startViewer('ser-test', driver, session, {});
  const ws = new WebSocket(
    `ws://localhost:${viewer.port}/ws?token=${encodeURIComponent(viewer.token)}&v=${encodeURIComponent(viewer.integrity)}`,
  );
  await new Promise((res, rej) => {
    ws.on('open', res);
    ws.on('error', rej);
  });
  ws.send(
    JSON.stringify({
      type: 'capabilities',
      hasTouch: false,
      maxTouchPoints: 0,
      screenWidth: 1280,
      screenHeight: 720,
      devicePixelRatio: 1,
    }),
  );
  await sleep(100);

  // A realistic click stream: a move-stream priming Catmull-Rom, then down, a
  // move during the click, then up — all fired back-to-back.
  for (const m of [
    { type: 'pointer_move', x: 0.4, y: 0.5 },
    { type: 'pointer_move', x: 0.45, y: 0.5 },
    { type: 'pointer_move', x: 0.49, y: 0.5 },
    { type: 'pointer_move', x: 0.5, y: 0.5 },
    { type: 'pointer_down', x: 0.5, y: 0.5 },
    { type: 'pointer_move', x: 0.5, y: 0.5 },
    { type: 'pointer_up', x: 0.5, y: 0.5 },
  ]) {
    ws.send(JSON.stringify(m));
  }

  await sleep(800);
  ws.close();
  await stopViewer('ser-test');

  assert.strictEqual(
    maxConcurrent,
    1,
    `pointer ops overlapped (maxConcurrent=${maxConcurrent}) — handlers not serialised`,
  );
  const di = ops.indexOf('down');
  const ui = ops.lastIndexOf('up');
  assert.ok(di >= 0 && ui >= 0, `expected down+up in ops, got [${ops.join(',')}]`);
  assert.ok(di < ui, `down must precede up, got [${ops.join(',')}]`);
});

test('a burst of pointer moves cannot queue ahead of a click', async (t) => {
  let moves = 0;
  let lastMoveX;
  let resolveClick;
  const clicked = new Promise((resolve) => { resolveClick = resolve; });
  const id = 'move-backlog-test';
  const driver = {
    screenshotJpeg: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    onFocusChange: async () => () => {},
    onSubPagesChange: async () => () => {},
    viewportSize: async () => ({ width: 1000, height: 1000 }),
    mouseMove: async (_session, x) => {
      moves++;
      lastMoveX = x;
      await sleep(12);
    },
    mouseDown: async () => {},
    mouseUp: async () => resolveClick({ moves, lastMoveX }),
  };
  const viewer = await startViewer(id, driver, { id, hasTouch: false, subPages: [] }, {});
  const ws = new WebSocket(
    `ws://localhost:${viewer.port}/ws?token=${encodeURIComponent(viewer.token)}&v=${encodeURIComponent(viewer.integrity)}`,
  );
  t.after(async () => { ws.close(); await stopViewer(id); });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({ type: 'capabilities', hasTouch: false }));
  for (let index = 1; index <= 100; index++) {
    ws.send(JSON.stringify({ type: 'pointer_move', x: index / 200, y: 0.5 }));
  }
  ws.send(JSON.stringify({ type: 'pointer_down', x: 0.5, y: 0.5 }));
  ws.send(JSON.stringify({ type: 'pointer_up', x: 0.5, y: 0.5 }));
  const actual = await Promise.race([clicked, sleep(1000).then(() => null)]);
  assert.ok(actual, 'click did not wait for the complete movement backlog');
  assert.ok(actual.moves <= 2, `processed ${actual.moves} movements before the click`);
  assert.equal(actual.lastMoveX, 500);
});

test('viewer maps popup clicks to the popup dimensions', async () => {
  let resolveClick;
  const clicked = new Promise((resolve) => { resolveClick = resolve; });
  const driver = {
    screenshotJpeg: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    onFocusChange: async () => () => {},
    onSubPagesChange: async () => () => {},
    viewportSize: async (_session, opts) => opts?.page === 'popup-1'
      ? { width: 600, height: 640 }
      : { width: 1280, height: 720 },
    mouseDown: async (_session, x, y, opts) => resolveClick([x, y, opts]),
  };
  const session = { id: 'popup-test', hasTouch: false, subPages: [{ id: 'popup-1' }] };
  const viewer = await startViewer('popup-size-test', driver, session, {});
  const ws = new WebSocket(
    `ws://localhost:${viewer.port}/ws?token=${encodeURIComponent(viewer.token)}&v=${encodeURIComponent(viewer.integrity)}`,
  );
  try {
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.send(JSON.stringify({ type: 'capabilities', hasTouch: false }));
    ws.send(JSON.stringify({ type: 'switch_page', id: 'popup-1' }));
    ws.send(JSON.stringify({ type: 'pointer_down', x: 0.75, y: 0.5 }));
    const hit = await Promise.race([clicked, sleep(1000).then(() => null)]);
    assert.deepEqual(hit, [450, 320, { page: 'popup-1' }]);
  } finally {
    ws.close();
    await stopViewer('popup-size-test');
  }
});

test('viewer releases a drag when the mouse leaves its canvas', async (t) => {
  let browser;
  try {
    browser = await chromium.launch({ channel: 'chrome' });
  } catch (chromeError) {
    try {
      browser = await chromium.launch();
    } catch (error) {
      if (!String(error).includes("Executable doesn't exist") ||
          !String(chromeError).includes('not found')) throw error;
      t.skip('Chromium and Chrome are unavailable');
      return;
    }
  }
  t.after(() => browser.close());

  let resolveRelease;
  const released = new Promise((resolve) => { resolveRelease = resolve; });
  let resolvePress;
  const pressed = new Promise((resolve) => { resolvePress = resolve; });
  const id = 'drag-release-test';
  const driver = {
    screenshotJpeg: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    onFocusChange: async () => () => {},
    onSubPagesChange: async () => () => {},
    viewportSize: async () => ({ width: 300, height: 150 }),
    setViewport: async () => {},
    mouseDown: async () => resolvePress(),
    mouseMove: async () => {},
    mouseUp: async () => resolveRelease(true),
  };
  const viewer = await startViewer(id, driver, { id, hasTouch: false, subPages: [] }, {});
  t.after(() => stopViewer(id));

  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  await page.goto(viewer.localUrl);
  await page.getByRole('button', { name: 'Done' }).waitFor();
  const box = await page.locator('canvas').boundingBox();
  assert.ok(box);
  const x = box.x + box.width / 2;
  await page.mouse.move(x, box.y + box.height / 2);
  await page.mouse.down();
  assert.equal(await Promise.race([pressed.then(() => true), sleep(1000).then(() => false)]), true);
  await page.mouse.move(x, box.y - 10);
  await page.mouse.up();
  assert.equal(await Promise.race([released, sleep(1000).then(() => false)]), true);
});

// Modality is keyed on isMobile, not hasTouch. The default `desktop` preset
// reports hasTouch:true (so touch clients can connect) but lays its page out for
// a pointer — it must receive MOUSE input. Dispatching synthetic touch into it
// makes hover moves throw at CDP and drops clicks on cursor drift.
async function runClickStream(session) {
  const ops = [];
  const rec = (name) => async () => {
    ops.push(name);
  };
  const driver = /** @type {any} */ ({
    screenshotJpeg: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    onFocusChange: async () => () => {},
    onSubPagesChange: async () => () => {},
    viewportSize: () => ({ width: 1280, height: 720 }),
    setViewport: async () => {},
    mouseDown: rec('down'),
    mouseUp: rec('up'),
    mouseMove: rec('move'),
    mouseClick: rec('click'),
    touchStart: rec('tdown'),
    touchMove: rec('tmove'),
    touchEnd: rec('tup'),
    touchTap: rec('ttap'),
    keyPress: rec('key'),
    typeText: rec('type'),
    scroll: rec('scroll'),
  });
  const id = `mod-${session.id}`;
  const viewer = await startViewer(id, driver, session, {});
  const ws = new WebSocket(
    `ws://localhost:${viewer.port}/ws?token=${encodeURIComponent(viewer.token)}&v=${encodeURIComponent(viewer.integrity)}`,
  );
  await new Promise((res, rej) => {
    ws.on('open', res);
    ws.on('error', rej);
  });
  ws.send(JSON.stringify({ type: 'capabilities', hasTouch: false, screenWidth: 1280 }));
  await sleep(80);
  // Hover stream with no button down, then a still click.
  for (const m of [
    { type: 'pointer_move', x: 0.4, y: 0.5 },
    { type: 'pointer_move', x: 0.5, y: 0.5 },
    { type: 'pointer_down', x: 0.5, y: 0.5 },
    { type: 'pointer_up', x: 0.5, y: 0.5 },
  ]) {
    ws.send(JSON.stringify(m));
  }
  await sleep(300);
  ws.close();
  await stopViewer(id);
  return ops;
}

test('desktop touch-capable session dispatches MOUSE, not touch', async () => {
  const ops = await runClickStream({
    id: 'desktop',
    hasTouch: true,
    isMobile: false,
    subPages: [],
  });
  assert.ok(ops.includes('down') && ops.includes('up'), `expected mouse down/up, got [${ops}]`);
  assert.ok(
    !ops.some((o) => o.startsWith('t')),
    `desktop must not emit touch ops, got [${ops}]`,
  );
});

test('mobile session dispatches touch, and hover moves never touchMove without a touch down', async () => {
  const ops = await runClickStream({
    id: 'mobile',
    hasTouch: true,
    isMobile: true,
    subPages: [],
  });
  assert.ok(ops.includes('tdown') && ops.includes('tup'), `expected touch down/up, got [${ops}]`);
  // The two hover pointer_moves arrived before pointer_down — they must NOT
  // have produced touchMove calls (CDP would reject them with no active touch).
  const firstDown = ops.indexOf('tdown');
  assert.ok(
    !ops.slice(0, firstDown).includes('tmove'),
    `hover moves before touch-down must be dropped, got [${ops}]`,
  );
});
