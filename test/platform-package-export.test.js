import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-package-test-home-'));
process.env.KLURA_HOME = testHome;
process.on('exit', () => fs.rmSync(testHome, {recursive:true,force:true}));
const require = createRequire(import.meta.url);
const {
  exportPlatformPackageToTools,
  verifyPublicReadPackageDraft,
} = require('../dist/factory/public-package/platform-export.js');
const { PublicCallerV1 } = require('../dist/consumer/call.js');
const {
  createPostSaveVerificationProof,
} = require('../dist/strategies/post-save-verification-proof.js');

// The export audit checks an installable release's range against the runtime
// performing the export, so the reviewed window follows package.json rather
// than pinning a version that a release bump would silently exclude.
const RUNTIME_VERSION = require('../package.json').version;
const RUNTIME_RANGE = {
  minimum_inclusive: RUNTIME_VERSION,
  maximum_exclusive: (() => {
    const [major, minor] = RUNTIME_VERSION.split('.').map(Number);
    return `${major}.${minor + 1}.0`;
  })(),
};

function localStrategy(capability = 'get_product') {
  const strategy = {
    schema_version: 1,
    strategy: 'page-script',
    origin: 'https://shop.example.test',
    notes: {
      description: 'Get one public product.',
      params: {
        id: {
          kind: 'text',
          description: 'Public product ID.',
          source: 'caller',
          example: 'desk',
        },
      },
    },
    prerequisites: [
      {
        name: 'product_result',
        kind: 'js-eval',
        url: 'https://shop.example.test/product?id={{id}}',
        expression:
          '(async () => await (await fetch(`/products?id=${encodeURIComponent(args.id)}`)).json())()',
        binds: 'product_result',
        args_template: { id: '{{id}}' },
        return_shape: { kind: 'object', required_keys: ['ok', 'item'] },
      },
    ],
    response: { from: 'product_result', format: 'json' },
  };
  strategy.runtime_meta = {
    post_save_validation: 'passed',
    post_save_verification: createPostSaveVerificationProof('shop-example', capability, strategy),
  };
  return strategy;
}

function review() {
  return {
    package_id: 'shop-example',
    version: '1.0.0',
    authentication_contracts: {},
    catalog: {
      display_name: 'Shop Example',
      description: 'Read public product data locally.',
      domains: ['shop.example.test'],
      tags: ['products'],
      state: 'installable',
      runtime_range: { ...RUNTIME_RANGE },
    },
    capabilities: {
      get_product: {
        contract: {
          description: 'Get one public product.',
          visibility: 'public',
          effect: 'read',
          authentication: { mode: 'none' },
          request_origins: [],
          navigation_origins: ['https://shop.example.test'],
          origin_traffic_policies: [
            {
              origin: 'https://shop.example.test',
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
          browser_resources: {
            egress_rules: [
              {
                rule_id: 'document',
                phase: 'navigation',
                origin: 'https://shop.example.test',
                methods: ['GET'],
                route: {
                  path: { kind: 'exact', value: '/product' },
                  query: { kind: 'keys', required: ['id'], allowed: ['id'] },
                },
                resource_types: ['document'],
                max_requests: 1,
                max_encoded_request_body_bytes: 0,
                max_encoded_response_bytes: 65_536,
              },
              {
                rule_id: 'product_script',
                phase: 'page_script',
                origin: 'https://shop.example.test',
                methods: ['GET'],
                route: {
                  path: { kind: 'exact', value: '/products' },
                  query: { kind: 'keys', required: ['id'], allowed: ['id'] },
                },
                resource_types: ['fetch', 'xhr'],
                max_requests: 1,
                max_encoded_request_body_bytes: 0,
                max_encoded_response_bytes: 65_536,
              },
            ],
            max_requests_per_browser_task: 2,
            max_encoded_request_body_bytes_per_browser_task: 0,
            max_encoded_response_bytes_per_browser_task: 131_072,
            max_proxy_wire_bytes_per_browser_task: 262_144,
            max_single_request_body_bytes: 0,
            max_single_response_bytes: 65_536,
            service_workers: 'block',
            downloads: 'block',
            popups: 'block',
            websockets: 'block',
            webtransport: 'block',
            webrtc_direct_egress: 'block',
            browser_cache: 'block',
          },
          max_target_requests_per_call: 2,
          max_encoded_outcome_bytes: 16_384,
          call_timeouts: { per_request_timeout_ms: 5_000, total_timeout_ms: 5_000 },
          input_schema: {
            type: 'object',
            properties: { id: { type: 'string', minLength: 1, maxLength: 64 } },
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
                  strategy_ids: ['product_script'],
                  matcher: {
                    op: 'all',
                    items: [
                      { op: 'status_in', values: [200] },
                      {
                        op: 'json_pointer',
                        pointer: '/ok',
                        test: 'equals',
                        value: true,
                        expected_type: null,
                      },
                    ],
                  },
                  projection: { kind: 'json_pointer', pointer: '/item' },
                  assertions: [
                    {
                      assertion_id: 'returned_id',
                      kind: 'input_output_equal',
                      input_pointer: '/id',
                      output_pointer: '/id',
                    },
                  ],
                  retry_after: null,
                },
              ],
            },
          ],
          control: null,
          collection: null,
        },
        page_script: {
          tier: 'page-script',
          strategy_id: 'product_script',
          wait: { kind: 'dom_content_loaded' },
          interaction: null,
          expect: {
            wait: null,
            egress_rule_ids: ['product_script'],
            minimum_matching_requests: 1,
            maximum_matching_requests: 1,
          },
          request_body_limits: {
            max_encoded_request_body_bytes_per_script: 0,
            max_single_request_body_bytes: 0,
            max_encoded_request_body_bytes_by_rule: { product_script: 0 },
          },
          replay: 'safe_read',
        },
        fixtures: [{ fixture_id: 'get_product', kind: 'call', input: { id: 'desk' } }],
      },
    },
  };
}

function collectionReview() {
  const base = review();
  const capability = structuredClone(base.capabilities.get_product);
  delete base.capabilities.get_product;
  capability.contract.description = 'List public products.';
  capability.contract.outcomes[0].output_schema = {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      item: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
    },
    required: ['ok', 'item'],
    additionalProperties: false,
  };
  capability.contract.outcomes[0].cases[0].projection = { kind: 'body' };
  capability.contract.outcomes[0].cases[0].assertions = [];
  capability.contract.collection = {
    collection_schema_version: 1,
    input_modes: {
      ordered_mode_ids: ['by_id'],
      conflict_policy: 'reject',
      modes: [
        {
          id: 'by_id',
          populated_when: { op: 'exists', ref: { from: 'args', pointer: '/id' } },
          roots: [
            {
              task_kind: 'list_page',
              seed: {
                kind: 'once',
                input: { id: { op: 'get', from: 'args', pointer: '/id' } },
                start_url: null,
              },
            },
          ],
        },
      ],
    },
    start_url_templates: [],
    item_schema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
    item_identity: { pointers: ['/id'] },
    inline_output_bound: null,
    semantic_stops: [],
    csv_columns: null,
    task_kinds: [
      {
        id: 'list_page',
        capability: 'list_products',
        task_role: 'page',
        page_outcome_ids: ['success'],
        terminal_outcome_ids: [],
        emit: {
          items_pointer: '/item',
          cardinality: 'one',
          projection: { op: 'get', from: 'raw_item', pointer: '' },
          limit: null,
        },
        pagination: null,
        fanout: [],
        on_failure: 'stop_run',
      },
    ],
    max_fanout_depth: 0,
    run_policy: {
      max_concurrency: 1,
      per_request_timeout_ms: 1_000,
      total_timeout_ms: 5_000,
      max_requests: 5,
      max_tasks: 5,
      max_pages: 5,
      max_items: 5,
      max_encoded_item_bytes: 512,
      max_output_bytes: 10_000,
      retry: {
        max_retries: 0,
        on: [],
        base_delay_ms: 100,
        max_delay_ms: 100,
        jitter_ratio: 0,
        honor_structural_retry_after: false,
      },
      durable: {
        max_frontier_bytes: 1_000,
        max_data_spool_bytes: 10_000,
        max_journal_bytes: 393_432,
        max_journal_frames: 100,
        max_reorder_buffer_bytes: 1_000,
        max_local_state_bytes: 100_000,
      },
    },
  };
  capability.fixtures = [
    { fixture_id: 'list_products', kind: 'call', input: { id: 'desk' } },
    {
      fixture_id: 'list_products_run',
      kind: 'run',
      input: { id: 'desk' },
      caller_bounds: {},
      input_mode_id: 'by_id',
    },
  ];
  base.capabilities.list_products = capability;
  return base;
}

function collectionSmokeResponse() {
  return {
    status: 200,
    headers: {},
    media_type: 'application/json',
    body_kind: 'json_object',
    body: { ok: true, item: { id: 'desk' } },
    target_requests: 2,
  };
}

function collectionSmokeCall() {
  return async () => ({
    result: {
      kind: 'outcome',
      outcome_id: 'success',
      outcome_class: 'success',
      case_id: 'success_case',
      data: { ok: true, item: { id: 'desk' } },
      retry_after_ms: null,
      attempts: 2,
    },
    responses: [{ strategy_id: 'product_script', response: collectionSmokeResponse() }],
    diagnostics: [],
  });
}

test('platform export stops before checking sessions or executing a write fixture', async (t) => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-export-action-'));
  t.after(() => fs.rmSync(repository, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repository, 'tools'));
  const candidate = review();
  candidate.capabilities.get_product.contract.effect = 'write';
  const dispatched = [];
  const result = await exportPlatformPackageToTools(
    { platform: 'shop-example', tools_repository_path: repository, review: candidate },
    {
      smoke_login_session: () => dispatched.push('login'),
      smoke_call: () => dispatched.push('call'),
      smoke_run: () => dispatched.push('run'),
    }
  );
  assert.equal(result.kind, 'export_audit_failed');
  assert.match(result.issues[0].message, /automatic fixture capture only executes reads/);
  assert.deepEqual(dispatched, []);
  assert.deepEqual(fs.readdirSync(path.join(repository, 'tools')), []);
});

test('a single public read draft is verified before saving and exported from that proof', async (t) => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-package-preflight-'));
  t.after(() => fs.rmSync(repository, { recursive: true, force: true }));
  const tools = path.join(repository, 'tools');
  fs.mkdirSync(tools);
  const strategy = localStrategy();
  delete strategy.runtime_meta;
  const input = { platform: 'shop-example', tools_repository_path: repository, review: review() };
  const draft = { capability: 'get_product', strategy };
  let siteCalls = 0;
  let item = { id: 'desk' };
  const options = { smoke_call: async (capability, sample) => {
    const responses = [];
    const caller = new PublicCallerV1(undefined, undefined, undefined, undefined, async (_, compiled) => {
      siteCalls++;
      assert.equal(compiled.strategy_id, 'product_script');
      const response = {
        status: 200, headers: {}, media_type: 'application/json', body_kind: 'json_object',
        body: { ok: true, item }, target_requests: 2,
      };
      responses.push({ strategy_id: compiled.strategy_id, response });
      return response;
    });
    return { result: await caller.call(capability, sample), responses, diagnostics: [] };
  } };
  const prepared = await verifyPublicReadPackageDraft(input, draft, options);
  assert.equal(prepared.kind, 'package_draft_verified', JSON.stringify(prepared));
  assert.equal(siteCalls, 1);
  assert.deepEqual(fs.readdirSync(tools), []);
  assert.equal(strategy.runtime_meta, undefined);
  strategy.prerequisites[0].expression = 'return "changed after verification";';
  const exported = prepared.export();
  assert.equal(exported.kind, 'package_exported', JSON.stringify(exported));
  assert.equal(exported.package_digest, prepared.package_digest);
  assert.equal(siteCalls, 1);
  const source = JSON.parse(fs.readFileSync(exported.package_source_path, 'utf8'));
  assert.match(source.package.capabilities.get_product.strategies[0].program.source, /fetch/);
  const fixture = JSON.parse(fs.readFileSync(exported.fixture_paths[0], 'utf8'));
  assert.deepEqual(fixture.expected.result.data, { id: 'desk' });
  assert.equal(exported.published, false);
  const repeated = prepared.export();
  assert.equal(repeated.kind, 'package_exported');
  assert.deepEqual(repeated.export_tree, exported.export_tree);
  fs.writeFileSync(path.join(exported.target_directory,'unexpected'), 'unreviewed file');
  assert.equal(prepared.export().issues[0].code, 'target_exists');
  assert.equal(siteCalls, 1);

  fs.rmSync(exported.target_directory, { recursive: true });
  item = {};
  strategy.prerequisites[0].expression = localStrategy().prerequisites[0].expression;
  const rejected = await verifyPublicReadPackageDraft(input, draft, options);
  assert.equal(rejected.kind, 'export_audit_failed');
  assert.equal(rejected.issues[0].code, 'smoke_failed');
  assert.equal(siteCalls, 2);
  assert.deepEqual(fs.readdirSync(tools), []);
});

test('an export with a selected browser profile only reuses evidence from that profile', async t => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-profile-order-'));
  const previousHome = process.env.KLURA_HOME;
  process.env.KLURA_HOME = path.join(repository, 'home');
  t.after(() => {
    if (previousHome === undefined) delete process.env.KLURA_HOME;
    else process.env.KLURA_HOME = previousHome;
    fs.rmSync(repository, {recursive:true, force:true});
  });
  fs.mkdirSync(path.join(repository,'tools'));
  const strategy = localStrategy();
  const input = {platform:'shop-example', tools_repository_path:repository, review:review()};
  let requests = 0;
  t.mock.method(require('../dist/consumer/execution/public-browser/page-script-executor'),
    'executeBrowserPageScriptStrategy', async () => { requests++; return collectionSmokeResponse(); });
  const saved = await verifyPublicReadPackageDraft(input,{capability:'get_product',strategy},{smoke_browser_headless:true});
  assert.equal(saved.kind,'package_draft_verified',JSON.stringify(saved));
  saved.retainEvidence();
  assert.equal(requests,1);
  const options = {require_saved_evidence:true, load_platform_capabilities:()=>['get_product'], load_strategies:()=>[strategy]};
  const other = await exportPlatformPackageToTools(input,{...options,smoke_browser_headless:false});
  assert.equal(other.kind,'export_audit_failed',JSON.stringify(other));
  assert.deepEqual(fs.readdirSync(path.join(repository,'tools')),[]);
  const exact = await exportPlatformPackageToTools(input,{...options,smoke_browser_headless:true});
  assert.equal(exact.verification_source,'saved_package_draft',JSON.stringify(exact));
  assert.equal(requests,1);
});

