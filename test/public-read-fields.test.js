import { test } from 'node:test';
import assert from 'node:assert/strict';
import { observePublicFields, fieldsForCapture } from '../dist/response/public-read-fields.js';

import { collectStrategyUrls } from '../dist/strategies/verify-observed.js';
import { resolveJsEvalExampleUrl } from '../dist/strategies/probe-helpers.js';
import { extractJsEvalPrereqs } from '../dist/strategies/probe/js-eval.js';

function openFixture() {
  const origin = 'https://shops.example.test',
    url = origin + '/north';
  const order = {
    origin,
    key: 'scope',
    platform: 'shops',
    capability: 'find',
    examples: { find: [{ town: 'North' }] },
  };
  const session = {
    publicReadOrderKey: order.key,
    publicReadOrderOrigin: origin,
    platform: 'shops',
    graph: 'discover',
    domNavigations: [{ url }],
  };
  const doc = {
    url,
    method: 'GET',
    headers: {},
    responseMimeType: 'text/html',
    status: 200,
    timestamp: 42,
    isNavigation: true,
  };
  const records = [doc];
  const raw = {
    url,
    text: JSON.stringify({ name: 'North', hours: ['Mo 09:00-18:00'], irrelevant: 1 }),
  };
  let reads = 0;
  const driver = {
    getUrl: async () => url,
    getInterceptedRequests: async () => records,
    evaluateExpression: async () => {
      reads++;
      return raw;
    },
  };
  const spec = { url, example_index: 0, fields: { hours: '/hours' } };
  return {
    order,
    session,
    doc,
    records,
    raw,
    driver,
    spec,
    reads: () => reads,
    record: () => observePublicFields(session, driver, order, spec),
  };
}

test('only selected values stay with their original document navigation', async () => {
  const f = openFixture();
  await f.record();
  assert.deepEqual(fieldsForCapture(f.session, f.doc), [
    {
      example_index: 0,
      script_index: 0,
      fields: { hours: '/hours' },
      values: { hours: ['Mo 09:00-18:00'] },
    },
  ]);
  assert.deepEqual(fieldsForCapture(f.session, { ...f.doc, timestamp: 43 }), []);
  f.spec.fields = { name: '/name' };
  await f.record();
  assert.deepEqual(
    f.session.publicPageObservations.map((row) => row.values),
    [{ name: 'North' }],
  );
  for (const change of [
    { setCookieNames: ['session'] },
    { headers: { Cookie: 'fixture' } },
    { status: 403 },
    { redirectUrl: f.doc.url },
  ]) {
    assert.deepEqual(fieldsForCapture(f.session, { ...f.doc, ...change }), []);
  }
});

test('a cookie the response sets does not refuse fields from a request the browser confirmed carried none', async () => {
  const f = openFixture();
  Object.assign(f.doc, { setCookieNames: ['visitor'], responseSetCookie: true, documentCredentialHeaders: 'absent' });
  await f.record();
  assert.deepEqual(fieldsForCapture(f.session, f.doc).map((row) => row.values), [{ hours: ['Mo 09:00-18:00'] }]);
  for (const change of [
    { documentCredentialHeaders: 'present' },
    { documentCredentialHeaders: 'unconfirmed' },
    { documentCredentialHeaders: undefined },
    { headers: { Cookie: 'fixture' } },
    { redirectUrl: f.doc.url },
  ]) {
    assert.deepEqual(fieldsForCapture(f.session, { ...f.doc, ...change }), []);
  }
  // A request that sent a cookie is refused before the page is read.
  const sent = openFixture();
  Object.assign(sent.doc, { responseSetCookie: true, documentCredentialHeaders: 'present' });
  await assert.rejects(sent.record(), /no matching successful anonymous HTML navigation\.$/);
  // An older capture cannot show its request carried no cookie.
  const legacy = openFixture();
  legacy.doc.responseSetCookie = true;
  await assert.rejects(legacy.record(), /did not confirm that the request carried none/);
  assert.equal(sent.reads() + legacy.reads(), 0);
});

