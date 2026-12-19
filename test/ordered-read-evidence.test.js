// The evidence report names what keeps an ordered read from being saved.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { orderedReadEvidence } = await import('../dist/factory/public-package/ordered-read-evidence.js');

test('addresses that change in a part no caller input carries are named before any page is opened', () => {
  const order = { key: 'evidence-order', platform: 'evidence-test', origin: 'https://events.example.test',
    capability: 'search_events', examples: { search_events: [{ city: 'San Francisco', topic: 'technology' },
      { city: 'New York', topic: 'design' }] } };
  const rowUrls = ['https://events.example.test/find/?location=us--ca--San%20Francisco&topic=technology',
    'https://events.example.test/find/?location=us--ny--New%20York&topic=design'];
  const { evidence, derived } = orderedReadEvidence({ order, captures: [], rowUrls });
  assert.equal(derived, undefined);
  assert.equal(evidence.address.template, undefined);
  assert.match(evidence.next_step, /"us--ca--San Francisco" \/ "us--ny--New York" changes between the examples/);
  assert.doesNotMatch(evidence.next_step, /technology/);
  assert.doesNotMatch(evidence.next_step, /^Open example/);
});

test('a captured page that carries an input only inside a larger address part is named', () => {
  const order = { key: 'evidence-partial', platform: 'evidence-test', origin: 'https://events.example.test',
    capability: 'search_events', examples: { search_events: [{ city: 'San Francisco', topic: 'technology' },
      { city: 'New York', topic: 'design' }] } };
  const url = 'https://events.example.test/find/?location=us--ca--San%20Francisco&topic=technology';
  const captures = [{ url, method: 'GET', status: 200, headers: {}, timestamp: 1, isNavigation: true, responseBody: '<h1>x</h1>' }];
  const { evidence } = orderedReadEvidence({ order, captures });
  assert.match(evidence.next_step, /has "San Francisco" only inside "us--ca--San Francisco"\. A saved read fills only whole/);
});

test('URL-encoded example values are told apart from the plain text the address carries', () => {
  const order = { key: 'evidence-encoded', platform: 'evidence-test', origin: 'https://events.example.test',
    capability: 'search_events', examples: { search_events: [{ location: 'us--ca--San%20Francisco', topic: 'technology' },
      { location: 'us--ny--New%20York', topic: 'design' }] } };
  const url = 'https://events.example.test/find/?location=us--ca--San%20Francisco&topic=technology';
  const captures = [{ url, method: 'GET', status: 200, headers: {}, timestamp: 1, isNavigation: true, responseBody: '<h1>x</h1>' }];
  const { evidence } = orderedReadEvidence({ order, captures });
  assert.match(evidence.next_step, /is URL-encoded.*\{"location":"us--ca--San Francisco","topic":"technology"\} style values/);
});

test('a form-encoded space in an example value is reported the same way', () => {
  const order = { key: 'evidence-plus', platform: 'evidence-test', origin: 'https://events.example.test',
    capability: 'search_events', examples: { search_events: [{ location: 'us--ca--San+Francisco', topic: 'technology' },
      { location: 'us--ny--New+York', topic: 'design' }] } };
  const url = 'https://events.example.test/find/?location=us--ca--San+Francisco&topic=technology';
  const captures = [{ url, method: 'GET', status: 200, headers: {}, timestamp: 1, isNavigation: true, responseBody: '<h1>x</h1>' }];
  const { evidence } = orderedReadEvidence({ order, captures });
  assert.match(evidence.next_step, /is URL-encoded.*"us--ca--San Francisco"/);
  const checked = orderedReadEvidence({ order, captures, rowUrls: [url,
    'https://events.example.test/find/?location=us--ny--New+York&topic=design'] });
  assert.match(checked.evidence.next_step, /^Example 1 .* is URL-encoded/);
});