test('saved public read evidence survives repeat verification, catalog edits and package assembly', async (t) => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-retained-draft-'));
  t.after(() => fs.rmSync(repository, { recursive: true, force: true }));
  const tools = path.join(repository, 'tools');
  fs.mkdirSync(tools);
  const scope = { KLURA_HOME: path.join(repository, 'home') };
  for (const [key, value] of Object.entries(scope)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const strategy = localStrategy();
  const input = { platform: 'shop-example', tools_repository_path: repository, review: review() };
  const smoke = async () => ({
    result: { kind: 'outcome', outcome_id: 'success', outcome_class: 'success', case_id: 'success_case',
      data: { id: 'desk' }, retry_after_ms: null, attempts: 2 },
    responses: [{ strategy_id: 'product_script', response: collectionSmokeResponse() }],
    diagnostics: [],
  });
  t.mock.method(require('../dist/consumer/execution/public-browser/page-script-executor'),
    'executeBrowserPageScriptStrategy',async () => collectionSmokeResponse());
  const prepared = await verifyPublicReadPackageDraft(input, { capability: 'get_product', strategy });
  assert.equal(prepared.kind, 'package_draft_verified', JSON.stringify(prepared));
  prepared.retainEvidence();
  assert.deepEqual(fs.readdirSync(tools), []);
  let calls = 0;
  const options = {
    load_platform_capabilities: () => ['get_product'],
    load_strategies: () => [strategy],
    smoke_call: async () => { calls++; return smoke(); },
  };
  const sameDraft = await verifyPublicReadPackageDraft(input, { capability:'get_product', strategy });
  assert.equal(sameDraft.kind, 'package_draft_verified');
  assert.equal(sameDraft.checkedAtMs, prepared.checkedAtMs);
  assert.equal(calls, 0);
  const reused = await exportPlatformPackageToTools(input, options);
  assert.equal(reused.kind, 'package_exported', JSON.stringify(reused));
  assert.equal(reused.verification_source, 'saved_package_draft');
  assert.equal(calls, 0);
  fs.rmSync(reused.target_directory, { recursive: true });
  input.review.catalog.description = 'Changed review.';
  input.review.capabilities.get_product.fixtures[0].fixture_id = 'renamed_sample';
  const fresh = await exportPlatformPackageToTools(input, options);
  assert.equal(fresh.kind, 'package_exported', JSON.stringify(fresh));
  assert.equal(fresh.verification_source, 'saved_package_draft');
  assert.equal(calls, 0);
  fs.rmSync(fresh.target_directory, {recursive:true});
  const sibling = structuredClone(input.review.capabilities.get_product);
  sibling.fixtures[0].fixture_id = 'second_product';
  input.review.capabilities.second_product = sibling;
  const both = {...options, require_saved_evidence:true, load_platform_capabilities:() => ['get_product','second_product'],
    load_strategies:(_platform, name) => [localStrategy(name)]};
  const missing = await exportPlatformPackageToTools(input, both);
  assert.equal(missing.kind,'export_audit_failed', JSON.stringify(missing));
  assert.deepEqual(missing.issues.map(i => i.path), ['platform_export.review.capabilities.second_product']);
  const secondDraft = await verifyPublicReadPackageDraft({...input,review:{...input.review,capabilities:{second_product:sibling}}},
    {capability:'second_product',strategy:localStrategy('second_product')});
  assert.equal(secondDraft.kind,'package_draft_verified',JSON.stringify(secondDraft));
  secondDraft.retainEvidence();
  input.review.version = '1.0.1';
  const assembled = await exportPlatformPackageToTools(input,both);
  assert.equal(assembled.kind,'package_exported',JSON.stringify(assembled));
  for (const file of assembled.fixture_paths) assert.equal(JSON.parse(fs.readFileSync(file)).version,'1.0.1');
  assert.equal(calls,0);
  // The CLI starts a fresh process with only the retained files. Trap every
  // socket, including localhost model providers and browser control endpoints.
  const tier = path.join(scope.KLURA_HOME,'skills',input.platform,'scripts');
  fs.mkdirSync(tier,{recursive:true});
  for (const name of Object.keys(input.review.capabilities)) {
    fs.writeFileSync(path.join(tier,name + '.json'), JSON.stringify(localStrategy(name)));
  }
  const reviewPath = path.join(repository,'review.json');
  fs.writeFileSync(reviewPath, JSON.stringify(input.review));
  const guard = path.join(repository,'network-guard.cjs');
  const contacts = path.join(repository,'attempted-connections');
  fs.writeFileSync(guard, `const fs = require('node:fs');
    function contact() { fs.appendFileSync(process.env.TEST_CONTACTS,'1'); throw Error('Unexpected transport'); }
    require('node:net').Socket.prototype.connect = contact;
    require('node:dgram').Socket.prototype.send = contact;
    globalThis.fetch = contact;`);
  const {spawnSync} = require('node:child_process');
  const cli = require.resolve('../bin/klura-factory.js');
  const ordinary = () => spawnSync(process.execPath, ['--require',guard,cli,'export',input.platform,
    '--tools-repo',repository,'--review',reviewPath], {env:{...process.env,TEST_CONTACTS:contacts}, encoding:'utf8'});
  const resumed = ordinary();
  assert.equal(resumed.status,0,resumed.stdout + resumed.stderr);
  assert.equal(JSON.parse(resumed.stdout).verification_source,'saved_package_draft');
  assert.equal(fs.existsSync(contacts),false);
  input.review.capabilities.get_product.contract.max_target_requests_per_call++;
  const changed = await exportPlatformPackageToTools(input,both);
  assert.equal(changed.kind,'export_audit_failed');
  assert.deepEqual(changed.issues.map(i => i.path), ['platform_export.review.capabilities.get_product']);
  assert.equal(calls,0);
});

test('platform export writes one PR-ready tools directory and stops before git', async () => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-tools-export-'));
  fs.mkdirSync(path.join(repository, 'tools'));
  const response = {
    status: 200,
    headers: {},
    media_type: 'application/json',
    body_kind: 'json_object',
    body: { ok: true, item: { id: 'desk' } },
    target_requests: 2,
  };
  const result = await exportPlatformPackageToTools(
    {
      platform: 'shop-example',
      tools_repository_path: repository,
      review: review(),
    },
    {
      load_platform_capabilities: () => ['get_product'],
      load_strategies: () => [localStrategy()],
      smoke_call: async () => ({
        result: {
          kind: 'outcome',
          outcome_id: 'success',
          outcome_class: 'success',
          case_id: 'success_case',
          data: { id: 'desk' },
          retry_after_ms: null,
          attempts: 2,
        },
        responses: [{ strategy_id: 'product_script', response }],
        diagnostics: [],
      }),
    },
  );
  assert.equal(result.kind, 'package_exported');
  assert.equal(result.git_changed, false);
  assert.equal(result.published, false);
  const target = path.join(repository, 'tools', 'shop-example');
  assert.deepEqual(fs.readdirSync(target).sort(), [
    'fixtures',
    'package.source.json',
    'registry.json',
  ]);
  assert.deepEqual(result.export_tree.directories, ['fixtures']);
  assert.deepEqual(
    result.export_tree.files.map((file) => file.path),
    ['fixtures/get-product.call.json', 'package.source.json', 'registry.json'],
  );
  assert.match(result.export_tree.tree_digest, /^[a-f0-9]{64}$/);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(target, 'package.source.json'), 'utf8')).package
      .package_id,
    'shop-example',
  );
  const {
    parseRegistryCatalogManifestBytes,
  } = require('../dist/public/contracts/registry-catalog.js');
  assert.deepEqual(
    parseRegistryCatalogManifestBytes(
      fs.readFileSync(path.join(target, 'registry.json')),
      'registry.json',
    ),
    {
      registry_catalog_schema_version: 1,
      display_name: 'Shop Example',
      description: 'Read public product data locally.',
      domains: ['shop.example.test'],
      tags: ['products'],
      stable_version: '1.0.0',
      releases: [
        {
          source: 'package.source.json',
          state: 'installable',
          runtime_range: { ...RUNTIME_RANGE },
        },
      ],
    },
  );
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(target, 'fixtures', 'get-product.call.json'), 'utf8'))
      .expected.result,
    {
      kind: 'outcome',
      outcome_id: 'success',
      outcome_class: 'success',
      case_id: 'success_case',
      data: { id: 'desk' },
      retry_after_ms: null,
      attempts: 2,
    },
  );
});

test('platform export keeps unreviewed local primitives internal to the actor package', async () => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-tools-export-subset-'));
  fs.mkdirSync(path.join(repository, 'tools'));
  const response = {
    status: 200,
    headers: {},
    media_type: 'application/json',
    body_kind: 'json_object',
    body: { ok: true, item: { id: 'desk' } },
    target_requests: 2,
  };
  const result = await exportPlatformPackageToTools(
    {
      platform: 'shop-example',
      tools_repository_path: repository,
      review: review(),
    },
    {
      load_platform_capabilities: () => ['get_product', 'internal_search_primitive'],
      load_strategies: () => [localStrategy()],
      smoke_call: async () => ({
        result: {
          kind: 'outcome',
          outcome_id: 'success',
          outcome_class: 'success',
          case_id: 'success_case',
          data: { id: 'desk' },
          retry_after_ms: null,
          attempts: 2,
        },
        responses: [{ strategy_id: 'product_script', response }],
        diagnostics: [],
      }),
    },
  );
  assert.equal(result.kind, 'package_exported');
  assert.deepEqual(result.capabilities, ['get_product']);
});

test('platform export records selector evidence so selector-matched outcomes replay from fixtures', async () => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-tools-export-selectors-'));
  fs.mkdirSync(path.join(repository, 'tools'));
  const selectorReview = review();
  selectorReview.capabilities.get_product.contract.outcomes[0].cases[0].matcher.items.push({
    op: 'html_selector_exists',
    selector: 'main > h1',
  });
  const queried = [];
  const response = {
    status: 200,
    headers: {},
    media_type: 'application/json',
    body_kind: 'json_object',
    body: { ok: true, item: { id: 'desk' } },
    target_requests: 2,
    html_selector_exists: (selector) => {
      queried.push(selector);
      return selector === 'main > h1';
    },
  };
  const result = await exportPlatformPackageToTools(
    {
      platform: 'shop-example',
      tools_repository_path: repository,
      review: selectorReview,
    },
    {
      load_platform_capabilities: () => ['get_product'],
      load_strategies: () => [localStrategy()],
      smoke_call: async () => ({
        result: {
          kind: 'outcome',
          outcome_id: 'success',
          outcome_class: 'success',
          case_id: 'success_case',
          data: { id: 'desk' },
          retry_after_ms: null,
          attempts: 2,
        },
        responses: [{ strategy_id: 'product_script', response }],
        diagnostics: [],
      }),
    },
  );
  assert.equal(result.kind, 'package_exported');
  assert.deepEqual(queried, ['main > h1']);
  const written = JSON.parse(
    fs.readFileSync(
      path.join(repository, 'tools', 'shop-example', 'fixtures', 'get-product.call.json'),
      'utf8',
    ),
  );
  assert.deepEqual(written.responses[0].response.selector_matches, { 'main > h1': true });
});

test('a fixture_id reused across capabilities fails before any smoke traffic', async () => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-tools-export-fixture-dup-'));
  fs.mkdirSync(path.join(repository, 'tools'));
  const duplicated = review();
  duplicated.capabilities.get_product_alt = structuredClone(duplicated.capabilities.get_product);
  let smokeCalls = 0;
  const result = await exportPlatformPackageToTools(
    {
      platform: 'shop-example',
      tools_repository_path: repository,
      review: duplicated,
    },
    {
      load_platform_capabilities: () => ['get_product', 'get_product_alt'],
      load_strategies: () => [localStrategy()],
      smoke_call: async () => {
        smokeCalls += 1;
        throw new Error('smoke must not run for an invalid review');
      },
    },
  );
  assert.equal(result.kind, 'export_audit_failed');
  assert.equal(smokeCalls, 0);
  assert.deepEqual(
    result.issues.map((issue) => issue.code),
    ['invalid_export'],
  );
  assert.equal(
    result.issues[0].path,
    'platform_export.review.capabilities.get_product_alt.fixtures[0].fixture_id',
  );
  assert.match(result.issues[0].message, /must be unique across every capability/);
  assert.deepEqual(fs.readdirSync(path.join(repository, 'tools')), []);
});

test('platform export batches missing reviewed capability issues and writes nothing', async () => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-tools-export-audit-'));
  fs.mkdirSync(path.join(repository, 'tools'));
  const result = await exportPlatformPackageToTools(
    {
      platform: 'shop-example',
      tools_repository_path: repository,
      review: review(),
    },
    {
      load_platform_capabilities: () => ['search_products'],
      load_strategies: () => [{ ...localStrategy(), runtime_meta: {} }],
    },
  );
  assert.equal(result.kind, 'export_audit_failed');
  assert.deepEqual(
    result.issues.map((issue) => issue.code),
    ['capability_not_saved', 'strategy_not_verified'],
  );
  assert.deepEqual(fs.readdirSync(path.join(repository, 'tools')), []);
});

test('an installable release range that excludes the exporting runtime fails the export audit', async () => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-tools-export-range-'));
  fs.mkdirSync(path.join(repository, 'tools'));
  const outOfRangeReview = review();
  outOfRangeReview.catalog.runtime_range = {
    minimum_inclusive: '99.0.0',
    maximum_exclusive: '100.0.0',
  };
  const result = await exportPlatformPackageToTools(
    {
      platform: 'shop-example',
      tools_repository_path: repository,
      review: outOfRangeReview,
    },
    {
      load_platform_capabilities: () => ['get_product'],
      load_strategies: () => [localStrategy()],
    },
  );
  assert.equal(result.kind, 'export_audit_failed');
  assert.deepEqual(
    result.issues.map((issue) => issue.code),
    ['invalid_export'],
  );
  assert.equal(result.issues[0].path, 'platform_export.review.catalog.runtime_range');
  assert.match(result.issues[0].message, /must include the exporting runtime/);
  assert.deepEqual(fs.readdirSync(path.join(repository, 'tools')), []);
});

test('platform export uses the canonical proof assessor after strategy bytes change', async () => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-tools-export-stale-proof-'));
  fs.mkdirSync(path.join(repository, 'tools'));
  const changed = localStrategy();
  changed.prerequisites[0].expression =
    '(async () => ({ok:true,item:{id:String(args.id),changed:true}}))()';

  const result = await exportPlatformPackageToTools(
    {
      platform: 'shop-example',
      tools_repository_path: repository,
      review: review(),
    },
    {
      load_platform_capabilities: () => ['get_product'],
      load_strategies: () => [changed],
    },
  );

  assert.equal(result.kind, 'export_audit_failed');
  assert.deepEqual(
    result.issues.map((issue) => issue.code),
    ['strategy_verification_stale'],
  );
  assert.match(result.issues[0].message, /artifact_changed/);
  assert.deepEqual(fs.readdirSync(path.join(repository, 'tools')), []);
});

test('platform export requires a run fixture for a collection capability', async () => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-tools-export-run-missing-'));
  fs.mkdirSync(path.join(repository, 'tools'));
  const exportReview = collectionReview();
  exportReview.capabilities.list_products.fixtures = [
    { fixture_id: 'list_products', kind: 'call', input: { id: 'desk' } },
  ];
  const result = await exportPlatformPackageToTools(
    {
      platform: 'shop-example',
      tools_repository_path: repository,
      review: exportReview,
    },
    {
      load_platform_capabilities: () => ['list_products'],
      load_strategies: () => [localStrategy('list_products')],
    },
  );
  assert.equal(result.kind, 'export_audit_failed');
  assert.deepEqual(
    result.issues.map((issue) => issue.code),
    ['fixture_coverage_incomplete'],
  );
  assert.match(result.issues[0].message, /has no run fixture/);
  assert.deepEqual(fs.readdirSync(path.join(repository, 'tools')), []);
});

test('platform export rejects a run fixture on a capability without a collection', async () => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-tools-export-run-extra-'));
  fs.mkdirSync(path.join(repository, 'tools'));
  const exportReview = review();
  exportReview.capabilities.get_product.fixtures.push({
    fixture_id: 'get_product_run',
    kind: 'run',
    input: { id: 'desk' },
    caller_bounds: {},
    input_mode_id: null,
  });
  const result = await exportPlatformPackageToTools(
    {
      platform: 'shop-example',
      tools_repository_path: repository,
      review: exportReview,
    },
    {
      load_platform_capabilities: () => ['get_product'],
      load_strategies: () => [localStrategy()],
    },
  );
  assert.equal(result.kind, 'export_audit_failed');
  assert.deepEqual(
    result.issues.map((issue) => issue.code),
    ['fixture_coverage_incomplete'],
  );
  assert.match(result.issues[0].message, /run fixture is not allowed/);
  assert.deepEqual(fs.readdirSync(path.join(repository, 'tools')), []);
});

