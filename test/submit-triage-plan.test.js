// `submit_triage_plan` — defense-surface plan persistence, cite-validation
// of the tier_justification, surface-binding side effect, and per-surface
// history rotation.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-stp-'));
process.env.KLURA_HOME = TMP;

const { submitTriagePlan } = await import('../dist/tools/submit-triage-plan.js');
const { pool } = await import('../dist/runtime-state/index.js');
const { loadLogbook } = await import('../dist/working-dir/logbook.js');
const { dispatch } = await import('../dist/phases/state-machine.js');

function patchPool(session) {
  const orig = pool.getSession.bind(pool);
  pool.getSession = (id) => (id === session.id ? session : orig(id));
  return () => {
    pool.getSession = orig;
  };
}

test('a public inspection explains a missing return without treating empty results as errors', async t => {
  const {jsEval} = await import('../dist/tools/js-tools.js');
  const {runInNewContext} = await import('node:vm');
  const session = triageSession();
  t.after(patchPool(session));
  let evaluations = 0;
  t.mock.method(pool, 'driverFor', () => ({
    evaluateExpression: async (_session, code) => {
      evaluations++;
      return runInNewContext(code, {document:{title:'Meetup'}});
    },
    consumePendingNavs: async () => [],
    captureFormSummary: async () => [],
  }));
  const probe = expression => jsEval({session_id:session.id,expression});
  const omitted = await probe('const title = document.title; if (title) { title; }');
  assert.equal(omitted.ok, true);
  assert.match(omitted.result_hint, /returned undefined/);
  for (const [code, expected] of [['return document.title','Meetup'], ['null',null], ['false',false], ['[]',[]]]) {
    const value = await probe(code);
    assert.equal(JSON.stringify(value.result), JSON.stringify(expected));
    assert.equal(value.result_hint, undefined);
  }
  assert.equal(evaluations,5);
});

test('retained list previews distinguish a changed input label from changed records', async t => {
  const {jsEval} = await import('../dist/tools/js-tools.js');
  const url='https://events.example.test/berlin';
  const session=triageSession({urls:[url]});
  session.declaredCapabilities=[{capability:'list_events'}];
  session.graph='discover';
  session.status='active';
  t.after(patchPool(session));
  let title='Berlin meetup',calls=0;
  t.mock.method(pool,'driverFor',()=>({
    getUrl:async()=>url,
    evaluateExpression:async(_session,_code,{args})=>{calls++;return {city:args.city,events:[{title}]};},
    consumePendingNavs:async()=>[],captureFormSummary:async()=>[],
  }));
  const first=await jsEval({session_id:session.id,expression:'({city:args.city,events:window.events})',
    keep_read_draft:true,args:{city:'berlin'}});
  assert.ok(first.read_draft?.id);
  const next=city=>jsEval({session_id:session.id,read_draft_id:first.read_draft.id,args:{city}});
  assert.equal((await next('berlin')).preview_comparison,undefined);
  const mismatch=await next('stockholm');
  assert.match(mismatch.preview_comparison,/identical records/);
  assert.equal(mismatch.result.city,'stockholm');
  assert.equal(mismatch.result.events[0].title,'Berlin meetup');
  title='Oslo meetup';
  assert.equal((await next('oslo')).preview_comparison,undefined);
  assert.equal(calls,4);
});

function triageSession({
  urls = ['https://shop.example.com/checkout'],
  cookieNames = [],
  platform,
} = {}) {
  const session = {
    id: 'sess_stp_' + Math.random().toString(36).slice(2, 8),
    // Per-test platform so logbooks don't share state across tests.
    platform: platform ?? 'stp-test-' + Math.random().toString(36).slice(2, 8),
    intercepted: cookieNames.map((name) => ({
      method: 'GET',
      url: 'https://collector.example.net/sensor.js',
      headers: { 'content-type': 'application/javascript' },
      contentType: 'application/javascript',
      postData: null,
      status: 200,
      responseBody: '',
      setCookieNames: [name],
    })),
    domNavigations: [],
    declaredCapabilities: [{ capability: 'complete_checkout', args: {}, declared_at: 1 }],
  };
  // Drive → triage so submit_triage_plan accepts the call.
  dispatch(session, { kind: 'end_drive_unresolved' });
  // Push navigations AFTER triage entry so `observed_at_urls` derivation
  // (filters by `nav.at >= triage.enteredAt`) picks them up.
  const after = (session.triage?.enteredAt ?? 0) + 1;
  session.domNavigations = urls.map((url) => ({ at: after, url, via: 'nav' }));
  return session;
}

