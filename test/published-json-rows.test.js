import test from 'node:test';
import assert from 'node:assert/strict';
import {
  publishedRowCandidates,
  jsonRowsReader,
  parseJsonRows,
} from '../dist/response/published-json-rows.js';

const pages = ['first', 'second'].map((shelf) => ({
  input: { shelf },
  url: 'https://example.org/' + shelf,
}));
const source = { name: '__STATE__', kind: 'json_string_assignment' };
const spec = {
  source,
  items: '/rows',
  collection: 'books',
  fields: { title: '/name', published: { pointer: '/edition/time', format: 'unix_ms' } },
};
function capture(page, script) {
  return {
    ...page,
    method: 'GET',
    isNavigation: true,
    headers: {},
    status: 200,
    responseBodyFormat: 'text',
    responseMimeType: 'text/html',
    responseBody: script,
  };
}
const payload = (i) => ({
  rows: [{ name: 'Book ' + i, edition: { time: 172800000 * i }, api_token: 'irrelevant' }],
});
const script = (i) =>
  '<script>__STATE__ = ' + JSON.stringify(JSON.stringify(payload(i))) + ';</script>';
const docs = pages.map((p, i) => capture(p, script(i)));
test('a named assignment reports public paths and returns every chosen scalar with the requested units', () => {
  assert.deepEqual(
    publishedRowCandidates(
      pages.map((p) => p.url),
      docs,
    ),
    [{ source, items: '/rows', fields: ['/name', '/edition/time'] }],
  );
  const { examples } = jsonRowsReader(spec, pages, docs);
  assert.deepEqual(
    examples.map((ex) => ex.data.books),
    [
      [{ title: 'Book 0', published: '1970-01-01T00:00:00.000Z' }],
      [{ title: 'Book 1', published: '1970-01-03T00:00:00.000Z' }],
    ],
  );
  for (const format of ['date', 'ISO'])
    assert.throws(() => parseJsonRows({ ...spec, fields: { date: { pointer: '/x', format } } }));
  for (const pointer of [
    '/token',
    '/nested/password',
    '/__proto__/a',
    '/constructor/prototype',
    '/a~2b',
  ])
    assert.throws(() => parseJsonRows({ ...spec, fields: { field: pointer } }));
});
test('newer denied, partial or personal responses supersede a previously usable capture', () => {
  for (const changed of [
    { responseBody_truncated: true },
    { status: 403 },
    { headers: { cookie: 'x' } },
    { responseSetCookie: true },
    { redirected: true },
    { responseBodyFormat: 'base64' },
  ]) {
    const rows = [...docs, { ...docs[0], ...changed }];
    assert.throws(() => jsonRowsReader(spec, pages, rows), /complete anonymous HTML/);
    assert.deepEqual(
      publishedRowCandidates(
        pages.map((p) => p.url),
        rows,
      ),
      [],
    );
  }
});
test('reject duplicate sources, trailing executable code, missing fields, and protected results', () => {
  for (const changed of [
    script(0) + script(1),
    script(0).replace(';</script>', '; otherCode()</script>'),
    script(0).replace('Book 0', '[REDACTED]'),
    script(0).replace('name', 'surname'),
    '<script src="/state.js">' + script(0).slice(8),
  ]) {
    assert.throws(() => jsonRowsReader(spec, pages, [...docs, capture(pages[0], changed)]));
  }
  assert.throws(
    () =>
      jsonRowsReader(spec, pages, [
        ...docs,
        capture(pages[0], '<script>__STATE__ = invalidSecretMarker</script>'),
      ]),
    (error) =>
      error.message.includes('invalid JSON') && !error.message.includes('invalidSecretMarker'),
  );
});

test('localized amounts have the same units and punctuation in discovery and in the installed expression', () => {
  const settings = {source:{kind:'json_script',name:'catalog'},items:'/rows',collection:'homes',
    fields:{price:{pointer:'/p',format:'decimal_comma',units:['€']},area:{pointer:'/a',format:'decimal_point',units:['sqft']}}};
  const values=[{p:'€ 275.000,50',a:'1,250.5 sqft'},{p:'da 250.000 €',a:'5-10 sqft'},{p:25,a:null}];
  const block={id:'catalog',type:'application/json',textContent:JSON.stringify({rows:values})};
  const html='<script id="catalog" type="application/json">'+block.textContent+'</script>';
  const read=jsonRowsReader(settings,pages,pages.map(p=>capture(p,html)));
  const expected={homes:[{price:275000.5,area:1250.5},{price:null,area:null},{price:25,area:null}]};
  assert.deepEqual(read.examples.map(e=>e.data),[expected,expected]);
  assert.deepEqual(Function('document','return '+read.expression)({querySelectorAll:()=>[block]}),expected);
  for(const units of [['x.*'],['m²','m²'],[''],['€','m','g','mg','kg']])
    assert.throws(()=>parseJsonRows({...settings,fields:{price:{pointer:'/p',format:'decimal_comma',units}}}));
});