test('reject an unbound page, a private request or an out-of-scope example before reading the DOM', async () => {
  for (const change of [
    (f) => {
      f.session.identity = 'member';
    },
    (f) => {
      f.session.platform = 'other';
    },
    (f) => {
      f.session.publicReadOrderKey = 'old';
    },
    (f) => {
      f.session.originBlockedObservations = [{}];
    },
    (f) => {
      f.doc.method = 'POST';
    },
    (f) => {
      f.doc.status = 401;
    },
    (f) => {
      f.doc.setCookieNames = ['session'];
    },
    (f) => {
      f.doc.headers = { Authorization: 'fixture' };
    },
    (f) => {
      f.records.push({ ...f.doc, status: 403 });
    },
    (f) => {
      f.spec.example_index = 1;
    },
    (f) => {
      f.spec.url += '?other';
    },
    (f) => {
      f.spec.fields = { key: '/account/password' };
    },
    (f) => {
      f.spec.fields = { row: '' };
    },
  ]) {
    const f = openFixture();
    change(f);
    await assert.rejects(f.record());
    assert.equal(f.reads(), 0);
    assert.equal(f.session.publicPageObservations, undefined);
  }
});

test('credentials, ambiguous documents, missing fields and oversized data cannot overwrite an observation', async () => {
  for (const change of [
    (f) => {
      f.raw.text = JSON.stringify({ hours: 'valid', unrelated: { apiKey: 'fixture' } });
    },
    (f) => {
      f.raw.text = JSON.stringify({
        hours: 'valid',
        url: 'https://example.test/?access_token=fixture',
      });
    },
    (f) => {
      f.raw.text = '{"hours":1,"hours":2}';
    },
    (f) => {
      f.raw.text = '{"name":"north"}';
    },
    (f) => {
      f.raw.text = JSON.stringify({ hours: 'a'.repeat(4200) });
    },
    (f) => {
      f.raw.url += '?other';
    },
    (f) => {
      f.driver.evaluateExpression = async () => {
        f.records.push({ ...f.doc, timestamp: 84 });
        return f.raw;
      };
    },
  ]) {
    const f = openFixture();
    await f.record();
    const before = structuredClone(f.session.publicPageObservations);
    change(f);
    await assert.rejects(f.record());
    assert.deepEqual(f.session.publicPageObservations, before);
  }
});

test('two detail documents for one input can be recovered independently without a browser', async () => {
  const f = openFixture();
  await f.record();
  const north = { ...f.doc };
  const east = f.doc.url.replace('/north', '/east');
  f.driver.getUrl = async () => east;
  f.spec.url = east;
  f.raw.url = east;
  f.raw.text = JSON.stringify({ hours: ['Sa 12:00-14:00'] });
  f.session.domNavigations.push({ url: east });
  f.records.push({ ...f.doc, url: east, timestamp: 76 });
  await f.record();
  const docs = [north, f.records.at(-1)].map((row) => ({
    ...row,
    observed_public_fields: fieldsForCapture(f.session, row),
  }));
  const order = { ...f.order, captures: () => docs };
  const { archivedPublicFields } = await import('../dist/response/public-read-fields.js');
  const query = (url) => ({ url, example_index: 0, fields: { opening_hours: '/hours' } });
  assert.deepEqual(archivedPublicFields(order, query(north.url)).values, {
    opening_hours: ['Mo 09:00-18:00'],
  });
  assert.deepEqual(archivedPublicFields(order, query(east)).values, {
    opening_hours: ['Sa 12:00-14:00'],
  });
  assert.throws(
    () => archivedPublicFields(order, { ...query(east), fields: { name: '/name' } }),
    /does not contain/,
  );
  assert.throws(
    () => archivedPublicFields({ ...order, captures: () => [] }, query(east)),
    /No fields recorded/,
  );
});

