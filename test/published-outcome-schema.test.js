// A package signs its result schema from one or two discovery observations.
// Those cannot tell which descriptive values the site always publishes, so a
// descriptive leaf is signed optional and nullable while identity, echoed
// inputs, asserted fields and row lists stay strict. These tests pin both
// halves against the contract validator a consumer runs on every call.

import test from 'node:test';
import assert from 'node:assert/strict';

const { inferPublishedOutcomeSchema, inferOutcomeSchema } =
  await import('../dist/factory/public-package/outcome-shape.js');
const { parseJsonSchema, validateJsonSchema } =
  await import('../dist/public/contracts/json-schema.js');
const { discoveredReadReview } = await import('../dist/factory/public-package/discovered-read.js');

const validates = (schema, value) =>
  validateJsonSchema(value, parseJsonSchema(schema), 'outcome.output');

test('one sample: descriptive leaves optional and nullable, identity and rows strict', () => {
  const schema = inferPublishedOutcomeSchema([
    {
      input: { query: 'lamp' },
      data: {
        query: 'lamp',
        results: [
          {
            item_id: 'A1',
            url: 'https://shop.example/itm/A1',
            title: 'Desk lamp',
            tags: ['new'],
            shipping: { amount: 4.5, currency: 'EUR' },
            seller: { name: 'north', feedback_percent: 99.1 },
          },
        ],
      },
    },
  ]);
  assert.deepEqual(schema.required, ['query', 'results']);
  assert.equal(schema.properties.query.nullable, undefined, 'an echoed input stays strict');
  assert.equal(schema.properties.results.nullable, undefined, 'the row list stays strict');
  const row = schema.properties.results.items;
  assert.deepEqual(row.required, ['item_id', 'url', 'shipping', 'seller']);
  assert.equal(row.properties.item_id.nullable, undefined);
  assert.equal(row.properties.url.nullable, undefined);
  assert.deepEqual(row.properties.title, { type: 'string', nullable: true });
  assert.deepEqual(row.properties.tags, {
    type: 'array',
    items: { type: 'string' },
    nullable: true,
  });
  assert.deepEqual(row.properties.shipping.required, []);
  assert.deepEqual(row.properties.shipping.properties.amount, { type: 'number', nullable: true });
  assert.deepEqual(row.properties.seller.required, []);
});

test('a later call with a null score or a missing price validates; a missing id does not', () => {
  const detail = inferPublishedOutcomeSchema(
    [{ input: { game_id: 'g1' }, data: { game_id: 'g1', title: 'Quest', metascore: 81 } }],
    ['/game_id'],
  );
  validates(detail, { game_id: 'g2', title: 'Other', metascore: null });
  validates(detail, { game_id: 'g2' });
  assert.throws(() => validates(detail, { title: 'Other', metascore: 70 }), /game_id/);
  assert.throws(() => validates(detail, { game_id: null, title: 'Other' }));
  // Only absence and null are new: a present value keeps its type.
  assert.throws(() => validates(detail, { game_id: 'g2', metascore: 'tbd' }), /number/);

  const listing = inferPublishedOutcomeSchema([
    {
      input: { query: 'lamp' },
      data: { results: [{ id: 'A1', shipping: { amount: 4.5 }, title: 'Lamp' }] },
    },
  ]);
  validates(listing, { results: [{ id: 'B2', shipping: {}, title: null }] });
  assert.throws(() => validates(listing, { results: [{ shipping: {}, title: 'x' }] }), /id/);
  assert.throws(() => validates(listing, { results: null }));
  assert.throws(() => validates(listing, {}), /results/);
});

test('a field an assertion reads stays required even when its name is descriptive', () => {
  const schema = inferPublishedOutcomeSchema(
    [{ input: { code: 'X' }, data: { rows: [{ label: 'a', score: 1 }] } }],
    ['/rows/0/label'],
  );
  const row = schema.properties.rows.items;
  assert.deepEqual(row.required, ['label']);
  assert.equal(row.properties.label.nullable, undefined);
  assert.equal(row.properties.score.nullable, true);
});

test('the strict sampled inference used by readiness checks is unchanged', () => {
  const schema = inferOutcomeSchema({ title: 'Quest', metascore: 81 });
  assert.deepEqual(schema.required, ['title', 'metascore']);
  assert.equal(schema.properties.metascore.nullable, undefined);
});

test('the discovered read contract signs the relaxed schema and keeps its identity check', () => {
  const draft = discoveredReadReview({
    platform: 'games',
    capability: 'get_game',
    origin: 'https://games.example',
    description: 'Read one public game.',
    inputSchema: {
      type: 'object',
      properties: { game_id: { type: 'string' } },
      required: ['game_id'],
      additionalProperties: false,
    },
    examples: [
      { input: { game_id: 'g1' }, data: { game_id: 'g1', title: 'Quest', user_score: 7.9 } },
    ],
    fields: { game_id: '/id', title: '/name', user_score: '/score' },
    projection: { kind: 'body' },
    bodyKind: 'json_object',
    strategyBlock: { strategy_id: 'read_request' },
  });
  const outcome = draft.review.capabilities.get_game.contract.outcomes[0];
  assert.deepEqual(
    outcome.cases[0].assertions.map((a) => a.output_pointer),
    ['/game_id'],
  );
  assert.deepEqual(outcome.output_schema.required, ['game_id']);
  validates(outcome.output_schema, { game_id: 'g2', title: 'Other', user_score: null });
  assert.throws(() => validates(outcome.output_schema, { title: 'Other' }), /game_id/);
});

