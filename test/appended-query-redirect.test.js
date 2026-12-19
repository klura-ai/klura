// A site that answers a requested document with one redirect appending query
// pairs of its own (bbc.com: /search?q=… → /search?q=…&edgeauth=<token>) is
// read on the requested address: evidence, capture classification, contract and
// replay egress all accept exactly that shape and keep refusing every other.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { appendedQueryRedirectProblem } = require('../dist/public/contracts/appended-query.js');
const { orderedReadEvidence } = require('../dist/factory/public-package/ordered-read-evidence.js');
const { discoverObservedPage } = require('../dist/factory/public-package/discovered-page.js');
const { followAppendedQueryRedirects, matchAnonymousGetCapture } = require('../dist/response/captured-body.js');
const { attachCdpNetworkCapture, getInterceptedFromSink } = require('../dist/drivers/cdp-network-capture.js');
const { installBrowserNetworkBoundary } = require('../dist/consumer/execution/public-browser/executor.js');
const { OriginSchedulerV1 } = require('../dist/consumer/execution/origin-scheduler.js');
const { parseBrowserResourcePolicy } = require('../dist/consumer/execution/public-browser/resource-policy.js');

const origin = 'https://www.bbc.com';
const inputs = [{ q: 'climate change' }, { q: 'football' }];
const order = {
  key: 'bbc-order',
  platform: 'bbc',
  capability: 'search_news',
  origin,
  purpose: 'Search BBC news.',
  examples: { search_news: inputs },
};

/** The captures one ordered example leaves: the requested GET answered 302,
 *  then the document it led to. `target` rewrites the redirect target. */
function example(index, { target, hop = {}, doc = {} } = {}) {
  const query = inputs[index].q.replace(/ /g, '+');
  const requested = `${origin}/search?q=${query}`;
  const landed = target?.(requested, index) ?? `${requested}&edgeauth=eyJtoken${index}`;
  return [
    { method: 'GET', url: requested, headers: {}, postData: null, status: 302, responseBody: null,
      isNavigation: true, redirectUrl: landed, timestamp: index * 10 + 1, ...hop },
    { method: 'GET', url: landed, headers: {}, postData: null, status: 200, isNavigation: true,
      timestamp: index * 10 + 2, documentCredentialHeaders: 'absent', responseMimeType: 'text/html',
      responseBodyFormat: 'text', responseBody: '<html><h1>Results</h1></html>',
      observed_public_fields: [{ example_index: index, script_index: 0,
        fields: { headline: '/headline', count: '/count' },
        values: { headline: index ? 'Football results' : 'Climate news', count: index + 3 } }],
      ...doc },
  ];
}
const captures = (options) => [...example(0, options), ...example(1, options)];

test('the redirect shape is judged on origin, path, fragment and the requested pairs', () => {
  const from = `${origin}/search?q=climate+change`;
  assert.equal(appendedQueryRedirectProblem(from, `${from}&edgeauth=abc`), undefined);
  assert.equal(appendedQueryRedirectProblem(from, '/search?q=climate%20change&edgeauth=abc'), undefined);
  assert.equal(appendedQueryRedirectProblem(`${origin}/search`, `${origin}/search?edgeauth=abc`), undefined);
  assert.match(appendedQueryRedirectProblem(from, `${origin}/results?q=climate+change&edgeauth=a`), /changes the path/);
  assert.match(appendedQueryRedirectProblem(from, `https://edge.bbc.com/search?q=climate+change&e=a`), /another origin/);
  assert.match(appendedQueryRedirectProblem(from, `${origin}/search?q=weather&edgeauth=a`), /changes the requested query value of "q"/);
  assert.match(appendedQueryRedirectProblem(from, `${origin}/search?edgeauth=a&q=climate+change`), /removes or reorders/);
  assert.match(appendedQueryRedirectProblem(from, `${from}&q=other`), /repeats the query key "q"/);
  assert.match(appendedQueryRedirectProblem(from, from), /appends no query pair/);
  assert.match(appendedQueryRedirectProblem(from, `${from}#top&x=1`), /fragment/);
  assert.match(appendedQueryRedirectProblem(from, `${from}&a=1&b=2&c=3&d=4&e=5`), /at most 4/);
});