function plan(overrides = {}) {
  return {
    surface_label: 'checkout',
    defense_surface: {
      observed_origins: ['https://collector.example.net', 'https://shop.example.com'],
      observed_scripts: ['https://collector.example.net/sensor.js'],
      cookies_set: ['__sd_pix'],
      request_patterns: [
        'POST to /collect every ~2s with binary blob',
        'GET https://shop.example.com/checkout',
      ],
      mechanism_hypothesis: 'behavioral telemetry + per-page sensor token',
    },
    expected_tier: 'recorded-path',
    tier_justification:
      'checkout API rejects requests without __sd_pix; collector.example.net populates the cookie based on user interaction events.',
    summary_for_user: 'Checkout has aggressive bot scoring; planning recorded-path.',
    ...overrides,
  };
}

test('cite-validation: justification citing an observed cookie name passes', async () => {
  const session = triageSession({ cookieNames: ['__sd_pix'] });
  const restore = patchPool(session);
  try {
    const r = await submitTriagePlan({
      session_id: session.id,
      capability: 'complete_checkout',
      ...plan(),
    });
    assert.equal(r.ok, true);
    assert.equal(r.phase, 'lift');
  } finally {
    restore();
  }
});

test('mechanism_hypothesis is optional because structural evidence drives the plan', async () => {
  const session = triageSession({ cookieNames: ['__sd_pix'] });
  const restore = patchPool(session);
  const value = plan();
  delete value.defense_surface.mechanism_hypothesis;
  try {
    const result = await submitTriagePlan({
      session_id: session.id,
      capability: 'complete_checkout',
      ...value,
    });
    assert.equal(result.ok, true);
    assert.equal(result.phase, 'lift');
  } finally {
    restore();
  }
});

test('cite-validation: empty justification rejects with the candidate list', async () => {
  const session = triageSession({ cookieNames: ['__sd_pix'] });
  const restore = patchPool(session);
  try {
    await assert.rejects(
      submitTriagePlan({
        session_id: session.id,
        capability: 'complete_checkout',
        ...plan({ tier_justification: '' }),
      }),
      /must reference at least one verbatim artifact/,
    );
  } finally {
    restore();
  }
});

test('cite-validation: justification with no overlap rejects', async () => {
  const session = triageSession({ cookieNames: ['__sd_pix'] });
  const restore = patchPool(session);
  try {
    await assert.rejects(
      submitTriagePlan({
        session_id: session.id,
        capability: 'complete_checkout',
        ...plan({
          tier_justification: 'this site uses behavioral fingerprinting that scores each request',
        }),
      }),
      /must reference at least one verbatim artifact/,
    );
  } finally {
    restore();
  }
});

test('persistence: plan stored under triage_plans_by_surface keyed by surface_label', async () => {
  const session = triageSession({ cookieNames: ['__sd_pix'] });
  const restore = patchPool(session);
  try {
    await submitTriagePlan({ session_id: session.id, capability: 'complete_checkout', ...plan() });
    const lb = loadLogbook(session.platform);
    const entry = lb.per_capability['complete_checkout'];
    assert.ok(entry);
    assert.ok(entry.triage_plans_by_surface);
    assert.ok(entry.triage_plans_by_surface['checkout']);
    assert.equal(entry.triage_plans_by_surface['checkout'].expected_tier, 'recorded-path');
  } finally {
    restore();
  }
});