test('a query value that spells a space as + still yields the address template', async () => {
  const { inferObservedPageUrl } = await import('../dist/factory/public-package/discovered-page.js');
  const origin = 'https://events.example.test';
  assert.equal(inferObservedPageUrl(origin, [origin + '/find/?location=us--ca--San+Francisco&topic=technology',
    origin + '/find/?location=us--ny--New%20York&topic=design'],
    [{ location: 'us--ca--San Francisco', topic: 'technology' }, { location: 'us--ny--New York', topic: 'design' }]),
    origin + '/find/?location={{location}}&topic={{topic}}');
  assert.equal(inferObservedPageUrl(origin, [origin + '/find/San+Francisco/a', origin + '/find/New+York/b'],
    [{ city: 'San Francisco', topic: 'a' }, { city: 'New York', topic: 'b' }]), undefined);
});

test('values a document publishes in its JSON-LD count as document content for a retained reader', async () => {
  const { observeRetainedDocument, retainedResultProblem } = await import('../dist/response/retained-document.js');
  const body = '<html><head><script type="application/ld+json">' + JSON.stringify([{ '@type': 'Event',
    name: 'Tea & Talk', startDate: '2027-01-05T18:00:00.000Z', url: 'https://events.example.test/e/1' }]) +
    '</script><script>var hidden = "runtime-only";</script></head><body><h1>Events</h1></body></html>';
  const doc = { url: 'https://events.example.test/find/?topic=tea', method: 'GET', status: 200, headers: {}, timestamp: 1,
    isNavigation: true, documentCredentialHeaders: 'absent', responseBodyFormat: 'text', responseMimeType: 'text/html',
    responseBody: body };
  const rows = [{ title: 'Tea & Talk', date: '2027-01-05T18:00:00.000Z', url: 'https://events.example.test/e/1' }];
  assert.deepEqual(observeRetainedDocument(doc, 'draft', { events: rows })?.data, { events: rows });
  assert.equal(observeRetainedDocument(doc, 'draft', rows), undefined);
  assert.match(retainedResultProblem(doc, rows), /bare list.*\(\{items: \[\.\.\.\]\}\)/);
  assert.equal(observeRetainedDocument(doc, 'draft', { events: [{ title: 'runtime-only' }] }), undefined);
  assert.match(retainedResultProblem(doc, { events: [{ title: 'runtime-only' }] }), /"runtime-only" does not occur in the captured document/);
  // A value only the live page shows was added by script: say where to read it instead.
  assert.match(retainedResultProblem(doc, { events: [{ title: 'runtime-only' }] }),
    /builds it with JavaScript after the document loads.*get_network_log/);
});

test('a document whose response sets a cookie is evidence for a reader checked against its original HTML', async () => {
  const { observeRetainedDocument, retainedCaptureProblem } = await import('../dist/response/retained-document.js');
  const order = { key: 'evidence-cookie', platform: 'evidence-test', origin: 'https://events.example.test',
    capability: 'search_events', examples: { search_events: [{ topic: 'tea' }, { topic: 'jazz' }] } };
  const doc = (topic, i) => ({ url: 'https://events.example.test/find/?topic=' + topic, method: 'GET', status: 200, headers: {},
    timestamp: i + 1, isNavigation: true, documentCredentialHeaders: 'absent', responseBodyFormat: 'text',
    responseMimeType: 'text/html', responseBody: '<h1>' + topic + '</h1>', responseSetCookie: true });
  const docs = [doc('tea', 0), doc('jazz', 1)];
  const { evidence } = orderedReadEvidence({ order, captures: docs });
  assert.deepEqual(evidence.examples.map(row => row.capture), ['captured', 'captured']);
  assert.equal(retainedCaptureProblem(docs[0]), undefined);
  assert.ok(observeRetainedDocument(docs[0], 'draft', { title: 'tea' }));
  // The request itself must still have gone without cookies.
  assert.match(retainedCaptureProblem({ ...docs[0], documentCredentialHeaders: 'present' }), /credential/);
});

