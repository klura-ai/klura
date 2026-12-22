// What someone on a new machine is told when the browser does not start.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const {
  explainBrowserLaunchFailure,
} = require('../dist/consumer/execution/public-browser/context.js');

// The messages are Playwright's own, as a clean Debian container produced them.
const NO_BROWSER = [
  "browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright/chromium-1260/chrome-linux-arm64/chrome",
  '╔════════════════════════════════════════════════════════════╗',
  '║ Looks like Playwright was just installed or updated.       ║',
  '║     npx playwright install                                 ║',
  '╚════════════════════════════════════════════════════════════╝',
].join('\n');

const NO_SANDBOX = [
  'browserType.launch: Target page, context or browser has been closed',
  'Browser logs:',
  'Chromium sandboxing failed!',
  '================================',
  "  - (alternative): Launch Chromium without sandbox using 'chromiumSandbox: false' option",
  'Call log:',
  '  - <launching> /opt/browsers/chromium-1260/chrome-linux/chrome --headless=new',
].join('\n');

test('a missing browser is answered with the command that installs one', () => {
  const text = explainBrowserLaunchFailure(NO_BROWSER);
  assert.match(text, /^no browser is installed\./);
  assert.match(text, /npx playwright install --with-deps chromium/);
  assert.ok(!text.includes('╔'));
});

test('a sandbox that cannot start names root and the Docker profile, and never advises turning it off', () => {
  const text = explainBrowserLaunchFailure(NO_SANDBOX);
  assert.match(text, /sandbox could not start/);
  assert.match(text, /not root/);
  assert.match(text, /--security-opt seccomp=seccomp-chromium\.json/);
  assert.ok(!text.includes('chromiumSandbox'));
  assert.ok(!text.includes('Call log'));
});

test('missing system libraries are answered with the command that installs them', () => {
  const text = explainBrowserLaunchFailure(
    'browserType.launch: Host system is missing dependencies to run browsers.\n  sudo npx playwright install-deps',
  );
  assert.match(text, /npx playwright install-deps chromium/);
});

test('any other failure keeps its first line only', () => {
  assert.equal(
    explainBrowserLaunchFailure('browserType.launch: Timeout 30000ms exceeded.\nCall log:\n  - x'),
    'browserType.launch: Timeout 30000ms exceeded.',
  );
});