for (const [bounds, expectedItems] of [[{}, [{ id: 'desk' }]], [{ max_items: 1 }, undefined], [{}, []]]) {
  test('platform export checks collection rows and ceilings ' + JSON.stringify({ bounds, expectedItems }), async () => {
    const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-tools-export-run-'));
    fs.mkdirSync(path.join(repository, 'tools'));
    const smokeRunCalls = [];
    const reviewed = collectionReview();
    reviewed.capabilities.list_products.fixtures[1].caller_bounds = bounds;
    if (expectedItems) reviewed.capabilities.list_products.fixtures[1].expected_items = expectedItems;
    const result = await exportPlatformPackageToTools(
      {
        platform: 'shop-example',
        tools_repository_path: repository,
        review: reviewed,
      },
      {
        load_platform_capabilities: () => ['list_products'],
        load_strategies: () => [localStrategy('list_products')],
        smoke_call: collectionSmokeCall(),
        smoke_run: async (capability, fixture, context) => {
          smokeRunCalls.push({ capability, fixture, context });
          return {
            result: {
              kind: 'scrape_outcome',
              run_id: `run_v1_${'0'.repeat(32)}`,
              summary: {
                items_emitted: 1,
                items_duplicate: 0,
                tasks_completed: 1,
                tasks_failed: 0,
                target_requests: 1,
              },
              stop: { kind: 'source_exhausted' },
            },
            items: [{ id: 'desk' }],
            responses: [{ strategy_id: 'product_script', response: collectionSmokeResponse() }],
            diagnostics: [],
          };
        },
      },
    );
    if (expectedItems?.length === 0) {
      assert.equal(result.kind, 'export_audit_failed');
      assert.match(result.issues[0].path, /list_products_run.expected_items/);
      assert.equal(smokeRunCalls.length, 1);
      assert.deepEqual(fs.readdirSync(path.join(repository, 'tools')), []);
      return;
    }
    assert.equal(result.kind, 'package_exported');
    assert.deepEqual(
      result.export_tree.files.map((file) => file.path),
      [
        'fixtures/list-products-run.run.json',
        'fixtures/list-products.call.json',
        'package.source.json',
        'registry.json',
      ],
    );
    assert.deepEqual(smokeRunCalls.map(call => call.fixture.caller_bounds),
      Object.keys(bounds).length ? [bounds, {}] : [{}]);
    assert.deepEqual(smokeRunCalls[0].fixture.input, { id: 'desk' });
    assert.equal(smokeRunCalls[0].fixture.input_mode_id, 'by_id');
    assert.equal(smokeRunCalls[0].context.artifact.capability, 'list_products');
    assert.match(smokeRunCalls[0].context.artifact.package_digest, /^[a-f0-9]{64}$/);
    const { parsePublicPackageFixtureBytes } = require('../dist/public/contracts/fixture.js');
    const runFixture = parsePublicPackageFixtureBytes(
      fs.readFileSync(
        path.join(repository, 'tools', 'shop-example', 'fixtures', 'list-products-run.run.json'),
      ),
      'fixture list-products-run.run.json',
    );
    assert.equal(runFixture.kind, 'run');
    assert.equal(runFixture.capability, 'list_products');
    assert.deepEqual(runFixture.caller_bounds, bounds);
    assert.equal(runFixture.input_mode_id, 'by_id');
    assert.equal('run_id' in runFixture.expected.result, false);
    assert.deepEqual(runFixture.expected.result.stop, { kind: 'source_exhausted' });
    assert.deepEqual(runFixture.expected.items, [{ id: 'desk' }]);
  });
}

test('export reports every invalid example before any call, run or session', async (t) => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-run-preflight-'));
  t.after(() => fs.rmSync(repository, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repository, 'tools'));
  const reviewed = collectionReview();
  const fixtures = reviewed.capabilities.list_products.fixtures;
  fixtures[1].caller_bounds = { max_pages: -1 };
  fixtures.push({ ...fixtures[0], fixture_id: 'missing_id', input: {} });
  fixtures.push({ ...fixtures[1], fixture_id: 'missing_mode', caller_bounds: {}, input_mode_id: 'other' });
  let contacts = 0;
  const unexpected = () => { contacts++; throw new Error('unexpected contact'); };
  const result = await exportPlatformPackageToTools(
    { platform: 'shop-example', tools_repository_path: repository, review: reviewed },
    {
      load_platform_capabilities: () => ['list_products'],
      load_strategies: () => [localStrategy('list_products')],
      smoke_call: unexpected, smoke_run: unexpected, smoke_session: unexpected,
    },
  );
  assert.equal(contacts, 0);
  assert.equal(result.kind, 'export_audit_failed');
  assert.deepEqual(result.issues.map(issue => issue.path.split('.').at(-1)),
    ['list_products_run', 'missing_id', 'missing_mode']);
  assert.deepEqual(fs.readdirSync(path.join(repository, 'tools')), []);
});

test('a failed list example stops export after the first run', async (t) => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-failed-run-'));
  t.after(() => fs.rmSync(repository, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repository, 'tools'));
  let attempts = 0;
  const result = await exportPlatformPackageToTools(
    { platform: 'shop-example', tools_repository_path: repository, review: collectionReview() },
    {
      load_platform_capabilities: () => ['list_products'],
      load_strategies: () => [localStrategy('list_products')],
      smoke_call: collectionSmokeCall(),
      smoke_run: async () => {
        attempts++;
        return {
          result: { kind: 'scrape_failure', stop: 'task_failed' },
          responses: [], items: [], diagnostics: [],
        };
      },
    },
  );
  assert.equal(attempts, 1);
  assert.equal(result.kind, 'export_audit_failed');
  assert.match(result.issues[0].path, /list_products_run/);
  assert.deepEqual(fs.readdirSync(path.join(repository, 'tools')), []);
});

test('an export refuses a success whose rows never carry a field, unless a sibling shows meaningful nulls', () => {
  const {
    uniformlyNullCollectionFields,
  } = require('../dist/factory/public-package/collection-integrity.js');
  const row = (over) => ({ id: 'x', rating: 4.5, review_count: null, image_url: null, ...over });
  // Every row null for two fields, no field that varies: both are flagged.
  assert.deepEqual(
    uniformlyNullCollectionFields({
      page: 1,
      items: [row({ id: 'a' }), row({ id: 'b' }), row({ id: 'c' })],
    }),
    [
      { collection: 'items', field: 'review_count', rows: 3 },
      { collection: 'items', field: 'image_url', rows: 3 },
    ],
  );
  // A sibling that is null on only some rows vouches for the extractor.
  assert.deepEqual(
    uniformlyNullCollectionFields({ items: [row({ id: 'a', rating: null }), row({ id: 'b' })] }),
    [],
  );
  // One row proves nothing; a top-level array is read as the collection.
  assert.deepEqual(uniformlyNullCollectionFields({ items: [row({})] }), []);
  assert.deepEqual(uniformlyNullCollectionFields([row({ id: 'a' }), row({ id: 'b' })]), [
    { collection: 'items', field: 'review_count', rows: 2 },
    { collection: 'items', field: 'image_url', rows: 2 },
  ]);
  assert.deepEqual(uniformlyNullCollectionFields({ ok: true, count: 3 }), []);
  assert.deepEqual(uniformlyNullCollectionFields(null), []);
});

function consentReview() {
  const value = review();
  value.capabilities.get_product.contract.authentication = {
    mode: 'optional',
    authentication_contract_id: 'site_consent',
  };
  value.capabilities.get_product.contract.outcomes[0].output_schema = {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', minLength: 1 },
            review_count: { type: 'integer', nullable: true, minimum: 0 },
          },
          required: ['id', 'review_count'],
          additionalProperties: false,
        },
        minItems: 1,
        maxItems: 10,
      },
    },
    required: ['ok', 'items'],
    additionalProperties: false,
  };
  value.capabilities.get_product.contract.outcomes[0].cases[0].projection = {
    kind: 'json_object',
    entries: {
      ok: { kind: 'json_pointer', pointer: '/ok' },
      items: {
        kind: 'json_array_map',
        items_pointer: '/items',
        include_when: null,
        projection: {
          op: 'object',
          entries: {
            id: { op: 'get', from: 'raw_item', pointer: '/id' },
            review_count: { op: 'get', from: 'raw_item', pointer: '/review_count' },
          },
        },
      },
    },
  };
  value.authentication_contracts = {
    site_consent: {
      kind: 'consent',
      grant: {
        initial: [
          {
            action_id: 'accept_all',
            kind: 'click',
            target: {
              frame: { kind: 'main' },
              selector: 'button[aria-label="Accept all"]',
              visible_only: true,
            },
            expect: {
              wait: null,
              egress_rule_ids: ['consent_page'],
              minimum_matching_requests: 0,
              maximum_matching_requests: 1,
            },
          },
        ],
        repeat: null,
      },
      login_url: 'https://shop.example.test/consent',
      navigation_origins: ['https://shop.example.test'],
      origin_traffic_policies: [
        {
          origin: 'https://shop.example.test',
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
      browser_resources: {
        egress_rules: [
          {
            rule_id: 'consent_page',
            phase: 'login',
            origin: 'https://shop.example.test',
            methods: ['GET'],
            route: { path: { kind: 'prefix', value: '/' }, query: { kind: 'none' } },
            resource_types: ['document'],
            max_requests: 2,
            max_encoded_request_body_bytes: 0,
            max_encoded_response_bytes: 65_536,
          },
        ],
        max_requests_per_login: 2,
        max_encoded_request_body_bytes_per_login: 0,
        max_encoded_response_bytes_per_login: 131_072,
        max_proxy_wire_bytes_per_login: 262_144,
        max_single_request_body_bytes: 0,
        max_single_response_bytes: 65_536,
        total_timeout_ms: 60_000,
        service_workers: 'block',
        downloads: 'block',
        popups: 'block',
        websockets: 'block',
        webtransport: 'block',
        webrtc_direct_egress: 'block',
        browser_cache: 'block',
      },
      check: {
        capability: 'get_product',
        input: { id: 'desk' },
        authenticated_outcome_ids: ['success'],
      },
    },
  };
  return value;
}

function consentSmokeExecution(rows) {
  const body = { ok: true, items: rows };
  return {
    result: {
      kind: 'outcome',
      outcome_id: 'success',
      case_id: 'success_case',
      outcome_class: 'success',
      attempts: 1,
      data: body,
    },
    responses: [
      {
        strategy_id: 'product_script',
        response: {
          status: 200,
          headers: {},
          media_type: 'application/json',
          body_kind: 'json_object',
          body,
          target_requests: 1,
        },
      },
    ],
    diagnostics: [],
  };
}

test('a consent realm is established for the smoke and its session-gated fields are then proven, not tolerated', async () => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-tools-export-consent-'));
  fs.mkdirSync(path.join(repository, 'tools'));
  const state = { cookies: [{ name: 'SOCS', value: 'accepted' }] };
  const sessions = [];
  const realms = [];
  const refused = await exportPlatformPackageToTools(
    { platform: 'shop-example', tools_repository_path: repository, review: consentReview() },
    {
      load_platform_capabilities: () => ['get_product'],
      load_strategies: () => [localStrategy()],
      smoke_session: async (realm) => {
        realms.push(realm.contract.kind);
        return { kind: 'session', state };
      },
      smoke_call: async (_capability, _input, session) => {
        sessions.push(session);
        return consentSmokeExecution([
          { id: 'a', review_count: null },
          { id: 'b', review_count: null },
        ]);
      },
    },
  );
  assert.equal(refused.kind, 'export_audit_failed');
  assert.deepEqual(realms, ['consent']);
  assert.deepEqual(sessions, [state], 'the smoke call carries the realm session');
  assert.match(refused.issues[0].message, /rows never carry items\.review_count/);

  const accepted = await exportPlatformPackageToTools(
    { platform: 'shop-example', tools_repository_path: repository, review: consentReview() },
    {
      load_platform_capabilities: () => ['get_product'],
      load_strategies: () => [localStrategy()],
      smoke_session: async () => ({ kind: 'session', state }),
      smoke_call: async () =>
        consentSmokeExecution([
          { id: 'a', review_count: 12 },
          { id: 'b', review_count: 3 },
        ]),
    },
  );
  assert.equal(accepted.kind, 'package_exported');

  const second = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-tools-export-consent-2-'));
  fs.mkdirSync(path.join(second, 'tools'));
  const unavailable = await exportPlatformPackageToTools(
    { platform: 'shop-example', tools_repository_path: second, review: consentReview() },
    {
      load_platform_capabilities: () => ['get_product'],
      load_strategies: () => [localStrategy()],
      smoke_session: async () => ({
        kind: 'unavailable',
        reason: 'realm check ended in failure request_timeout',
      }),
      smoke_call: async () => {
        throw new Error('the smoke must not run without the realm session');
      },
    },
  );
  assert.equal(unavailable.kind, 'export_audit_failed');
  assert.equal(unavailable.issues[0].code, 'smoke_failed');
  assert.match(
    unavailable.issues[0].message,
    /could not establish the site_consent consent realm: realm check ended in failure request_timeout/,
  );
});

test('login smoke uses a reviewed check and keeps test credentials out of evidence', async () => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-tools-export-login-'));
  try {
    fs.mkdirSync(path.join(repository, 'tools'));
    const loginReview = consentReview();
    Object.assign(loginReview.authentication_contracts.site_consent, { kind: 'login', grant: null });
    // This fixture returns a list, so the detail example's /id assertion does
    // not describe its output. The member rows are checked by the list schema.
    loginReview.capabilities.get_product.contract.outcomes[0].cases[0].assertions = [];
    const token = 'fixture-test-account-secret';
    const state = { cookies: [{ name: 'test_login', value: token }] };
    const input = { platform: 'shop-example', tools_repository_path: repository, review: loginReview };
    const deps = {
      load_platform_capabilities: () => ['get_product'],
      load_strategies: () => [localStrategy()],
      smoke_login_session: async () => ({ kind: 'session', state }),
    };
    let checked = 0;
    const rejected = await exportPlatformPackageToTools(input, {
      ...deps,
      smoke_call: async () => {
        checked += 1;
        return { result: { kind: 'outcome', outcome_id: 'logged_out', outcome_class: 'authentication_required', data: token } };
      },
    });
    assert.equal(rejected.kind, 'export_audit_failed');
    assert.equal(checked, 1, 'a failed login check stops before the fixture');
    assert.match(rejected.issues[0].message, /reviewed check did not confirm this login/);
    assert.deepEqual(rejected.issues[0].login_check, {
      result_kind: 'outcome', outcome_id: 'logged_out', outcome_class: 'authentication_required',
    });
    assert.ok(!JSON.stringify(rejected).includes(token));

    const timeout = await exportPlatformPackageToTools(input, {
      ...deps,
      smoke_call: async () => ({ result: {
        kind: 'failure',
        code: 'request_timeout',
        reason: token,
        diagnostic: { kind: 'deadline_expired', stage: 'navigation', denied_resources: [{ url: token }] },
      } }),
    });
    assert.deepEqual(timeout.issues[0].login_check, {
      result_kind: 'failure', failure_code: 'request_timeout',
      execution_diagnostic_kind: 'deadline_expired', execution_phase: 'navigation',
    });
    assert.ok(!JSON.stringify(timeout).includes(token));

    const reflected = await exportPlatformPackageToTools(input, {
      ...deps,
      smoke_call: async () => consentSmokeExecution([{ id: token, review_count: 12 }]),
    });
    assert.equal(reflected.kind, 'export_audit_failed');
    assert.match(reflected.issues[0].message, /value from the test session \(location: response_body, expected\)/);
    assert.ok(!JSON.stringify(reflected).includes(token));

    const headerLeak = await exportPlatformPackageToTools(input, {
      ...deps,
      smoke_call: async () => {
        const execution = consentSmokeExecution([{ id: 'a', review_count: 12 }]);
        execution.responses[0].response.headers = { 'set-cookie': `test_login=${token}` };
        return execution;
      },
    });
    assert.equal(headerLeak.kind, 'export_audit_failed');
    assert.equal(headerLeak.files_written, false);
    assert.match(headerLeak.issues[0].message, /\(location: response_headers\)/);
    assert.ok(!JSON.stringify(headerLeak).includes(token));
    assert.ok(!JSON.stringify(headerLeak).includes('set-cookie'));

    const sessions = [];
    const exported = await exportPlatformPackageToTools(input, {
      ...deps,
      smoke_call: async (_capability, _input, session) => {
        sessions.push(session);
        const observation = consentSmokeExecution([{id:'private-shelf-entry', review_count:987654}]);
        observation.responses[0].response.body = {...observation.responses[0].response.body, extra:'unrequested-private-note'};
        observation.responses[0].response.headers = {'x-account-note':'private-header-note'};
        return observation;
      },
    });
    assert.equal(exported.kind, 'package_exported');
    assert.deepEqual(sessions, [state, state], 'both the check and fixture use the local session');
    for (const file of [exported.package_source_path, ...exported.fixture_paths]) {
      const bytes = fs.readFileSync(file, 'utf8');
      assert.ok(!bytes.includes(token));
      assert.doesNotMatch(bytes, /private-shelf-entry|987654|unrequested-private-note|private-header-note/);
    }
  } finally {
    fs.rmSync(repository, { recursive: true, force: true });
  }
});

