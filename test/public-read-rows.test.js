import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseObservedRows,
  capturedCitationLinks,
  archivedCitationChoices,
  matchCitationPreview,
  capturedPublicDocumentTitle,
  capturedSearchEvidence,
  observedListingRows,
  retainClippedListing,
  listingForCapture,
} from '../dist/response/public-read-rows.js';
import {
  createPublicReadOrder,
  withPublicReadOrder,
} from '../dist/working-dir/public-read-order.js';
import { TOOL_DEFS } from '../dist/tools/perform-action.js';

const origin = 'https://journal.example',
  listing = origin + '/search?q=north';
const spec = {
  collection: 'stories',
  container: '#results',
  links: 'a.story',
  url_field: 'url',
  label_field: 'headline',
  detail_fields: { published: '/datePublished' },
};
const anchor = (id) => '<a class="story" href="/story/' + id + '"> Story ' + id + ' </a>';
const doc = (url, body) => ({
  url,
  status: 200,
  method: 'GET',
  isNavigation: true,
  timestamp: 42,
  headers: {},
  postData: null,
  responseBody: body,
  responseBodyFormat: 'text',
  responseMimeType: 'text/html',
});
const link = (id) => origin + '/story/' + id;
function records() {
  return [
    doc(
      listing,
      '<a href="/other">Elsewhere</a><main id="results">' + anchor('b') + anchor('a') + '</main>',
    ),
    ...['a', 'b'].map((id, index) => ({
      ...doc(link(id), '<h1>Story</h1>'),
      observed_public_fields: [
        {
          example_index: 0,
          script_index: 0,
          fields: { published: '/datePublished' },
          values: { published: '2026-01-0' + (index + 1) },
        },
      ],
    })),
  ];
}
const read = (docs) => observedListingRows(parseObservedRows(spec), origin, docs, listing).stories;

