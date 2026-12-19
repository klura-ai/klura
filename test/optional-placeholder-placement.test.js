import test from 'node:test';
import assert from 'node:assert/strict';

const { findUnsatisfiedPlaceholders } = await import('../dist/tools/save-strategy.js');

test('an optional value counts as droppable only where the executor can omit it', () => {
  const params = { category: { kind: 'text', example: 'boardgame' }, page: { kind: 'number', optional: true } };
  const inQuery = { strategy: 'fetch', method: 'GET', baseUrl: 'https://example.test',
    endpoint: '/browse/{{category}}?page={{page}}', notes: { params } };
  assert.deepEqual([...findUnsatisfiedPlaceholders(inQuery, { category: 'boardgame' })], []);
  const inPath = { ...inQuery, endpoint: '/{{category}}/browse/page/{{page}}' };
  assert.deepEqual([...findUnsatisfiedPlaceholders(inPath, { category: 'boardgame' })], ['page']);
  const inBody = { strategy: 'fetch', method: 'POST', baseUrl: 'https://example.test', endpoint: '/graphql',
    body: { variables: '{"hasDeeplinkAdID":{{page}}}' }, notes: { params } };
  assert.deepEqual([...findUnsatisfiedPlaceholders(inBody, {})], ['page']);
});
