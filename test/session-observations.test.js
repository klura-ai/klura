// Unit tests for the per-session lookup-candidate accumulator.

import test from 'node:test';
import assert from 'node:assert';

const {
  recordLookupCandidate,
  findCandidatesForLiteral,
  getAllCandidates,
  getCandidateCount,
  clearForSession,
  _resetForTests,
  deriveLinkUrlObservations,
  datedListingHint,
  harvestLinkUrlObservations,
  getAllParamObservations,
} = await import('../dist/response/session-observations.js');

test('dated listing hints count visible complete links and contain no site values', () => {
  const origin = 'https://events.example.test', url = origin+'/calendar';
  const card = href => '<a href="'+href+'"><h3>Private-looking label</h3><time datetime="2027-06-15"></time></a>';
  const doc = {url,isNavigation:true,method:'GET',status:200,responseMimeType:'text/html',
    responseBodyFormat:'text',documentCredentialHeaders:'absent',responseBody_truncated:true,
    responseBody:card('/a')+card('/b')+card('/c')+card('/a')+'<div hidden>'+card('/d')+'</div>'+
      card('https://external.example/x')+card('/incomplete').replace('</a>','')};
  const hint=datedListingHint([doc],url,origin);
  assert.equal(hint.distinct_links,3);
  assert.ok(!JSON.stringify(hint).includes('Private-looking'));
  for (const bad of [{status:403},{documentCredentialHeaders:'present'},{responseBody:card('/one')}]) {
    assert.equal(datedListingHint([doc,{...doc,...bad}],url,origin),undefined);
  }
  assert.equal(datedListingHint([doc],url,'https://other.example'),undefined);
});

function candidate(overrides = {}) {
  return {
    request_i: 0,
    url: 'https://www.example.com/search',
    method: 'GET',
    input_shape: { query_keys: ['q'] },
    output_shape: {
      response_format: 'json',
      has_array_of_objects: true,
      id_fields: [{ field_path: 'data.0.id', value_shape: '10+ digit numeric id', sample_value: '156025504001094' }],
    },
    looks_like_lookup: true,
    lookup_confidence: 0.8,
    ...overrides,
  };
}

test('recordLookupCandidate: records a looks_like_lookup candidate', () => {
  _resetForTests();
  recordLookupCandidate('s1', candidate());
  assert.strictEqual(getCandidateCount('s1'), 1);
});

test('recordLookupCandidate: records non-lookup candidates with id_fields (for literal matching)', () => {
  _resetForTests();
  // A non-lookup candidate whose response still contains ids we might
  // need to match later. We accumulate anything with id_fields since the
  // save-time literal-match tightens the filter.
  recordLookupCandidate('s1', candidate({ looks_like_lookup: false }));
  assert.strictEqual(getCandidateCount('s1'), 1);
});

test('recordLookupCandidate: drops candidates with no id_fields and no lookup signal', () => {
  _resetForTests();
  recordLookupCandidate(
    's1',
    candidate({
      looks_like_lookup: false,
      output_shape: {
        response_format: 'json',
        has_array_of_objects: false,
        id_fields: [],
      },
    }),
  );
  assert.strictEqual(getCandidateCount('s1'), 0);
});

test('recordLookupCandidate: null candidate is a no-op', () => {
  _resetForTests();
  recordLookupCandidate('s1', null);
  assert.strictEqual(getCandidateCount('s1'), 0);
});

test('recordLookupCandidate: missing sessionId is a no-op', () => {
  _resetForTests();
  recordLookupCandidate('', candidate());
  assert.strictEqual(getCandidateCount(''), 0);
});

test('recordLookupCandidate: re-recording the same request_i replaces the entry', () => {
  _resetForTests();
  recordLookupCandidate('s1', candidate({ request_i: 5, lookup_confidence: 0.4 }));
  recordLookupCandidate('s1', candidate({ request_i: 5, lookup_confidence: 0.9 }));
  const all = getAllCandidates('s1');
  assert.strictEqual(all.length, 1);
  assert.strictEqual(all[0].lookup_confidence, 0.9);
});

test('findCandidatesForLiteral: returns matches sorted by confidence descending', () => {
  _resetForTests();
  recordLookupCandidate(
    's1',
    candidate({
      request_i: 1,
      lookup_confidence: 0.5,
      output_shape: {
        response_format: 'json',
        has_array_of_objects: true,
        id_fields: [{ field_path: 'id', value_shape: 'numeric', sample_value: '123456789012' }],
      },
    }),
  );
  recordLookupCandidate(
    's1',
    candidate({
      request_i: 2,
      lookup_confidence: 0.9,
      output_shape: {
        response_format: 'json',
        has_array_of_objects: true,
        id_fields: [{ field_path: 'user_id', value_shape: 'numeric', sample_value: '123456789012' }],
      },
    }),
  );
  const matches = findCandidatesForLiteral('s1', '123456789012');
  assert.strictEqual(matches.length, 2);
  assert.strictEqual(matches[0].lookup_confidence, 0.9);
  assert.strictEqual(matches[1].lookup_confidence, 0.5);
});

