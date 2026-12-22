// A schema can say that a field names a private person, or that the capability
// never hands it out. These pin what the runtime does with each marking.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  parseJsonSchema,
  conformToJsonSchema,
  personalFieldPaths,
  redactPersonal,
} = require('../dist/public/contracts/json-schema.js');

const REVIEWS = {
  type: 'object',
  properties: {
    app: { type: 'string' },
    reviews: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          author: { type: 'string', nullable: true, privacy: 'personal' },
          author_id: { type: 'string', privacy: 'withheld' },
          rating: { type: 'integer' },
        },
        required: ['rating'],
        additionalProperties: false,
      },
    },
  },
  required: ['app', 'reviews'],
  additionalProperties: false,
};

test('a schema without the keyword parses to exactly what it did before', () => {
  const parsed = parseJsonSchema({ type: 'string', maxLength: 10 });
  assert.deepEqual(parsed, {
    type: 'string',
    nullable: false,
    minLength: null,
    maxLength: 10,
    enum: null,
  });
  assert.ok(!Object.hasOwn(parsed, 'privacy'));
});

test('the keyword is kept on the field it is set on', () => {
  const row = parseJsonSchema(REVIEWS).properties.reviews.items.properties;
  assert.equal(row.author.privacy, 'personal');
  assert.equal(row.author_id.privacy, 'withheld');
  assert.ok(!Object.hasOwn(row.rating, 'privacy'));
});

test('any other value for the keyword is refused', () => {
  assert.throws(
    () => parseJsonSchema({ type: 'string', privacy: 'secret' }),
    /privacy: must be "personal" or "withheld"/,
  );
});

test('a withheld field cannot be required', () => {
  assert.throws(
    () =>
      parseJsonSchema({
        type: 'object',
        properties: { id: { type: 'string', privacy: 'withheld' } },
        required: ['id'],
        additionalProperties: false,
      }),
    /must not name a withheld property/,
  );
});

test('a withheld value never reaches the caller, and a personal one does', () => {
  const result = conformToJsonSchema(
    {
      app: 'Example',
      reviews: [
        { author: 'Someone Real', author_id: '10273', rating: 4 },
        { author: null, rating: 2 },
      ],
    },
    parseJsonSchema(REVIEWS),
  );
  assert.deepEqual(result, {
    app: 'Example',
    reviews: [
      { author: 'Someone Real', rating: 4 },
      { author: null, rating: 2 },
    ],
  });
});

test('the personal fields of a result are listed by path', () => {
  assert.deepEqual(personalFieldPaths(parseJsonSchema(REVIEWS)), ['/reviews/*/author']);
  assert.deepEqual(personalFieldPaths(parseJsonSchema({ type: 'string' })), []);
});

test('a copy for someone other than the caller has the personal values replaced', () => {
  const schema = parseJsonSchema(REVIEWS);
  const data = {
    app: 'Example',
    reviews: [
      { author: 'Someone Real', rating: 4 },
      { author: null, rating: 2 },
    ],
  };
  assert.deepEqual(redactPersonal(data, schema), {
    app: 'Example',
    reviews: [
      { author: '[personal]', rating: 4 },
      { author: null, rating: 2 },
    ],
  });
  assert.equal(data.reviews[0].author, 'Someone Real');
  assert.deepEqual(redactPersonal(data, schema, 'Member 1').reviews[0].author, 'Member 1');
});
