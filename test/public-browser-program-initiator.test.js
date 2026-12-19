import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';

const require = createRequire(import.meta.url);
const {
  installBrowserNetworkBoundary,
} = require('../dist/consumer/execution/public-browser/executor.js');
const {
  parseRequestInitiator,
} = require('../dist/consumer/execution/public-browser/program-initiator.js');
const {
  executeReviewedPageProgram,
  installReviewedPageProgramRunner,
} = require('../dist/consumer/execution/public-browser/page-script-executor.js');
const { OriginSchedulerV1 } = require('../dist/consumer/execution/origin-scheduler.js');
const {
  parseBrowserResourcePolicy,
} = require('../dist/consumer/execution/public-browser/resource-policy.js');

const ORIGIN = 'https://example.test';

class RecordingCdp extends EventEmitter {
  constructor() {
    super();
    this.sent = [];
    this.waiters = [];
  }

  async send(method, payload) {
    this.sent.push({ method, payload });
    for (const waiter of [...this.waiters]) {
      if (waiter.method === method && waiter.id === payload?.requestId) {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        waiter.resolve(payload);
      }
    }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
    return {};
  }

  waitFor(method, id) {
    const hit = this.sent.find((call) => call.method === method && call.payload?.requestId === id);
    if (hit) return Promise.resolve(hit.payload);
    return new Promise((resolve) => this.waiters.push({ method, id, resolve }));
  }

  async detach() {}
}

function capability() {
  const policy = parseBrowserResourcePolicy(
    {
      egress_rules: [
        {
          rule_id: 'program_api',
          phase: 'page_script',
          origin: ORIGIN,
          methods: ['GET'],
          route: { path: { kind: 'exact', value: '/api' }, query: { kind: 'none' } },
          resource_types: ['fetch', 'xhr'],
          max_requests: 1,
          max_encoded_request_body_bytes: 0,
          max_encoded_response_bytes: 1024,
        },
      ],
      max_requests_per_browser_task: 4,
      max_encoded_request_body_bytes_per_browser_task: 0,
      max_encoded_response_bytes_per_browser_task: 4096,
      max_proxy_wire_bytes_per_browser_task: 8192,
      max_single_request_body_bytes: 0,
      max_single_response_bytes: 1024,
      service_workers: 'block',
      downloads: 'block',
      popups: 'block',
      websockets: 'block',
      webtransport: 'block',
      webrtc_direct_egress: 'block',
      browser_cache: 'block',
    },
    'browser_resources',
  );
  return {
    browser_resources: policy,
    origin_traffic_policies: [
      {
        origin: ORIGIN,
        max_concurrency: 2,
        requests_per_second: 100,
        burst: 4,
        min_delay_ms: 0,
        max_redirect_hops: 0,
        circuit_breaker: {
          transient_failure_threshold: 2,
          transient_window_ms: 1000,
          cooldown_ms: 1000,
        },
      },
    ],
  };
}

async function boundaryFor(cdp) {
  const signal = new AbortController().signal;
  const boundary = await installBrowserNetworkBoundary({
    page: { context: () => ({ newCDPSession: async () => cdp, close: async () => undefined }) },
    capability: capability(),
    options: {
      input: {},
      bindings: {},
      timeout_ms: 1000,
      max_target_requests: 4,
      scheduler: new OriginSchedulerV1(),
      signal,
    },
  });
  return { boundary, signal };
}

const DOM_ONLY = {
  wait: null,
  egress_rule_ids: [],
  minimum_matching_requests: 0,
  maximum_matching_requests: 0,
};
const DOM_ONLY_LIMITS = {
  max_encoded_request_body_bytes_per_script: 0,
  max_single_request_body_bytes: 0,
  max_encoded_request_body_bytes_by_rule: {},
};
const WITH_RULES = {
  wait: null,
  egress_rule_ids: ['program_api'],
  minimum_matching_requests: 0,
  maximum_matching_requests: 1,
};
const WITH_RULES_LIMITS = {
  max_encoded_request_body_bytes_per_script: 0,
  max_single_request_body_bytes: 0,
  max_encoded_request_body_bytes_by_rule: { program_api: 0 },
};

function initiatedBy(networkId, ...urls) {
  return {
    requestId: networkId,
    type: 'XHR',
    initiator: {
      type: 'script',
      stack: {
        callFrames: urls.slice(0, 1).map((url) => ({ url, functionName: 'f', lineNumber: 0, columnNumber: 0 })),
        ...(urls.length > 1
          ? { parent: { description: 'await', callFrames: urls.slice(1).map((url) => ({ url })) } }
          : {}),
      },
    },
  };
}

