'use strict';

// In-process bridge to the klura MCP server.
//
// The CLI agent always drives klura through `createKluraMcpServer()` — the
// same server `@klura/mcp` connects to stdio for an external host — over an
// in-memory transport. That keeps the phase-gating and checkpoint-gating
// middleware identical to the MCP path; the agent does not get a privileged
// back door into the tool registry.
//
// The Claude Agent SDK consumes the server instance directly (`{type:'sdk',
// instance}`). OpenAI-compatible providers have no MCP transport of their own,
// so `bridgeServer()` wires an in-memory MCP client and exposes the tool list
// pre-translated to OpenAI function schema plus a `dispatch()` callback.

const { loadMcpServer } = require('./klura-modules');

const HELP_RESOURCE = 'klura://reference';
const HELP_FUNCTION = {
  name: 'read_klura_help',
  description: 'Read optional help from this Klura MCP server. Omit topic to list available topics.',
  parameters: {
    type: 'object',
    properties: {
      topic: { type: 'string', description: 'A topic name or its klura://reference#… address.' },
    },
    additionalProperties: false,
  },
};

async function readHelp(client, args) {
  let text;
  let isError = false;
  try {
    if ((args != null && (typeof args !== 'object' || Array.isArray(args))) ||
        Object.keys(args ?? {}).some(key => key !== 'topic') ||
        (args?.topic !== undefined && typeof args.topic !== 'string')) {
      throw new Error('Provide a topic name or omit topic to read the index.');
    }
    const requested = (args?.topic ?? '').trim();
    let uri = HELP_RESOURCE;
    if (requested && requested !== HELP_RESOURCE && requested !== HELP_RESOURCE + '#') {
      const topic = requested.startsWith(HELP_RESOURCE + '#')
        ? requested.slice(HELP_RESOURCE.length + 1)
        : requested.replace(/^#/, '');
      if (!/^[a-z0-9][a-z0-9-]*$/i.test(topic)) {
        throw new Error('Expected a Klura help topic. Omit topic to read the index.');
      }
      uri += '#' + topic;
    }
    const result = await client.readResource({ uri });
    const content = result.contents.find(item => item.uri === uri && typeof item.text === 'string');
    if (!content) throw new Error('The MCP server returned no text for ' + uri);
    text = content.text;
  } catch (error) {
    isError = true;
    text = error instanceof Error ? error.message : String(error);
  }
  return { raw: { content: [{ type: 'text', text }], isError }, text, parsed: text, obligationText: null, isError };
}

/** Create a fresh, unconnected klura MCP server instance. */
async function createKluraServer(options = {}) {
  const { createKluraMcpServer } = loadMcpServer();
  return createKluraMcpServer(options);
}

/**
 * Connect an in-memory MCP client to `server` and return the tool surface a
 * chat-completions provider needs: `{ tools, toolNames, dispatch, close }`.
 * `tools` is already in OpenAI `{type:'function', function:{...}}` shape.
 */
async function bridgeServer(server) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');

  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'klura-agent', version: '0.1.0' }, { capabilities: {} });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const list = await client.listTools();
  const tools = list.tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description || '',
      parameters: t.inputSchema || { type: 'object', properties: {} },
    },
  }));
  const toolNames = list.tools.map((t) => t.name);
  // Chat-completions models can request a function call. Adapt an explicit help
  // request to MCP resources/read on this connection, without preloading a topic.
  const exposeHelp = !!client.getServerCapabilities()?.resources && !toolNames.includes(HELP_FUNCTION.name);
  if (exposeHelp) {
    tools.push({ type: 'function', function: HELP_FUNCTION });
    toolNames.push(HELP_FUNCTION.name);
  }


  // Dispatch one tool call. klura's MCP server emits multiple text blocks: an
  // optional leading `[klura obligation]:` block and a `[Tool result for X]:`
  // payload block. Return both, plus the parsed payload.
  async function dispatch(name, args) {
    if (exposeHelp && name === HELP_FUNCTION.name) return readHelp(client, args);
    const r = await client.callTool({ name, arguments: args || {} });
    const blocks = r.content || [];
    const obligationBlock = blocks.find(
      (c) => c.type === 'text' && typeof c.text === 'string' && c.text.startsWith('[klura obligation]:'),
    );
    const payloadBlock =
      blocks.find(
        (c) => c.type === 'text' && typeof c.text === 'string' && c.text.startsWith('[Tool result for '),
      ) ||
      blocks.find((c) => c.type === 'text' && c !== obligationBlock) ||
      blocks.find((c) => c.type === 'text');
    const text = payloadBlock?.text ?? '';
    const stripped = text.replace(/^\[.*?\]:\n/, '');
    let parsed = stripped;
    try {
      parsed = JSON.parse(stripped);
    } catch {
      /* keep string */
    }
    return {
      raw: r,
      text,
      parsed,
      obligationText: obligationBlock?.text ?? null,
      isError: !!r.isError,
    };
  }

  async function close() {
    try {
      await client.close();
    } catch {
      /* best-effort */
    }
    try {
      await server.close();
    } catch {
      /* best-effort */
    }
  }

  return { tools, toolNames, dispatch, close };
}

module.exports = { createKluraServer, bridgeServer };