test('JSON-LD on cookie-setting documents from credential-free requests is offered to the fields reader', () => {
  const order = { key: 'evidence-cookie-fields', platform: 'evidence-test', origin: 'https://events.example.test',
    capability: 'search_events', examples: { search_events: [{ topic: 'tea' }, { topic: 'jazz' }] } };
  const doc = (topic, i, extra = {}) => ({ url: 'https://events.example.test/find/?topic=' + topic, method: 'GET', status: 200,
    headers: {}, timestamp: i + 1, isNavigation: true, documentCredentialHeaders: 'absent', responseBodyFormat: 'text',
    responseMimeType: 'text/html', responseSetCookie: true, ...extra,
    responseBody: '<script type="application/ld+json">{"name":"' + topic + '"}</script>' });
  const step = (captures) => orderedReadEvidence({ order, captures }).evidence.next_step;
  assert.match(step([doc('tea', 0), doc('jazz', 1)]), /Retain one: get_network_log\(public_read_fields\)/);
  // Without the browser's confirmation of the request, only a reader expression is offered.
  assert.match(step([doc('tea', 0), doc('jazz', 1, { documentCredentialHeaders: undefined })]), /Retain one: js_eval/);
});

test('an input that spans several path segments is named with the split it needs', () => {
  const order = { key: 'evidence-span', platform: 'evidence-test', origin: 'https://events.example.test',
    capability: 'find_events', examples: { find_events: [{ location: 'EU/FR/Paris', topic: 'ai' },
      { location: 'NA/US', topic: 'devops' }] } };
  const captures = [{ url: 'https://events.example.test/EU/FR/Paris/ai', method: 'GET', status: 200, headers: {},
    timestamp: 1, isNavigation: true, responseBody: '<h1>x</h1>' }];
  const { evidence } = orderedReadEvidence({ order, captures });
  assert.match(evidence.next_step, /"EU\/FR\/Paris" spans several path segments of https:\/\/events\.example\.test\/EU\/FR\/Paris\/ai.*one input per segment/);
});

test('a fixed page previewed for only some examples names the missing one and what an empty preview means', async () => {
  const { retainedResultProblem } = await import('../dist/response/retained-document.js');
  const order = { key: 'evidence-partly', platform: 'evidence-test', origin: 'https://events.example.test',
    capability: 'list_events', examples: { list_events: [{ start_date: '2027-01-01' }, { start_date: '2026-01-01' }] } };
  const doc = { url: 'https://events.example.test/events/', method: 'GET', status: 200, headers: {}, timestamp: 1,
    isNavigation: true, documentCredentialHeaders: 'absent', responseBodyFormat: 'text', responseMimeType: 'text/html',
    responseBody: '<li>Alpha</li>', observed_retained_document: { id: 'draft', body_sha256: 'x', data: { events: [{ title: 'Alpha' }] },
      previews: [{ input: { start_date: '2027-01-01' }, data: { events: [{ title: 'Alpha' }] } }] } };
  const { evidence } = orderedReadEvidence({ order, captures: [doc] });
  assert.match(evidence.next_step, /is previewed for 1 of 2 examples; example 2 \(\{"start_date":"2026-01-01"\}\) is not\..*returns no rows is not kept/);
  assert.match(retainedResultProblem(doc, { count: 0, events: [] }), /returned no rows for this example/);
});

test('the reason a reader preview was not kept is the step a save names', () => {
  const order = { key: 'evidence-unkept', platform: 'evidence-test', origin: 'https://events.example.test',
    capability: 'list_events', examples: { list_events: [{ month: '2027-04' }, { month: '2027-02' }] } };
  const doc = { url: 'https://events.example.test/calendar/', method: 'GET', status: 200, headers: {}, timestamp: 1,
    isNavigation: true, documentCredentialHeaders: 'absent', responseBodyFormat: 'text', responseMimeType: 'text/html',
    responseBody: '<li>Alpha</li>' };
  const { evidence } = orderedReadEvidence({ order, captures: [doc],
    previewProblem: { url: doc.url, reason: 'The reader returned a bare list.' } });
  assert.match(evidence.next_step, /^The last reader preview on https:\/\/events\.example\.test\/calendar\/ was not kept as evidence: The reader returned a bare list\./);
  assert.match(evidence.next_step, /Correct the reader and preview it again/);
  // A problem with how the page was loaded is not answered by rewriting the reader.
  const loaded = orderedReadEvidence({ order, captures: [doc],
    previewProblem: { url: doc.url, reason: 'the response set a cookie', capture: true } }).evidence.next_step;
  assert.match(loaded, /not kept as evidence: the response set a cookie\. That is about how the page was loaded.*rewriting the reader will not change it.*perform_action navigate.*get_network_log/);
  assert.doesNotMatch(loaded, /Correct the reader/);
});