function paused(requestId, path, { method = 'GET', networkId, resourceType = 'XHR' } = {}) {
  return {
    requestId,
    frameId: 'main',
    ...(networkId === undefined ? {} : { networkId }),
    request: { url: `${ORIGIN}${path}`, method, hasPostData: false },
    resourceType,
  };
}

test('a DOM-only program refuses the page’s same-origin xhr quietly, in scope and after it seals', async () => {
  const cdp = new RecordingCdp();
  const { boundary, signal } = await boundaryFor(cdp);
  const scope = boundary.beginPageScript('program', DOM_ONLY, DOM_ONLY_LIMITS, ORIGIN);
  // No initiator is ever reported: a program that declared no rules can issue
  // nothing, so the request is the page's whatever its stack.
  cdp.emit('Fetch.requestPaused', paused('feed', '/api/feed'));
  await cdp.waitFor('Fetch.failRequest', 'feed');
  boundary.assertHealthy();
  // Even a request a page_script rule would match is not this program's.
  cdp.emit('Fetch.requestPaused', paused('api', '/api'));
  await cdp.waitFor('Fetch.failRequest', 'api');
  boundary.assertHealthy();
  await boundary.finishPageScript(scope, DOM_ONLY, signal);
  cdp.emit('Fetch.requestPaused', paused('late', '/api/poll', { resourceType: 'Fetch' }));
  await cdp.waitFor('Fetch.failRequest', 'late');
  boundary.assertHealthy();
  assert.equal(boundary.target_requests(), 0);
  assert.deepEqual(
    boundary.denied_resources().map((resource) => resource.url),
    [`${ORIGIN}/api/feed`, `${ORIGIN}/api`, `${ORIGIN}/api/poll`],
  );
  await boundary.close();
});

test('a page beacon whose initiator is not the program is refused quietly and spends no budget', async () => {
  const cdp = new RecordingCdp();
  const { boundary } = await boundaryFor(cdp);
  const scope = boundary.beginPageScript('program', WITH_RULES, WITH_RULES_LIMITS, ORIGIN);
  // Initiator reported before the pause.
  cdp.emit('Network.requestWillBeSent', initiatedBy('n-beacon', `${ORIGIN}/static/app.js`));
  cdp.emit('Fetch.requestPaused', paused('beacon', '/api/log', { method: 'POST', networkId: 'n-beacon' }));
  await cdp.waitFor('Fetch.failRequest', 'beacon');
  boundary.assertHealthy();
  // Initiator reported after the pause, and a rule-matched method mismatch.
  cdp.emit('Fetch.requestPaused', paused('probe', '/api', { method: 'HEAD', networkId: 'n-probe' }));
  await new Promise((resolve) => setImmediate(resolve));
  cdp.emit('Network.requestWillBeSent', {
    requestId: 'n-probe',
    initiator: { type: 'other' },
  });
  await cdp.waitFor('Fetch.failRequest', 'probe');
  boundary.assertHealthy();
  assert.equal(boundary.target_requests(), 0);
  // The program's own request still has its whole budget.
  cdp.emit(
    'Network.requestWillBeSent',
    initiatedBy('n-own', `${ORIGIN}/static/app.js`, scope.program_source_url),
  );
  cdp.emit('Fetch.requestPaused', paused('own', '/api', { networkId: 'n-own', resourceType: 'Fetch' }));
  assert.deepEqual(await cdp.waitFor('Fetch.continueRequest', 'own'), { requestId: 'own' });
  boundary.assertHealthy();
  assert.equal(boundary.target_requests(), 1);
  assert.equal(boundary.denied_resources().length, 2);
  await boundary.close();
});

test('after a program with rules seals, the page’s own fetch is refused quietly', async () => {
  const cdp = new RecordingCdp();
  const { boundary, signal } = await boundaryFor(cdp);
  const scope = boundary.beginPageScript('program', WITH_RULES, WITH_RULES_LIMITS, ORIGIN);
  await boundary.finishPageScript(scope, WITH_RULES, signal);
  cdp.emit('Network.requestWillBeSent', initiatedBy('n-late', `${ORIGIN}/static/app.js`));
  cdp.emit('Fetch.requestPaused', paused('late', '/api', { networkId: 'n-late', resourceType: 'Fetch' }));
  await cdp.waitFor('Fetch.failRequest', 'late');
  boundary.assertHealthy();
  assert.equal(boundary.denied_resources().length, 1);
  await boundary.close();
});