test('a keyed group and its numeric field choices survive shuffled results and guarded ranges', () => {
  const block=(groups)=>'<script id="catalog" type="application/json">'+JSON.stringify({cache:groups})+'</script>';
  const irrelevant={queryKey:['sidebar'],state:{message:'sidebar'}};
  const offers={queryKey:['offers'],state:{records:[
    {price:{value:'€ 275.000,50'},units:[{area:'55,5 m²'}]},
    {price:{value:'€ 275.000',min:'200.000'},units:[{area:'50–65 m²'}]},
  ]}};
  const d=[capture(pages[0],block([irrelevant,offers])),capture(pages[1],block([offers,irrelevant]))];
  const group={groups:'/cache',key:'/queryKey/0',equals:'offers'};
  const choices=publishedRowCandidates(pages.map(p=>p.url),d);
  const list=choices.find(c=>c.group?.equals==='offers' && c.items==='/state/records');
  assert.deepEqual(list.group,group);
  assert.deepEqual(list.numeric_fields,[
    {pointer:'/price/value',format:'decimal_comma',units:['€'],null_if_present:['/price/min']},
    {pointer:'/units/0/area',format:'decimal_comma',units:['m²']},
  ]);
  assert.deepEqual(list.numeric_examples, pages.map((_,example_index) => ({
    example_index, bounds_seen:['/price/min'], rows:[
      {'/price/value':275000.5,'/units/0/area':55.5},
      {'/price/value':null,'/units/0/area':null},
    ],
  })));
  const noBound = structuredClone(offers);
  delete noBound.state.records[1].price.min;
  const mixed = publishedRowCandidates(pages.map(p=>p.url), [d[0],capture(pages[1],block([noBound]))])
    .find(c=>c.group?.equals==='offers');
  assert.deepEqual(mixed.numeric_examples[1].bounds_seen,[]);
  assert.equal(mixed.numeric_examples[1].rows[1]['/price/value'],275000);
  const spec={source:list.source,group:list.group,items:list.items,collection:'homes',
    fields:{price:{...list.numeric_fields[0],null_if_present:['/price/min','/price/max']},area:list.numeric_fields[1]}};
  const read=jsonRowsReader(spec,pages,d);
  const omitted = structuredClone(spec);
  delete omitted.fields.price.units;
  delete omitted.fields.area.units;
  const inferred=jsonRowsReader(omitted,pages,d);
  assert.deepEqual(inferred.examples,read.examples);
  assert.equal(inferred.expression,read.expression);
  const explicit=structuredClone(omitted);
  explicit.fields.price.units=[];
  assert.equal(jsonRowsReader(explicit,pages,d).examples[0].data.homes[0].price,null);
  assert.equal(jsonRowsReader(omitted,pages.slice(0,1),d).examples[0].data.homes[0].price,null);
  const incompatible=structuredClone(omitted);
  incompatible.fields.price.format='decimal_point';
  assert.equal(jsonRowsReader(incompatible,pages,d).examples[0].data.homes[0].price,null);


  assert.deepEqual(read.examples[1].data,{homes:[{price:275000.5,area:55.5},{price:null,area:null}]});
  for (const changed of [[irrelevant],[offers,offers]]) assert.throws(()=>jsonRowsReader(spec,pages,[d[0],capture(pages[1],block(changed))]),/exactly one/);
  assert.throws(()=>parseJsonRows({...spec,group:{...group,key:'/password'}}));
  assert.throws(()=>parseJsonRows({...spec,fields:{n:{...spec.fields.price,null_if_present:['/token']}}}));
  const ambiguous=structuredClone(offers); ambiguous.state.records[0].price.value='€ 275.000';
  const uncertain=publishedRowCandidates(pages.map(p=>p.url),[d[0],capture(pages[1],block([ambiguous]))]);
  assert.ok(!uncertain.find(c=>c.group?.equals==='offers').numeric_fields.some(h=>h.pointer==='/price/value'));
});