function smokeSuccess() {
  return {
    result: {
      kind: 'outcome',
      outcome_id: 'success',
      outcome_class: 'success',
      case_id: 'success_case',
      data: { id: 'desk' },
      retry_after_ms: null,
      attempts: 1,
    },
    responses: [
      {
        strategy_id: 'product_script',
        response: {
          status: 200,
          headers: {},
          media_type: 'application/json',
          body_kind: 'json_object',
          body: { ok: true, item: { id: 'desk' } },
          target_requests: 2,
        },
      },
    ],
    diagnostics: [],
  };
}

test('an executed transport-only proof exports, and a smoke success with no rows does not', async () => {
  const { emptyCollections } = require('../dist/factory/public-package/collection-integrity.js');
  assert.deepEqual(emptyCollections([]), ['items']);
  assert.deepEqual(emptyCollections({ page: 1, items: [], related: [] }), ['items', 'related']);
  assert.deepEqual(emptyCollections({ items: [{ id: 'a' }], related: [] }), []);
  assert.deepEqual(emptyCollections({ title: 'x' }), []);

  const transportOnly = () => {
    const strategy = localStrategy();
    strategy.runtime_meta = {
      post_save_validation: 'transport_passed',
      post_save_verification: createPostSaveVerificationProof(
        'shop-example',
        'get_product',
        strategy,
      ),
    };
    return strategy;
  };
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-tools-export-transport-'));
  fs.mkdirSync(path.join(repository, 'tools'));
  const exported = await exportPlatformPackageToTools(
    { platform: 'shop-example', tools_repository_path: repository, review: review() },
    {
      load_platform_capabilities: () => ['get_product'],
      load_strategies: () => [transportOnly()],
      smoke_call: async () => smokeSuccess(),
    },
  );
  assert.equal(exported.kind, 'package_exported');

  const unexecuted = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-tools-export-unexecuted-'));
  fs.mkdirSync(path.join(unexecuted, 'tools'));
  const declined = await exportPlatformPackageToTools(
    { platform: 'shop-example', tools_repository_path: unexecuted, review: review() },
    {
      load_platform_capabilities: () => ['get_product'],
      load_strategies: () => [
        { ...localStrategy(), runtime_meta: { post_save_validation: 'declined' } },
      ],
      smoke_call: async () => smokeSuccess(),
    },
  );
  assert.equal(declined.kind, 'export_audit_failed');
  assert.equal(declined.issues[0].code, 'strategy_not_verified');
});


test('ordinary save verifies a reviewed read once and ordinary MCP export assembles it offline', async t => {
  const {pool} = require('../dist/runtime-state');
  const {TOOL_DEFS} = require('../dist/tools/save-strategy');
  const save = TOOL_DEFS.find(def => def.name === 'save_strategy').handler;
  const exporter = require('../dist/tools/export-platform-package').TOOL_DEF.handler;
  const browser = require('../dist/consumer/execution/public-browser/page-script-executor');
  const siteCalls = [];
  const reviewedPackage = review();
  reviewedPackage.capabilities.get_product.fixtures.push({
    fixture_id:'chair_lookup',kind:'call',input:{id:'chair'}
  });
  t.mock.method(browser,'executeBrowserPageScriptStrategy',async (_capability,_strategy,options) => {
    siteCalls.push(options.input.id);
    const response = collectionSmokeResponse();
    response.body.item.id = options.input.id;
    return response;
  });
  const id = 'sess_reviewed_package';
  const start = 'https://shop.example.test/product?id=desk';
  const session = {id, platform:'shop-example', visitedUrls:[start], intercepted:[], performActionHistory:[],
    declaredCapabilities:[{capability:'get_product',args:{id:'desk'}}]};
  t.mock.method(pool,'getSession', () => session);
  t.mock.method(pool,'driverFor', () => ({
    getInterceptedRequests:async () => [start, 'https://shop.example.test/products?id=desk'].map(url => ({url,headers:{},method:'GET'})),
    getInterceptedWebSocketFrames:async () => [],
  }));
  const file = path.join(testHome,'package-reviews/shop-example/get_product.json');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,JSON.stringify(reviewedPackage));
  const strategy = localStrategy();
  delete strategy.runtime_meta;
  strategy.notes.anchor_type = 'dom';
  const args = {platform:'shop-example',capability:'get_product',strategy,session_id:id};
  const decider = require('../dist/audit/lift/save-confirmation-decider');
  decider.registerSaveConfirmationDecider({name:'reviewed-read-test',decide:() => ({decision:'approve',quote:'Approved local test fixture'})});
  t.after(() => decider.unregisterSaveConfirmationDecider('reviewed-read-test'));
  async function submit() {
    try { return await save(args); } catch (error) {
      if (!error.auditToken) throw error;
      return save({...args, strategy:undefined, audit_token:error.auditToken, audit_answers:{literal_provenance:{}}});
    }
  }
  session.publicReadExamples = {get_product:['desk', 'unknown']};
  await assert.rejects(submit(), /omit a requested public input/);
  assert.deepEqual(siteCalls, []);
  session.publicReadExamples = {get_product:['desk', {id:'chair'}]};
  const unverified = await submit();
  assert.notEqual(unverified.active,true);
  assert.deepEqual(siteCalls, [], 'a review without observations can only reuse earlier evidence');

  const config = path.join(testHome, 'ordered-browser-draft.json');
  const previousConfig = process.env.KLURA_PUBLIC_READ_DRAFT_CONFIG;
  const resetConfig = () => {
    if (previousConfig === undefined) delete process.env.KLURA_PUBLIC_READ_DRAFT_CONFIG;
    else process.env.KLURA_PUBLIC_READ_DRAFT_CONFIG = previousConfig;
  };
  t.after(resetConfig);
  process.env.KLURA_PUBLIC_READ_DRAFT_CONFIG = config;
  const observed = ['desk','chair'].map(id => ({input:{id}, data:{id}}));
  const writeReview = examples => fs.writeFileSync(config,JSON.stringify({platform:args.platform,review:reviewedPackage,examples}));
  writeReview(observed.slice(0,1));
  await assert.rejects(submit(), /each reviewed call fixture needs an observed expected result/);
  assert.deepEqual(siteCalls, []);
  writeReview(observed);
  const first = await submit();
  assert.equal(first.active,true);
  assert.deepEqual(siteCalls,['desk','chair']);
  const observationDir = path.join(testHome,'export-observations');
  const observationTimes = () => [...new Set(fs.readdirSync(observationDir).map(file =>
    JSON.parse(fs.readFileSync(path.join(observationDir,file))).verification_context.captured_at))];
  const originalObservations = observationTimes();
  assert.ok(originalObservations.length > 0);
  resetConfig(); // This save has only the local review and the installed receipts.
  const repeated = await submit();
  assert.equal(repeated.active,true);
  assert.deepEqual(observationTimes(),originalObservations);
  assert.deepEqual(siteCalls,['desk','chair']);
  process.env.KLURA_PUBLIC_READ_DRAFT_CONFIG = config;
  writeReview([observed[0], {input:{id:'chair'}, data:{id:'desk'}}]);
  const wrong = await submit();
  assert.notEqual(wrong.active,true);
  assert.deepEqual(siteCalls,['desk','chair'], 'conflicting expected data is rejected from the receipt');
  resetConfig();
  const destination = fs.mkdtempSync(path.join(os.tmpdir(),'klura-offline-mcp-'));
  t.after(() => fs.rmSync(destination,{recursive:true,force:true}));
  fs.mkdirSync(path.join(destination,'tools'));
  const result = await exporter({platform:args.platform,tools_repository_path:destination,review:reviewedPackage});
  assert.equal(result.kind,'package_exported',JSON.stringify(result));
  assert.equal(result.verification_source,'saved_package_draft');
  assert.deepEqual(siteCalls,['desk','chair']);
});

function publicProductObservation() {
  return {
    result:{kind:'outcome',outcome_id:'success',outcome_class:'success',case_id:'success_case',
      data:{id:'desk'},retry_after_ms:null,attempts:2},
    responses:[{strategy_id:'product_script',response:collectionSmokeResponse()}],
    diagnostics:[],
  };
}

test('a detail read with a nested identifier needs a reviewed binding before its result counts as proof', async () => {
  const input = {platform:'shop-example',review:review()};
  const outcome = input.review.capabilities.get_product.contract.outcomes[0];
  outcome.output_schema = {type:'object',properties:{product:outcome.output_schema},required:['product'],additionalProperties:false};
  const example = publicProductObservation();
  example.result.data = {product:{id:'desk'}};
  example.responses[0].response.body.item = example.result.data;
  const verify = () => verifyPublicReadPackageDraft(input,{capability:'get_product',strategy:localStrategy()},
    {smoke_call:async () => structuredClone(example)});
  outcome.cases[0].assertions = [];
  const held = await verify();
  assert.equal(held.kind,'export_audit_failed');
  assert.match(held.issues[0].message,/does not prove the requested identifier/);
  outcome.cases[0].assertions.push({assertion_id:'requested_id',kind:'input_output_equal',
    input_pointer:'/id',output_pointer:'/product/id'});
  const accepted = await verify();
  assert.equal(accepted.kind,'package_draft_verified',JSON.stringify(accepted));
});

test('an exact save reserves a single dispatch across overlap, success and failure', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'klura-read-reservation-'));
  const previous = process.env.KLURA_HOME;
  process.env.KLURA_HOME = home;
  t.after(() => { process.env.KLURA_HOME = previous; fs.rmSync(home,{recursive:true,force:true}); });
  const input = {platform:'shop-example',review:review()};
  const draft = {capability:'get_product',strategy:localStrategy()};
  let entered, resume, calls = 0;
  const started = new Promise(resolve => { entered = resolve; });
  const unblock = new Promise(resolve => { resume = resolve; });
  const options = {retain_draft_attempt:true, smoke_call:async () => {
    calls++;
    entered();
    await unblock;
    return publicProductObservation();
  }};
  const pending = verifyPublicReadPackageDraft(input,draft,options);
  await started;
  const overlap = await verifyPublicReadPackageDraft(input,draft,options);
  assert.equal(overlap.kind,'export_audit_failed');
  assert.match(overlap.issues[0].message,/in progress or was interrupted/);
  resume();
  const completed = await pending;
  assert.equal(completed.kind,'package_draft_verified', JSON.stringify(completed));
  assert.equal((await verifyPublicReadPackageDraft(input,draft,options)).kind,'package_draft_verified');
  assert.equal(calls,1);
  input.review.capabilities.get_product.contract.max_target_requests_per_call++;
  const failedOptions = {...options,smoke_call:async () => {
    calls++;
    return {result:{kind:'failure',code:'response_contract_mismatch',attempts:1},responses:[],
      diagnostics:[{kind:'page_program_rejected',required_key:'title',target_requests:1,denied_resources:[]}]};
  }};
  assert.equal((await verifyPublicReadPackageDraft(input,draft,failedOptions)).kind,'export_audit_failed');
  const sameFailure = await verifyPublicReadPackageDraft(input,draft,failedOptions);
  assert.match(sameFailure.issues[0].message,/previously failed/);
  assert.match(sameFailure.issues[0].message,/get_product\.fixtures\./);
  assert.match(sameFailure.issues[0].message,/Required non-null field: title/);
  assert.equal(calls,2);
});

test('public fixtures discard credential headers and reject their values anywhere in the exported data', async t => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(),'klura-clean-read-'));
  t.after(() => fs.rmSync(repository,{recursive:true,force:true}));
  fs.mkdirSync(path.join(repository,'tools'));
  const input = {platform:'shop-example',tools_repository_path:repository,review:review()};
  const draft = {capability:'get_product',strategy:localStrategy()};
  const previous = process.env.KLURA_HOME;
  process.env.KLURA_HOME = path.join(repository,'home');
  t.after(() => {process.env.KLURA_HOME = previous;});
  const secret = 'synthetic-cookie-value-4167';
  const response = () => {
    const captured = publicProductObservation();
    captured.responses[0].response.headers['set-cookie'] = 'test=' + secret + '; Path=/; HttpOnly';
    return captured;
  };
  const clean = await verifyPublicReadPackageDraft(input,draft,{smoke_call:async () => response()});
  assert.equal(clean.kind,'package_draft_verified',JSON.stringify(clean));
  const exported = clean.export();
  assert.equal(exported.kind,'package_exported',JSON.stringify(exported));
  assert.doesNotMatch(fs.readFileSync(exported.fixture_paths[0],'utf8'),/set-cookie|synthetic-cookie-value/);
  const changed = response();
  changed.responses[0].response.body.private_marker = 'copied ' + secret;
  const leaked = await verifyPublicReadPackageDraft(input,draft,{smoke_call:async () => changed});
  assert.equal(leaked.kind,'export_audit_failed');
  assert.match(leaked.issues[0].message,/credential/);
  assert.ok(!JSON.stringify(leaked).includes(secret));
  const embedded = publicProductObservation();
  embedded.responses[0].response.body.caption = '<script>catalogSubscriptionKey="synthetic-inline-service-key"</script>';
  const separate = path.join(repository,'sanitized');
  fs.mkdirSync(path.join(separate,'tools'),{recursive:true});
  const sanitized = await verifyPublicReadPackageDraft({...input,tools_repository_path:separate},draft,{smoke_call:async () => structuredClone(embedded)});
  assert.equal(sanitized.kind,'package_draft_verified',JSON.stringify(sanitized));
  const cleanFile = sanitized.export();
  assert.equal(cleanFile.kind,'package_exported');
  assert.doesNotMatch(fs.readFileSync(cleanFile.fixture_paths[0],'utf8'),/synthetic-inline-service-key/);
  embedded.responses[0].response.body.unrelated = 'copied synthetic-inline-service-key';
  const unsafe = await verifyPublicReadPackageDraft(input,draft,{smoke_call:async () => embedded});
  assert.equal(unsafe.kind,'export_audit_failed');
  assert.match(unsafe.issues[0].message,/credential/);
  assert.ok(!JSON.stringify(unsafe).includes('synthetic-inline-service-key'));
});

async function newBookDiscovery(t, platform) {
  const {pool} = require('../dist/runtime-state');
  const save = require('../dist/tools/save-strategy').TOOL_DEFS.find(t => t.name === 'save_strategy').handler;
  const exporter = require('../dist/tools/export-platform-package').TOOL_DEF.handler;
  const decider = require('../dist/audit/lift/save-confirmation-decider');
  const capability = 'get_book';
  const origin = 'https://books.example.test', addresses = ['north','south'];
  const books = {north:'Northbound',south:'Southbound'};
  const response = id => ({book:{id,title:books[id]},irrelevant:123});
  const captured = addresses.map(id => ({url:origin+'/book?id='+id,method:'GET',status:200,headers:{},
    responseMimeType:'application/json',responseBody:response(id)}));
  const strategy = {strategy:'fetch',method:'GET',baseUrl:origin,endpoint:'/book?id={{id}}',headers:{},
    response:{format:'json'},notes:{params:{id:{description:'Book lookup key entered by the caller',source:'caller',kind:'text',example:'north'}}}};
  const public_read = {description:'Find a public book by its ID.',examples:[{id:'south'}],fields:{id:'/book/id',title:'/book/title'}};
  const session = {id:'sess_cold_books',platform,visitedUrls:[origin],intercepted:captured,performActionHistory:[],
    declaredCapabilities:[{capability,args:{id:'initial-placeholder'}}]};
  t.mock.method(pool,'getSession',()=>session);
  t.mock.method(pool,'driverFor',()=>({getInterceptedRequests:async()=>captured,getInterceptedWebSocketFrames:async()=>[]}));
  decider.registerSaveConfirmationDecider({name:'cold-books-test',decide:()=>({decision:'approve',quote:'Approved fixture'})});
  t.after(()=>decider.unregisterSaveConfirmationDecider('cold-books-test'));
  const calls = [];
  t.mock.method(require('../dist/consumer/execution/node-http'),'executeNodeHttpStrategy',async (_cap,_s,opts) => {
    const id = opts.input.id; calls.push(id);
    return {status:200,body_kind:'json_object',headers:{},body:response(id),media_type:'application/json',target_requests:1};
  });
  const args = {platform,capability,strategy,public_read,session_id:session.id};
  return {args, captured, calls, save, exporter, addresses, capability, books, session};
}