test('an unfit value in a previewed row is named with its row and field', async () => {
  const { retainedResultProblem } = await import('../dist/response/retained-document.js');
  assert.match(retainedResultProblem(undefined, { items: [{ title: 'Alpha', location: 'Hall' }, { title: 'Beta', location: null }] }),
    /^Row 2 of `items` has `location` as null\. .*leave a field out of a row when it has no value there/);
});

test('query parameters in another order still share one address template', async () => {
  const { inferObservedPageUrl } = await import('../dist/factory/public-package/discovered-page.js');
  const origin = 'https://events.example.test';
  assert.equal(inferObservedPageUrl(origin, [origin + '/events/?end=2026-12-31&start=2026-12-01',
    origin + '/events/?start=2027-01-01&end=2027-01-31'],
    [{ start: '2026-12-01', end: '2026-12-31' }, { start: '2027-01-01', end: '2027-01-31' }]),
    origin + '/events/?end={{end}}&start={{start}}');
});

test('a link address the markup publishes counts as document content, resolved or as written', async () => {
  const { observeRetainedDocument } = await import('../dist/response/retained-document.js');
  const doc = { url: 'https://events.example.test/calendar/', method: 'GET', status: 200, headers: {}, timestamp: 1,
    isNavigation: true, documentCredentialHeaders: 'absent', responseBodyFormat: 'text', responseMimeType: 'text/html',
    responseBody: '<table><tr><td><a href="https://org.example/navy/">Navy Tech</a></td><td><a href="/e/7">More</a></td></tr></table>' };
  assert.ok(observeRetainedDocument(doc, 'draft', { items: [{ title: 'Navy Tech', link: 'https://org.example/navy/',
    more: 'https://events.example.test/e/7' }] }));
  assert.equal(observeRetainedDocument(doc, 'draft', { items: [{ title: 'Navy Tech', link: 'https://invented.example/' }] }), undefined);
});

test('an input with the same value in every example is named when no template can be found', () => {
  const order = { key: 'evidence-constant', platform: 'evidence-test', origin: 'https://events.example.test',
    capability: 'find_events', examples: { find_events: [{ location: 'ON', topic: 'ai' }, { location: 'ON', topic: 'devops' }] } };
  // The value appears in two fixed parts, so its place cannot be found.
  const doc = (topic, i) => ({ url: 'https://events.example.test/ON/ON/' + topic, method: 'GET', status: 200, headers: {},
    timestamp: i + 1, isNavigation: true, documentCredentialHeaders: 'absent', responseBodyFormat: 'text',
    responseMimeType: 'text/html', responseBody: '<h1>' + topic + '</h1>' });
  const { evidence } = orderedReadEvidence({ order, captures: [doc('ai', 0), doc('devops', 1)],
    rowUrls: ['https://events.example.test/ON/ON/ai', 'https://events.example.test/ON/ON/devops'] });
  assert.match(evidence.next_step, /^Input `location` has the same value in every example/);
});

test('an input with one value in every example is placed where exactly one address part spells it', async () => {
  const { inferObservedPageUrl } = await import('../dist/factory/public-package/discovered-page.js');
  const origin = 'https://events.example.test';
  assert.equal(inferObservedPageUrl(origin, [origin + '/ON/ai', origin + '/ON/devops'],
    [{ location: 'ON', topic: 'ai' }, { location: 'ON', topic: 'devops' }]), origin + '/{{location}}/{{topic}}');
  // Ambiguous: the constant value appears in two fixed parts.
  assert.equal(inferObservedPageUrl(origin, [origin + '/ON/ON/ai', origin + '/ON/ON/devops'],
    [{ location: 'ON', topic: 'ai' }, { location: 'ON', topic: 'devops' }]), undefined);
});