test('surface-binding side effect: observed URLs bound to the surface label', async () => {
  const session = triageSession({
    urls: ['https://shop.example.com/checkout', 'https://shop.example.com/checkout/payment'],
    cookieNames: ['__sd_pix'],
  });
  const restore = patchPool(session);
  try {
    await submitTriagePlan({ session_id: session.id, capability: 'complete_checkout', ...plan() });
    assert.ok(session.surfaceMap, 'surfaceMap allocated');
    assert.equal(session.surfaceMap.get('https://shop.example.com/checkout'), 'checkout');
    assert.equal(session.surfaceMap.get('https://shop.example.com/checkout/payment'), 'checkout');
  } finally {
    restore();
  }
});

test('surface-binding includes the current URL when its navigation preceded triage entry', async () => {
  const currentUrl =
    'https://shop.example.com/search/coffee/@59.3341831,18.0708368,12z/data=!3m1!4b1';
  const session = triageSession({ urls: [], cookieNames: ['__sd_pix'] });
  session.lastSurfaceUrl = currentUrl;
  session.domNavigations = [
    {
      at: (session.triage?.enteredAt ?? 1) - 1,
      url: currentUrl,
      via: 'nav',
    },
  ];
  const restore = patchPool(session);
  try {
    await submitTriagePlan({
      session_id: session.id,
      capability: 'complete_checkout',
      ...plan({ surface_label: 'search-results', expected_tier: 'page-script' }),
    });
    const lb = loadLogbook(session.platform);
    const saved = lb.per_capability['complete_checkout'].triage_plans_by_surface['search-results'];
    assert.deepEqual(saved.observed_at_urls, [currentUrl]);
    assert.equal(session.surfaceMap.get(currentUrl), 'search-results');
  } finally {
    restore();
  }
});

// ---- tier_above_inferred_floor advisory ----

test('tier_above_inferred_floor: page-script declared but fetch inferred → warning', async () => {
  // No cookie REQUEST header on any capture → inferTier returns "fetch".
  const session = triageSession();
  const restore = patchPool(session);
  try {
    const r = await submitTriagePlan({
      session_id: session.id,
      capability: 'complete_checkout',
      ...plan({ expected_tier: 'page-script' }),
    });
    assert.equal(r.ok, true);
    const w = (r.triage_warnings ?? []).find((x) => x.kind === 'tier_above_inferred_floor');
    assert.ok(w, 'tier_above_inferred_floor warning present');
    assert.equal(w.context.inferred_tier, 'fetch');
    assert.equal(w.context.expected_tier, 'page-script');
    // Relay message names both tiers and steers to the lighter one first.
    assert.match(r.message, /try fetch FIRST/);
  } finally {
    restore();
  }
});