test('coverage uses the latest observation for each document and the requested fields', async () => {
  const { pendingFieldExamples } = await import('../dist/response/public-read-fields.js');
  const { order, doc } = openFixture();
  const second = doc.url.replace('north', 'south');
  order.examples.find.push({ town: 'South' });
  const sample = (index) => ({
    example_index: index,
    script_index: 0,
    fields: { hours: '/hours' },
    values: { hours: '09:00-10:00' },
  });
  order.captures = () => [{ ...doc, observed_public_fields: [sample(0)] }];
  const http = (url, fields) => ({
    kind: 'http_request',
    payload: { isNavigation: true, url, observed_public_fields: fields },
  });
  assert.deepEqual(pendingFieldExamples(order, [], { hours: '/hours' }), [1]);
  assert.deepEqual(
    pendingFieldExamples(order, [http(second, [sample(1)])], { hours: '/holidayHours' }),
    [0, 1],
  );
  assert.deepEqual(
    pendingFieldExamples(order, [http(second, [sample(1)])], { hours: '/hours' }),
    [],
  );
  assert.deepEqual(
    pendingFieldExamples(order, [http(second, [sample(1)]), http(doc.url, [])], {
      hours: '/hours',
    }),
    [0],
  );
  assert.deepEqual(
    pendingFieldExamples(order, [http(second, [sample(1)])], { title: '/title' }),
    [0, 1],
  );
});

import { discoverObservedPage, inferObservedPageUrl } from '../dist/factory/public-package/discovered-page.js';
import { parseExportReview } from '../dist/factory/public-package/export-review.js';
import { buildCapabilitySource } from '../dist/factory/public-package/capability-review.js';
import { resolveNavigationUrl } from '../dist/consumer/execution/public-browser/navigation-helpers.js';
import { browserRouteMatches } from '../dist/consumer/execution/public-browser/resource-policy.js';
import { resolveUrlTemplate } from '../dist/execution/vars.js';

function firstReviewFixture() {
  const origin = 'https://stores.example.test';
  const inputs = [{ id: 'desk' }, { id: 'chair' }];
  const order = {
    platform: 'stores',
    capability: 'get_store',
    origin,
    purpose: 'Read store hours.',
    examples: { get_store: inputs },
  };
  const template = origin + '/store/{{id}}';
  const documents = inputs.map(({ id }, i) => ({
    url: origin + '/store/' + id,
    isNavigation: true,
    method: 'GET',
    status: 200,
    observed_public_fields: [
      {
        example_index: i,
        script_index: 0,
        fields: { id: '/identifier', hours: '/hours' },
        values: { id, hours: i ? '10-18' : '09-17' },
      },
    ],
  }));
  return {
    order,
    template,
    documents,
    derive: () => discoverObservedPage(order, template, documents),
  };
}

test('a first public page review only admits its observed document route and fixed reader', () => {
  const f = firstReviewFixture();
  const { strategy, draft } = f.derive();
  const spec = draft.review.capabilities.get_store;
  assert.deepEqual(spec.contract.request_origins, []);
  assert.equal(spec.contract.max_target_requests_per_call, 1);
  assert.equal(spec.contract.browser_resources.egress_rules.length, 1);
  assert.deepEqual(spec.contract.browser_resources.egress_rules[0].route, {
    path: { kind: 'template', value: '/store/:slug' },
    query: { kind: 'none' },
  });
  assert.deepEqual(spec.contract.browser_resources.egress_rules[0].methods, ['GET']);
  assert.deepEqual(spec.contract.browser_resources.egress_rules[0].resource_types, ['document']);
  assert.equal(spec.page_script.interaction, null);
  assert.deepEqual(
    spec.fixtures.map((f) => f.input),
    f.order.examples.get_store,
  );
  assert.match(strategy.prerequisites[0].expression, /application\/ld\+json/);
  assert.ok(
    spec.contract.outcomes[0].cases[0].assertions.some(
      (a) => a.input_pointer === '/id' && a.output_pointer === '/id',
    ),
  );
});

