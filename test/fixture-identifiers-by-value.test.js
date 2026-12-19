import test from 'node:test';
import assert from 'node:assert/strict';

const { identifierFields, matchesIdentifierFields } = await import('../dist/factory/public-package/fixture-identifiers.js');

test('the identifier field is found by value, including a canonical URL', () => {
  // hackernoon: the input slug is published as `slug`, while `story_id` is internal.
  const story = identifierFields({ capability: 'get_story_content', input: { story_id: 'what-happens-next' },
    expected: { data: { story_id: 'a1b2c3', slug: 'what-happens-next' } } });
  assert.deepEqual(story, [['slug', 'what-happens-next']]);
  assert.equal(matchesIdentifierFields(story, { story_id: 'zz', slug: 'what-happens-next' }), true);
  assert.equal(matchesIdentifierFields(story, { story_id: 'zz', slug: 'something-else' }), false);
  // openalex: the id appears only as the last segment of the canonical URL.
  const work = identifierFields({ capability: 'get_work_details', input: { work_id: 'W2741809807' },
    expected: { data: { id: 'https://openalex.org/W2741809807', title: 'x' } } });
  assert.deepEqual(work, [['id', 'W2741809807']]);
  assert.equal(matchesIdentifierFields(work, { id: 'https://openalex.org/W2741809807' }), true);
  assert.equal(matchesIdentifierFields(work, { id: 'https://openalex.org/W1' }), false);
  // A fixture that recorded another record still fails its own check.
  const wrong = identifierFields({ capability: 'get_question', input: { question_id: 507448 },
    expected: { data: { question_id: 507436 } } });
  assert.deepEqual(wrong, [['question_id', '507448']]);
  assert.equal(matchesIdentifierFields(wrong, { question_id: 507436 }), false);
});