test('first ordinary save builds a public review from the active discovery and exports it by capability', async t => {
  const platform = 'new-reading-room';
  const {args, calls, save, addresses, exporter, capability, books} = await newBookDiscovery(t, platform);
  const submit = () => save(args);
  const invalid = structuredClone(args);
  invalid.strategy.notes.params.id.kind = 'slug';
  await assert.rejects(save(invalid), /kind = "slug"/);
  assert.deepEqual(calls,[]);
  const file = path.join(testHome,'package-reviews',platform,capability+'.json');
  assert.equal(fs.existsSync(file),false);
  const first = await submit();
  assert.equal(first.active,true,JSON.stringify(first));
  assert.deepEqual(calls,addresses);
  assert.equal(JSON.parse(fs.readFileSync(file)).capabilities[capability].fixtures.length,2);
  const output = fs.mkdtempSync(path.join(os.tmpdir(),'klura-cold-read-'));
  t.after(()=>fs.rmSync(output,{recursive:true,force:true}));
  fs.mkdirSync(path.join(output,'tools'));
  const result = await exporter({platform,capability,tools_repository_path:output});
  assert.equal(result.kind,'package_exported',JSON.stringify(result));
  assert.equal(result.verification_source,'saved_package_draft');
  assert.equal(first.post_save_validation.verified_package_digest,result.package_digest);
  for (const file of result.fixture_paths) assert.doesNotMatch(fs.readFileSync(file,'utf8'),/irrelevant/);
  assert.deepEqual(result.fixture_paths.map(file => JSON.parse(fs.readFileSync(file)).expected.result.data),
    addresses.map(id=>({id,title:books[id]})));
  assert.equal((await submit()).active,true);
  assert.deepEqual(calls,addresses);
});

test('a public discovery order keeps both requested examples when the author only supplies fields', async t => {
  const platform = 'reading-room-order';
  const {args, session, calls, save, exporter, addresses, capability} = await newBookDiscovery(t, platform);
  const {parsePublicReadExamples} = require('../dist/factory/public-package/discovered-read');
  delete args.public_read.examples;
  session.publicReadExamples = parsePublicReadExamples({get_book: ['north', {id:'missing'}]});
  await assert.rejects(save(args), /additional example/);
  assert.deepEqual(calls, []);
  session.publicReadExamples = parsePublicReadExamples({get_book: ['north', {id:'south'}], list_books: ['unused']});
  const saved = await save(args);
  assert.equal(saved.active, true, JSON.stringify(saved));
  assert.deepEqual(calls, addresses);
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-ordered-books-'));
  t.after(() => fs.rmSync(output, {recursive:true, force:true}));
  fs.mkdirSync(path.join(output, 'tools'));
  const result = await exporter({platform,capability,tools_repository_path:output});
  assert.equal(result.verification_source, 'saved_package_draft');
  assert.deepEqual(result.fixture_paths.map(file => JSON.parse(fs.readFileSync(file)).input.id), addresses);
  assert.deepEqual(calls, addresses);
});

test('adding an example to the same public read only contacts the new input', async t => {
  const platform = 'reading-room-expanded';
  const {args, session, calls, save, addresses, capability} = await newBookDiscovery(t, platform);
  delete args.public_read.examples;
  const first = await save(args);
  assert.equal(first.active, true, JSON.stringify(first));
  assert.deepEqual(calls, ['north']);
  session.publicReadExamples = {[capability]:addresses};
  const expanded = await save(args);
  assert.equal(expanded.active, true, JSON.stringify(expanded));
  assert.deepEqual(calls, addresses);
  assert.equal((await save(args)).active, true);
  assert.deepEqual(calls, addresses);
});

test('an audit reply with the full strategy keeps the requested installed-package verification', async t => {
  const platform = 'reading-room-retry';
  const {args, calls, captured, save, exporter, addresses, capability} = await newBookDiscovery(t, platform);
  captured.push({...captured[0], url:'https://books.example.test/another-collection'});
  let token;
  await assert.rejects(save(args), err => {
    assert.match(err.message, /GET \/another-collection/);
    token = err.auditToken;
    return Boolean(token);
  });
  assert.deepEqual(calls, []);
  const {public_read, ...retry} = args;
  const result = await save({...retry, audit_token:token,
    audit_answers:{observed_siblings:{'GET /another-collection':'recorded'}}});
  assert.equal(result.active, true, JSON.stringify(result));
  assert.match(result.post_save_validation.verified_package_digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(calls, addresses);

  const output = fs.mkdtempSync(path.join(os.tmpdir(),'klura-read-retry-'));
  t.after(()=>fs.rmSync(output,{recursive:true,force:true}));
  fs.mkdirSync(path.join(output,'tools'));
  const exported = await exporter({platform,capability,tools_repository_path:output});
  assert.equal(exported.verification_source, 'saved_package_draft');
  assert.equal(exported.package_digest, result.post_save_validation.verified_package_digest);
  assert.deepEqual(calls, addresses);
});

test('cold contract derivation requires matching public discovery and uses the runtime HTML extractor', () => {
  const {discoverPublicRead} = require('../dist/factory/public-package/discovered-read');
  const strategy = {strategy:'fetch',baseUrl:'https://library.example.test',endpoint:'/books?q={{q}}',method:'GET',
    headers:{},notes:{params:{q:{example:'north'}}},response:{format:'html',extract:{title:{selector:'main h1'}}}};
  const spec = {description:'Find a book title',fields:{title:'/title'}};
  const capture = {url:'https://library.example.test/books?q=north',method:'GET',headers:{},status:200,
    responseMimeType:'text/html',responseBody:'<main><h1>Northbound</h1></main>'};
  const derive = (edits={}, request=spec) => discoverPublicRead('library','find_book',strategy,request,{q:'north'},[{...capture,...edits}]);
  assert.throws(()=>derive({responseBodyFormat:'base64'}),/recorded as base64/);
  assert.throws(()=>derive({responseBodyFormat:'json'}),/captured HTML document/);
  assert.throws(()=>derive({responseBody_truncated:true}),/clipped during capture/);
  const legacyClippedBody = capture.responseBody + '\n…[responseBody clipped at 262144 bytes; original was 409600]';
  assert.throws(()=>derive({responseBody:legacyClippedBody}),/complete matching anonymous GET/);
  assert.deepEqual(derive({responseBody:legacyClippedBody,responseBody_truncated:false}).examples,
    [{input:{q:'north'},data:{title:'Northbound'}}]);
  assert.deepEqual(derive().examples,[{input:{q:'north'},data:{title:'Northbound'}}]);
  for (const changes of [{url:capture.url+'x'},{url:'https://elsewhere.example.test/books?q=north'},{status:403},{redirectUrl:'https://library.example.test/login'},{method:'POST'},{headers:{Authorization:'synthetic'}},{responseBody_truncated:true},
    {responseBody:'<main><p>Log in to see book titles</p></main>'},{responseMimeType:'application/json'}]) {
    assert.throws(()=>derive(changes));
  }
  assert.throws(()=>derive({}, {...spec, examples:[{q:'south'},{q:'west'},{q:'south'}]}), err => {
    assert.match(err.message,/additional example 1 .*additional example 2 .*Already captured: the primary strategy example/);
    assert.doesNotMatch(err.message,/additional example 3/);
    return true;
  });
  assert.throws(()=>derive({}, {...spec, examples:[{q:'unknown'}]}), /additional example 1/);
  assert.throws(()=>derive({}, {...spec, fields:{title:'/h1',artist:'/span'}}),
    /title uses \/h1 .*declares \/title.*artist uses \/span.*Available top-level pointers: \/title/);
  assert.throws(()=>derive({}, {...spec, fields:{token:'/title'}}));
});

test('an already decoded JSON string cannot stand in for a captured record', () => {
  const {discoverPublicRead} = require('../dist/factory/public-package/discovered-read');
  const strategy = {strategy:'fetch',baseUrl:'https://library.example.test',endpoint:'/book?id={{id}}',
    method:'GET',headers:{},notes:{params:{id:{example:'N1'}}},response:{format:'json'}};
  const capture = {url:'https://library.example.test/book?id=N1',method:'GET',headers:{},status:200,
    responseMimeType:'application/json',responseBody:'{"id":"N1","title":"Northbound"}'};
  const intent = {description:'Read the book identifier and title',fields:{id:'/id',title:'/title'}};
  const derive = fields => discoverPublicRead('library','get_book',strategy,intent,{id:'N1'},[{...capture,...fields}]);
  assert.throws(()=>derive({responseBodyFormat:'json'}),/consistent object or array/);
  assert.deepEqual(derive({responseBodyFormat:'text'}).examples, [{input:{id:'N1'},data:{id:'N1',title:'Northbound'}}]);
  // A capture with no recorded media type counts when its body was captured as parsed JSON.
  const parsed = {responseMimeType:undefined,responseBodyFormat:'json',responseBody:{id:'N1',title:'Northbound'}};
  assert.deepEqual(derive(parsed).examples, [{input:{id:'N1'},data:{id:'N1',title:'Northbound'}}]);
  // A recorded type that is not JSON still disqualifies it, and is named.
  assert.throws(()=>derive({...parsed,responseMimeType:'text/html'}),
    /needs a captured JSON response; https:\/\/library\.example\.test\/book\?id=N1 was recorded as text\/html/);
  assert.throws(()=>derive({responseMimeType:undefined,responseBodyFormat:'text'}),/unnamed media type without a parsed JSON body/);
});

test('changed consumer data cannot be certified as the answer seen during discovery', async t => {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'klura-discovery-mismatch-'));
  const previous=process.env.KLURA_HOME; process.env.KLURA_HOME=home;
  t.after(()=>{process.env.KLURA_HOME=previous;fs.rmSync(home,{recursive:true,force:true});});
  const args={platform:'shop-example',review:review()};
  args.review.capabilities.get_product.fixtures.push({kind:'call',fixture_id:'second_product',input:{id:'chair'}});
  let calls=0;
  const options={retain_draft_attempt:true,discovery_examples:[{input:{id:'desk'},data:{id:'other'}},{input:{id:'chair'},data:{id:'chair'}}],
    on_second_discovery_example:()=>assert.fail('A mismatched first observation cannot extend verification.'),
    smoke_call:async()=>{calls++;return publicProductObservation();}};
  const verify=()=>verifyPublicReadPackageDraft(args,{capability:'get_product',strategy:localStrategy()},options);
  assert.match((await verify()).issues[0].message,/different data/);
  assert.match((await verify()).issues[0].message,/previously failed/);
  assert.equal(calls,1);
  const files=fs.readdirSync(path.join(home,'draft-package-evidence'),{recursive:true});
  assert.ok(files.some(file=>file.endsWith('.attempt')));
  assert.ok(!files.some(file=>file.endsWith('.json')));
});

test('the next distinct draft example signals progress without approving a failed package', async () => {
  const spec=review(), events=[];
  spec.capabilities.get_product.fixtures.push({kind:'call',fixture_id:'second_product',input:{id:'chair'}});
  const checked=await verifyPublicReadPackageDraft({platform:'shop-example',review:spec},
    {capability:'get_product',strategy:localStrategy()},{
      discovery_examples:['desk','chair'].map(id=>({input:{id},data:{id}})),
      smoke_call:async(_cap,input)=>{events.push(input.id);return publicProductObservation();},
      on_second_discovery_example:()=>events.push('verified first'),
    });
  assert.deepEqual(events,['desk','verified first','chair']);
  assert.equal(checked.kind,'export_audit_failed');
});

test('a returned detail ID is tied to its station code when two distinct observations establish the binding', () => {
  const {discoverPublicRead} = require('../dist/factory/public-package/discovered-read');
  const strategy = {strategy:'fetch',baseUrl:'https://station.example.test',endpoint:'/detail?code={{code}}',
    method:'GET',headers:{},notes:{params:{code:{example:'S18'}}},response:{format:'json'}};
  const derive = (second, extra) => discoverPublicRead('stations','get_station',strategy,
    {description:'Return station ID and name',fields:{id:'/station/code',name:'/station/name'},examples:extra},
    {code:'S18'},[['S18','S18'],['T42',second]].map(([query,code])=>({
      url:strategy.baseUrl+'/detail?code='+query,method:'GET',headers:{},status:200,responseMimeType:'application/json',
      responseBody:{station:{code,name:query==='S18'?'Pine Crossing':'Copper Hill'}}
    }))).review.capabilities.get_station.contract.outcomes[0].cases[0].assertions;
  assert.deepEqual(derive('T42',[{code:'T42'}]),[{assertion_id:'check_code',kind:'input_output_equal',input_pointer:'/code',output_pointer:'/id'}]);
  assert.throws(()=>derive('other',[{code:'T42'}]),/conflicting result IDs/);
  assert.deepEqual(derive('T42',[]),[]);
});

test('public search proves populated and empty inputs together and exports only requested row fields', async t => {
  const {discoverPublicRead}=require('../dist/factory/public-package/discovered-read');
  const platform='search-exhibits', capability='search_exhibits', origin='https://index.example.test';
  const strategy={schema_version:1,strategy:'fetch',method:'GET',baseUrl:origin,endpoint:'/exhibits?q={{q}}',headers:{},
    response:{format:'json'},notes:{params:{q:{kind:'text',description:'A title word',example:'absent',source:'caller'}}}};
  // A credential-named field the projection never reads is dropped, not refused.
  const items=[{code:'twelve',session_token:'synthetic-row-token',meta:{name:'Blue Chair',internal:'private column'}},{code:'nine',meta:{name:'Blue Vase',internal:'private column'}}];
  const capture=(q,rows)=>({url:origin+'/exhibits?q='+q,method:'GET',status:200,headers:{},responseMimeType:'application/json',
    responseBody:{listing:rows,internal:'private response field'}});
  const samples=[capture('absent',[]),capture('blue',items)];
  const intent={description:'Return matching exhibit IDs and titles',fields:{results:{items:'/listing',fields:{id:'/code',title:'/meta/name'}}},examples:[{q:'blue'}]};
  const discover=(intent,samples)=>discoverPublicRead(platform,capability,strategy,intent,{q:'absent'},samples);
  assert.throws(()=>discover({...intent,examples:[]},samples),/empty list/);
  assert.throws(()=>discover(intent,[samples[0],capture('blue',[{meta:{name:'missing code'}}])]),/pointer|missing|exist/i);
  const {review,examples}=discover(intent,samples);
  const calls=[];
  let live=items;
  t.mock.method(require('../dist/consumer/execution/node-http'),'executeNodeHttpStrategy',async (_cap,_strategy,opts)=>{
    calls.push(opts.input.q);
    return {status:200,body_kind:'json_object',media_type:'application/json',headers:{},target_requests:1,
      body:{listing:opts.input.q==='blue'?live:[],internal:'private response field'}};
  });
  const verify=()=>verifyPublicReadPackageDraft({platform,review},{capability,strategy},{discovery_examples:examples});
  // A listing that shares no row with discovery read something else.
  for (const wrong of [[{...items[0],code:'wrong'}],[{...items[0],code:'wrong'},{...items[1],code:'other'}]]) {
    live=wrong;
    const failed=await verify();
    assert.equal(failed.kind,'export_audit_failed');
    assert.match(failed.issues[0].message,/different data/);
  }
  // A live listing that moved on still lists a row discovery saw.
  live=[items[1],{code:'ten',meta:{name:'Blue Cup',internal:'private column'}}];
  assert.equal((await verify()).kind,'package_draft_verified');
  live=items;
  const output=fs.mkdtempSync(path.join(os.tmpdir(),'klura-search-'));
  t.after(()=>fs.rmSync(output,{recursive:true,force:true}));
  fs.mkdirSync(path.join(output,'tools'));
  const proven=await verifyPublicReadPackageDraft({platform,review,tools_repository_path:output},{capability,strategy},
    {retain_draft_attempt:true,discovery_examples:examples});
  assert.equal(proven.kind,'package_draft_verified',JSON.stringify(proven));
  const before=calls.length;
  const exported=proven.export();
  assert.equal(exported.kind,'package_exported',JSON.stringify(exported));
  const docs=exported.fixture_paths.map(file=>JSON.parse(fs.readFileSync(file)));
  assert.deepEqual(docs.map(doc=>doc.expected.result.data.results),[[],[{id:'twelve',title:'Blue Chair'},{id:'nine',title:'Blue Vase'}]]);
  assert.doesNotMatch(JSON.stringify(docs),/private column|private response field|synthetic-row-token/);
  const repeated=await verifyPublicReadPackageDraft({platform,review},{capability,strategy},{require_saved_evidence:true});
  assert.equal(repeated.kind,'package_draft_verified',JSON.stringify(repeated));
  assert.equal(calls.length,before);
});

