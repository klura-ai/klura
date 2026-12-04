import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveDocumentUrl, documentScope } from '../dist/execution/document-url.js';

test('a rejected document route names what to change', () => {
  const site = 'https://events.example.test';
  // A site-root slot is a bounded single segment on a fixed origin for an anonymous document read.
  assert.equal(documentScope(site + '/:slug').route.path.value, '/:slug');
  assert.equal(resolveDocumentUrl(site + '/:slug', site + '/stockholm'), site + '/stockholm');
  assert.throws(() => resolveDocumentUrl(site + '/:slug', site + '/a/b'), /route has 1 path segments/);
  assert.throws(() => documentScope('http://events.example.test/e/:slug'), /canonical https URL/);
  // An example outside the route names the first differing segment.
  assert.throws(() => resolveDocumentUrl(site + '/events/:slug/', site + '/event/summer/'),
    err => /path segment 1 is "events" in the route but "event"/.test(err.message));
  assert.throws(() => resolveDocumentUrl(site + '/events/:slug/', site + '/events/summer/next/'),
    /route has 3 path segments and the document has 4/);
  assert.throws(() => resolveDocumentUrl(site + '/', site + '/rqxoocvl'),
    /path segment 1 is "" in the route but "rqxoocvl"/);
  assert.throws(() => resolveDocumentUrl(site + '/e/:digits', site + '/e/abc'), /use :slug or :digits/);
  // Caller query values stay out of the message.
  assert.throws(() => resolveDocumentUrl(site + '/e/:slug', site + '/e/a?token=s3cret'),
    err => /query keys/.test(err.message) && !err.message.includes('s3cret'));
  assert.throws(() => resolveDocumentUrl(site + '/e/:slug', 'https://other.example.test/e/a?k=s3cret'),
    err => /not on the route origin/.test(err.message) && !err.message.includes('s3cret'));
});

test('an observed page address made only of caller inputs is no longer refused for its route', async () => {
  const { discoverObservedPage } = await import('../dist/factory/public-package/discovered-page.js');
  const origin = 'https://conf.example.test';
  const order = { origin, platform: 'conf', capability: 'find_conferences', startUrl: origin + '/', purpose: 'p',
    hasArchive: false, captures: () => [],
    examples: { find_conferences: [{ region: 'EU', topic: 'ai' }, { region: 'NA', topic: 'web' }] } };
  assert.throws(() => discoverObservedPage(order, origin + '/{{region}}/{{topic}}', []),
    err => !/path segments are all caller inputs/.test(err.message));
});

test('a route of slots only is admitted for anonymous GET reads and nothing else', async () => {
  const { parseBrowserRouteMatcher } = await import('../dist/consumer/execution/public-browser/resource-policy.js');
  const route = { path: { kind: 'template', value: '/:slug' }, query: { kind: 'none' } };
  assert.throws(() => parseBrowserRouteMatcher(route, 'r'), /fixed path segment/);
  assert.equal(parseBrowserRouteMatcher(route, 'r', { rootSlots: true }).path.value, '/:slug');
  assert.throws(() => parseBrowserRouteMatcher({ ...route, path: { kind: 'template', value: '/:other' } }, 'r', { rootSlots: true }));
});

test('a route written as a placeholder template names the route to write instead', () => {
  assert.throws(() => documentScope('https://luma.example.test/{{event_url}}'),
    err => /holds a placeholder/.test(err.message) && /Write "https:\/\/luma\.example\.test\/:slug"/.test(err.message) &&
      /document_url_input to the caller argument name/.test(err.message));
  assert.throws(() => documentScope('{{event_url}}'),
    err => /holds a placeholder/.test(err.message) && /site origin and path with :slug/.test(err.message));
});