test('first page review rejects missing, conflicting, stale or insufficient observations', () => {
  for (const alter of [
    (f) => {
      f.documents.pop();
    },
    (f) => {
      f.documents[1].observed_public_fields[0].script_index = 1;
    },
    (f) => {
      f.documents[1].observed_public_fields[0].fields.hours = '/other';
    },
    (f) => {
      f.documents[0].observed_public_fields.push(f.documents[0].observed_public_fields[0]);
    },
    (f) => {
      f.documents.push({ ...f.documents[1], status: 403, observed_public_fields: undefined });
    },
    (f) => {
      f.order.examples.get_store.splice(1);
    },
    (f) => {
      f.documents[0].observed_public_fields[0].values = { id: 'desk' };
    },
  ]) {
    const f = firstReviewFixture();
    alter(f);
    assert.throws(f.derive, /observed_page_url/);
  }
  const f = firstReviewFixture();
  for (const url of [
    'https://other.example.test/store/{{id}}',
    f.order.origin + '/?token={{id}}',
    f.order.origin + '/{{id}}',
    f.order.origin + '/store/{{id}}#state',
  ]) {
    assert.throws(() => discoverObservedPage(f.order, url, f.documents));
  }
});

test('a store argument containing a slash stays in one segment and cannot match the signed document route', () => {
  const f = firstReviewFixture();
  const { strategy, draft } = f.derive();
  const review = parseExportReview(draft.review).capabilities.get_store;
  const [compiled] = buildCapabilitySource(strategy, review).strategies;
  const input = { id: 'a/b' };
  const expected = f.order.origin + '/store/a%2Fb';
  assert.equal(resolveNavigationUrl(compiled, input, {}, [f.order.origin]), expected);
  assert.equal(
    resolveUrlTemplate(
      f.template,
      input,
      new Set(),
      'store',
      strategy.prerequisites[0].url_path_encoding,
    ),
    expected,
  );
  assert.equal(
    browserRouteMatches(review.contract.browser_resources.egress_rules[0].route, new URL(expected)),
    false,
  );
  assert.throws(
    () => resolveUrlTemplate(f.template, { id: '..' }, new Set(), 'store', 'segment'),
    /one document segment/,
  );
});

test('a wrong JSON-LD block names the matching fields in other blocks without returning their values', async () => {
  const f = openFixture();
  const { runInNewContext } = await import('node:vm');
  const blocks = [
    { '@type': 'BreadcrumbList', itemListElement: [] },
    { '@type': 'Store', name: 'Unrequested store value', address: { city: 'Unrequested city' } },
  ].map((record) => ({ textContent: JSON.stringify(record) }));
  f.driver.evaluateExpression = async (_session, expression) =>
    runInNewContext(expression, {
      document: { querySelectorAll: () => blocks },
      location: { href: f.spec.url },
    });
  f.spec.fields = { city: '/address/city', name: '/name' };
  f.spec.script_index = 0;
  await assert.rejects(f.record(), (error) => {
    assert.match(error.message, /script_index 1 has city, name/);
    assert.doesNotMatch(error.message, /Unrequested/);
    return true;
  });
  assert.equal(f.session.publicPageObservations, undefined);
  f.spec.script_index = 1;
  const success = await f.record();
  assert.equal(success.script_index, 1);
  assert.equal(success.values.city, 'Unrequested city');
});