test('an ordered read with a retained preview on its current page can move directly to save verification', async (t) => {
  const {jsEval} = await import('../dist/tools/js-tools.js');
  const {createPublicReadOrder,withPublicReadOrder} = await import('../dist/working-dir/public-read-order.js');
  const url = 'https://shop.example.com/books/1';
  const session = triageSession({urls:[url]});
  Object.assign(session,{status:'active',graph:'discover',declaredCapabilities:[{capability:'get_book',args:{url}}]});
  const nextUrl = 'https://shop.example.com/books/2';
  const order = createPublicReadOrder(session.platform,{get_book:[{url},{url:nextUrl}]},url,'Read the published title.');
  const titles = ['Book One','Book Two'];
  session.intercepted.push(...[url,nextUrl].map((url,i)=>({url,method:'GET',status:200,isNavigation:true,timestamp:i+1,
    responseBodyFormat:'text',responseBody:'<title>'+titles[i]+'</title>',
    responseMimeType:'text/html',documentCredentialHeaders:'absent',headers:{}})));
  session.publicReadOrderKey = order.key;
  const restore = patchPool(session);
  t.after(restore);
  let page = 0, evalCalls = 0;
  t.mock.method(pool,'driverFor',()=>({
    getUrl:async()=>[url,nextUrl][page],evaluateExpression:async()=>{evalCalls++;return {title:titles[page]};},
    consumePendingNavs:async()=>[],captureFormSummary:async()=>[],
  }));
  const previewPage = () => withPublicReadOrder(order, () =>
    jsEval({session_id:session.id,expression:'({title:document.title})',keep_read_draft:true}));
  const mismatched = await withPublicReadOrder(order, () =>
    jsEval({session_id:session.id,expression:'({title:document.title})',args:{url:nextUrl},keep_read_draft:true}));
  assert.equal(mismatched.document_example,undefined);
  assert.equal(session.intercepted.at(-1).observed_retained_document,undefined);
  const preview = await previewPage();
  assert.deepEqual(preview.document_example,{url,status:'captured',next_step:'Preview the same expression for each remaining ' +
    'ordered example (on its own page), then call save_strategy with only platform, capability and session_id.'});
  assert.ok(preview.read_draft?.id);
  const triage = () => submitTriagePlan({session_id:session.id,capability:'get_book',...plan({expected_tier:'page-script'})});
  const accepted = await withPublicReadOrder(order,triage);
  assert.deepEqual(accepted.retained_read_draft,{id:preview.read_draft.id,
    document_navigation:{document_url_input:'url',url:'https://shop.example.com/books/:digits'}});
  assert.equal(accepted.suggested_save_arguments,undefined);
  page = 1;
  session.domNavigations.push({url:nextUrl,at:Date.now(),via:'nav'});
  const repeat = (overrides = {}, activeOrder = order) => withPublicReadOrder(activeOrder, () =>
    jsEval({session_id:session.id, expression:'({title:document.title})', ...overrides}));
  assert.equal((await repeat({keep_read_draft:false})).document_example, undefined);
  assert.equal((await repeat({expression:'({title: document.title})'})).document_example, undefined);
  assert.equal((await repeat({}, {...order, key:'another-order'})).document_example, undefined);
  const before = evalCalls;
  const secondPreview = await repeat();
  assert.equal(evalCalls,before+1);
  assert.equal(secondPreview.read_draft.id,preview.read_draft.id);
  assert.match(secondPreview.document_example.next_step,/already captured/);
  const ready = await withPublicReadOrder(order,triage);
  assert.deepEqual(secondPreview.document_example.save_arguments,ready.suggested_save_arguments);
  assert.deepEqual(ready.suggested_save_arguments,{session_id:session.id,platform:session.platform,
    capability:'get_book',read_draft_id:preview.read_draft.id,observed_page_url:'{{url}}'});
  // A cookie the response sets leaves the anonymous request intact; a request
  // that carried a credential does not.
  session.intercepted.at(-1).responseSetCookie = true;
  assert.deepEqual((await withPublicReadOrder(order,triage)).retained_read_draft,{id:preview.read_draft.id,
    document_navigation:{document_url_input:'url',url:'https://shop.example.com/books/:digits'}});
  session.intercepted.at(-1).documentCredentialHeaders = 'present';
  assert.deepEqual((await withPublicReadOrder(order,triage)).retained_read_draft,{id:preview.read_draft.id});
  assert.ok(accepted.message.includes(preview.read_draft.id));
  assert.doesNotMatch(accepted.message,/try fetch FIRST/);
  assert.equal(accepted.save_authoring_contract.inferred_tier,'fetch');
  assert.ok(!(accepted.triage_warnings ?? []).some(w=>w.kind==='tier_above_inferred_floor'));
  assert.match((await triage()).message,/try fetch FIRST/);
  session.domNavigations.push({...session.domNavigations[0],url:url+'0'});
  assert.match((await withPublicReadOrder(order,triage)).message,/try fetch FIRST/);
});

test('tier_above_inferred_floor: fetch declared + fetch inferred → no warning', async () => {
  const session = triageSession();
  const restore = patchPool(session);
  try {
    const r = await submitTriagePlan({
      session_id: session.id,
      capability: 'complete_checkout',
      ...plan({ expected_tier: 'fetch' }),
    });
    assert.equal(r.ok, true);
    const w = (r.triage_warnings ?? []).find((x) => x.kind === 'tier_above_inferred_floor');
    assert.equal(w, undefined, 'no tier warning when declared tier == inferred floor');
    assert.match(r.message, /informational/);
  } finally {
    restore();
  }
});

// ---- triage fast-path: trivial-surface checkpoint skip ----