test('a projected fixture is scanned as stored: dropped fields and public headers do not refuse it, selected credentials do', async t => {
  const {discoverPublicRead}=require('../dist/factory/public-package/discovered-read');
  const nodeHttp=require('../dist/consumer/execution/node-http');
  const capability='search_stories', origin='https://news.example.test';
  const strategy={schema_version:1,strategy:'fetch',method:'GET',baseUrl:origin,endpoint:'/search/{{q}}',headers:{},
    response:{format:'json'},notes:{params:{q:{kind:'text',description:'A topic word',example:'tech',source:'caller'}}}};
  // Raw stories carry a credential-named key and a signed URL the reader never selects.
  const story=(id,link)=>({id,headline:'Story '+id,webpageUrl:link,
    media:{player:{access_token:'synthetic-media-token-7731'},stream:origin+'/s.m3u8?api_key=synthetic-raw-key'}});
  const body=(q,link)=>({data:{stories:{content:[story(q+'-1',origin+'/'+q+'/1'),story(q+'-2',link ?? origin+'/'+q+'/2')]}}});
  const capture=q=>({url:origin+'/search/'+q,method:'GET',status:200,headers:{},responseMimeType:'application/json',responseBody:body(q)});
  const intent={description:'Find stories by topic',examples:[{q:'sport'}],
    fields:{items:{items:'/data/stories/content',fields:{id:'/id',headline:'/headline',link:'/webpageUrl'}}}};
  const verify=async (platform,link,output)=>{
    const previous=process.env.KLURA_HOME;
    process.env.KLURA_HOME=fs.mkdtempSync(path.join(os.tmpdir(),'klura-projected-fixture-'));
    t.after(()=>{fs.rmSync(process.env.KLURA_HOME,{recursive:true,force:true});process.env.KLURA_HOME=previous;});
    const {review,examples}=discoverPublicRead(platform,capability,strategy,intent,{q:'tech'},[capture('tech'),capture('sport')]);
    t.mock.method(nodeHttp,'executeNodeHttpStrategy',async (_cap,_s,opts)=>({status:200,body_kind:'json_object',
      media_type:'application/json',target_requests:1,body:body(opts.input.q,opts.input.q==='sport'?link:undefined),
      // The city cookie value reappears in a public geo header the fixture never keeps.
      headers:{'content-type':'application/json','set-cookie':'city=STOCKHOLM; path=/','meta-geo':'SE--AB--STOCKHOLM'}}));
    return verifyPublicReadPackageDraft({platform,review,...(output ? {tools_repository_path:output} : {})},{capability,strategy},
      {discovery_examples:examples,retain_draft_attempt:true});
  };
  const output=fs.mkdtempSync(path.join(os.tmpdir(),'klura-projected-out-'));
  t.after(()=>fs.rmSync(output,{recursive:true,force:true}));
  fs.mkdirSync(path.join(output,'tools'));
  const clean=await verify('projected-news',undefined,output);
  assert.equal(clean.kind,'package_draft_verified',JSON.stringify(clean));
  const exported=clean.export();
  assert.equal(exported.kind,'package_exported',JSON.stringify(exported));
  const docs=exported.fixture_paths.map(file=>JSON.parse(fs.readFileSync(file,'utf8')));
  for (const doc of docs) {
    assert.deepEqual(doc.responses[0].response.headers,{});
    for (const row of doc.responses[0].response.body.data.stories.content)
      assert.deepEqual(Object.keys(row).sort(),['headline','id','webpageUrl']);
  }
  assert.doesNotMatch(JSON.stringify(docs),/STOCKHOLM|set-cookie|synthetic-media-token|synthetic-raw-key|access_token/);
  // A credential inside a selected field is still refused.
  const leaked=await verify('projected-news-leak',origin+'/sport/2?api_key=synthetic-selected-key');
  assert.equal(leaked.kind,'export_audit_failed');
  assert.match(leaked.issues[0].message,/credential/);
  assert.ok(!JSON.stringify(leaked).includes('synthetic-selected-key'));
});


test('a delegated save requires a genuine installed read receipt before activation', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-delegated-read-'));
  const previous = process.env.KLURA_HOME;
  process.env.KLURA_HOME = home;
  t.after(() => { process.env.KLURA_HOME = previous; fs.rmSync(home,{recursive:true,force:true}); });
  const {stageAndVerifyReviewedRead} =
    require('../dist/factory/public-package/save-draft-verification');
  const platform = 'shop-example';
  const capability = 'get_product';
  const runner = t.mock.fn(async request => {
    assert.equal(request.capability, capability);
    assert.equal(request.platform, platform);
    return {surface:'installed_mcp',isolated:true,os:'linux',arch:'x64',node:'22.0.0',transport:'headed'};
  });
  const {Client} = await import('@modelcontextprotocol/sdk/client/index.js');
  const {InMemoryTransport} = await import('@modelcontextprotocol/sdk/inMemory.js');
  const {createKluraMcpServer} = require('../mcp-server.js');
  const save = require('../dist').TOOL_REGISTRY.find(tool => tool.name === 'save_strategy');
  let result;
  t.mock.method(save,'handler',async () => {
    result = await stageAndVerifyReviewedRead({platform,review:review()},capability,localStrategy());
    return result;
  });
  const server = await createKluraMcpServer({allowedToolNames:['save_strategy'],publicReadVerifier:runner});
  const client = new Client({name:'delegated-save-test',version:'1'});
  t.after(async () => { await client.close(); await server.close(); });
  const [clientPipe,serverPipe] = InMemoryTransport.createLinkedPair();
  await server.connect(serverPipe);
  await client.connect(clientPipe);
  await client.callTool({name:'save_strategy',arguments:{platform,capability}});
  assert.equal(runner.mock.callCount(),1);
  assert.equal(result.active,false);
  assert.match(result.message,/Missing current package execution evidence/);
});

test('ordered URL coverage reads captured anonymous requests with no navigation or package approval', async t => {
  const pool = require('../dist/runtime-state').pool;
  const tool = require('../dist/tools/perform-action').TOOL_DEFS.find(t => t.name === 'get_network_log');
  const inputs = ['missing','ready','private','redirect','clipped'];
  const urls = inputs.map(v => 'https://catalog.example.test/books/' + v);
  const base = {method:'GET',status:200,headers:{},responseBody:'a complete captured document',responseBodyFormat:'text'};
  const raw = [{...base,url:urls[1]},{...base,url:urls[2],headers:{Cookie:'private'}},
    {...base,url:urls[3],redirectUrl:urls[1]},{...base,url:urls[4],responseBody_truncated:true}];
  const session = {identity:'default',publicReadExamples:{get_book:inputs}};
  const read = t.mock.fn(async () => raw);
  t.mock.method(pool,'getSession',() => session);
  t.mock.method(pool,'driverFor',() => ({getInterceptedRequests:read}));
  const args = {session_id:'fixture',public_read_urls:urls};
  const result = await tool.handler(args);
  assert.deepEqual(result.ordered_read_captures, inputs.map((input,i) => ({
    input, status:['missing','captured','missing','missing','clipped'][i],
  })));
  await assert.rejects(async () => tool.handler({...args,full:true}),/alone/);
  await assert.rejects(tool.handler({...args,public_read_urls:urls.slice(1)}),/one URL per ordered input/);
  await assert.rejects(tool.handler({...args,public_read_urls:urls.map(()=>'https://user:password@host.test/')}),/anonymous public URL/);
  session.identity = 'member';
  await assert.rejects(tool.handler(args),/anonymous/);
  assert.equal(read.mock.callCount(),1);
});

test('an interrupted order reuses only its anonymous documents for discovery and verifies the installed read at save', async t => {
  const {createPublicReadOrder,withPublicReadOrder} = require('../dist/working-dir/public-read-order');
  const {writeJournalSnapshot} = require('../dist/working-dir/capture-journal');
  const {buildCaptureEvents} = require('../dist/phases/drive/build-capture-events');
  const {flushFromJournal} = require('../dist/working-dir/flush-from-journal');
  const {sessionArchivePath} = require('../dist/working-dir/layout');
  const platform = 'books-resumed';
  const {args,session,captured,calls,save,exporter,capability} = await newBookDiscovery(t,platform);
  const base = 'https://books.example.test';
  const examples = {[capability]:[{id:'north'},{id:'south'}]};
  const purpose = args.public_read.description;
  const getOrder = (description=purpose) => createPublicReadOrder(platform,examples,base,description);
  const original = getOrder();
  assert.equal(original.hasArchive,false);
  const [north] = captured.splice(0,1);
  const rows = [
    {...north,isNavigation:true,postData:null},
    {...north,isNavigation:true,url:base+'/account',headers:{Cookie:'secret'}},
    {...north,isNavigation:true,url:'https://other.example.test/page'},
    {...north,isNavigation:true,url:base+'/redirected',redirectUrl:base+'/signin'},
    {...north,isNavigation:true,url:base+'/frame'},
  ];
  const previous = {...session,id:'sess_fea0dcba1234',publicReadOrderKey:original.key,publicReadOrderOrigin:original.origin,
    domNavigations:rows.slice(0,4).map(r=>({at:1,url:r.url,via:'nav'}))};
  const events = buildCaptureEvents(previous,rows,[],[]);
  writeJournalSnapshot(previous.id,{v:1,platform,sessionId:previous.id,startedAt:1,events});
  assert.equal(flushFromJournal(previous.id,{inferCaps:false}),true);
  const resumed = getOrder();
  assert.deepEqual(resumed.captures().map(r=>r.url),[north.url]);
  assert.equal(getOrder('Read another type of book.').hasArchive,false);
  assert.equal(createPublicReadOrder(platform,{[capability]:[{id:'south'}]},base,purpose).hasArchive,false);
  session.publicReadOrderKey = resumed.key;
  session.publicReadExamples = examples;
  const log = require('../dist/tools/perform-action').TOOL_DEFS.find(tool => tool.name === 'get_network_log');
  const urls = [north.url,captured[0].url];
  session.graph = 'discover';
  const coverage = () => withPublicReadOrder(resumed, () => log.handler({session_id:session.id,public_read_urls:urls}));
  const together = await coverage();
  assert.deepEqual(together.ordered_read_captures.map(row=>row.status),['captured','captured']);
  assert.match(together.next_step,/Klura ends the drive itself/);
  assert.equal(together.evidence.address.template !== undefined || typeof together.evidence.address.problem === 'string',true);
  assert.equal(typeof together.evidence.next_step,'string');
  const [south] = captured.splice(0,1);
  assert.match((await coverage()).next_step,/Open example 2 once with perform_action navigate/);
  assert.deepEqual(session.pendingPublicReadUrls, {orderKey:resumed.key,urls});
  captured.unshift(south);
  const submit = () => withPublicReadOrder(resumed,() => save(args));
  captured.push({...north,status:403});
  const refused = await coverage();
  assert.equal(refused.ordered_read_captures[0].status,'missing');
  assert.doesNotMatch(refused.next_step,/open the link once/);
  assert.equal(session.pendingPublicReadUrls,undefined);
  await assert.rejects(submit(),/complete matching anonymous GET/);
  assert.deepEqual(calls,[]);
  captured.pop();
  const result = await submit();
  assert.equal(result.active,true,JSON.stringify(result));
  assert.deepEqual(calls,['north','south']);
  const out = fs.mkdtempSync(path.join(os.tmpdir(),'klura-resumed-export-'));
  t.after(()=>fs.rmSync(out,{recursive:true,force:true}));
  fs.mkdirSync(path.join(out,'tools'));
  const packaged = await exporter({platform,capability,tools_repository_path:out});
  assert.equal(packaged.verification_source,'saved_package_draft');
  assert.deepEqual(calls,['north','south']);
  fs.appendFileSync(sessionArchivePath(platform,previous.id,'archive'),' ');
  assert.throws(()=>getOrder().captures(),/archive changed/);
});

test('a fresh authoring context can save entirely from earlier ordered observations', async t => {
  const platform = 'books-complete-archive';
  const {args,session,captured,save,capability,calls} = await newBookDiscovery(t,platform);
  const {createPublicReadOrder,withPublicReadOrder} = require('../dist/working-dir/public-read-order');
  const {buildCaptureEvents} = require('../dist/phases/drive/build-capture-events');
  const {ingestCaptureEvents} = require('../dist/working-dir/writer');
  const examples = {[capability]:[{id:'north'},{id:'south'}]};
  const order = () => createPublicReadOrder(platform,examples,'https://books.example.test',args.public_read.description);
  const original = order();
  const docs = captured.splice(0).map(row=>({...row,isNavigation:true}));
  const earlier = {...session,id:'sess_0123456789ab',publicReadOrderKey:original.key,publicReadOrderOrigin:original.origin,
    domNavigations:docs.map(row=>({at:1,url:row.url,via:'nav'}))};
  ingestCaptureEvents(platform,earlier.id,buildCaptureEvents(earlier,docs,[],[]),true);
  session.publicReadOrderKey = original.key;
  session.publicReadExamples = examples;
  session.visitedUrls = ['about:blank'];
  const result = await withPublicReadOrder(order(),()=>save(args));
  assert.equal(result.active,true,JSON.stringify(result));
  assert.deepEqual(calls,['north','south']);
});

test('the latest matching GET determines the evidence available at save', async () => {
  const {matchAnonymousGetCapture} = require('../dist/response/captured-body');
  const url = new URL('https://library.test/catalog');
  const first = {url:url.href,method:'GET',status:200,headers:{Accept:'text/html'},responseBody:'page',responseBodyFormat:'text'};
  const classify = update => matchAnonymousGetCapture([first,{...first,...update}],url,{accept:'text/html'}).reason;
  assert.equal(classify({status:403}), 'missing');
  assert.equal(classify({documentCredentialHeaders:'present'}), 'missing');
  assert.equal(classify({documentCredentialHeaders:'unconfirmed'}), 'missing');
  assert.equal(classify({documentCredentialHeaders:'absent'}), 'captured');
  assert.equal(classify({redirectUrl:'https://library.test/login'}), 'missing');
  assert.equal(classify({responseBody:null}), 'missing');
  assert.equal(classify({responseBody_truncated:true}), 'clipped');
  assert.equal(classify({responseBodyFormat:'base64'}), 'encoded');
  assert.equal(classify({headers:{Accept:'text/html','Proxy-Authorization':'[REDACTED]'}}), 'missing');
  assert.equal(classify({headers:{Accept:'application/json'}, status:403}), 'captured');
});

