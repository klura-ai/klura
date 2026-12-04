// End-to-end for the fetch tier: a reviewed capability with an `http` block,
// through parseCapabilityReview → buildCapabilitySource → the package compiler.
//
// The unit tests cover the projection in isolation, which is not the same claim
// as "a fetch capability can ship". The compiler enforces constraints the
// projection never sees — chiefly that `base_url` must be a declared
// request_origin — so only this path proves the tier actually packages.

import test from 'node:test';
import assert from 'node:assert';

import {
  parseCapabilityReview,
  buildCapabilitySource,
} from '../dist/factory/public-package/capability-review.js';
import { compilePublicPackageSource } from '../dist/factory/public-package/compiler.js';
import { prepareRequest } from '../dist/execution/vars.js';
import { buildPublicHttpRequest } from '../dist/consumer/execution/node-http.js';
import { validateStrategyShape } from '../dist/strategies/validate/shape.js';

const ORIGIN = 'https://api.example.test';

const localFetchStrategy = {
  strategy: 'fetch',
  method: 'GET',
  baseUrl: ORIGIN,
  endpoint: '/products/{{id}}',
  params: { locale: 'en', limit: 24 },
  headers: { accept: 'application/json' },
  notes: { params: { id: { description: 'product id', example: 'p-1', source: 'caller' } } },
};

function contract(over = {}) {
  return {
    description: 'Get one product.',
    visibility: 'public',
    effect: 'read',
    authentication: { mode: 'none' },
    request_origins: [ORIGIN],
    navigation_origins: [],
    origin_traffic_policies: [
      {
        origin: ORIGIN,
        max_concurrency: 1,
        requests_per_second: 1,
        burst: 1,
        min_delay_ms: 0,
        max_redirect_hops: 2,
        circuit_breaker: {
          transient_failure_threshold: 2,
          transient_window_ms: 30_000,
          cooldown_ms: 60_000,
        },
      },
    ],
    browser_resources: null,
    max_target_requests_per_call: 1,
    max_encoded_outcome_bytes: 16_384,
    call_timeouts: { per_request_timeout_ms: 5_000, total_timeout_ms: 5_000 },
    input_schema: {
      type: 'object',
      properties: { id: { type: 'string', minLength: 1 } },
      required: ['id'],
      additionalProperties: false,
    },
    call_retry_policy: {
      max_retries: 0,
      on: [],
      base_delay_ms: 100,
      max_delay_ms: 100,
      jitter_ratio: 0,
      honor_structural_retry_after: false,
    },
    outcomes: [
      {
        outcome_id: 'success',
        class: 'success',
        output_schema: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
          additionalProperties: false,
        },
        cases: [
          {
            case_id: 'success_case',
            strategy_ids: ['request'],
            matcher: { op: 'all', items: [{ op: 'status_in', values: [200] }] },
            projection: { kind: 'json_pointer', pointer: '/item' },
            assertions: [],
            retry_after: null,
          },
        ],
      },
    ],
    control: null,
    collection: null,
    ...over,
  };
}

const httpReview = (over = {}) => ({
  contract: contract(over.contract),
  http: {
    tier: 'fetch',
    strategy_id: 'request',
    context: 'node',
    replay: 'safe_read',
    response_body_limit_bytes: 65_536,
    ...over.http,
  },
  fixtures: [{ fixture_id: 'basic', kind: 'call', input: { id: 'p-1' } }],
});

const parse = (review) =>
  parseCapabilityReview(review, {
    field_prefix: 'review.capabilities',
    capability_id: 'get_product',
    seen_fixture_ids: new Set(),
  });

const packageAround = (capabilitySource) => ({
  package_source_schema_version: 1,
  package: {
    package_schema_version: 1,
    package_id: 'acme',
    version: '1.0.0',
    authentication_contracts: {},
    capabilities: { get_product: capabilitySource },
  },
});

test('a reviewed http capability parses, projects and compiles', () => {
  const parsed = parse(httpReview());
  assert.equal(parsed.http.tier, 'fetch');
  assert.equal(parsed.page_script, null);

  const source = buildCapabilitySource(localFetchStrategy, parsed);
  const [strategy] = source.strategies;
  assert.equal(strategy.kind, 'http_request');
  assert.equal(strategy.request.base_url, ORIGIN);
  // The caller argument survives as an input read, and the static param as a literal.
  assert.equal(strategy.request.endpoint.op, 'concat');
  assert.deepEqual(strategy.request.query.limit, { op: 'literal', value: 24 });

  const compiled = compilePublicPackageSource(packageAround(source));
  assert.ok(compiled, 'package did not compile');
});

