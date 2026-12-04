import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { bridgeServer, createKluraServer } from '../agent/lib/mcp-bridge.js';

test('the local provider can explicitly read generated help on its restricted MCP connection', async t => {
  const requests = [];
  const request = Client.prototype.request;
  t.mock.method(Client.prototype, 'request', function (message, ...rest) {
    requests.push(message);
    return request.call(this, message, ...rest);
  });
  const bridge = await bridgeServer(await createKluraServer({ allowedToolNames: ['get_strategy'] }));
  try {
    assert.deepEqual(bridge.toolNames.toSorted(), ['get_strategy', 'read_klura_help']);
    assert.deepEqual(bridge.tools.map(tool => tool.function.name).toSorted(), bridge.toolNames.toSorted());
    assert.equal(requests.some(r => r.method === 'resources/read'), false);

    const index = await bridge.dispatch('read_klura_help', {});
    assert.equal(index.isError, false);
    assert.match(index.text, /network-log-discovery-workflow/);
    const uri = 'klura://reference#network-log-discovery-workflow';
    for (const value of ['network-log-discovery-workflow', '#network-log-discovery-workflow', uri]) {
      const result = await bridge.dispatch('read_klura_help', { topic: value });
      assert.equal(result.isError, false);
      assert.match(result.parsed, /body_offset/);
      assert.deepEqual(requests.at(-1), { method: 'resources/read', params: { uri } });
    }
    const before = requests.length;
    const outside = await bridge.dispatch('read_klura_help', { topic: 'file:///private.txt' });
    assert.equal(outside.isError, true);
    assert.equal(requests.length, before);
    const missing = await bridge.dispatch('read_klura_help', { topic: 'does-not-exist' });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /unknown reference section/i);
    assert.equal(requests.filter(r => r.method === 'resources/read').length, 5);
    assert.equal(requests.some(r => r.method === 'tools/call' && r.params.name === 'read_klura_help'), false);
  } finally {
    await bridge.close();
  }
});

test('a tool-only server and a server-owned help tool retain their own dispatch', async () => {
  for (const registeredName of ['an_existing_tool', 'read_klura_help']) {
    const server = new Server({ name: 'fixture', version: '1' }, {
      capabilities: registeredName === 'read_klura_help' ? { tools: {}, resources: {} } : { tools: {} },
    });
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [{ name: registeredName, inputSchema: { type: 'object' } }],
    }));
    server.setRequestHandler(CallToolRequestSchema, () => ({ content: [{ type: 'text', text: 'server tool' }] }));
    const bridge = await bridgeServer(server);
    try {
      assert.deepEqual(bridge.toolNames, [registeredName]);
      assert.equal((await bridge.dispatch(registeredName, {})).parsed, 'server tool');
    } finally {
      await bridge.close();
    }
  }
});