test('findCandidatesForLiteral: empty literal returns empty', () => {
  _resetForTests();
  recordLookupCandidate('s1', candidate());
  assert.deepStrictEqual(findCandidatesForLiteral('s1', ''), []);
});

test('findCandidatesForLiteral: literal not found returns empty', () => {
  _resetForTests();
  recordLookupCandidate('s1', candidate());
  assert.deepStrictEqual(findCandidatesForLiteral('s1', 'nope'), []);
});

test('findCandidatesForLiteral: literal exact-match only (no substring)', () => {
  _resetForTests();
  recordLookupCandidate(
    's1',
    candidate({
      output_shape: {
        response_format: 'json',
        has_array_of_objects: true,
        id_fields: [{ field_path: 'id', value_shape: 'numeric', sample_value: '156025504001094' }],
      },
    }),
  );
  // Substring of the sample should NOT match
  assert.deepStrictEqual(findCandidatesForLiteral('s1', '5025504001094'), []);
  // Exact match should
  const matches = findCandidatesForLiteral('s1', '156025504001094');
  assert.strictEqual(matches.length, 1);
});

test('per-session isolation: session A does not leak into session B', () => {
  _resetForTests();
  recordLookupCandidate('s1', candidate({ request_i: 0 }));
  recordLookupCandidate('s2', candidate({ request_i: 0 }));
  assert.strictEqual(getCandidateCount('s1'), 1);
  assert.strictEqual(getCandidateCount('s2'), 1);
  clearForSession('s1');
  assert.strictEqual(getCandidateCount('s1'), 0);
  assert.strictEqual(getCandidateCount('s2'), 1);
});

test('clearForSession: clears only the named session', () => {
  _resetForTests();
  recordLookupCandidate('keep', candidate());
  recordLookupCandidate('drop', candidate());
  clearForSession('drop');
  assert.strictEqual(getCandidateCount('keep'), 1);
  assert.strictEqual(getCandidateCount('drop'), 0);
});

test('per-session cap: evicts oldest beyond 500', () => {
  _resetForTests();
  for (let i = 0; i < 520; i += 1) {
    recordLookupCandidate('s1', candidate({ request_i: i }));
  }
  assert.strictEqual(getCandidateCount('s1'), 500);
  // Oldest (request_i: 0..19) should be evicted; newest (500..519) survive
  const all = getAllCandidates('s1');
  const indices = all.map((c) => c.request_i);
  assert.ok(!indices.includes(0));
  assert.ok(!indices.includes(19));
  assert.ok(indices.includes(519));
});

// ---- deriveLinkUrlObservations (page_link source) ----

const ENUM_TREE = [
  '- document:',
  '  - heading "Hungry?" [level=1]',
  '  - link "Taste the pride of Napoli":',
  '    - /url: /top-restaurants?category=italian',
  '  - link "Taco Tuesdays":',
  '    - /url: /top-restaurants?category=mexican',
  '  - link "Fresh from the sea":',
  '    - /url: /top-restaurants?category=sushi',
  '  - link "About us":',
  '    - /url: /about',
].join('\n');

test('deriveLinkUrlObservations: harvests ?param=value from link targets with the link name as label', () => {
  const obs = deriveLinkUrlObservations(ENUM_TREE, 'http://127.0.0.1:5000/');
  const cat = obs.filter((o) => o.param_name === 'category');
  assert.equal(cat.length, 3, JSON.stringify(obs));
  const pair = (v) => cat.find((o) => o.value === v);
  assert.equal(pair('italian').source.kind, 'page_link');
  assert.equal(pair('italian').source.label, 'Taste the pride of Napoli');
  assert.equal(pair('mexican').source.label, 'Taco Tuesdays');
  // The /about link has no query → no observation.
  assert.ok(!obs.some((o) => o.value === 'about'));
});

test('deriveLinkUrlObservations: resolves relative hrefs against the base; absolute too', () => {
  const tree = [
    '- link "Rel":',
    '  - /url: /x?k=rel',
    '- link "Abs":',
    '  - /url: https://other.test/y?k=abs',
  ].join('\n');
  const obs = deriveLinkUrlObservations(tree, 'http://base.test/');
  assert.deepEqual(
    obs.map((o) => `${o.param_name}=${o.value}`).sort(),
    ['k=abs', 'k=rel'],
  );
});