test('a scoped archive can supply row facts from a clipped directory without certifying it', async t => {
  const platform = 'archived-book-directory';
  const {args, session, capability, calls} = await newBookDiscovery(t, platform);
  const {createPublicReadOrder, withPublicReadOrder} = require('../dist/working-dir/public-read-order');
  const {buildCaptureEvents} = require('../dist/phases/drive/build-capture-events');
  const {ingestCaptureEvents} = require('../dist/working-dir/writer');
  const directory = 'https://books.example.test/directory';
  const examples = {[capability]: [{id:'north'},{id:'south'}]};
  const order = purpose => createPublicReadOrder(platform,examples,directory,purpose);
  const purpose = args.public_read.description;
  const original = order(purpose);
  const priorSession = {...session,id:'sess_ab312c532bab',publicReadOrderKey:original.key,publicReadOrderOrigin:original.origin,
    domNavigations:[{at:1,url:directory,via:'nav'}]};
  const request = {url:directory,method:'GET',headers:{},isNavigation:true,status:200,responseBodyFormat:'text',
    responseMimeType:'text/html',responseBody_truncated:true,
    responseBody:'<li hidden><a href="/north">North branch</a><p>Oak Street</p></li>' +
      '<li><a href="/south">South branch</a><p>Pine Street</p></li><li><a href="/incomplete">North'};
  ingestCaptureEvents(platform,priorSession.id,buildCaptureEvents(priorSession,[request],[],[]),true);

  const resumed = order(purpose);
  const lookup = require('../dist/tools/page-helpers').TOOL_DEFS.find(tool=>tool.name==='find_in_page').handler;
  const log = require('../dist/tools/perform-action').TOOL_DEFS.find(tool=>tool.name==='get_network_log').handler;
  const query = {session_id:'saved_order',needle:'Oak Street'};
  const match = await withPublicReadOrder(resumed,()=>lookup(query));
  assert.equal(match.source,'archived_order_links');
  assert.deepEqual(match.matches.map(link=>[link.url,link.markup]),[['https://books.example.test/north','hidden_in_source']]);
  const other = await withPublicReadOrder(order('A different order'),()=>lookup(query));
  assert.equal(other.total_returned,0);
  const coverage = await withPublicReadOrder(resumed,()=>log({session_id:'saved_order',public_read_urls:[directory,directory]}));
  assert.deepEqual(coverage.ordered_read_captures.map(row=>row.status),['clipped','clipped']);
  assert.deepEqual(calls,[]);
});

test('a broader signed navigation policy cannot export a bounded caller document read', () => {
  const {buildCapabilitySource} = require('../dist/factory/public-package/capability-review');
  const contract = review().capabilities.get_product.contract;
  contract.browser_resources.egress_rules = contract.browser_resources.egress_rules.slice(0, 1);
  contract.browser_resources.max_requests_per_browser_task = 1;
  contract.browser_resources.egress_rules[0].route.path = {kind:'prefix', value:'/'};
  const local = localStrategy();
  Object.assign(local.prerequisites[0], {document_url_input:'page_url',url:'https://shop.example.test/product?id'});
  assert.throws(() => buildCapabilitySource(local, {contract, page_script:{}, http:null}), /must match the single document URL input route/);
});

test('two clipped public list examples survive interruption and reconstruct the reviewed reader offline', async t => {
  const platform = 'book-row-checkpoint';
  const {session, capability, calls} = await newBookDiscovery(t, platform);
  const {pool} = require('../dist/runtime-state');
  const {createPublicReadOrder, withPublicReadOrder} = require('../dist/working-dir/public-read-order');
  const {buildCaptureEvents} = require('../dist/phases/drive/build-capture-events');
  const {ingestCaptureEvents} = require('../dist/working-dir/writer');
  const {discoverObservedPage} = require('../dist/factory/public-package/discovered-page');
  const tool = require('../dist/tools/perform-action').TOOL_DEFS.find(r => r.name === 'get_network_log').handler;
  const origin = 'https://books.example.test';
  const ids = ['north','south'];
  const inputs = ids.map(shelf => ({shelf}));
  const addresses = ids.map(id => origin + '/books/' + id);
  const order = () => createPublicReadOrder(platform,{[capability]:inputs},origin,'Find all public book titles and prices by shelf.');
  const active = order();
  Object.assign(session,{id:'sess_8beefe005aa1',graph:'discover',status:'active',publicReadOrderKey:active.key,publicReadOrderOrigin:origin,domNavigations:[]});
  const docs = [];
  const selection = {source:{kind:'json_script',name:'catalog'},items:'/books',collection:'items',fields:{title:'/name',price:'/price'}};
  const responses = ids.map(id => Array.from({length:25},(_,i)=>({name:id+' book '+i,price:i+.5,irrelevant:'hidden large value'})));
  let reads = 0;
  const latestUrl = () => session.domNavigations.at(-1).url;
  const driver = {
    getUrl:async()=>latestUrl(),
    getInterceptedRequests:async()=>docs,
    getInterceptedWebSocketFrames:async()=>[],
    evaluateExpression:async (_s,expression)=>{
      reads++;
      const i=addresses.indexOf(latestUrl());
      const node = {id:'catalog',type:'application/json',textContent:JSON.stringify({books:responses[i]})};
      return Function('document','location','return '+expression)({querySelectorAll:()=>[node]},{href:latestUrl()});
    }
  };
  t.mock.method(pool,'driverFor',()=>driver);
  for (const [i,url] of addresses.entries()) {
    session.domNavigations.push({at:i+10,url,via:'nav'});
    const doc={method:'GET',url,timestamp:i+10,status:200,headers:{},isNavigation:true,responseMimeType:'text/html',
      responseBodyFormat:'text',responseBody_truncated:true,responseBody:'<html>prefix',documentCredentialHeaders:'absent'};
    docs.push(doc);
    const args={session_id:session.id,public_read_json_rows:{url,example_index:i,selection}};
    await withPublicReadOrder(active,async()=>{
      // A cookie the response sets is refused only on an older capture without the request confirmation.
      for (const override of [{responseSetCookie:true,documentCredentialHeaders:undefined},{documentCredentialHeaders:'present'},{documentCredentialHeaders:'unconfirmed'}]) {
        docs.push({...doc,...override});
        await assert.rejects(()=>tool(args),/confirmed anonymous/);
        docs.pop();
      }
      assert.equal((await tool(args)).row_count,25);
      assert.equal((await tool(args)).row_count,25);
    });
  }
  assert.equal(reads,2);
  const events=buildCaptureEvents(session,docs,[],[]);
  assert.ok(!JSON.stringify(events).includes('hidden large value'));
  ingestCaptureEvents(platform,session.id,events,true);
  const resumed=order();
  const overview=await withPublicReadOrder(resumed,()=>tool({session_id:'saved_order'}));
  assert.deepEqual(overview.published_row_checkpoints,addresses.map((url,i)=>({url,example_index:i,row_count:25,selection})));
  const report=await withPublicReadOrder(resumed,()=>tool({session_id:'saved_order',public_read_urls:addresses}));
  assert.deepEqual(report.ordered_read_captures.map(r=>r.status),['clipped','clipped']);
  assert.deepEqual(report.observed_json_rows,selection);
  assert.equal(report.observed_page_url,origin+'/books/{{shelf}}');
  const {draft}=discoverObservedPage(resumed,report.observed_page_url,resumed.captures(),{json:report.observed_json_rows});
  assert.deepEqual(draft.examples,inputs.map((input,i)=>({input,data:{items:responses[i].map(r=>({title:r.name,price:r.price}))}})));
  const changedSelection={...selection,fields:{title:'/name'}};
  assert.throws(()=>discoverObservedPage(resumed,report.observed_page_url,resumed.captures(),{json:changedSelection}),/complete anonymous HTML/);
  const newer=[...resumed.captures(),{...resumed.captures()[0],status:403}];
  assert.throws(()=>discoverObservedPage(resumed,report.observed_page_url,newer,{json:selection}),/complete anonymous HTML/);
  const other=createPublicReadOrder(platform,{[capability]:inputs},origin,'Different task on the same shelf');
  assert.deepEqual(other.captures(),[]);
  assert.deepEqual(calls,[]);
  assert.equal(reads,2);
});

test('a main-document refusal stops an installed draft before the next input', async t => {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'klura-refused-read-'));
  const previous=process.env.KLURA_HOME;
  process.env.KLURA_HOME=home;
  t.after(()=>{if(previous===undefined)delete process.env.KLURA_HOME;else process.env.KLURA_HOME=previous;fs.rmSync(home,{recursive:true,force:true});});
  const spec=review();
  spec.capabilities.get_product.fixtures.push({kind:'call',fixture_id:'second_product',input:{id:'chair'}});
  const seen=[];
  const diagnostic={kind:'navigation_refused',status:403,target_requests:1};
  const result=await verifyPublicReadPackageDraft({platform:'shop-example',review:spec},
    {capability:'get_product',strategy:localStrategy()},{retain_draft_attempt:true,smoke_call:async(_cap,input)=>{
      seen.push(input);
      return {result:{kind:'failure',code:'request_blocked',reason:'HTTP 403',attempts:1,diagnostic},responses:[],diagnostics:[diagnostic]};
    }});
  assert.deepEqual(seen,[{id:'desk'}]);
  assert.equal(result.kind,'export_audit_failed');
  assert.deepEqual(result.issues.map(i=>i.diagnostic),[diagnostic]);
  assert.match(result.issues[0].remedy,/site refused/i);
});

test('a read that blocks a background POST ends the draft at its first example', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-static-read-'));
  const prior = process.env.KLURA_HOME;
  process.env.KLURA_HOME = home;
  t.after(() => {
    if (prior === undefined) delete process.env.KLURA_HOME; else process.env.KLURA_HOME = prior;
    fs.rmSync(home, {recursive:true,force:true});
  });
  const spec = review();
  spec.capabilities.get_product.fixtures.push({kind:'call',fixture_id:'second_product',input:{id:'chair'}});
  const diagnostic = {kind:'egress_rejected',phase:'page_script',origin:'https://shop.example.test',
    path:'/background',query_keys:[],method:'POST',resource_type:'xhr',requested_method:null};
  const calls = [];
  const result = await verifyPublicReadPackageDraft({platform:'shop-example',review:spec},
    {capability:'get_product',strategy:localStrategy()}, {retain_draft_attempt:true,smoke_call:async (_cap,input) => {
      calls.push(input);
      return {result:{kind:'failure',code:'request_blocked',attempts:0,reason:'outside policy',diagnostic},responses:[],diagnostics:[diagnostic]};
    }});
  assert.deepEqual(calls,[{id:'desk'}]);
  assert.equal(result.kind,'export_audit_failed');
  assert.deepEqual(result.issues.map(issue => issue.diagnostic),[diagnostic]);
  assert.match(result.issues[0].remedy,/Keep the read-only rules/);
});

test('export sets the browser query runtime floor and preserves a stricter reviewed floor', async t => {
  const {compileRegistryReleaseEntry}=require('../factory-compiler.js');
  const {projectRegistryReleaseCatalog}=require('../consumer.js');
  const strategy=localStrategy();
  delete strategy.runtime_meta;
  strategy.prerequisites[0].url += '&index={{index}}';
  strategy.notes.params.index={kind:'integer',source:'caller',description:'Optional page offset.',optional:true,example:24};
  const smoke_call=async (capability,input)=>{
    const responses=[];
    const caller=new PublicCallerV1(undefined,undefined,undefined,undefined,async (_,s)=>{
      const response={status:200,headers:{},media_type:'application/json',body_kind:'json_object',body:{ok:true,item:{id:'desk'}},target_requests:2};
      responses.push({strategy_id:s.strategy_id,response});
      return response;
    });
    return {result:await caller.call(capability,input),responses,diagnostics:[]};
  };
  for (const floor of ['0.7.7',RUNTIME_VERSION]) {
    const repository=fs.mkdtempSync(path.join(os.tmpdir(),'klura-page-query-range-'));
    t.after(()=>fs.rmSync(repository,{recursive:true,force:true}));
    fs.mkdirSync(path.join(repository,'tools'));
    const raw=review();
    raw.catalog.runtime_range={...RUNTIME_RANGE,minimum_inclusive:floor};
    raw.capabilities.get_product.contract.input_schema.properties.index={type:'integer',minimum:0,maximum:100};
    const checked=await verifyPublicReadPackageDraft({platform:'shop-example',tools_repository_path:repository,review:raw},
      {capability:'get_product',strategy},{smoke_call});
    assert.equal(checked.kind,'package_draft_verified',JSON.stringify(checked));
    const exported=checked.export();
    assert.equal(exported.kind,'package_exported',JSON.stringify(exported));
    const manifest=JSON.parse(fs.readFileSync(path.join(exported.target_directory,'registry.json')));
    const source=JSON.parse(fs.readFileSync(exported.package_source_path));
    const release=manifest.releases[0];
    assert.equal(release.runtime_range.minimum_inclusive,floor==='0.7.7'?'0.7.8-rc.9':floor);
    assert.equal(raw.catalog.runtime_range.minimum_inclusive,floor);
    const catalog=projectRegistryReleaseCatalog(manifest,release);
    const compile=(range)=>compileRegistryReleaseEntry({catalog:{...catalog,runtime_range:range},package_source:source,registry_origin:'https://registry.invalid'});
    assert.doesNotThrow(()=>compile(release.runtime_range));
    assert.throws(()=>compile({...release.runtime_range,minimum_inclusive:'0.7.8-rc.8'}),/query segments require/);
    assert.throws(()=>compile({minimum_inclusive:'0.7.7',maximum_exclusive:'0.7.8-rc.9'}),/excludes all runtimes/);
  }
});

test('a derived runtime floor outside the verifying runtime stops before a fixture executes', async t => {
  t.mock.method(require('../dist/consumer/runtime-version'), 'readConsumerRuntimeVersion', () => '0.7.7');
  const strategy = localStrategy();
  delete strategy.runtime_meta;
  strategy.prerequisites[0].args_template = {limit:'{{limit}}'};
  strategy.notes.params.limit = {source:'caller',kind:'integer',optional:true,example:10};
  const raw = review();
  raw.catalog.runtime_range = {minimum_inclusive:'0.7.7',maximum_exclusive:'0.8.0'};
  raw.capabilities.get_product.contract.input_schema.properties.limit = {type:'integer'};
  let called = false;
  const checked = await verifyPublicReadPackageDraft({platform:'shop-example',review:raw},
    {capability:'get_product',strategy},{smoke_call: async () => {called = true; throw Error('Unexpected fixture call');}});
  assert.equal(called,false);
  assert.equal(checked.kind,'export_audit_failed');
  assert.match(checked.issues[0].message,/must include the exporting runtime 0\.7\.7.*0\.7\.8/);
});

test('save_strategy compiles retained document previews and requires installed verification', async t => {
  const {createPublicReadOrder,withPublicReadOrder} = require('../dist/working-dir/public-read-order');
  const {keepReadDraft} = require('../dist/working-dir/read-draft');
  const {observeRetainedDocument, rememberRetainedDocument} = require('../dist/response/retained-document');
  const {withPublicReadVerificationRunner} = require('../dist/factory/public-package/save-draft-verification');
  const platform = 'books-document-preview';
  const {session,captured,save,capability} = await newBookDiscovery(t, platform);
  const origin = 'https://books.example.test';
  const urls = [origin+'/book-01/',origin+'/book-02/'];
  const expression = '({title:document.querySelector("h1").textContent})';
  const {id} = keepReadDraft(platform,capability,origin,expression);
  const examples = urls.map(url => ({url}));
  const order = createPublicReadOrder(platform,{[capability]:examples},urls[0],'Read the published book title.');
  Object.assign(session,{graph:'discover',status:'active',publicReadOrderKey:order.key,publicReadOrderOrigin:origin,
    publicReadExamples:order.examples,visitedUrls:urls,declaredCapabilities:[{capability,args:examples[0]}]});
  const titles = ['Book One','Book Two'];
  captured.splice(0,captured.length,...urls.map((url,i) => ({url,timestamp:i+1,method:'GET',status:200,headers:{},
    isNavigation:true,documentCredentialHeaders:'absent',responseBodyFormat:'text',responseMimeType:'text/html',
    responseBody:'<h1>'+titles[i]+'</h1>'})));
  const args = {session_id:session.id,platform,capability,read_draft_id:id,observed_page_url:'{{url}}'};
  const submit = () => withPublicReadOrder(order,()=>save(args));
  for (const [i,doc] of captured.entries()) {
    const data = {title:titles[i]};
    assert.equal(observeRetainedDocument(doc,id,{title:'Invented title'}),undefined);
    // A cookie the anonymous response sets cannot shape its original HTML; a cookie sent with the request can.
    assert.ok(observeRetainedDocument({...doc,responseSetCookie:true},id,data));
    assert.equal(observeRetainedDocument({...doc,documentCredentialHeaders:'present'},id,data),undefined);
    rememberRetainedDocument(session, doc, observeRetainedDocument(doc,id,data));
    if (!i) await assert.rejects(submit(), /successful preview/);
  }
  const checked = [];
  const run = request => {
    checked.push(request);
    throw new Error('Test verifier has no installed receipt');
  };
  const result = await withPublicReadVerificationRunner(run, submit);
  assert.equal(result.active,false);
  assert.equal(checked.length,1);
  assert.deepEqual(checked[0].examples,examples.map((input,i)=>({input,data:{title:titles[i]}})));
  assert.ok(checked[0].strategy.prerequisites[0].expression.includes(expression));
  captured[0].responseBody += 'new bytes';
  await assert.rejects(submit(), /successful preview/);
  captured[0].responseBody = '<h1>Book One</h1>';
  captured.push({...captured[0],status:403,timestamp:100});
  await assert.rejects(submit(), /HTTP 200/);
});

