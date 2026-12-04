// literal_provenance: an item shown with `auto_classified` may be OMITTED from
// audit_answers, and the audit fills in that classification.
//
// The behavior has always existed (validate() falls back to item.auto_classified
// when the path is absent from the answer), but the agent-facing
// `expectedAnswerShape` never said so. Observed cost on the real-site batch: cold
// agents overrode a correct `auto_classified: {caller_input: "query"}` with a
// wrong `"static"`, drawing 1-2 extra save_strategy rejection rounds each. The
// teaching now lives in the rejection envelope; these tests lock in both halves.

import test from 'node:test';
import assert from 'node:assert/strict';

const { literalProvenanceClassifier } = await import(
  '../dist/audit/lift/save-strategy-classifiers.js'
);

// A fetch strategy whose endpoint carries a `{{query}}` placeholder. The runtime
// auto-classifies that literal as {caller_input: "query"}.
function strategyWithPlaceholder() {
  return {
    strategy: 'fetch',
    baseUrl: 'https://hn.algolia.com',
    endpoint: '/api/v1/search?query={{query}}&tags=story',
    method: 'GET',
    response: { format: 'json' },
    notes: { params: { query: { description: 'search text', kind: 'text' } } },
  };
}

const ctx = {
  capability: 'search_stories',
  observedSiblings: [],
  observedParamValues: {},
  capturedEndpointPaths: new Set(),
  session: {},
};

test('the endpoint literal is surfaced with an auto_classified caller_input hint', () => {
  const items = literalProvenanceClassifier.buildItems(strategyWithPlaceholder(), ctx);
  const endpointItem = items.find((i) => i.path === 'endpoint');
  assert.ok(endpointItem, 'endpoint is a scanned literal item');
  assert.deepEqual(
    endpointItem.auto_classified,
    { caller_input: 'query' },
    'runtime derived the classification from the {{query}} placeholder',
  );
});

test('omitting an auto_classified item validates clean — the audit fills it in', () => {
  const strategy = strategyWithPlaceholder();
  // Empty answer: the agent supplied nothing for `endpoint`.
  const issues = literalProvenanceClassifier.validate(strategy, ctx, {});
  assert.deepEqual(
    issues,
    [],
    `omitting the auto_classified endpoint should raise no issues; got ${JSON.stringify(issues)}`,
  );
});

test('overriding with the wrong classification IS rejected (the trap the agent fell into)', () => {
  const strategy = strategyWithPlaceholder();
  // "static" contradicts the {{query}} placeholder — the exact wrong answer the
  // real-site cold agents sent before correcting.
  const issues = literalProvenanceClassifier.validate(strategy, ctx, { endpoint: 'static' });
  assert.ok(
    issues.length > 0,
    'classifying a placeholder-bearing endpoint as "static" must be rejected',
  );
});

test('expectedAnswerShape teaches that auto_classified items can be omitted', () => {
  const shape = literalProvenanceClassifier.expectedAnswerShape;
  assert.match(shape, /auto_classified/, 'names the auto_classified field');
  assert.match(
    shape,
    /omit/i,
    'tells the agent it can omit those items rather than guessing at a value',
  );
});

test('checks every query binding, including a second undeclared argument', () => {
  const data = strategyWithPlaceholder();
  data.endpoint = '/products?q={{query}}&page={{page}}';
  data.notes.params.page = { kind: 'text', example: '2' };
  assert.deepEqual(literalProvenanceClassifier.validate(data, ctx, {}), []);
  assert.match(literalProvenanceClassifier.validate(data, ctx, 'endpoint').join(' '), /object keyed by checklist field path/);
  delete data.notes.params.page;
  assert.match(literalProvenanceClassifier.validate(data, ctx, {}).join(' '), /page.*not declared/);
  assert.match(literalProvenanceClassifier.validate(data, ctx, { endpoint: {caller_input: 'query'} }).join(' '), /page.*not declared/);
  data.endpoint += '&fixed=example';
  assert.match(literalProvenanceClassifier.validate(data, ctx, {}).join(' '), /endpoint.*missing/);
});

test('malformed provenance produces field-level remedies without losing other findings', () => {
  const data = strategyWithPlaceholder();
  for (const invalid of [null, 'caller_input:q,page', {caller_input: 42}, {caller_input:'query', prereq_output:'bad'}]) {
    const issues = literalProvenanceClassifier.validate(data, ctx, { endpoint: invalid, unrelated: 'static' });
    assert.match(issues.join(' '), /endpoint.*not a valid classification/);
    assert.match(issues.join(' '), /omit this answer/);
    assert.match(issues.join(' '), /unrelated.*not a field/);
  }
});

test('sibling explanations accept whitespace and still require the correct key and a reason', async () => {
  const { validateObservedSiblings } = await import('../dist/gate/save-audit.js');
  const row = {key:'POST /hb/', method:'POST', url:'https://example.test/hb/'};
  assert.deepEqual(validateObservedSiblings([row], {[row.key]: 'not_worth_recording:  ad request'}), []);
  for (const answer of [{[row.key]: 'not_worth_recording:  '}, {'POST /other': 'recorded'}]) {
    assert.match(validateObservedSiblings([row], answer).join(' '), /observed_siblings/);
  }
});

test('bioRxiv-style grouped caller references must match every bound name', () => {
  const data = strategyWithPlaceholder();
  data.endpoint = '/content/{{doi}}v{{version}}';
  data.notes.params = { doi: {kind:'text', example:'article'}, version:{kind:'text',example:'2'} };
  const check = caller_input => literalProvenanceClassifier.validate(data, ctx, {endpoint:{caller_input}});
  assert.deepEqual(check('doi and version'), []);
  assert.deepEqual(check('version, doi'), []);
  assert.ok(check('doi, wrong').length);
  delete data.notes.params.version;
  assert.match(check('doi and version').join(' '), /version.*not declared/);
});

test('only the observed common directory URL is derived on the generated prerequisite', () => {
  const url = 'https://example.com/stores';
  const strategy = {
    strategy: 'page-script', origin: 'https://example.com',
    prerequisites: [{kind:'js-eval', name:'stores', url, expression:'args.town'}],
  };
  const classify = context => literalProvenanceClassifier.buildItems(strategy, context)
    .find(item => item.path === 'prerequisites[0].url')?.auto_classified;
  assert.equal(classify(ctx), undefined);
  assert.equal(classify({...ctx, observedNavigationUrl: url + '/other'}), undefined);
  assert.equal(classify({...ctx, observedNavigationUrl:url}), 'static');
});

test('the verified generated navigation template binds each of its caller arguments', () => {
  const url = 'https://example.com/guide/{{channel}}/{{date}}';
  const strategy = {strategy:'page-script', origin:'https://example.com',
    prerequisites:[{kind:'js-eval',name:'rows',url,expression:'document.title'}],
    notes:{params:{channel:{kind:'text',example:'one'},date:{kind:'text',example:'today'}}}};
  const observed = {...ctx,observedNavigationUrl:url};
  const item = context => literalProvenanceClassifier.buildItems(strategy,context)
    .find(row => row.path === 'prerequisites[0].url');
  assert.equal(item(ctx).auto_classified_bindings,undefined);
  assert.deepEqual(item(observed).auto_classified_bindings,[{caller_input:'channel'},{caller_input:'date'}]);
  delete strategy.notes.params.date;
  assert.match(literalProvenanceClassifier.validate(strategy,observed,{}).join(' '),/date.*not declared/);
});