test('an optional query input is preserved through review and package compilation', () => {
  const local = {
    ...localFetchStrategy,
    endpoint: '/products/{{id}}?locale={{locale}}',
    params: {},
  };
  const review = httpReview({
    contract: {
      input_schema: {
        type: 'object',
        properties: { id: { type: 'string' }, locale: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
    },
    fixtures: [{ fixture_id: 'basic', kind: 'call', input: { id: 'p-1' } }],
  });
  const parsed = parse(review);
  const source = buildCapabilitySource(local, parsed);
  const [strategy] = source.strategies;
  assert.deepEqual(strategy.request.endpoint, {
    op: 'concat',
    values: [
      { op: 'literal', value: '/products/' },
      { op: 'to_string', value: { op: 'input', pointer: '/id' } },
    ],
  });
  assert.deepEqual(strategy.request.query.locale, { op: 'optional_input', pointer: '/locale' });
  const compiled = compilePublicPackageSource(packageAround(source));
  assert.ok(compiled, 'package did not compile');
});

test('a base_url outside the declared request origins is rejected by the compiler', () => {
  // The projection cannot see this: request_origins lives on the reviewed
  // contract, base_url on the saved strategy. Only the compiler holds both.
  const parsed = parse(httpReview({ contract: { request_origins: ['https://other.example'] } }));
  const source = buildCapabilitySource(localFetchStrategy, parsed);
  assert.throws(() => compilePublicPackageSource(packageAround(source)), /request origin/i);
});

test('GET query defaults survive save validation, review, compilation and both request builders', () => {
  const doc = (value) => ({ optional: true, kind: 'text', query_default: value });
  const local = {
    strategy: 'fetch', method: 'GET', baseUrl: ORIGIN,
    endpoint: '/products?q={{term}}&locale={{locale}}&page={{page}}&visible={{visible}}',
    notes: { params: { term: { kind: 'text' }, locale: doc('auto / +&=#å'), page: doc(25), visible: doc(true) } },
  };
  validateStrategyShape(local);
  const input_schema = {
    type: 'object', additionalProperties: false, required: ['term'],
    properties: { term: { type: 'string' }, locale: { type: 'string', nullable: true }, page: { type: 'integer' }, visible: { type: 'boolean' } },
  };
  const parsed = parse(httpReview({ contract: { input_schema } }));
  const source = buildCapabilitySource(local, parsed);
  const compiled = compilePublicPackageSource(packageAround(source)).package;
  const [strategy] = compiled.capabilities.get_product.strategies;
  for (const [args, expected] of [
    [{}, ['auto / +&=#å', '25', 'true']],
    [{ locale: null }, ['auto / +&=#å', '25', 'true']],
    [{ locale: '' }, ['auto / +&=#å', '25', 'true']],
    [{ locale: 'Europe/Stockholm & +?#å', page: 0, visible: false }, ['Europe/Stockholm & +?#å', '0', 'false']],
  ]) {
    const input = { term: 'böcker &page=99#tag', ...args };
    const localRequest = prepareRequest(local, input);
    const packaged = buildPublicHttpRequest(strategy, { input, bindings: {} });
    assert.equal(localRequest.method, 'GET');
    assert.equal(localRequest.url, packaged.url.href);
    assert.equal(packaged.url.origin + packaged.url.pathname, ORIGIN + '/products');
    assert.deepEqual([...packaged.url.searchParams], [
      ['q', input.term], ['locale', expected[0]], ['page', expected[1]], ['visible', expected[2]],
    ]);
  }
  for (const invalid of [
    { ...local, params: { page: 42 } },
    { ...local, endpoint: local.endpoint + '&%70age=2' },
    { ...local, endpoint: local.endpoint.replace('page={{page}}', 'page=prefix{{page}}') },
    { ...local, method: 'POST' },
  ]) {
    assert.throws(() => validateStrategyShape(invalid), /query_default/);
    assert.throws(() => buildCapabilitySource(invalid, parsed), /query_default/);
  }
  const legacy = { ...local, params: { page: 25 }, notes: { params: { page: { optional: true } } } };
  assert.throws(() => buildCapabilitySource(legacy, parsed), /overrides the caller/);
  const requiredReview = parse(httpReview({ contract: { input_schema: { ...input_schema, required: ['page'] } } }));
  assert.throws(() => buildCapabilitySource(local, requiredReview), /optional input in the reviewed schema/);
});

test('a review declaring both blocks is rejected', () => {
  const review = httpReview();
  review.page_script = { tier: 'page-script', strategy_id: 'x' };
  assert.throws(() => parse(review), /either page_script or http, not both/);
});

test('a review declaring neither block is rejected', () => {
  const review = httpReview();
  delete review.http;
  assert.throws(() => parse(review), /either a page_script or an http/);
});

test('an http review over a page-script local strategy is refused', () => {
  // The reviewed tier and the saved strategy must agree; the export audit
  // selects by reviewed tier, so a mismatch here means a mis-declared review.
  const parsed = parse(httpReview());
  assert.throws(
    () => buildCapabilitySource({ ...localFetchStrategy, strategy: 'page-script' }, parsed),
    /must be fetch/,
  );
});

test('optional path defaults preserve caller overrides and path delimiters through compilation', () => {
  const local = { ...localFetchStrategy, endpoint:'/papers/{{id}}v{{version}}', params:{version:'1'},
    notes:{ params:{ version:{optional:true} } } };
  const input_schema = { type:'object', required:['id'], additionalProperties:false,
    properties:{id:{type:'string'}, version:{type:'string'}} };
  const source = buildCapabilitySource(local, parse(httpReview({contract:{input_schema}})));
  const compiled = compilePublicPackageSource(packageAround(source)).package;
  const strategy = compiled.capabilities.get_product.strategies[0];
  for (const [input, suffix] of [
    [{id:'doi/a &b'}, '/papers/doi/a%20%26bv1'],
    [{id:'doi/a &b',version:'2'}, '/papers/doi/a%20%26bv2'],
    [{id:'doi/a &b',version:''}, '/papers/doi/a%20%26bv1'],
  ]) {
    const request = buildPublicHttpRequest(strategy,{input,bindings:{}});
    assert.equal(request.url.href, ORIGIN+suffix);
    assert.equal(prepareRequest(local,input).url, request.url.href);
  }
  source.input_schema.required.push('version');
  assert.throws(() => compilePublicPackageSource(packageAround(source)), /declared optional string/);
});

test('a JSON read only omits optional object fields and preserves types and positions', () => {
  const local = { ...localFetchStrategy, method:'POST', endpoint:'/search', params:{}, contentType:'json',
    notes:{params:{page:{optional:true},sort:{optional:true}}},
    body:{filters:[{terms:['{{id}}'], window:'{{page}}'}],sort_by:'{{sort}}'} };
  const input_schema = {type:'object', required:['id'], additionalProperties:false,
    properties:{id:{type:'string'},page:{type:'number'},sort:{type:'string'}}};
  const source = buildCapabilitySource(local, parse(httpReview({contract:{input_schema}})));
  const compiled = compilePublicPackageSource(packageAround(source)).package;
  const strategy = compiled.capabilities.get_product.strategies[0];
  for (const input of [{id:'a"b\\c'},{id:'b',page:0,sort:''},{id:'c',page:2,sort:'asc'}]) {
    const request = buildPublicHttpRequest(strategy,{input,bindings:{}});
    assert.deepStrictEqual(JSON.parse(request.body.toString()), JSON.parse(prepareRequest(local,input).serializedBody));
  }
  source.input_schema.required.push('sort');
  assert.throws(() => compilePublicPackageSource(packageAround(source)), /declared optional inputs/);
  const positional = buildCapabilitySource({...local, body:{values:['{{page}}']}}, parse(httpReview({contract:{input_schema}})));
  assert.throws(() => buildPublicHttpRequest(positional.strategies[0],{input:{id:'a'},bindings:{}}), /does not resolve/);
  assert.throws(() => prepareRequest({...local,body:{values:['{{page}}']}},{id:'a'}), /unresolved_placeholders/);
});