test('bbc-shaped redirects with different tokens yield the requested-address template and a one-hop contract', () => {
  const { evidence, derived } = orderedReadEvidence({ order, captures: captures() });
  assert.equal(evidence.address.template, `${origin}/search?q={{q}}`);
  assert.deepEqual(evidence.examples.map((row) => [row.address, row.capture]), [
    [`${origin}/search?q=climate+change`, 'captured'],
    [`${origin}/search?q=football`, 'captured'],
  ]);
  assert.ok(derived, evidence.next_step);
  assert.equal(derived.address, `${origin}/search?q={{q}}`);
  const spec = derived.draft.review.capabilities.search_news;
  assert.deepEqual(spec.fixtures.map((fixture) => fixture.input), inputs);
  assert.equal(spec.contract.origin_traffic_policies[0].max_redirect_hops, 1);
  assert.equal(spec.contract.max_target_requests_per_call, 2);
  const [rule] = spec.contract.browser_resources.egress_rules;
  assert.equal(rule.redirect_appended_query, true);
  assert.equal(rule.max_requests, 2);
  assert.equal(spec.contract.browser_resources.max_requests_per_browser_task, 2);
  assert.deepEqual(rule.route.query, { kind: 'keys', required: ['q'], allowed: ['q'] });
  assert.deepEqual(derived.draft.examples.map((row) => row.data.headline), ['Climate news', 'Football results']);
});

test('a read whose documents were requested directly keeps a contract without redirects', () => {
  const direct = inputs.flatMap((input, index) => example(index).slice(1).map((doc) => ({
    ...doc, url: `${origin}/search?q=${input.q.replace(/ /g, '+')}`,
  })));
  const { evidence, derived } = orderedReadEvidence({ order, captures: direct });
  assert.ok(derived, evidence.next_step);
  const spec = derived.draft.review.capabilities.search_news;
  assert.equal(spec.contract.origin_traffic_policies[0].max_redirect_hops, 0);
  assert.equal(spec.contract.max_target_requests_per_call, 1);
  const [rule] = spec.contract.browser_resources.egress_rules;
  assert.equal('redirect_appended_query' in rule, false);
  assert.equal(rule.max_requests, 1);
});

test('the target document keeps its own anonymity, status and clipping checks', () => {
  const url = new URL(`${origin}/search?q=climate+change`);
  const followed = (doc) => matchAnonymousGetCapture(followAppendedQueryRedirects(example(0, { doc })), url);
  assert.equal(followed({}).reason, 'captured');
  assert.equal(followed({ documentCredentialHeaders: 'unconfirmed' }).detail, 'credentialed');
  assert.equal(followed({ responseBody_truncated: true }).reason, 'clipped');
  assert.equal(followed({ status: 404 }).detail, 'not_ok');
  // Without the view the requested address stays a redirect.
  assert.equal(matchAnonymousGetCapture(example(0), url).detail, 'not_ok');
  // Following is idempotent and never chains two hops into one.
  const twice = followAppendedQueryRedirects(followAppendedQueryRedirects(captures()));
  assert.deepEqual(twice, followAppendedQueryRedirects(captures()));
});

