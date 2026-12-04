import test from 'node:test';
import assert from 'node:assert/strict';

import driverModule from '../dist/drivers/playwright.js';

const { PlaywrightDriver } = driverModule;

test('findInPage returns CSS selectors that resolve to the original elements', async (t) => {
  const driver = new PlaywrightDriver({ channel: 'auto', headful: false });
  let session;
  t.after(async () => {
    try {
      if (session) await driver.destroySession(session);
    } finally {
      await driver.closeBrowser();
    }
  });
  try {
    session = await driver.createSession();
  } catch (error) {
    if (/executable doesn't exist|chromium distribution .* is not found/i.test(error.message)) {
      return t.skip('Chrome or Chromium must be installed');
    }
    throw error;
  }

  const cases = [
    ['React ID', 'input', { id: ':R35tbdm:', 'data-testid': 'search-input', disabled: '' }],
    ['leading digit and punctuation', 'div', { id: '9.item [feature]' }],
    ['input name', 'input', { name: 'search"query\\part\n2' }],
    ['data attribute name and value', 'span', { 'data-track:label': 'topic"]\\issue\n3' }],
    ['empty data attribute', 'button', { 'data-testid': '' }],
    ['plain test ID', 'section', { 'data-testid': 'search-results' }],
    ['qualified tag', 'app:panel', { 'data-testid': 'panel' }],
  ];
  for (const [label, tag, attributes] of cases) {
    await t.test(label, async () => {
      await driver.evaluateExpression(
        session,
        `(() => {
          const element = document.createElement(args.tag);
          for (const [key, value] of Object.entries(args.attributes)) element.setAttribute(key, value);
          element.title = args.label;
          document.body.replaceChildren(document.createElement(args.tag), element);
        })()`,
        { args: { tag, attributes, label }, timeoutMs: 5000 },
      );
      const matches = await driver.findInPage(session, label);
      assert.equal(matches.length, 1);
      const { selector } = matches[0];
      const title = await driver.evaluateExpression(session, 'document.querySelector(args.selector).title', {
        args: { selector }, timeoutMs: 5000,
      });
      assert.equal(title, label);
      assert.equal(await driver.getAttribute(session, selector, 'title'), label);
    });
  }
});