test('listing order binds each independently observed value to its exact linked document', () => {
  const docs = records();
  assert.deepEqual(
    read(docs).map((r) => [r.url, r.published]),
    [
      [link('b'), '2026-01-02'],
      [link('a'), '2026-01-01'],
    ],
  );
  docs[2].observed_public_fields[0].fields.published = '/dateModified';
  assert.throws(() => read(docs), /1 of 2/);
  assert.throws(() => read([docs[0]]), /2 of 2/);
});
test('blocked, private, redirected, superseded and incomplete documents cannot provide a result', () => {
  for (const changed of [
    { status: 403 },
    { responseSetCookie: true },
    { setCookieNames: ['test'] },
    { headers: { Cookie: 'test' } },
    { redirectUrl: origin },
    { redirected: true },
    { postData: 'x' },
  ]) {
    const docs = records();
    assert.throws(() => read([...docs, { ...docs[2], ...changed }]), /missing/);
    assert.throws(() => read([...docs, { ...docs[0], ...changed }]), /anonymous HTML/);
  }
  const docs = records();
  docs[0].responseBody_truncated = true;
  assert.throws(() => read(docs), /clipped listing/);
  docs[0].observed_public_listing = { container: '#other', links: spec.links, anchors: [] };
  assert.throws(() => read(docs), /clipped listing/);
});
test('row eligibility is checked before suggesting a clipped-document recovery', () => {
  for (const [change, reason] of [
    [{ responseSetCookie:true }, /response set a cookie/],
    [{ setCookieNames:['private-cookie-name'] }, /response set a cookie/],
    [{ headers:{ Authorization:'private' } }, /anonymous request headers/],
    [{ status:403 }, /did not return HTTP 200/],
    [{ redirected:true }, /navigation was redirected/],
    [{ responseBodyFormat:'base64' }, /HTML text body/],
  ]) {
    const docs = records();
    Object.assign(docs[0], change, {responseBody_truncated:true});
    assert.throws(() => read(docs), error => {
      assert.match(error.message, reason);
      assert.doesNotMatch(error.message, /while .*open|private-cookie-name/);
      return true;
    });
  }
});
test('row selection rejects ambiguous or unsafe assignments instead of dropping rows', () => {
  const d = records();
  for (const html of [
    anchor('a') + anchor('a'),
    '<a class="story" href="https://other.example/a">External</a>',
    '<a class="story" href="/a?token=id">Private</a>',
    '<form>' + anchor('a') + '</form>',
  ]) {
    assert.throws(() =>
      read([{ ...d[0], responseBody: '<main id="results">' + html + '</main>' }, ...d.slice(1)]),
    );
  }
  assert.throws(() => parseObservedRows({ ...spec, url_field: 'published' }), /distinct/);
  assert.throws(() => parseObservedRows({ ...spec, links: 'a:has(script)' }), /selector/);
  assert.throws(
    () => parseObservedRows({ ...spec, detail_fields: { published: '/token' } }),
    /public detail/,
  );
});
test('a selected list is bound to one navigation and never journals a changed or private page', async () => {
  const docs = records();
  docs[0].responseBody_truncated = true;
  const order = createPublicReadOrder(
    'journal',
    { search: [{ q: 'north' }] },
    listing,
    'Read headlines',
  );
  const session = {
    platform: order.platform,
    graph: 'discover',
    publicReadOrderKey: order.key,
    publicReadOrderOrigin: origin,
    domNavigations: [{ url: listing }],
  };
  const sample = { url: listing, anchors: [{ url: link('a'), label: 'Story a' }] };
  const driver = {
    getUrl: async () => listing,
    getInterceptedRequests: async () => docs,
    evaluateExpression: async () => sample,
  };
  const retain = () =>
    retainClippedListing(session, driver, order, parseObservedRows(spec), [listing], docs);
  await retain();
  assert.deepEqual(listingForCapture(session, docs[0]).anchors, sample.anchors);
  assert.equal(listingForCapture(session, { ...docs[0], timestamp: 43 }), undefined);
  assert.equal(
    listingForCapture(session, { ...docs[0], headers: { Authorization: 'x' } }),
    undefined,
  );
  delete session.publicListingObservations;
  driver.getInterceptedRequests = async () => [{ ...docs[0], timestamp: 43 }];
  await assert.rejects(retain(), /changed/);
  assert.equal(session.publicListingObservations, undefined);
});
test('offline coverage reports each input separately and makes no browser call', async () => {
  const order = createPublicReadOrder(
    'journal',
    { search: [{ q: 'north' }, { q: 'south' }] },
    origin,
    'Read headlines',
  );
  const tool = TOOL_DEFS.find((t) => t.name === 'get_network_log');
  const args = {
    session_id: 'saved_order',
    public_read_rows: spec,
    public_read_urls: [listing, origin + '/search?q=south'],
  };
  const result = await withPublicReadOrder({ ...order, captures: records }, () =>
    tool.handler(args),
  );
  assert.deepEqual(result.ordered_row_evidence[0], {
    example_index: 0,
    status: 'observed',
    rows: 2,
  });
  assert.match(result.ordered_row_evidence[1].reason, /missing the listing/);
});