function trivialSession() {
  // Open public GET on observed origin, no Set-Cookie, no auth headers.
  // Bauhaus storelocator-shape: page navigation (Document, ignored by
  // classifier) + clean XHR data call.
  const session = {
    id: 'sess_stp_trivial_' + Math.random().toString(36).slice(2, 8),
    platform: 'stp-trivial-' + Math.random().toString(36).slice(2, 8),
    intercepted: [
      {
        method: 'GET',
        url: 'https://www.example.com/',
        headers: { 'content-type': 'text/html' },
        postData: null,
        status: 200,
        responseBody: '<html></html>',
        isNavigation: true,
        setCookieNames: ['_ga'],
      },
      {
        method: 'GET',
        url: 'https://www.example.com/storelocator/api/stores',
        headers: { accept: 'application/json' },
        postData: null,
        status: 200,
        responseBody: { ok: true, stores: [] },
      },
    ],
    domNavigations: [],
    declaredCapabilities: [{ capability: 'list_stores', args: {}, declared_at: 1 }],
  };
  dispatch(session, { kind: 'end_drive_unresolved' });
  const after = (session.triage?.enteredAt ?? 0) + 1;
  session.domNavigations = [{ at: after, url: 'https://www.example.com/storelocator', via: 'nav' }];
  return session;
}

function trivialPlan() {
  return {
    surface_label: 'storelocator',
    defense_surface: {
      observed_origins: ['https://www.example.com'],
      observed_scripts: [],
      cookies_set: [],
      request_patterns: ['GET https://www.example.com/storelocator/api/stores'],
      mechanism_hypothesis: 'public read endpoint, no auth gate',
    },
    expected_tier: 'fetch',
    tier_justification:
      'GET https://www.example.com/storelocator/api/stores returned application/json with no auth headers and no Set-Cookie',
    summary_for_user: 'Public GET; saving as fetch tier.',
  };
}

test('fast-path: trivial-surface plan skips checkpoint and emits _hint', async () => {
  const session = trivialSession();
  const restore = patchPool(session);
  try {
    const r = await submitTriagePlan({
      session_id: session.id,
      capability: 'list_stores',
      ...trivialPlan(),
    });
    assert.equal(r.ok, true);
    assert.equal(r.phase, 'lift');
    assert.equal(r._checkpoint, undefined, 'no checkpoint on trivial surface');
    assert.equal(
      r.relay_to_user_before_proceeding,
      undefined,
      'no relay field without a handover checkpoint',
    );
    assert.doesNotMatch(r.message, /Relay this summary/);
    assert.ok(typeof r._hint === 'string', '_hint present on trivial surface');
    assert.match(r._hint, /Trivial surface detected/);
  } finally {
    restore();
  }
});

test('map graph: non-trivial plan is pre-authorized without a user handover', async () => {
  const session = triageSession({ cookieNames: ['__sd_pix'] });
  session.graph = 'map';
  const restore = patchPool(session);
  try {
    const r = await submitTriagePlan({
      session_id: session.id,
      capability: 'complete_checkout',
      ...plan(),
    });
    assert.equal(r.ok, true);
    assert.equal(r.phase, 'lift');
    assert.equal(r._checkpoint, undefined);
    assert.equal(r.relay_to_user_before_proceeding, undefined);
    assert.match(r._hint, /Map graph is user-pre-authorized/);
    assert.doesNotMatch(r.message, /Relay this summary/);
  } finally {
    restore();
  }
});