test('redirects of any other shape keep refusing, with the redirect named', () => {
  const refused = (options) => {
    const { evidence, derived } = orderedReadEvidence({ order, captures: captures(options) });
    assert.equal(derived, undefined);
    assert.doesNotMatch(evidence.next_step, /share no template/);
    return evidence.next_step;
  };
  assert.match(
    refused({ target: (requested, i) => requested.replace('/search', '/results') + '&edgeauth=t' + i }),
    /redirected to .*\/results\?q=.*: it changes the path from \/search to \/results/,
  );
  assert.match(
    refused({ target: (requested, i) => requested.replace(origin, 'https://edge.bbc.co.uk') + '&e=' + i }),
    /redirected to https:\/\/edge\.bbc\.co\.uk.*: it leads to another origin/,
  );
  // The requested address given outright: its capture is the refused redirect, named.
  const crossOrigin = orderedReadEvidence({ order, address: `${origin}/search?q={{q}}`,
    captures: captures({ doc: { observed_public_fields: undefined },
      target: (requested, i) => requested.replace(origin, 'https://edge.bbc.co.uk') + '&e=' + i }) });
  assert.equal(crossOrigin.derived, undefined);
  assert.match(crossOrigin.evidence.next_step,
    /^Example 1 cannot be read from its address: .* redirects to https:\/\/edge\.bbc\.co\.uk.*leads to another origin/);
  // A requested pair the redirect changes.
  const paged = { target: (requested, i) => `${requested.replace('&page=1', '')}&page=2&edgeauth=t${i}` };
  const pagedCaptures = captures(paged).map((row) => row.status === 302
    ? { ...row, url: row.url + '&page=1' } : row);
  const changed = orderedReadEvidence({ order, captures: pagedCaptures });
  assert.equal(changed.derived, undefined);
  assert.match(changed.evidence.next_step, /changes the requested query value of "page"/);
  // Two hops, each appending a token: the second hop is never followed.
  const chained = inputs.flatMap((input, index) => {
    const [hop, doc] = example(index);
    const middle = `${hop.url}&edge1=a${index}`;
    const landed = `${middle}&edge2=b${index}`;
    return [
      { ...hop, redirectUrl: middle },
      { ...hop, url: middle, redirectUrl: landed, timestamp: hop.timestamp + 0.5 },
      { ...doc, url: landed },
    ];
  });
  const two = orderedReadEvidence({ order, captures: chained });
  assert.equal(two.derived, undefined);
  assert.match(two.evidence.next_step, /more than one redirect, and Klura follows one redirect only/);
});

test('discovery refuses the redirect for a document-URL input instead of widening its contract', () => {
  const urls = { ...order, examples: { search_news: [
    { url: `${origin}/search?q=climate+change` }, { url: `${origin}/search?q=football` }] } };
  assert.throws(() => discoverObservedPage(urls, '{{url}}', captures()), /redirect that appended query pairs|distinct/);
});

test('capture confirms an appended-query redirect target anonymous only when the whole chain was', async () => {
  function fakeCdp() {
    const handlers = new Map();
    return {
      on(event, fn) { handlers.set(event, [...(handlers.get(event) ?? []), fn]); },
      emit(event, params) { for (const fn of handlers.get(event) ?? []) fn(params); },
      send(method, params) {
        if (method === 'Network.getResponseBody') return Promise.resolve({ body: null });
        return Promise.resolve(params ? undefined : undefined);
      },
    };
  }
  const requested = `${origin}/search?q=climate+change`;
  const cases = [
    { name: 'appended', target: `${requested}&edgeauth=t`, want: 'absent' },
    { name: 'appended, cookie on first hop', target: `${requested}&edgeauth=t`, firstHeaders: { Cookie: 'x' }, want: 'unconfirmed' },
    { name: 'appended, one header record missing', target: `${requested}&edgeauth=t`, skipFirst: true, want: 'unconfirmed' },
    { name: 'other path', target: `${origin}/results?q=climate+change&edgeauth=t`, want: 'unconfirmed' },
    { name: 'changed pair', target: `${origin}/search?q=weather&edgeauth=t`, want: 'unconfirmed' },
  ];
  for (const sample of cases) {
    const cdp = fakeCdp();
    const sink = [];
    await attachCdpNetworkCapture(cdp, sink);
    const requestId = 'nav';
    const extra = (headers = {}) => cdp.emit('Network.requestWillBeSentExtraInfo', {
      requestId, associatedCookies: [], headers: { Host: 'www.bbc.com', Accept: 'text/html', ...headers } });
    cdp.emit('Network.requestWillBeSent', { requestId, type: 'Document',
      request: { method: 'GET', url: requested, headers: {} } });
    if (!sample.skipFirst) extra(sample.firstHeaders);
    cdp.emit('Network.responseReceivedExtraInfo', { requestId, statusCode: 302, headers: { location: sample.target } });
    cdp.emit('Network.requestWillBeSent', { requestId, type: 'Document',
      request: { method: 'GET', url: sample.target, headers: {} },
      redirectResponse: { status: 302, headers: { location: sample.target } } });
    extra();
    cdp.emit('Network.responseReceived', { requestId, hasExtraInfo: true,
      response: { status: 200, mimeType: 'text/html' } });
    cdp.emit('Network.responseReceivedExtraInfo', { requestId, statusCode: 200, headers: {} });
    const [hop, doc] = getInterceptedFromSink({ intercepted: sink });
    assert.equal(hop.status, 302, sample.name);
    assert.equal(hop.documentCredentialHeaders, 'unconfirmed', sample.name);
    assert.equal(doc.documentCredentialHeaders, sample.want, sample.name);
  }
});

