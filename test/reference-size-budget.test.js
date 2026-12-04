import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { getReferenceMd, REFERENCE_MD_PATH } from '../dist/index.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createKluraMcpServer } from '../mcp-server.js';
import {
  resolveReferenceResource,
  listReferenceSections,
  MAX_TOOL_OUTPUT_CHARS,
} from '../dist/response/reference-sections.js';
import { renderSaveStrategySchemaMarkdown } from '../dist/strategies/schema-catalog.js';

// Existing MCP clients may already have these fragment URIs bookmarked.
const publishedTopics = [
  'consumer-tools', 'package-export', 'local-package', 'graphs', 'fetch-schema',
  'capability-prereq', 'tag-prereq', 'self-verifying-strategies', 'js-eval', 'interrupts',
  'page-script-schema', 'page-script-anchors', 'recorded-path-schema', 'popups', 'identities',
  'capability-cache', 'listener-schema-real-time-events', 'execute-errors-classification-and-recovery',
  'rediscover-gate', 'step-healing-response-format', 'capability-parameters', 'discovery-artifact',
  'reverse-engineer-playbook', 'context-bound-replaybook', 'debugger-surface', 'platform-surface-map',
  'network-log-discovery-workflow', 'websocket-protocol', 're-pattern-choice', 'try-generator',
  'triage', 'triage-surface-binding', 'revisit-prompt', 'checkpoints', 'interruptions',
  'reverse-engineer-mode', 'save-strategy-schema',
];
const uri = 'klura://reference';
const budget = MAX_TOOL_OUTPUT_CHARS - 1024;

test('every published topic and the generated index resolve within one MCP reply', () => {
  const index = resolveReferenceResource(uri);
  assert.equal(index.slug, null);
  assert.equal(getReferenceMd(), index.text);
  assert.equal(fs.readFileSync(REFERENCE_MD_PATH, 'utf8'), index.text);
  assert.ok(index.text.length < budget);
  const topics = listReferenceSections().map(section => section.slug);
  for (const slug of publishedTopics) assert.ok(topics.includes(slug), slug);
  assert.equal(new Set(topics).size, topics.length);
  for (const slug of topics) {
    assert.ok(index.text.includes(slug), `index missing ${slug}`);
    const topic = resolveReferenceResource(`${uri}#${slug}`);
    assert.equal(topic.slug, slug);
    assert.ok(topic.text.trim(), slug);
    assert.ok(topic.text.length <= budget, `${slug} exceeds the MCP budget: ${topic.text.length}`);
  }
});

test('the advertised MCP resource serves live tool fields and the same schema as save validation', async () => {
  const server = await createKluraMcpServer();
  const client = new Client({ name: 'generated-help-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    assert.ok((await client.listResources()).resources.some(resource => resource.uri === uri));
    const schema = await client.readResource({ uri: uri + '#save-strategy-schema' });
    assert.equal(schema.contents[0].text, renderSaveStrategySchemaMarkdown());
    const tools = await client.listTools();
    const log = tools.tools.find(tool => tool.name === 'get_network_log');
    assert.ok(log?.inputSchema.properties.body_offset);
    const help = await client.readResource({ uri: uri + '#network-log-discovery-workflow' });
    assert.match(help.contents[0].text, /get_network_log/);
    assert.match(help.contents[0].text, /body_offset/);
    assert.match(help.contents[0].text, /body_length/);
  } finally {
    await client.close();
    await server.close();
  }
});

test('unknown topics and unrelated resource paths produce errors', () => {
  assert.throws(() => resolveReferenceResource(uri + '#totally-not-a-real-section'), /unknown/i);
  assert.throws(() => resolveReferenceResource('klura://nothing'), /unknown/i);
});