test('deriveLinkUrlObservations: link with two query params → two observations', () => {
  const tree = ['- link "Both":', '  - /url: /s?a=1&b=2'].join('\n');
  const obs = deriveLinkUrlObservations(tree, 'http://base.test/');
  assert.deepEqual(obs.map((o) => `${o.param_name}=${o.value}`).sort(), ['a=1', 'b=2']);
});

test('deriveLinkUrlObservations: javascript:/fragment/relative-without-base are skipped, no crash', () => {
  const tree = [
    '- link "JS":',
    '  - /url: javascript:void(0)',
    '- link "Frag":',
    '  - /url: #section',
    '- link "Malformed name has no url child"',
  ].join('\n');
  assert.deepEqual(deriveLinkUrlObservations(tree, ''), []);
});

test('deriveLinkUrlObservations: empty / non-string tree → []', () => {
  assert.deepEqual(deriveLinkUrlObservations('', 'http://b/'), []);
  assert.deepEqual(deriveLinkUrlObservations(undefined, 'http://b/'), []);
});

test('harvestLinkUrlObservations: records page_link obs; idempotent across repeated harvests', () => {
  _resetForTests?.();
  const sid = 'sess-pagelink';
  harvestLinkUrlObservations(sid, ENUM_TREE, 'http://127.0.0.1:5000/');
  harvestLinkUrlObservations(sid, ENUM_TREE, 'http://127.0.0.1:5000/'); // again
  const all = getAllParamObservations(sid);
  assert.equal((all.category ?? []).length, 3, 'deduped to 3 distinct (value,label,kind)');
  clearForSession(sid);
});

test('harvestLinkUrlObservations: page_link + url_variance for same value both kept (distinct kinds)', () => {
  _resetForTests?.();
  const sid = 'sess-mixed';
  harvestLinkUrlObservations(sid, '- link "Italian":\n  - /url: /r?category=italian', 'http://b/');
  harvestLinkUrlObservations(sid, '- link "Mexican":\n  - /url: /r?category=mexican', 'http://b/');
  const cat = getAllParamObservations(sid).category ?? [];
  assert.equal(cat.length, 2);
  assert.ok(cat.every((o) => o.source.kind === 'page_link'));
  clearForSession(sid);
});

test('ordered anonymous examples surface matching labelled links from the whole page', async () => {
  const { matchingPublicOrderLinks } = await import('../dist/response/session-observations.js');
  const origin = 'https://directory.test';
  const links = [
    ['Uppsala', 'https://other.test/stores'],
    ['Uppsala', 'https://user@directory.test/private'],
    ['Uppsala', '/store?x-api-key=private'],
    ['Uppsala', '/store#route?access_token=private'],
    ['Uppsala', 'blob:https://directory.test/public'],
    ['Uppsalavägen', '/wrong-word'],
    ['Uppsala Centrum', '/centre'],
    ['Uppsala Centrum', '/centre'],
    ['Uppsala Nord', '/north'],
    ['Umeå', '/umea'],
  ];
  const tree = links.map(([label, url]) => '- link "' + label + '":\n  - /url: ' + url).join('\n');
  const inputs = [{town:'uppsala'}, {town:'Umeå'}];
  assert.deepStrictEqual(matchingPublicOrderLinks(tree, origin + '/stores', origin, inputs), [
    {example_index:0, label:'Uppsala Centrum', url:origin + '/centre'},
    {example_index:0, label:'Uppsala Nord', url:origin + '/north'},
    {example_index:1, label:'Umeå', url:origin + '/umea'},
  ]);
  assert.deepStrictEqual(matchingPublicOrderLinks(tree, 'https://other.test', origin, inputs), []);
  assert.deepStrictEqual(matchingPublicOrderLinks(tree, origin, origin, [{password:'Uppsala'}]), []);
});

test('archived navigation hints only use complete public links within the original origin', async () => {
  const { matchingArchivedOrderLinks } = await import('../dist/response/session-observations.js');
  const origin = 'https://directory.test';
  const row = {url:origin+'/stores/',responseMimeType:'text/html',responseBodyFormat:'text',responseBody_truncated:true,
    responseBody:'<base href="/se/"><a href="north">North <b>Shop</b></a><div hidden><a href="hidden">North</a></div>' +
      '<a href="https://other.test/x">North</a><a href="?api_key=fixture">North</a><a href="cut">North'};
  const examples = [{town:'north'}];
  assert.deepStrictEqual(matchingArchivedOrderLinks(row,origin,examples), [
    {example_index:0,label:'North Shop',url:origin+'/se/north',markup:'in_source'},
    {example_index:0,label:'North',url:origin+'/se/hidden',markup:'hidden_in_source'},
  ]);
  assert.deepStrictEqual(matchingArchivedOrderLinks({...row,responseMimeType:'application/json'},origin,examples),[]);
  assert.deepStrictEqual(matchingArchivedOrderLinks({...row,url:'https://other.test/stores'},origin,examples),[]);
});