test('a redirect rule is declarable only on a GET document navigation that counts the hop', () => {
  const policy = (rule) => parseBrowserResourcePolicy({
    egress_rules: [{
      rule_id: 'document', phase: 'navigation', origin, methods: ['GET'], resource_types: ['document'],
      route: { path: { kind: 'exact', value: '/search' }, query: { kind: 'keys', required: ['q'], allowed: ['q'] } },
      max_requests: 2, max_encoded_request_body_bytes: 0, max_encoded_response_bytes: 1024, ...rule,
    }],
    max_requests_per_browser_task: 2, max_encoded_request_body_bytes_per_browser_task: 0,
    max_encoded_response_bytes_per_browser_task: 4096, max_proxy_wire_bytes_per_browser_task: 8192,
    max_single_request_body_bytes: 0, max_single_response_bytes: 1024, service_workers: 'block',
    downloads: 'block', popups: 'block', websockets: 'block', webtransport: 'block',
    webrtc_direct_egress: 'block', browser_cache: 'block',
  }, 'browser_resources');
  assert.equal(policy({ redirect_appended_query: true }).egress_rules[0].redirect_appended_query, true);
  assert.equal('redirect_appended_query' in policy({}).egress_rules[0], false);
  for (const rule of [
    { redirect_appended_query: false },
    { redirect_appended_query: true, max_requests: 1 },
    { redirect_appended_query: true, phase: 'resource' },
    { redirect_appended_query: true, resource_types: ['document', 'fetch'] },
  ]) assert.throws(() => policy(rule), /redirect_appended_query|resource_types/);
  return policy;
});

class FakeCdp extends EventEmitter {
  calls = [];
  async send(method, payload = {}) {
    this.calls.push({ method, payload });
    this.emit('send', { method, payload });
    if (method === 'Fetch.takeResponseBodyAsStream') return { stream: `stream-${payload.requestId}` };
    if (method === 'IO.read') return { data: '', base64Encoded: false, eof: true };
    return {};
  }
  waitFor(method, requestId) {
    const existing = this.calls.find((call) => call.method === method && call.payload.requestId === requestId);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      const listener = (call) => {
        if (call.method !== method || call.payload.requestId !== requestId) return;
        this.off('send', listener);
        resolve(call);
      };
      this.on('send', listener);
    });
  }
  async detach() {}
}

