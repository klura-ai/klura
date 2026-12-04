import { test } from 'node:test';
import assert from 'node:assert/strict';
import { missingArgsTemplateHint } from '../dist/strategies/probe/js-eval.js';

test('a probe that reads args without args_template names the missing field', () => {
  const msg = "page.evaluate: TypeError: Cannot read properties of undefined (reading 'event_url')";
  const hint = missingArgsTemplateHint({ expression: 'fetch(args.event_url)' }, msg);
  assert.match(hint, /args_template: \{"event_url": "\{\{event_url\}\}"\}/);
  assert.equal(missingArgsTemplateHint({ expression: 'fetch(args.event_url)', args_template: { event_url: '{{event_url}}' } }, msg), '');
  assert.equal(missingArgsTemplateHint({ expression: 'document.title.x' }, msg), '');
  assert.equal(missingArgsTemplateHint({ expression: 'args.q' }, 'SyntaxError: Unexpected token'), '');
});
