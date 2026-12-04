import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('find_in_page reports native and ARIA disabled states for existing matches', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'klura-find-disabled-'));
  const priorHome = process.env.KLURA_HOME;
  process.env.KLURA_HOME = home;
  let pool;
  t.after(async () => {
    try {
      await pool?.shutdown();
    } finally {
      if (priorHome === undefined) delete process.env.KLURA_HOME;
      else process.env.KLURA_HOME = priorHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
  ({ pool } = await import('../dist/runtime-state/index.js'));
  const { TOOL_DEFS } = await import('../dist/tools/page-helpers.js');
  let session;
  try {
    session = await pool.createSession();
  } catch (error) {
    if (/executable doesn't exist|chromium distribution .* is not found/i.test(error.message)) {
      return t.skip('Chrome or Chromium must be installed');
    }
    throw error;
  }
  const driver = pool.driverFor(session.id);
  await driver.evaluateExpression(session, 'document.body.innerHTML = args.html', {
    args: {
      html: `
      <input id="active" aria-label="needle active input">
      <button disabled aria-disabled="false"><span id="native">needle disabled button text</span></button>
      <fieldset disabled><legend><input id="legend" title="needle legend exception"></legend>
        <input id="field" title="needle inherited field">
      </fieldset>
      <div role="button" aria-disabled="true"><span id="aria">needle ARIA child</span></div>
      <div aria-disabled="TRUE"><button id="override" aria-disabled="false">needle ARIA override</button></div>
      <select disabled><option id="choice">needle disabled select option</option></select>
    `,
    },
    timeoutMs: 5000,
  });
  const find = TOOL_DEFS.find((def) => def.name === 'find_in_page');
  const search = (needle) => find.handler({ session_id: session.id, needle });
  const { matches, total_returned } = await search('needle');
  assert.equal(total_returned, 7);
  assert.deepEqual(Object.fromEntries(matches.map((m) => [m.selector, m.disabled])), {
    '#active': false,
    '#native': true,
    '#legend': false,
    '#field': true,
    '#aria': true,
    '#override': false,
    '#choice': true,
  });
  const active = matches.find((m) => m.selector === '#active');
  assert.equal(active.attr, 'aria-label');
  assert.equal(active.value, 'needle active input');
  const absent = await search('no such control');
  assert.equal(absent.total_returned, 0);
  assert.deepEqual(absent.matches, []);
});
