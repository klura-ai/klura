'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveDocumentUrl } = require('../dist/execution/document-url');
const { inferObservedPageUrl } = require('../dist/factory/public-package/discovered-page');
const { validatePlaceholderReferences } = require('../dist/strategies/validate/selectors');
const origin = 'https://shop.example.test';
const pattern = origin + '/products/:slug/:digits';

test('a full caller link can only bind two distinct inputs to their actual observed URLs', () => {
  const pages = [origin + '/products/desk/147', origin + '/products/chair/328'];
  const examples = pages.map(page_url => ({page_url}));
  assert.equal(inferObservedPageUrl(origin, pages, examples), '{{page_url}}');
  assert.equal(inferObservedPageUrl(origin, pages, [...examples].reverse()), undefined);
  for (const paths of [['/one', '/two'], ['/p?id=1&lang=en', '/p?id=2&lang=en'],
    ['/p?id=1&id=2', '/p?id=3&id=4'], ['/p?password=a', '/p?password=b']]) {
    const links = paths.map(path => origin + path);
    assert.equal(inferObservedPageUrl(origin, links, links.map(page_url => ({page_url}))), undefined);
  }
});

test('local navigation enforces the inferred route before using a caller value', () => {
  assert.equal(resolveDocumentUrl(pattern, origin + '/products/desk/147'), origin + '/products/desk/147');
  for (const value of [origin + '/products/a/no', origin + '/products/a/14?a=1', origin + '/products/a/14#/',
    origin + '/products/a/../b/14', origin + '/products/a/14?', 'https://me@shop.example.test/products/a/14',
    'https://other.example.test/products/a/14', '/products/a/14']) {
    assert.throws(() => resolveDocumentUrl(pattern, value), /document_url_input/);
  }
});

test('save validates the document URL caller argument separately from literal route matcher types', () => {
  const prereq = {kind:'js-eval',name:'result',binds:'result',url:origin+'/:slug/a/:slug',
    document_url_input:'record_url',args_template:{record_url:'{{record_url}}'}};
  const strategy = {strategy:'page-script',origin,notes:{params:{record_url:{kind:'url',source:'caller'}}},prerequisites:[prereq]};
  assert.doesNotThrow(()=>validatePlaceholderReferences(strategy));
  for (const changed of [{document_url_input:'missing'}, {args_template:{x:'{{missing}}'}},
    {document_url_input:undefined}, {kind:'page-extract'}]) {
    assert.throws(()=>validatePlaceholderReferences({...strategy,prerequisites:[{...prereq,...changed}]}),/not declared/);
  }
});


test('numbered documents at the site root retain the literal label and trailing slash', () => {
  const {documentPattern} = require('../dist/factory/public-package/document-pattern');
  const {browserRoutesOverlap} = require('../dist/consumer/execution/public-browser/resource-policy');
  const {documentScope} = require('../dist/execution/document-url');
  const first = origin + '/notice-0001/', second = origin + '/notice-0008/';
  const scope = documentPattern(origin,[first,second]);
  assert.equal(scope,origin+'/notice-:digits/');
  assert.equal(resolveDocumentUrl(scope,origin+'/notice-0257/'),origin+'/notice-0257/');
  for (const suffix of ['/admin-0257/','/notice-admin/','/notice-0257','/notice-2/x','/notice-2/?id=4','/notice-%32/','/notice-'+'0'.repeat(21)+'/']) {
    assert.throws(()=>resolveDocumentUrl(scope,origin+suffix));
  }
  assert.equal(documentPattern(origin,[first,origin+'/account-02/']),undefined);
  assert.throws(()=>documentScope(origin+'/:slug/'));
  const route = documentScope(scope).route;
  const other = path => documentScope(origin + path).route;
  for (const [path,expected] of [['/notice-27/',true],['/admin-27/',false],['/other-:digits/',false],['/notice-:digits/',true]]) {
    assert.equal(browserRoutesOverlap(route,other(path)),expected);
    assert.equal(browserRoutesOverlap(other(path),route),expected);
  }
  const compound = other('/records/notice-:digits/');
  for (const [path,expected] of [['/records/:slug/',true],['/records/:digits/',false]]) {
    assert.equal(browserRoutesOverlap(compound,other(path)),expected);
    assert.equal(browserRoutesOverlap(other(path),compound),expected);
  }
});