test('archived link lookup can select an exact results page without mixing other inputs', async () => {
  const {savedOrderLinkHints}=await import('../dist/response/session-observations.js');
  const origin='https://news.example', startUrl=origin+'/', resultsUrl=origin+'/search?q=Swift';
  const document=(url,body)=>({url,responseMimeType:'text/html',responseBodyFormat:'text',responseBody:body});
  const order={origin,startUrl,capability:'search',examples:{search:[{q:'Swift'}]},captures:()=>[
    document(startUrl,'<a href="/about">About us</a>'),
    document(resultsUrl,'<a href="/story">Swift wins an award</a>'),
  ]};
  assert.deepEqual(savedOrderLinkHints(order),[]);
  assert.deepEqual(savedOrderLinkHints(order,resultsUrl).map(row=>row.url),[origin+'/story']);
  assert.throws(()=>savedOrderLinkHints(order,origin+'/search?q=Other'),/No recorded public document/);
});

test('resuming a search surfaces complete first-party anchors with their actual source, bounded across examples',async()=>{
  const {savedOrderResumeLinks}=await import('../dist/response/session-observations.js');
  const origin='https://news.example', startUrl=origin+'/';
  const doc=(url,body)=>({url,responseMimeType:'text/html',responseBodyFormat:'text',responseBody:body,responseBody_truncated:true});
  const order={origin,startUrl,capability:'search',examples:{search:[{query:'Taylor'},{query:'Dolly'}]},captures:()=>[
    doc(startUrl,'<a href="/item">Taylor same item</a>'),
    doc(origin+'/search?name=Dolly','<a href="/album">Dolly album</a>'),
    doc(origin+'/search?name=Taylor','<a href="/item">Taylor same item</a><a href="/top">Taylor headline</a><a href="/partial">Taylor unfinished'),
  ]};
  const earlier = order.captures();
  let snapshots = 0;
  order.captures = () => {
    snapshots++;
    return [...earlier, doc(origin+'/top','<h1>Taylor headline</h1>'), ...Array.from({length:8},(_,i)=>doc(origin+'/more/'+i,'<p>Details</p>'))];
  };
  assert.deepEqual(savedOrderResumeLinks(order).map(({example_index,url,document_url})=>[example_index,url,document_url]),[
    [0,origin+'/item',origin+'/search?name=Taylor'], [1,origin+'/album',origin+'/search?name=Dolly'], [0,origin+'/top',origin+'/search?name=Taylor'],
  ]);
  assert.equal(savedOrderResumeLinks(order).find(link=>link.url===origin+'/top').detail_capture,'clipped');
  assert.equal(savedOrderResumeLinks(order)[0].detail_capture,undefined);
  assert.equal(snapshots,1);
});

test('legacy clipped HTML only contributes anchors whose closing tag was recorded',async()=>{
  const {matchingArchivedOrderLinks}=await import('../dist/response/session-observations.js');
  const origin='https://news.example';
  const doc={url:origin+'/',responseMimeType:'text/html',responseBodyFormat:'text',
    responseBody:'<a href="/good">Dolly live</a><a href="/cut">Dolly new\n…[responseBody clipped at 60 bytes; original was 100]'};
  assert.deepEqual(matchingArchivedOrderLinks(doc,origin,[{q:'Dolly'}]).map(link=>link.url),[origin+'/good']);
});

test('archived directory links expose a repeated row selector without its attribute values', async () => {
  const { matchingArchivedOrderLinks } = await import('../dist/response/session-observations.js');
  const origin = 'https://directory.example';
  const rows = '<li data-api-key="dummy-a" data-id="private-source-a"><a href="/a">North</a></li>'+
    '<li data-api-key="dummy-b" data-id="private-source-b"><a href="/b">South</a></li>';
  const doc = {url:origin+'/stores',responseMimeType:'text/html',responseBodyFormat:'text',responseBody:'<ul>'+rows+'</ul>'};
  const links = matchingArchivedOrderLinks(doc,origin,[{town:'North'},{town:'South'}]);
  assert.deepEqual(links.map(r=>r.row_selector_hint),['li[data-id]','li[data-id]']);
  assert.doesNotMatch(JSON.stringify(links),/dummy-|private-source|api-key/);
  const singleton = {...doc,responseBody:'<li data-id="private-source-a"><a href="/a">North</a></li>'};
  assert.equal(matchingArchivedOrderLinks(singleton,origin,[{town:'North'}])[0].row_selector_hint,undefined);
});