test('save_strategy pairs a retained reader with a templated page address', async t => {
  const {createPublicReadOrder,withPublicReadOrder} = require('../dist/working-dir/public-read-order');
  const {keepReadDraft} = require('../dist/working-dir/read-draft');
  const {observeRetainedDocument, rememberRetainedDocument} = require('../dist/response/retained-document');
  const {withPublicReadVerificationRunner} = require('../dist/factory/public-package/save-draft-verification');
  const platform = 'books-templated-preview';
  const {session,captured,save,capability} = await newBookDiscovery(t, platform);
  const origin = 'https://books.example.test';
  const urls = [origin+'/calendar/?month=2027-01',origin+'/calendar/?month=2027-02'];
  const expression = '({title:document.querySelector("h1").textContent})';
  const {id} = keepReadDraft(platform,capability,origin,expression);
  const examples = [{month:'2027-01'},{month:'2027-02'}];
  const order = createPublicReadOrder(platform,{[capability]:examples},urls[0],'Read the month heading.');
  Object.assign(session,{graph:'discover',status:'active',publicReadOrderKey:order.key,publicReadOrderOrigin:origin,
    publicReadExamples:order.examples,visitedUrls:urls,declaredCapabilities:[{capability,args:examples[0]}]});
  const titles = ['January','February'];
  captured.splice(0,captured.length,...urls.map((url,i) => ({url,timestamp:i+1,method:'GET',status:200,headers:{},
    isNavigation:true,documentCredentialHeaders:'absent',responseBodyFormat:'text',responseMimeType:'text/html',
    responseBody:'<h1>'+titles[i]+'</h1>'})));
  for (const [i,doc] of captured.entries())
    rememberRetainedDocument(session, doc, observeRetainedDocument(doc,id,{title:titles[i]}));
  const submit = args => withPublicReadOrder(order,()=>save({session_id:session.id,platform,capability,...args}));
  await assert.rejects(submit({read_draft_id:'0'.repeat(64),observed_page_url:origin+'/calendar/?month={{month}}'}),
    /is not one kept for books-templated-preview.*keep_read_draft:true/);
  const checked = [];
  const result = await withPublicReadVerificationRunner(request => {
    checked.push(request);
    throw new Error('Test verifier has no installed receipt');
  }, () => submit({read_draft_id:id,observed_page_url:origin+'/calendar/?month={{month}}'}));
  assert.equal(result.active,false);
  // Nothing ran, so the result must not invite a review of this candidate.
  assert.equal(result.post_save_validation.evidence_reviewable,false);
  assert.match(result.post_save_validation.message,/^public_read_not_verified: Test verifier has no installed receipt\n.*cannot be reviewed or promoted.*save_strategy again/s);
  assert.equal(checked.length,1);
  assert.deepEqual(checked[0].examples,examples.map((input,i)=>({input,data:{title:titles[i]}})));
  const prereq = checked[0].strategy.prerequisites[0];
  assert.equal(prereq.document_url_input,undefined);
  assert.equal(prereq.expression,expression);
});

test('an ordered save without a body derives address and reader from retained evidence', async t => {
  const {createPublicReadOrder,withPublicReadOrder} = require('../dist/working-dir/public-read-order');
  const {keepReadDraft} = require('../dist/working-dir/read-draft');
  const {observeRetainedDocument, rememberRetainedDocument} = require('../dist/response/retained-document');
  const {withPublicReadVerificationRunner} = require('../dist/factory/public-package/save-draft-verification');
  const platform = 'books-evidence-save';
  const {session,captured,save,capability} = await newBookDiscovery(t, platform);
  const origin = 'https://books.example.test';
  const urls = [origin+'/calendar/?month=2027-01',origin+'/calendar/?month=2027-02'];
  const expression = '({title:document.querySelector("h1").textContent})';
  const {id} = keepReadDraft(platform,capability,origin,expression);
  const examples = [{month:'2027-01'},{month:'2027-02'}];
  const order = createPublicReadOrder(platform,{[capability]:examples},urls[0],'Read the month heading.');
  Object.assign(session,{graph:'discover',status:'active',publicReadOrderKey:order.key,publicReadOrderOrigin:origin,
    publicReadExamples:order.examples,visitedUrls:urls,declaredCapabilities:[{capability,args:examples[0]}]});
  const titles = ['January','February'];
  const doc = (url,i) => ({url,timestamp:i+1,method:'GET',status:200,headers:{},
    isNavigation:true,documentCredentialHeaders:'absent',responseBodyFormat:'text',responseMimeType:'text/html',
    responseBody:'<h1>'+titles[i]+'</h1>'});
  const bare = () => withPublicReadOrder(order,()=>save({session_id:session.id,platform,capability}));
  const report = async () => {
    const error = await bare().then(() => undefined, e => e);
    assert.match(error.message,/^invalid_strategy: evidence_incomplete — /);
    return JSON.parse(error.message.split('\n')[1]);
  };

  captured.splice(0,captured.length,doc(urls[0],0));
  let evidence = await report();
  assert.deepEqual(evidence.examples.map(row => row.capture),['captured','missing']);
  assert.match(evidence.next_step,/No captured page carries example 2/);
  // public_read without a body is neither a fetch save nor a derived one.
  await assert.rejects(withPublicReadOrder(order,()=>save({session_id:session.id,platform,capability,
    public_read:{description:'Read the month heading.',fields:{title:'/title'}}})),
    /public_read verifies a `fetch` strategy .* omit public_read as well.* Evidence so far: No captured page carries example 2/);
  // public_read on a browser-tier body can never verify either.
  await assert.rejects(withPublicReadOrder(order,()=>save({session_id:session.id,platform,capability,
    public_read:{description:'Read the month heading.',fields:{title:'/title'}},
    strategy:{strategy:'page-script',baseUrl:origin,endpoint:'/calendar/',prerequisites:[{kind:'js-eval',url:origin+'/calendar/',expression}]}})),
    /needs a public GET fetch .* call save_strategy with only platform, capability and session_id/);
  // A hand-written body can never be verified against the order: it is set
  // aside and the read is derived from the evidence, as for a bare save.
  await assert.rejects(withPublicReadOrder(order,()=>save({session_id:session.id,platform,capability,
    strategy:{strategy:'page-script',baseUrl:origin,endpoint:'/calendar/',notes:{params:{month:{kind:'text',example:'2027-01'}}},
      prerequisites:[{kind:'js-eval',url:origin+'/calendar/?month={{month}}',expression}]}})),
    /invalid_strategy: The hand-written strategy body was set aside: .*only platform, capability and session_id\. .*evidence_incomplete — No captured page carries example 2/s);
  // A fetch body without public_read still needs public_read.
  await assert.rejects(withPublicReadOrder(order,()=>save({session_id:session.id,platform,capability,
    strategy:{strategy:'fetch',baseUrl:origin,endpoint:'/calendar/?month={{month}}',method:'GET'}})),
    /public_read fields are required/);
  // A placeholder the examples do not fill is named, with what to do about it.
  await assert.rejects(withPublicReadOrder(order,()=>save({session_id:session.id,platform,capability,
    public_read:{description:'Read the month heading.',fields:{title:'/title'}},
    strategy:{strategy:'fetch',baseUrl:origin,endpoint:'/calendar/?month={{month}}&variables={{variables}}',method:'GET',
      notes:{params:{month:{kind:'text',example:'2027-01'},variables:{kind:'text',example:'{}'}}}}})),
    /public_read needs an anonymous session, a safe read and complete example inputs; the example inputs do not fill \{\{variables\}\}\. .*write values that never change as literals/);

  captured.push({...doc(urls[1],1),documentCredentialHeaders:'present'});
  evidence = await report();
  assert.equal(evidence.examples[1].capture,'credentialed');
  assert.match(evidence.next_step,/Example 2 .* was sent with site cookies or answered from the browser cache; open it again/);

  captured[1] = doc(urls[1],1);
  evidence = await report();
  assert.equal(evidence.address.template,origin+'/calendar/?month={{month}}');
  assert.equal(evidence.readers.expression,'no reader expression is retained');
  assert.match(evidence.next_step,/Every example is captured and no reader is retained\. Retain one: /);

  rememberRetainedDocument(session, captured[0], observeRetainedDocument(captured[0],id,{title:titles[0]}));
  evidence = await report();
  assert.match(evidence.next_step,/The expression reader is retained but not complete: needs a successful preview .*month=2027-02/);

  rememberRetainedDocument(session, captured[1], observeRetainedDocument(captured[1],id,{title:titles[1]}));
  const checked = [];
  const result = await withPublicReadVerificationRunner(request => {
    checked.push(request);
    throw new Error('Test verifier has no installed receipt');
  }, bare);
  assert.equal(result.active,false);
  assert.equal(checked.length,1);
  assert.deepEqual(checked[0].examples,examples.map((input,i)=>({input,data:{title:titles[i]}})));
  assert.equal(checked[0].strategy.prerequisites[0].url,origin+'/calendar/?month={{month}}');
  await assert.rejects(withPublicReadOrder(order,()=>save({session_id:session.id,platform,capability,reader:'response'})),
    /reader must be one of json_rows, fields, rows, expression/);
});

test('an ordered save matches example pages whose address spells a query space as +', async t => {
  const {createPublicReadOrder,withPublicReadOrder} = require('../dist/working-dir/public-read-order');
  const {keepReadDraft} = require('../dist/working-dir/read-draft');
  const {observeRetainedDocument, rememberRetainedDocument} = require('../dist/response/retained-document');
  const {withPublicReadVerificationRunner} = require('../dist/factory/public-package/save-draft-verification');
  const platform = 'books-plus-space';
  const {session,captured,save,capability} = await newBookDiscovery(t, platform);
  const origin = 'https://books.example.test';
  const urls = [origin+'/find/?city=San+Jose',origin+'/find/?city=New+York'];
  const expression = '({title:document.querySelector("h1").textContent})';
  const {id} = keepReadDraft(platform,capability,origin,expression);
  const examples = [{city:'San Jose'},{city:'New York'}];
  const order = createPublicReadOrder(platform,{[capability]:examples},urls[0],'Read the city heading.');
  Object.assign(session,{graph:'discover',status:'active',publicReadOrderKey:order.key,publicReadOrderOrigin:origin,
    publicReadExamples:order.examples,visitedUrls:urls,declaredCapabilities:[{capability,args:examples[0]}]});
  const titles = ['Jose events','York events'];
  captured.splice(0,captured.length,...urls.map((url,i) => ({url,timestamp:i+1,method:'GET',status:200,headers:{},
    isNavigation:true,documentCredentialHeaders:'absent',responseBodyFormat:'text',responseMimeType:'text/html',
    responseBody:'<h1>'+titles[i]+'</h1>'})));
  captured.forEach((doc,i) => rememberRetainedDocument(session, doc, observeRetainedDocument(doc,id,{title:titles[i]})));
  const checked = [];
  await withPublicReadVerificationRunner(request => {
    checked.push(request);
    throw new Error('Test verifier has no installed receipt');
  }, () => withPublicReadOrder(order,()=>save({session_id:session.id,platform,capability})));
  assert.equal(checked.length,1);
  assert.equal(checked[0].strategy.prerequisites[0].url,origin+'/find/?city={{city}}');
  assert.deepEqual(checked[0].examples,examples.map((input,i)=>({input,data:{title:titles[i]}})));
});

test('a fixed page saves a row reader previewed once per input', async t => {
  const {createPublicReadOrder,withPublicReadOrder} = require('../dist/working-dir/public-read-order');
  const {keepReadDraft} = require('../dist/working-dir/read-draft');
  const {observeRetainedDocument, rememberRetainedDocument} = require('../dist/response/retained-document');
  const {withPublicReadVerificationRunner} = require('../dist/factory/public-package/save-draft-verification');
  const platform = 'books-fixed-page';
  const {session,captured,save,capability} = await newBookDiscovery(t, platform);
  const origin = 'https://books.example.test';
  const page = origin+'/calendar/';
  const expression = '({events:[...document.querySelectorAll("li")].filter(li=>li.dataset.month===args.month).map(li=>({title:li.querySelector("b").textContent,dates:li.querySelector("i").textContent}))})';
  const {id} = keepReadDraft(platform,capability,origin,expression);
  const examples = [{month:'2027-01'},{month:'2027-02'}];
  const order = createPublicReadOrder(platform,{[capability]:examples},page,'List congresses in a month.');
  Object.assign(session,{graph:'discover',status:'active',publicReadOrderKey:order.key,publicReadOrderOrigin:origin,
    publicReadExamples:order.examples,visitedUrls:[page],declaredCapabilities:[{capability,args:examples[0]}]});
  const doc = {url:page,timestamp:1,method:'GET',status:200,headers:{},isNavigation:true,documentCredentialHeaders:'absent',
    responseBodyFormat:'text',responseMimeType:'text/html',
    responseBody:'<ul><li data-month="2027-01"><b>Alpha Congress</b> <i>12 januari 2027</i></li>'+
      '<li data-month="2027-02"><b>Beta Meeting</b> <i>3 februari 2027</i></li></ul>'};
  captured.splice(0,captured.length,doc);
  const rows = [{events:[{title:'Alpha Congress',dates:'12 januari 2027'}]},{events:[{title:'Beta Meeting',dates:'3 februari 2027'}]}];
  const bare = () => withPublicReadOrder(order,()=>save({session_id:session.id,platform,capability}));
  const rejected = async () => (await bare().then(() => undefined, e => e)).message;

  assert.match(await rejected(),/evidence_incomplete — No captured page carries example 1 .*one fixed page lists every record.*args/);
  // A value the page never shows, an empty list and a nested value are not evidence.
  assert.equal(observeRetainedDocument(doc,id,{events:[{title:'Invented Congress',dates:'12 januari 2027'}]}),undefined);
  assert.equal(observeRetainedDocument(doc,id,{events:[]}),undefined);
  assert.equal(observeRetainedDocument(doc,id,{events:[{title:{text:'Alpha Congress'}}]}),undefined);

  rememberRetainedDocument(session,doc,observeRetainedDocument(doc,id,rows[0]),examples[0]);
  assert.match(await rejected(),/is previewed for 1 of 2 examples; example 2/);
  rememberRetainedDocument(session,doc,observeRetainedDocument(doc,id,rows[0]),examples[1]);
  assert.match(await rejected(),/expression reader is retained but not complete: needs different results for different example inputs/);
  rememberRetainedDocument(session,doc,observeRetainedDocument(doc,id,rows[1]),examples[1]);

  const checked = [];
  const result = await withPublicReadVerificationRunner(request => {
    checked.push(request);
    throw new Error('Test verifier has no installed receipt');
  }, bare);
  assert.equal(result.active,false);
  assert.deepEqual(checked[0].examples,examples.map((input,i)=>({input,data:rows[i]})));
  const prereq = checked[0].strategy.prerequisites[0];
  assert.equal(prereq.url,page);
  assert.deepEqual(prereq.args_template,{month:'{{month}}'});
  assert.equal(prereq.expression,expression);
});