test('a field null in every example is left unsigned instead of signed as always null', () => {
  const schema = inferPublishedOutcomeSchema([
    {
      input: { name: 'requests' },
      data: { name: 'requests', summary: 'HTTP', author: null, license: { nickname: null } },
    },
  ]);
  assert.equal(Object.hasOwn(schema.properties, 'author'), false);
  assert.equal(Object.hasOwn(schema.properties.license.properties, 'nickname'), false);
  // The strict sample inference keeps the null it saw.
  assert.deepEqual(inferOutcomeSchema({ author: null }).properties.author, { type: 'null' });
});

test('an identifier on a list inside a row is descriptive; on the row it stays required', () => {
  const schema = inferPublishedOutcomeSchema([
    {
      input: { query: 'malaria' },
      data: { works: [{ id: 'W1', title: 'A', authors: [{ id: 'A1', name: 'Ada' }] }] },
    },
  ]);
  const work = schema.properties.works.items;
  assert.deepEqual(work.required, ['id', 'authors']);
  assert.deepEqual(work.properties.authors.items.required, []);
  assert.equal(work.properties.authors.items.properties.id.nullable, true);
  validates(schema, { works: [{ id: 'W2', authors: [{ id: null, name: 'Bo' }] }] });
  assert.throws(() => validates(schema, { works: [{ id: null, authors: [] }] }));
});

test('an object keyed by data is signed as a map of its value type', () => {
  const schema = inferPublishedOutcomeSchema([
    {
      input: { package: 'monolog/monolog' },
      data: {
        name: 'monolog/monolog',
        require: { php: '>=8.1', 'psr/log': '^3.0' },
        metadata: { changelog_uri: 'https://x.example/c', docs: 'https://x.example/d' },
      },
    },
  ]);
  const metadata = { docs: 'https://x.example/d' };
  validates(schema, {
    name: 'monolog/monolog',
    metadata,
    require: { 'ext-ctype': '*', php: '^8' },
  });
  validates(schema, { name: 'monolog/monolog', metadata });
  assert.throws(
    () => validates(schema, { name: 'monolog/monolog', metadata, require: { php: 8 } }),
    /string/,
  );
  // Keys that read as field names stay a record: there is no evidence of a map.
  assert.equal(schema.properties.metadata.additionalProperties, false);
});

test('a consumer leaves out fields the schema does not name and still checks the rest', async () => {
  const { conformToJsonSchema } = await import('../dist/public/contracts/json-schema.js');
  const schema = parseJsonSchema(
    inferPublishedOutcomeSchema([
      {
        input: { name: 'Kiruna' },
        data: { results: [{ id: 1, name: 'Kiruna', admin: { country: 'Sweden' } }] },
      },
    ]),
  );
  const later = {
    generationtime_ms: 0.4,
    results: [{ id: 2, name: 'Kiruna', admin3_id: 9, admin: { country: 'Sweden', code: 'SE' } }],
  };
  assert.deepEqual(conformToJsonSchema(later, schema), {
    results: [{ id: 2, name: 'Kiruna', admin: { country: 'Sweden' } }],
  });
  assert.equal(Object.hasOwn(later.results[0], 'admin3_id'), true, 'the response is not mutated');
  assert.throws(() => conformToJsonSchema({ results: [{ name: 'x' }] }, schema), /id/);
  assert.throws(
    () => conformToJsonSchema({ results: [{ id: 3, name: 7, admin: {} }] }, schema),
    /string/,
  );
  // The strict validator is unchanged.
  assert.throws(() => validateJsonSchema(later, schema), /is not allowed/);
});

test('an identifier inside a sub-object of an identified record is descriptive', () => {
  const schema = inferPublishedOutcomeSchema([
    {
      input: { project: 'a/b' },
      data: { id: 7, name: 'b', license: { key: 'mit', html_url: 'https://x.example/mit' } },
    },
  ]);
  validates(schema, { id: 8, license: { key: 'gpl', html_url: null } });
  assert.throws(() => validates(schema, { name: 'b', license: {} }), /id/);
  // A wrapper has no identifier of its own, so the record inside it keeps its own.
  const wrapped = inferPublishedOutcomeSchema([
    {
      input: { q: 'x' },
      data: { message: { items: [{ DOI: '10.1/x', url: 'https://d.example/x' }] } },
    },
  ]);
  assert.deepEqual(wrapped.properties.message.properties.items.items.required, ['url']);
});

test('three or more same-shaped entries are a map of records, two are fields', () => {
  const cell = (code) => ({ code, label: 'l' });
  const schema = inferPublishedOutcomeSchema([
    {
      input: { table_id: 'T1' },
      data: {
        table_id: 'T1',
        observations: [{ dimensions: { Region: cell('01'), Tid: cell('2024'), Kon: cell('1') } }],
        price: { net: cell('a'), gross: cell('b') },
      },
    },
  ]);
  validates(schema, {
    table_id: 'T2',
    observations: [{ dimensions: { Alder: cell('5'), Tid: { code: '2023', label: null } } }],
    price: { net: {}, gross: {} },
  });
  assert.equal(schema.properties.price.additionalProperties, false);
  assert.throws(
    () =>
      validates(schema, {
        table_id: 'T2',
        observations: [{ dimensions: { Tid: 'x' } }],
        price: { net: {}, gross: {} },
      }),
    /object/,
  );
});