test('an omitted block index resolves only a unique matching record and survives archiving', async () => {
  const f = openFixture();
  const { runInNewContext } = await import('node:vm');
  const { archivedPublicFields } = await import('../dist/response/public-read-fields.js');
  const blocks = [{ textContent: '{"name":"Store chain"}' }, { textContent: '{"hours":"9–18"}' }];
  f.driver.evaluateExpression = async (_session, expression) => runInNewContext(expression, {
    document: { querySelectorAll: () => blocks }, location: { href: f.spec.url },
  });
  const selected = await f.record();
  assert.equal(selected.script_index, 1);
  const samples = fieldsForCapture(f.session, f.doc);
  f.order.captures = () => [{url: f.spec.url, observed_public_fields: samples}];
  assert.equal(archivedPublicFields(f.order, f.spec).values.hours, '9–18');
  blocks.push({ textContent: '{"hours":"10–16"}' });
  await assert.rejects(f.record(), /Specify script_index/);
  samples.push({...selected, script_index: 2, values: {hours:'10–16'}});
  assert.throws(() => archivedPublicFields(f.order, f.spec), /Specify script_index/);
  f.spec.script_index = 2;
  assert.equal((await f.record()).values.hours, '10–16');
  assert.equal(archivedPublicFields(f.order, f.spec).values.hours, '10–16');
});

test('a lowercase document route preserves caller examples, query case and local-package parity', () => {
  const f = firstReviewFixture();
  const template = f.order.origin + '/store/{{id}}?term={{id}}';
  for (const [i,id] of ['DeSk','Chair'].entries()) {
    f.order.examples.get_store[i].id = id;
    f.documents[i].url = f.order.origin + '/store/' + id.toLowerCase() + '?term=' + id;
    f.documents[i].observed_public_fields[0].values.id = id;
  }
  assert.equal(inferObservedPageUrl(f.order.origin,f.documents.map(d=>d.url),f.order.examples.get_store),template);
  const {strategy,draft} = discoverObservedPage(f.order,template,f.documents);
  const review = parseExportReview(draft.review).capabilities.get_store;
  const [compiled] = buildCapabilitySource(strategy,review).strategies;
  assert.equal(strategy.prerequisites[0].url_path_encoding,'lowercase_segment');
  const [probe] = extractJsEvalPrereqs(strategy);
  assert.equal(collectStrategyUrls(strategy).find(entry => entry.where.includes('(js-eval)')).url, f.documents[0].url);
  for (const [id, segment, query] of [['DeSk','desk','DeSk'],['ÖA','%C3%96a','%C3%96A'],['X/Y','x%2Fy','X%2FY']]) {
    const url = f.order.origin+'/store/'+segment+'?term='+query;
    assert.equal(resolveUrlTemplate(template,{id},new Set(),'url','lowercase_segment'),url);
    assert.equal(resolveNavigationUrl(compiled,{id},{},[f.order.origin]),url);
    assert.equal(resolveJsEvalExampleUrl(probe.url, probe, {id}, 'probe'), url);
  }
  for (const id of ['.','..']) {
    assert.throws(()=>resolveUrlTemplate(template,{id},new Set(),'url','lowercase_segment'));
    assert.throws(()=>resolveNavigationUrl(compiled,{id},{},[f.order.origin]));
  }
  // An observed case-sensitive route makes a new automatic folding decision ambiguous.
  assert.throws(()=>discoverObservedPage(f.order,template,[...f.documents,{...f.documents[0],url:f.order.origin+'/store/DeSk?term=DeSk'}]));
});

test('a signed document path can require a trailing slash without widening the route', async () => {
  const {parseBrowserRouteMatcher,browserRouteMatches}=await import('../dist/consumer/execution/public-browser/resource-policy.js');
  const matcher=value=>parseBrowserRouteMatcher({path:{kind:'template',value},query:{kind:'none'}},'route');
  const route=matcher('/sale/:slug/');
  for(const path of ['/sale/milano/','/sale/firenze/']) assert.equal(browserRouteMatches(route,new URL('https://example.org'+path)),true);
  for(const path of ['/sale/milano','/sale/milano//','/sale/milano/extra','/sale//']) assert.equal(browserRouteMatches(route,new URL('https://example.org'+path)),false);
  for(const path of ['/:slug/','/sale//:slug/','/sale/:slug//']) assert.throws(()=>matcher(path));
});