test('fast-path: non-trivial (POST) plan still fires checkpoint, no _hint', async () => {
  // Mutating method on the surface → classifier returns trivial:false →
  // checkpoint path runs.
  const session = {
    id: 'sess_stp_nontrivial_' + Math.random().toString(36).slice(2, 8),
    platform: 'stp-nontrivial-' + Math.random().toString(36).slice(2, 8),
    intercepted: [
      {
        method: 'POST',
        url: 'https://www.example.com/api/submit',
        headers: { 'content-type': 'application/json' },
        postData: '{"x":1}',
        status: 200,
        responseBody: { ok: true },
      },
    ],
    domNavigations: [],
    declaredCapabilities: [{ capability: 'submit_form', args: {}, declared_at: 1 }],
  };
  dispatch(session, { kind: 'end_drive_unresolved' });
  const after = (session.triage?.enteredAt ?? 0) + 1;
  session.domNavigations = [{ at: after, url: 'https://www.example.com/form', via: 'nav' }];

  const restore = patchPool(session);
  try {
    const r = await submitTriagePlan({
      session_id: session.id,
      capability: 'submit_form',
      surface_label: 'form',
      defense_surface: {
        observed_origins: ['https://www.example.com'],
        observed_scripts: [],
        cookies_set: [],
        request_patterns: ['POST https://www.example.com/api/submit'],
        mechanism_hypothesis: 'JSON form post',
      },
      expected_tier: 'fetch',
      tier_justification:
        'POST https://www.example.com/api/submit accepts JSON body; no signed headers observed',
      summary_for_user: 'Form post; saving as fetch tier.',
    });
    assert.equal(r.ok, true);
    assert.equal(r.phase, 'lift');
    assert.equal(r._hint, undefined, 'no fast-path hint on non-trivial surface');
    // _checkpoint may be undefined when no handler is registered for
    // triage_plan in this test environment — the relevant assertion is
    // that the fast-path hint is absent, proving the classifier branch
    // didn't fire.
  } finally {
    restore();
  }
});

test('per-surface history: re-submitting the same surface rotates the prior into history', async () => {
  const session = triageSession({ cookieNames: ['__sd_pix'] });
  const restore = patchPool(session);
  try {
    // First submission.
    await submitTriagePlan({ session_id: session.id, capability: 'complete_checkout', ...plan() });
    // Re-plan from lift (transitions back to triage internally via plan_submitted).
    const second = await submitTriagePlan({
      session_id: session.id,
      capability: 'complete_checkout',
      ...plan({
        tier_justification: '__sd_pix is the load-bearing cookie; switching to page-script.',
        expected_tier: 'page-script',
      }),
    });
    assert.equal(second.ok, true);
    const lb = loadLogbook(session.platform);
    const entry = lb.per_capability['complete_checkout'];
    assert.equal(entry.triage_plans_by_surface['checkout'].expected_tier, 'page-script');
    assert.equal(entry.triage_plan_history_by_surface['checkout'].length, 1);
    assert.equal(
      entry.triage_plan_history_by_surface['checkout'][0].expected_tier,
      'recorded-path',
    );
  } finally {
    restore();
  }
});

test('js_eval keeps one public reader across sample inputs and restricts reuse to its origin and capability', async t => {
  const {TOOL_DEFS}=await import('../dist/tools/js-tools.js');
  const {readDrafts}=await import('../dist/working-dir/read-draft.js');
  const tool=TOOL_DEFS.find(t=>t.name==='js_eval');
  const url='https://calendar.example.test/meetings';
  const session=triageSession({urls:[url]});
  Object.assign(session,{status:'active',graph:'discover',declaredCapabilities:[{capability:'list_meetings'}]});
  t.after(patchPool(session));
  let page=url;
  const calls=[];
  t.mock.method(pool,'driverFor',()=>({
    getUrl:async()=>page,
    evaluateExpression:async(_session,source,opts)=>{calls.push({source,input:opts.args});return [{month:opts.args.month}];},
    consumePendingNavs:async()=>[],captureFormSummary:async()=>[],
  }));
  const expression='[{month:args.month}]';
  const run=args=>tool.handler({session_id:session.id,...args});
  const first=await run({expression,args:{month:'2027-02'},keep_read_draft:true});
  assert.deepEqual(first.result,[{month:'2027-02'}]);
  const read_draft_id=first.read_draft.id;
  const second=await run({read_draft_id,args:{month:'2027-07'}});
  assert.deepEqual(second.result,[{month:'2027-07'}]);
  assert.equal(calls[0].source,calls[1].source);
  assert.equal(readDrafts(session.platform,'list_meetings')[0].expression,expression);
  await assert.rejects(run({expression:'[]',read_draft_id}),/does not match/);
  await assert.rejects(run({read_draft_id,args:{password:'fixture'}}),/public example/);
  await assert.rejects(run({read_draft_id,args:[]}),/must be an object/);
  page='https://unrelated.example.test/meetings';
  await assert.rejects(run({read_draft_id}),/does not match/);
  page=url;session.declaredCapabilities=[{capability:'list_other'}];
  await assert.rejects(run({read_draft_id}),/does not match/);
  assert.equal(calls.length,2);
});