test('the program’s own unmatched request still fails the task, in scope and after it seals', async () => {
  for (const sealed of [false, true]) {
    const cdp = new RecordingCdp();
    const { boundary, signal } = await boundaryFor(cdp);
    const scope = boundary.beginPageScript('program', WITH_RULES, WITH_RULES_LIMITS, ORIGIN);
    if (sealed) await boundary.finishPageScript(scope, WITH_RULES, signal);
    // The label sits below the page's own frames: the program called into the page.
    cdp.emit(
      'Network.requestWillBeSent',
      initiatedBy('n-sneak', `${ORIGIN}/static/app.js`, scope.program_source_url),
    );
    cdp.emit('Fetch.requestPaused', paused('sneak', '/other', { networkId: 'n-sneak', resourceType: 'Fetch' }));
    await cdp.waitFor('Fetch.failRequest', 'sneak');
    assert.throws(
      () => boundary.assertHealthy(),
      (error) =>
        error?.code === 'request_blocked' &&
        error.diagnostic?.kind === 'egress_rejected' &&
        error.diagnostic.phase === 'page_script',
    );
    assert.deepEqual(boundary.denied_resources(), []);
    await boundary.close();
  }
});

test('a request with no reported initiator is read strictly as the program’s', async () => {
  for (const networkId of [undefined, 'n-silent']) {
    const cdp = new RecordingCdp();
    const { boundary } = await boundaryFor(cdp);
    boundary.beginPageScript('program', WITH_RULES, WITH_RULES_LIMITS, ORIGIN);
    cdp.emit('Fetch.requestPaused', paused('unknown', '/api/log', { method: 'POST', networkId }));
    await cdp.waitFor('Fetch.failRequest', 'unknown');
    assert.throws(
      () => boundary.assertHealthy(),
      (error) => error?.code === 'request_blocked' && error.diagnostic?.phase === 'page_script',
    );
    await boundary.close();
  }
});

test('a label of another program does not make a request this program’s', async () => {
  const other = `klura-program-${randomUUID()}.js`;
  assert.deepEqual(parseRequestInitiator(initiatedBy('n', `${ORIGIN}/a.js`, other)), {
    network_id: 'n',
    labels: [other],
  });
  assert.deepEqual(parseRequestInitiator(initiatedBy('n', 'klura-program-forged.js')).labels, []);
  const cdp = new RecordingCdp();
  const { boundary } = await boundaryFor(cdp);
  boundary.beginPageScript('program', WITH_RULES, WITH_RULES_LIMITS, ORIGIN);
  cdp.emit('Network.requestWillBeSent', initiatedBy('n-old', other));
  cdp.emit('Fetch.requestPaused', paused('old', '/api/log', { networkId: 'n-old' }));
  await cdp.waitFor('Fetch.failRequest', 'old');
  boundary.assertHealthy();
  await boundary.close();
});

test('Chromium reports the reviewed program’s label in the initiator stack of its requests only', async () => {
  const browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    channel: process.env.KLURA_TEST_BROWSER_CHANNEL,
  });
  try {
    const context = await browser.newContext();
    const runner = await installReviewedPageProgramRunner(context);
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/') {
        return route.fulfill({
          contentType: 'text/html',
          body: '<script>window.siteLoad=()=>fetch("/via-page");</script>',
        });
      }
      return route.fulfill({ contentType: 'application/json', body: '{}' });
    });
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/`);
    const cdp = await context.newCDPSession(page);
    const seen = new Map();
    cdp.on('Network.requestWillBeSent', (event) => {
      seen.set(new URL(event.request.url).pathname, parseRequestInitiator(event));
    });
    await cdp.send('Network.enable');
    const label = `klura-program-${randomUUID()}.js`;
    await executeReviewedPageProgram(
      page,
      runner,
      'async () => { await fetch("/direct"); await window.siteLoad(); setTimeout(() => fetch("/later"), 0); await new Promise((r) => setTimeout(r, 50)); return { ok: true }; }',
      {},
      { kind: 'object', required_keys: ['ok'] },
      256,
      label,
    );
    await page.evaluate(() => fetch('/page-own'));
    assert.deepEqual(seen.get('/direct')?.labels, [label]);
    assert.deepEqual(seen.get('/via-page')?.labels, [label]);
    assert.deepEqual(seen.get('/page-own')?.labels, []);
    assert.ok(seen.has('/later'));
    await context.close();
  } finally {
    await browser.close();
  }
});
