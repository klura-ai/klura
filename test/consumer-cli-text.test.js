// What a person at a terminal sees. Scripts keep getting one JSON value per
// result; these pin the readable form of the results a newcomer meets first.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { renderConsumerText, consumerFailureText } = require('../dist/consumer/cli-text.js');

const capability = (id, run = false) => ({
  capability: id,
  description: `About ${id}.`,
  run_supported: run,
  transports: ['http_node'],
});

test('search lists each tool with its description and says what to do next', () => {
  const text = renderConsumerText({
    kind: 'package_search',
    query: 'weather',
    next_cursor: null,
    items: [
      {
        package_id: 'open-meteo',
        display_name: 'Open-Meteo',
        description: 'Forecasts.',
        capabilities: [capability('get_forecast'), capability('search_locations')],
      },
    ],
  });
  assert.match(text, /^open-meteo {2}Open-Meteo\n {4}Forecasts\.\n {4}2 capabilities/);
  assert.match(text, /Next: klura show <package>$/);
  assert.equal(
    renderConsumerText({ kind: 'package_search', query: 'zzz', items: [], next_cursor: null }),
    'No tool matches "zzz".',
  );
});

test('show names every capability, and a capability shows its input and a command to try', () => {
  const tool = {
    package_id: 'github',
    display_name: 'GitHub',
    description: 'Repositories.',
    domains: ['github.com'],
    stable_version: '1.0.0',
    capabilities: [capability('search_repositories', true)],
  };
  const listing = renderConsumerText({ kind: 'package_detail', package: tool });
  assert.match(listing, /GitHub {2}\(github 1\.0\.0\)/);
  assert.match(listing, /github\.search_repositories {2}\(call or run\)/);
  assert.match(listing, /Next: klura install github/);

  const detail = renderConsumerText({
    kind: 'capability_detail',
    package: tool,
    capability: {
      summary: capability('search_repositories', true),
      authentication: { mode: 'none' },
      request_origins: ['https://api.github.com'],
      navigation_origins: [],
      max_target_requests_per_call: 1,
      call_timeouts: { total_timeout_ms: 30000 },
      input_schema: {
        type: 'object',
        properties: { query: { type: 'string' }, page: { type: 'number' } },
        required: ['query'],
      },
    },
  });
  assert.match(detail, /Input:\n {2}query {2}string, required\n {2}page {2}number\n/);
  assert.match(detail, /Reaches: https:\/\/api\.github\.com\nLimits: 1 requests per call, 30 s/);
  assert.match(detail, /Try: klura call github\.search_repositories --input '\{"query":"…"\}'/);
});

test('a call shows its data, and a failed call its code, reason and a way forward', () => {
  const call = (result) => renderConsumerText({ kind: 'call', result });
  assert.equal(
    call({ kind: 'outcome', outcome_class: 'success', data: { name: 'Kiruna' } }),
    '{\n  "name": "Kiruna"\n}',
  );
  assert.match(
    call({ kind: 'failure', code: 'invalid_input', reason: 'call.input: is missing "name"' }),
    /^Failed: invalid_input — call\.input: is missing "name"\nThe input does not match/,
  );
  assert.equal(consumerFailureText('some_new_code'), 'Failed: some_new_code');
});

test('install, installed and remove read as sentences', () => {
  const artifact = { package_id: 'ikea', version: '2.0.0' };
  assert.match(
    renderConsumerText({ kind: 'install_result', action: 'installed', artifact }),
    /^Installed ikea 2\.0\.0\./,
  );
  assert.equal(
    renderConsumerText({ kind: 'install_result', action: 'already_active', artifact }),
    'ikea 2.0.0 is already installed.',
  );
  assert.equal(
    renderConsumerText({ kind: 'installed_packages', items: [artifact] }),
    'ikea  2.0.0',
  );
  assert.match(
    renderConsumerText({ kind: 'installed_packages', items: [] }),
    /Nothing is installed yet/,
  );
  assert.equal(
    renderConsumerText({ kind: 'remove_result', action: 'removed', package_id: 'ikea' }),
    'Removed ikea.',
  );
});

test('a result with no dedicated layout is still shown whole', () => {
  const value = { kind: 'run_wait', run: { run_id: 'r1', state: 'completed' } };
  assert.deepEqual(JSON.parse(renderConsumerText(value)), value);
});