async function replay(target, { redirect = true, hops = 1 } = {}) {
  const policy = parseBrowserResourcePolicy({
    egress_rules: [{
      rule_id: 'document', phase: 'navigation', origin, methods: ['GET'], resource_types: ['document'],
      route: { path: { kind: 'exact', value: '/search' }, query: { kind: 'keys', required: ['q'], allowed: ['q'] } },
      max_requests: 2, max_encoded_request_body_bytes: 0, max_encoded_response_bytes: 1024,
      ...(redirect ? { redirect_appended_query: true } : {}),
    }],
    max_requests_per_browser_task: 2, max_encoded_request_body_bytes_per_browser_task: 0,
    max_encoded_response_bytes_per_browser_task: 4096, max_proxy_wire_bytes_per_browser_task: 8192,
    max_single_request_body_bytes: 0, max_single_response_bytes: 1024, service_workers: 'block',
    downloads: 'block', popups: 'block', websockets: 'block', webtransport: 'block',
    webrtc_direct_egress: 'block', browser_cache: 'block',
  }, 'browser_resources');
  const cdp = new FakeCdp();
  const boundary = await installBrowserNetworkBoundary({
    page: { context: () => ({ newCDPSession: async () => cdp, close: async () => undefined }) },
    capability: {
      browser_resources: policy,
      origin_traffic_policies: [{
        origin, max_concurrency: 1, requests_per_second: 100, burst: 1, min_delay_ms: 0, max_redirect_hops: hops,
        circuit_breaker: { transient_failure_threshold: 2, transient_window_ms: 1000, cooldown_ms: 1000 },
      }],
    },
    options: { input: {}, bindings: {}, timeout_ms: 1000, max_target_requests: 2,
      scheduler: new OriginSchedulerV1(), signal: new AbortController().signal },
  });
  const requested = `${origin}/search?q=climate%20change`;
  const document = (requestId, url, response) => ({
    requestId, networkId: 'chain', request: { url, method: 'GET', hasPostData: false },
    resourceType: 'Document', ...(response ?? {}),
  });
  cdp.emit('Fetch.requestPaused', document('hop-0', requested));
  await cdp.waitFor('Fetch.continueRequest', 'hop-0');
  cdp.emit('Fetch.requestPaused', document('hop-0', requested, {
    responseStatusCode: 302, responseHeaders: [{ name: 'Location', value: target }] }));
  let done = false;
  const settled = await Promise.race([
    cdp.waitFor('Fetch.failRequest', 'hop-0').then(() => 'refused'),
    (async () => {
      while (!done && cdp.calls.filter((c) => c.method === 'Fetch.continueRequest' && c.payload.requestId === 'hop-0').length < 2)
        await new Promise((resolve) => setImmediate(resolve));
      return 'continued';
    })(),
  ]);
  done = true;
  if (settled === 'refused') return { boundary, cdp, admitted: false };
  cdp.emit('Fetch.requestPaused', document('hop-1', new URL(target, requested).href));
  const outcome = await Promise.race([
    cdp.waitFor('Fetch.continueRequest', 'hop-1').then(() => true),
    cdp.waitFor('Fetch.failRequest', 'hop-1').then(() => false),
  ]);
  return { boundary, cdp, admitted: outcome };
}

test('replay egress admits the appended-pair redirect target under the reading rule and refuses others', async () => {
  const ok = await replay(`${origin}/search?q=climate+change&edgeauth=eyJtoken`);
  assert.equal(ok.admitted, true);
  ok.cdp.emit('Fetch.requestPaused', { requestId: 'hop-1', networkId: 'chain',
    request: { url: `${origin}/search?q=climate+change&edgeauth=eyJtoken`, method: 'GET', hasPostData: false },
    resourceType: 'Document', responseStatusCode: 200, responseHeaders: [] });
  await ok.cdp.waitFor('Fetch.fulfillRequest', 'hop-1');
  assert.equal(ok.boundary.target_requests(), 2);
  ok.boundary.assertHealthy();
  await ok.boundary.close();

  for (const [target, options] of [
    [`${origin}/results?q=climate+change&edgeauth=t`, {}],
    [`${origin}/search?q=weather&edgeauth=t`, {}],
    [`https://edge.bbc.com/search?q=climate+change&edgeauth=t`, {}],
    [`${origin}/search?q=climate+change&edgeauth=t`, { redirect: false }],
  ]) {
    const refused = await replay(target, options);
    assert.equal(refused.admitted, false, target);
    assert.throws(() => refused.boundary.assertHealthy(), /outside its signed egress policy/);
    await refused.boundary.close();
  }
  // Without a redirect hop in the origin policy the redirect itself is refused.
  const bounded = await replay(`${origin}/search?q=climate+change&edgeauth=t`, { hops: 0 });
  assert.equal(bounded.admitted, false);
  assert.throws(() => bounded.boundary.assertHealthy(), /redirect limit is exhausted/);
  await bounded.boundary.close();
});