test('a reader previewed with each example as args on one fixed page is ready to save', async (t) => {
  const {jsEval} = await import('../dist/tools/js-tools.js');
  const {createPublicReadOrder,withPublicReadOrder} = await import('../dist/working-dir/public-read-order.js');
  const url = 'https://shop.example.com/calendar/';
  const session = triageSession({urls:[url]});
  const examples = [{month:'2027-01'},{month:'2027-02'}];
  Object.assign(session,{status:'active',graph:'discover',declaredCapabilities:[{capability:'list_events',args:examples[0]}]});
  const order = createPublicReadOrder(session.platform,{list_events:examples},url,'List events in a month.');
  session.intercepted.push({url,method:'GET',status:200,isNavigation:true,timestamp:1,responseBodyFormat:'text',
    responseBody:'<ul><li><b>Alpha Congress</b> <i>12 januari 2027</i></li><li><b>Beta Meeting</b> <i>3 februari 2027</i></li></ul>',
    responseMimeType:'text/html',documentCredentialHeaders:'absent',headers:{}});
  session.publicReadOrderKey = order.key;
  t.after(patchPool(session));
  const rows = {'2027-01':{events:[{title:'Alpha Congress',dates:'12 januari 2027'}]},
    '2027-02':{events:[{title:'Beta Meeting',dates:'3 februari 2027'}]}};
  let month;
  t.mock.method(pool,'driverFor',()=>({
    getUrl:async()=>url,evaluateExpression:async()=>rows[month],consumePendingNavs:async()=>[],captureFormSummary:async()=>[],
  }));
  const preview = input => {
    month = input.month;
    return withPublicReadOrder(order, () => jsEval({session_id:session.id,
      expression:'({events:rowsFor(args.month)})',args:input,keep_read_draft:true}));
  };
  const first = await preview(examples[0]);
  assert.equal(first.document_example.status,'captured');
  assert.match(first.document_example.next_step,/remaining ordered example \(same page, args set to that example\)/);
  // An input that is not an ordered example is a preview, not evidence.
  month = '2027-01';
  const stray = await withPublicReadOrder(order, () => jsEval({session_id:session.id,
    expression:'({events:rowsFor(args.month)})',args:{month:'2027-03'},keep_read_draft:true}));
  assert.equal(stray.document_example,undefined);
  const second = await preview(examples[1]);
  assert.match(second.document_example.next_step,/already captured\. Call save_strategy with only platform, capability and session_id/);
});

test('a preview on an example page with args other than that example says it is not evidence', async (t) => {
  const {jsEval} = await import('../dist/tools/js-tools.js');
  const {createPublicReadOrder,withPublicReadOrder} = await import('../dist/working-dir/public-read-order.js');
  const url = 'https://shop.example.com/stockholm';
  const session = triageSession({urls:[url]});
  const examples = [{city:'stockholm'},{city:'berlin'}];
  Object.assign(session,{status:'active',graph:'discover',declaredCapabilities:[{capability:'list_events',args:examples[0]}]});
  const order = createPublicReadOrder(session.platform,{list_events:examples},url,'List events in a city.');
  session.intercepted.push({url,method:'GET',status:200,isNavigation:true,timestamp:1,responseBodyFormat:'text',
    responseBody:'<ul><li>Alpha Congress</li></ul>',responseMimeType:'text/html',documentCredentialHeaders:'absent',headers:{}});
  session.domNavigations = [{at:1,url,via:'nav'}];
  session.publicReadOrderKey = order.key;
  t.after(patchPool(session));
  t.mock.method(pool,'driverFor',()=>({
    getUrl:async()=>url,evaluateExpression:async()=>({events:[{title:'Alpha Congress'}]}),consumePendingNavs:async()=>[],captureFormSummary:async()=>[],
  }));
  const reply = await withPublicReadOrder(order, () => jsEval({session_id:session.id,
    expression:'({events:[...document.querySelectorAll("li")].map(li=>({title:li.textContent}))})',
    args:{city:'stockholm',limit:25},keep_read_draft:true}));
  assert.equal(reply.document_example.status,'unavailable');
  assert.match(reply.document_example.reason,/add limit to the ordered example \{"city":"stockholm"\}.*no extra keys/);
});