test('a first ordered listing generates a single-document reader and keeps detail traffic subject to review', async () => {
  const { discoverObservedPage } =
    await import('../dist/factory/public-package/discovered-page.js');
  const order = createPublicReadOrder(
    'journal',
    { search: [{ q: 'north' }, { q: 'south' }] },
    listing,
    'Read result titles and links',
  );
  const docs = records();
  docs.push({
    ...docs[0],
    url: origin + '/search?q=south',
    responseBody: '<div id="results">' + anchor('c') + '</div>',
  });
  const template = origin + '/search?q={{q}}';
  const result = discoverObservedPage(order, template, docs, {
    selection: { ...spec, detail_fields: {} },
  });
  const review = result.draft.review.capabilities.search;
  assert.equal(review.contract.max_target_requests_per_call, 1);
  assert.equal(review.contract.browser_resources.egress_rules.length, 1);
  assert.doesNotMatch(result.strategy.prerequisites[0].expression, /fetch\s*\(/);
  assert.deepEqual(
    result.draft.examples.map((e) => e.data.stories.map((r) => r.url)),
    [[link('b'), link('a')], [link('c')]],
  );
  assert.throws(
    () => discoverObservedPage(order, template, docs, { selection: spec }),
    /reviewed anonymous browser route/,
  );
});

test('complete captured JSON-LD binds dates to each document without live field calls', () => {
  const docs = records();
  const script = (o) => '<script type="application/ld+json">' + JSON.stringify(o) + '</script>';
  for (const [index, d] of docs.slice(1).entries()) {
    delete d.observed_public_fields;
    d.responseBody =
      script({ '@type': 'NewsArticle', url: origin + '/unrelated', datePublished: 'old' }) +
      script({
        '@type': 'NewsArticle',
        mainEntityOfPage: { '@id': d.url + '#page' },
        datePublished: String(index + 1),
        dateModified: 'later',
      });
  }
  assert.deepEqual(
    read(docs).map((row) => row.published),
    ['2', '1'],
  );
  docs[2].responseBody += docs[2].responseBody;
  assert.throws(() => read(docs), /missing/);
  const chosen = parseObservedRows({ ...spec, detail_script_index: 1 });
  docs[2].responseBody_truncated = true;
  assert.deepEqual(
    observedListingRows(chosen, origin, docs, listing).stories.map((row) => row.published),
    ['2', '1'],
  );
  docs[2].responseBody =
    script({ '@type': 'BreadcrumbList' }) +
    '<script type="application/ld+json">{"datePublished":"invented"}';
  assert.throws(() => observedListingRows(chosen, origin, docs, listing), /missing/);
});

test('save arguments are offered only for an unambiguous whole-slot address mapping', async () => {
  const { inferObservedPageUrl } = await import('../dist/factory/public-package/discovered-page.js');
  const examples = [{q:'ice cream', page:1},{q:'blå', page:2}];
  const urls = [origin+'/one/1?q=ice%20cream',origin+'/one/2?q=bl%C3%A5'];
  assert.equal(inferObservedPageUrl(origin,urls,examples),origin+'/one/{{page}}?q={{q}}');
  assert.equal(inferObservedPageUrl(origin,urls,[{q:'north',page:1},{q:'south',page:2}]),undefined);
  assert.equal(inferObservedPageUrl(origin,[origin+'/a',origin+'/b'],[{a:'a',b:'a'},{a:'b',b:'b'}]),undefined);
  assert.equal(inferObservedPageUrl(origin,[origin+'/item-1',origin+'/item-2'],[{id:1},{id:2}]),undefined);
  assert.equal(inferObservedPageUrl(origin,[origin+'/p/1',origin+'/p/2'],[{page:1,q:'same'},{page:2,q:'same'}]),undefined);
});

test('shared directory evidence binds the public fields and recorded scope to each row', () => {
  const directory = {
    row: 'li', input: 'town', fields: {address: '.address'},
    match_field: 'address', match: 'ends_with_words',
  };
  const selection = {...spec, directory, detail_fields:{}};
  const sample = {
    container: spec.container, links:spec.links, example_index:0, selection,
    directory_inputs:['Umeå','Sala'], anchors:[
      {url:link('north'),label:'North',fields:{address:'Vägen 1, Umeå'}},
      {url:link('sala'),label:'Sala',fields:{address:'Umeågatan 7, Sala'}},
      {url:link('other'),label:'Other',fields:{address:'Vägen 1, Uppsala'}},
    ],
  };
  const captured = {...doc(listing,'<main>'),responseBody_truncated:true,observed_public_listing:sample};
  const readTown = town => observedListingRows(parseObservedRows(selection),origin,[captured],listing,undefined,{town}).stories;
  assert.deepEqual(readTown('Sala').map(r=>r.address),['Umeågatan 7, Sala']);
  assert.deepEqual(readTown('Umeå').map(r=>r.address),['Vägen 1, Umeå']);
  assert.throws(()=>readTown('Uppsala'), /recorded for this input/);
  assert.throws(()=>read([captured]), /clipped listing/);
  sample.anchors[0].fields.extra = 'not a declared field';
  assert.throws(()=>readTown('Umeå'), /bounded public text fields/);
});

test('search cards bind local text and lists to each linked record with explicit cardinality', () => {
  const cards = { ...spec, detail_fields:{}, links:'.title a', cards:{row:'li', fields:{
    price:{selector:'.price'}, tags:{selector:'.tags span', multiple:true}, note:{selector:'.note',optional:true}
  }}};
  const card = (id,extra='') => '<li><div class="title">'+anchor(id)+anchor(id)+'</div><div class="price">$'+id+
    '<i hidden>secret</i></div><div class="tags"><span>one</span><span>two</span></div>'+extra+'</li>';
  const rows = list => observedListingRows(parseObservedRows(cards),origin,[doc(listing,'<ul id="results">'+list+'</ul>')],listing).stories;
  assert.deepEqual(rows(card('a')+card('b','<span class="note">offer</span>')).map(r=>[r.headline,r.price,r.tags,r.note]),
    [['Story a','$a',['one','two'],''],['Story b','$b',['one','two'],'offer']]);
  for (const html of [card('a').replace('class="tags"','class="none"'),card('a','<span class="price">different</span>'),
    card('a','<ul>'+card('b')+'</ul>'),card('a','<div class="title">'+anchor('b')+'</div>')]) assert.throws(()=>rows(html));
  for(const fields of [{url:{selector:'.price'}},{price:{selector:'.price',foo:true}},{token:{selector:'.price'}},
    {price:{selector:'.price:not(.hidden)'}},{price:{selector:'.price',multiple:'no'}}])
    assert.throws(()=>parseObservedRows({...cards,cards:{row:'li',fields}}));
  assert.throws(() => observedListingRows(parseObservedRows(cards), origin,
    [doc(listing,'<div hidden><ul id="results">'+card('a')+'</ul></div>')], listing), /visible results container/);
  const sample = { label:'Story a',url:link('a'), card_fields:{price:'$a',tags:['one'],note:''} };
  const clipped = {...doc(listing,''),responseBody_truncated:true,observed_public_listing:{
    container:'#results',links:'.title a',selection:cards,anchors:[sample],example_index:0}};
  assert.equal(observedListingRows(parseObservedRows(cards),origin,[clipped],listing).stories[0].tags[0],'one');
  assert.throws(()=>observedListingRows(parseObservedRows({...cards,cards:{...cards.cards,row:'article'}}),origin,[clipped],listing),/clipped/);
  sample.card_fields.tags=['[REDACTED]'];
  assert.throws(()=>observedListingRows(parseObservedRows(cards),origin,[clipped],listing),/invalid card/);
});

test('an automatically derived search rejects the same ordered links at distinct query URLs', async () => {
  const {discoverObservedPage} = await import('../dist/factory/public-package/discovered-page.js');
  const order = createPublicReadOrder('journal',{search_news:[{q:'north'},{q:'south'}]},listing,'Read search headlines.');
  const template = origin+'/search?q={{q}}';
  const pages = (first,second) => [first,second].map((records,i) =>
    doc(i ? origin+'/search?q=south' : listing,'<main id="results">'+records+'</main>'));
  const selection = {...spec,detail_fields:{}};
  const initial = anchor('a')+anchor('b');
  for (const other of [initial,initial.replaceAll('Story','Latest')]) {
    assert.throws(()=>discoverObservedPage(order,template,pages(initial,other),{selection}),/same detail links in the same order/);
  }
  assert.ok(discoverObservedPage(order,template,pages(initial,anchor('a')+anchor('c')),{selection}).strategy);
});

test('cards can bind the headline to a visible element inside the detail link', () => {
  const selection = {...spec, detail_fields:{}, cards:{row:'article', label_selector:'h3', fields:{}}};
  const read = (html, change = {}) => observedListingRows(parseObservedRows(selection),origin,
    [{...doc(listing,'<main id="results"><article>'+html+'</article></main>'),...change}],listing);
  const card = '<a class="story" href="/story/a" aria-label="Full story"><span>Member</span><h3>Forecast</h3><p>Story summary</p></a>';
  assert.deepEqual(read(card).stories,[{url:link('a'),headline:'Forecast'}]);
  for (const html of [
    card.replace('<h3>','<h3 hidden>'), card.replace('<h3>','<h3>Other</h3><h3>'),
    card.replace('<h3>Forecast</h3>','')+'<h3>Outside link</h3>', card.replace('Forecast',''),
  ]) assert.throws(()=>read(html));
  assert.throws(()=>read(card,{responseSetCookie:true}),/cookie/);
  const clipped = {responseBody_truncated:true,observed_public_listing:{
    example_index:0, container:'#results', links:'a.story',selection,
    anchors:[{url:link('a'),label:'Forecast',card_fields:{}}]}};
  assert.equal(read(card,clipped).stories[0].headline,'Forecast');
  assert.throws(()=>read(card,{...clipped,observed_public_listing:{...clipped.observed_public_listing,
    selection:{...selection,cards:{...selection.cards,label_selector:'p'}}}}),/clipped/);

  assert.throws(()=>parseObservedRows({...selection,cards:{...selection.cards,label_selector:'h3, script'}}));
});

test('external citation links are optional row values and cannot authorize detail requests', () => {
  const selection = {...spec, detail_fields:{}, return_external_links:true};
  const publisher = 'https://press.example/articles/news';
  const recordWith = href => doc(listing, '<main id="results"><a class="story" href="' + href + '">Report</a></main>');
  const rows = href => observedListingRows(parseObservedRows(selection),origin,[recordWith(href)],listing).stories;
  assert.deepEqual(rows(publisher),[{headline:'Report',url:publisher}]);
  const uuid = '12121212-3434-4567-89ab-123456789abc';
  const post = publisher + '?post=' + uuid;
  assert.deepEqual(rows(post), [{headline:'Report',url:post}]);
  assert.throws(()=>rows(publisher+'?session=hidden-test-value'),error=>{
    assert.match(error.message,/row 1.*unsupported query/);
    assert.doesNotMatch(error.message,/hidden-test-value|session=/);
    return true;
  });
  for (const href of [post+'&token=x', post+'#', post+'&post='+uuid, publisher+'?post=private',
    publisher+'?token='+uuid, publisher+'?%70ost='+uuid, publisher+'?']) {
    assert.throws(()=>rows(href), /nonpublic.*row 1/);
  }
  assert.throws(()=>observedListingRows(parseObservedRows({...selection,return_external_links:false}),origin,[recordWith(publisher)],listing),/nonpublic/);
  assert.throws(()=>parseObservedRows({...spec,return_external_links:true}),/without linked detail reads/);
  for (const url of ['http://press.example/a','https://user@press.example/a','https://press.example/a?token=abc',
    'https://press.example/a#b','https://press.example:3000/a','https://127.0.0.1/a','https://localhost/a',
    'https://secret.internal/a','https://[::1]/a','javascript:alert(1)']) {
    assert.throws(()=>rows(url),/nonpublic/,url);
  }
});

test('a bounded data attribute can distinguish citation rows inside the same story', () => {
  const record = doc(listing,'<main id="results"><div data-testid="articleLink"><a class="story" href="https://press.example/news">News</a><span>Press</span></div>' +
    '<div data-testid="articleLink" class="row_promoted"><a class="story" href="/buy">Buy</a><span>Ad</span></div></main>');
  const selection = {...spec,return_external_links:true,detail_fields:{},cards:{row:'div[data-testid="articleLink"]:not([class*="_promoted"])',fields:{publisher:{selector:'a + span'}}}};
  assert.deepEqual(observedListingRows(parseObservedRows(selection),origin,[record],listing).stories,
    [{headline:'News',url:'https://press.example/news',publisher:'Press'}]);
  for(const row of ['div[data-testid*="news"]','div[data-id="x"],a','[href="x"]','[data-id="x y"]']) {
    assert.throws(()=>parseObservedRows({...selection,cards:{...selection.cards,row}}));
  }
});

test('a citation preview is compared only with actual anchor hrefs in eligible source HTML', () => {
  const href='https://press.example/news', other='https://other.example/story';
  const page=doc(listing,'<main><a href="'+href+'">News</a><script type="text/json">{"href":"'+other+'"}</script></main>');
  const preview=[{href},{href},{url:other}];
  assert.deepEqual(capturedCitationLinks(page,origin,preview),{matched:1,previewed:2});
  assert.equal(capturedCitationLinks(page,origin,[{href:other}]),undefined);
  assert.equal(capturedCitationLinks({...page,setCookieNames:['fixture']},origin,preview),undefined);
  assert.equal(capturedCitationLinks({...page,url:'https://another.example/story'},origin,preview),undefined);
  assert.equal(capturedCitationLinks(doc(listing,'<script>const url="'+href+'"</script>'),origin,preview),undefined);
});

test('separate citation labels may reference the same URL, while repeated identical citations are rejected', () => {
  const url='https://press.example/live', row=label=>'<a class="story" href="'+url+'">'+label+'</a>';
  const read=labels=>observedListingRows(parseObservedRows({...spec,return_external_links:true,detail_fields:{}}),
    origin,[doc(listing,'<main id="results">'+labels.map(row).join('')+'</main>')],listing).stories;
  assert.deepEqual(read(['First update','Later update']).map(r=>r.url),[url,url]);
  assert.throws(()=>read(['First update','First update']),/repeated/);
});

test('archive recovery requires an explicit publisher mapping and preserves the noted promotional filter', () => {
  const page=doc(listing,'<main><div data-kind="source"><a href="https://press.example/news"><span>News</span></a><div>Press</div></div>' +
    '<div data-kind="source" class="type_ad"><a href="https://press.example/promo"><span>Headline</span></a><div>Advertiser</div></div></main>');
  const note='Each div[data-kind="source"] has a title link followed by a sibling div holding the publisher. Exclude promotions via :not([class*="_ad"]).';
  const choices=archivedCitationChoices(page,origin,[note]);
  assert.equal(choices.length,1);assert.deepEqual(choices[0].publishers,['Press']);
  assert.deepEqual(archivedCitationChoices(page,origin,[note.replace('sibling','separate')]),[]);
  assert.deepEqual(archivedCitationChoices(page,origin,[note.slice(0,note.indexOf(':not'))]),[]);
  assert.deepEqual(archivedCitationChoices({...page,responseBody_truncated:true},origin,[note]),[]);
  assert.deepEqual(archivedCitationChoices({...page,setCookieNames:['example']},origin,[note]),[]);
});

test('a complete browser preview must equal every source row in the captured document', () => {
  const expression = 'document.querySelectorAll(\'div[data-kind="source"]\')';
  const preview = ['First', 'Second'].map((title, index) => ({
    href: 'https://press.example/item-' + index, title, publisher: 'Press',
  }));
  const html = preview.map(({href, title}) =>
    '<div data-kind="source"><a href="' + href + '">' + title + '</a><span>Press</span></div>'
  ).join('');
  const page = doc(listing, html);
  const check = (rows, capture = page) => matchCitationPreview(capture, origin, expression, rows);
  assert.equal(check(preview)?.cards.row, 'div[data-kind="source"]');
  assert.equal(check(preview.slice(1)), undefined);
  assert.equal(check([...preview].reverse()), undefined);
  assert.equal(check([preview[0], {...preview[1], publisher:'Incorrect'}]), undefined);
  assert.equal(check(preview, {...page, setCookieNames:['session']}), undefined);
});

test('a public record title diagnostic needs a complete real title, even in a clipped document', () => {
  const read = (html, extra) => capturedPublicDocumentTitle({...doc(listing,html), ...extra},origin);
  const title = '<title>undefined - fixtures</title>';
  assert.equal(read(title,{responseBody_truncated:true}),'undefined - fixtures');
  assert.equal(read('<script>"'+title+'"</script>'),undefined);
  assert.equal(read('<title>undefined behavior in C</title>'),'undefined behavior in C');
  assert.equal(read('<title>Arsenal – Fixtures</title>'),'Arsenal – Fixtures');
  assert.equal(read('<title>null - partial'),undefined);
  assert.equal(read(title,{setCookieNames:['session']}),undefined);
});

test('an ordered query exposes an unusable capture even when its article titles differ from the search text', async () => {
  const session = {graph:'discover', publicReadOrderKey:'key', publicReadOrderOrigin:origin,
    publicReadExamples:{search:[{query:'north'},{query:'south'}]}};
  let reads = 0;
  const driver = {async getInterceptedRequests() {
    reads++;
    return [{isNavigation:true,method:'GET',url:listing,status:200,headers:{},setCookieNames:['visitor'],
      responseMimeType:'text/html',responseBodyFormat:'text',responseBody:'<main>Public headlines</main>'}];
  }};
  const hint = await capturedSearchEvidence(driver,session,listing,[]);
  assert.equal(hint.document,'anonymous_listing_unavailable');
  // An older capture without the browser's request confirmation.
  assert.equal(hint.reason,'the response set a cookie and the browser did not confirm that the request carried none');
  for (const [state,url] of [[session,origin+'/'],[session,origin+'/search?q=unknown'],
    [session,listing+'&other=south'],[{...session,identity:'member'},listing],
    [{...session,originBlockedObservations:[{}]},listing]]) {
    assert.equal(await capturedSearchEvidence(driver,state,url,[]),undefined);
  }
  assert.equal(reads,1);
});


test('a public response setting a cookie to a credential-free request is anonymous row evidence',()=>{
  const url=origin+'/list';
  const captured={...doc(url,'<main>'+anchor('a')+'</main>'),responseSetCookie:true,documentCredentialHeaders:'absent',
    observed_public_listing:{container:'main',links:'a.story',anchors:[{label:'Rendered story',url:link('rendered')}]}};
  const spec=parseObservedRows({collection:'stories',container:'main',links:'a.story',label_field:'title',url_field:'url',detail_fields:{}});
  const read=changes=>observedListingRows(spec,origin,[{...captured,...changes}],url);
  assert.deepEqual(read({}).stories,[{title:'Story a',url:link('a')}]);
  // The rendered observation of a clipped listing counts as it would without the cookie.
  assert.deepEqual(read({responseBody_truncated:true}).stories,[{title:'Rendered story',url:link('rendered')}]);
  assert.deepEqual(read({responseSetCookie:undefined,setCookieNames:['visitor'],responseBody_truncated:true}).stories,
    [{title:'Rendered story',url:link('rendered')}]);
  assert.throws(()=>read({responseBody_truncated:true,observed_public_listing:undefined}),/clipped listing/);
  for(const changes of [{documentCredentialHeaders:'present'},{documentCredentialHeaders:'unconfirmed'},
    {documentCredentialHeaders:undefined},{headers:{Authorization:'redacted'}},{headers:{Cookie:'redacted'}},
    {redirectUrl:origin+'/other'},{responseMimeType:'application/json'}]){
    assert.throws(()=>read(changes),/successful anonymous HTML/);
  }
});