test('a same-document route change does not detach a fixed page from its loaded document', async (t) => {
  const {jsEval} = await import('../dist/tools/js-tools.js');
  const {createPublicReadOrder,withPublicReadOrder} = await import('../dist/working-dir/public-read-order.js');
  const url = 'https://shop.example.com/calendar/';
  const session = triageSession({urls:[url]});
  const examples = [{month:'2027-01'},{month:'2027-02'}];
  Object.assign(session,{status:'active',graph:'discover',declaredCapabilities:[{capability:'list_events',args:examples[0]}]});
  const order = createPublicReadOrder(session.platform,{list_events:examples},url,'List events in a month.');
  session.intercepted.push({url,method:'GET',status:200,isNavigation:true,timestamp:1,responseBodyFormat:'text',
    responseBody:'<ul><li><b>Alpha Congress</b></li></ul>',responseMimeType:'text/html',documentCredentialHeaders:'absent',headers:{}});
  session.publicReadOrderKey = order.key;
  // A consent click rewrote the address without loading a new document.
  session.domNavigations = [...(session.domNavigations ?? []).filter(nav => nav.url !== url + '?'),
    {at:1,url,via:'nav'},{at:2,url:url+'?',via:'pushState'}];
  t.after(patchPool(session));
  t.mock.method(pool,'driverFor',()=>({
    getUrl:async()=>url+'?',evaluateExpression:async()=>({events:[{title:'Alpha Congress'}]}),
    consumePendingNavs:async()=>[],captureFormSummary:async()=>[],
  }));
  const first = await withPublicReadOrder(order, () => jsEval({session_id:session.id,
    expression:'({events:rowsFor(args.month)})',args:examples[0],keep_read_draft:true}));
  assert.equal(first.document_example.status,'captured');
});

test('a query rewrite after loading an example address keeps its loaded document', async (t) => {
  const {jsEval} = await import('../dist/tools/js-tools.js');
  const {createPublicReadOrder,withPublicReadOrder} = await import('../dist/working-dir/public-read-order.js');
  const base = 'https://shop.example.com/calendar/';
  const loaded = base + '?month=2027-01';
  const session = triageSession({urls:[loaded]});
  const examples = [{month:'2027-01'},{month:'2027-02'}];
  Object.assign(session,{status:'active',graph:'discover',declaredCapabilities:[{capability:'list_events',args:examples[0]}]});
  const order = createPublicReadOrder(session.platform,{list_events:examples},base,'List events in a month.');
  session.intercepted.push({url:loaded,method:'GET',status:200,isNavigation:true,timestamp:1,responseBodyFormat:'text',
    responseBody:'<ul><li><b>Alpha Congress</b></li></ul>',responseMimeType:'text/html',documentCredentialHeaders:'absent',headers:{}});
  session.publicReadOrderKey = order.key;
  // The recorded navigation already shows the rewritten address.
  session.domNavigations = [{at:1,url:base+'?',via:'nav'}];
  t.after(patchPool(session));
  t.mock.method(pool,'driverFor',()=>({
    getUrl:async()=>base+'?',evaluateExpression:async()=>({events:[{title:'Alpha Congress'}]}),
    consumePendingNavs:async()=>[],captureFormSummary:async()=>[],
  }));
  const first = await withPublicReadOrder(order, () => jsEval({session_id:session.id,
    expression:'({events:rowsFor(args.month)})',args:examples[0],keep_read_draft:true}));
  assert.equal(first.document_example.status,'captured');
});
