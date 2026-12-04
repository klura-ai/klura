'use strict';

// The klura MCP server factory.
//
// `createKluraMcpServer()` wires every tool + resource handler onto a fresh
// MCP `Server` and returns it unconnected — the caller picks a transport.
// `@klura/mcp` connects it to stdio for an external host; the CLI agent shim
// (`runtime/agent/`) connects it to an in-memory transport.
//
// This lives in `@klura/runtime` (not `@klura/mcp`) so the agent shim can build
// the server without the runtime depending on `@klura/mcp` — `@klura/mcp`
// already depends on `@klura/runtime`, and a back-dependency would be a cycle.
// `@klura/mcp` is now a thin stdio wrapper over this factory.

const path = require('path');
const { version: runtimePackageVersion } = require('./package.json');
const {
  RuntimeBuildIntegrityError,
  assertLoadedRuntimeBuildCurrent,
  assertRuntimeBuildFresh,
  readRuntimeBuildInfo,
} = require('./scripts/write-build-info.js');

function formatRuntimeBuildFailure(error, toolName) {
  const isBuildError = error instanceof RuntimeBuildIntegrityError;
  const code = isBuildError ? error.code : 'runtime_build_invalid';
  const payload = {
    ok: false,
    kind: 'runtime_failure',
    operation: 'tool_call',
    code,
    retryable: false,
    tool: toolName,
    loaded_build_id:
      isBuildError && typeof error.loaded_build_id === 'string' ? error.loaded_build_id : null,
    current_build_id:
      isBuildError && typeof error.current_build_id === 'string' ? error.current_build_id : null,
    action:
      code === 'runtime_process_stale' ? 'restart_mcp_host' : 'run_build_and_restart_mcp_host',
    message: error instanceof Error ? error.message : String(error),
  };
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: true,
  };
}

// Resolve the compiled runtime barrel. mcp-server.js ships inside the
// @klura/runtime package, so `dist/` is a sibling.
function loadRuntime() {
  return require(path.join(__dirname, 'dist'));
}

async function createKluraMcpServer(options = {}) {
  const loadedBuildInfo = assertRuntimeBuildFresh();
  const assertCurrentBuild = () => assertLoadedRuntimeBuildCurrent(loadedBuildInfo, __dirname);
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const {
    ListToolsRequestSchema,
    CallToolRequestSchema,
    ListResourcesRequestSchema,
    ReadResourceRequestSchema,
  } = await import('@modelcontextprotocol/sdk/types.js');
  const klura = loadRuntime();

  class BuildGuardedServer extends Server {
    setRequestHandler(requestSchema, handler) {
      return super.setRequestHandler(requestSchema, async (request, extra) => {
        try {
          assertCurrentBuild();
        } catch (error) {
          if (request.method === 'tools/call') {
            return formatRuntimeBuildFailure(error, request.params?.name);
          }
          throw error;
        }
        return handler(request, extra);
      });
    }
  }

  // Session orientation comes from SKILL.md. Resource reads are on demand.
  const skillMd = klura.getSkillMd().replace(/^---[\s\S]*?---\s*/, ''); // strip frontmatter

  // Consumer instructions intentionally do not inject mutable factory skill
  // state. Managed packages are discoverable through the consumer tool set;
  // discovery remains an explicit authoring transition.
  const instructions = skillMd;

  const server = new BuildGuardedServer(
    {
      name: '@klura/mcp',
      version: runtimePackageVersion,
      description: `klura runtime build ${loadedBuildInfo.build_id}`,
    },
    { capabilities: { tools: {}, resources: {} }, instructions },
  );
  let terminalToolResult = null;
  server.takeTerminalToolResult = () => {
    const result = terminalToolResult;
    terminalToolResult = null;
    return result;
  };
  const observeToolCallResult = async (observationInput) => {
    if (typeof options.toolCallResultObserver !== 'function') return;
    const observation = await options.toolCallResultObserver(observationInput);
    if (
      observation &&
      typeof observation === 'object' &&
      observation.terminate === true
    ) {
      terminalToolResult = observation;
    }
  };

  // Stable resource addresses expose the installed runtime's contracts.
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    const sections = klura.listReferenceSections();
    return {
      resources: [
        {
          uri: 'klura://reference',
          name: 'Klura Reference — Table of Contents',
          description:
            'Generated help for the installed tool inputs and strategy schemas. Read a topic by its URL fragment, e.g. klura://reference#fetch-schema. ' +
            `Available sections: ${sections.map((s) => '#' + s.slug).join(', ')}.`,
          mimeType: 'text/markdown',
        },
      ],
    };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params.uri;
    try {
      const { text } = klura.resolveReferenceResource(uri);
      return {
        contents: [{ uri, mimeType: 'text/markdown', text }],
      };
    } catch (err) {
      // Surface the runtime's helpful error (which lists available slugs)
      // directly to the MCP client instead of swallowing it.
      throw new Error(err instanceof Error ? err.message : String(err));
    }
  });

  // -- Tool registry --
  //
  // Every tool's name, description, inputSchema, and handler is defined
  // colocated with its implementation in `runtime/src/tools/*.ts` and
  // assembled into `TOOL_REGISTRY`. The ListTools handler reads the registry;
  // the CallTool dispatcher looks up the entry by name and invokes its
  // handler. Tools that own a runtime gate (interruption / checkpoint) opt out
  // of the generic pre-call assertion via `skipInterruptionGate` /
  // `skipCheckpointGate` on the TOOL_DEF.
  // Consumer definitions are rebuilt for this MCP server so tests and
  // embedding hosts can provide their own daemon-only client. Factory tool
  // definitions remain the shared static registry.
  const { createConsumerMcpTools } = require(
    path.join(__dirname, 'dist', 'consumer', 'mcp-tools.js'),
  );
  const definitions = [
    ...createConsumerMcpTools(options.consumerClient),
    ...klura.TOOL_REGISTRY.filter((tool) => tool.responseSurface !== 'consumer'),
  ];
  // A trusted embedding may expose account-specific consumer tools. A standing approval
  // must always refer to one implementation, including when the host narrows the tool list.
  const names = new Set(definitions.map(tool => tool.name));
  for (const tool of options.additionalConsumerTools ?? []) {
    if (tool.responseSurface !== 'consumer' || names.has(tool.name)) {
      throw new Error('A custom consumer tool must have its own unique name.');
    }
    definitions.push(tool);
    names.add(tool.name);
  }
  const verifyRead = options.publicReadVerifier;
  if (verifyRead !== undefined && typeof verifyRead !== 'function') throw Error('A public read verifier must be a trusted host callback.');
  const withVerifier = verifyRead && require('./dist/factory/public-package/save-draft-verification').withPublicReadVerificationRunner;
  const order = options.publicReadOrder;
  const orderedExamples = order
    ? require('./dist/factory/public-package/discovered-read').parsePublicReadExamples(order.capabilities)
    : null;
  if (order && !order.platform) throw Error('A public read order requires a platform.');
  const recovery = order?.start_url && order?.purpose
    ? require('./dist/working-dir/public-read-order') : undefined;
  const resumeOrder = recovery?.createPublicReadOrder(order.platform,orderedExamples,order.start_url,order.purpose);
  const allowed = options.allowedToolNames === undefined ? null : new Set(options.allowedToolNames);
  const tools = allowed ? definitions.filter(tool => allowed.has(tool.name)) : definitions;
  const toolByName = new Map(tools.map(tool => [tool.name, tool]));

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: tools.map(({ name, description, inputSchema, annotations }) => ({
        name,
        description,
        inputSchema,
        ...(annotations ? { annotations } : {}),
      })),
    };
  });

  // OpenAI-style tool_calls deliver `arguments` as a JSON string parsed once
  // by the client. Many non-Anthropic models then JSON-encode nested
  // object/array fields a SECOND time, so we receive `args.foo === "{...}"`
  // where the schema declares `foo: {type: 'object'}`. Walk the inputSchema
  // and parse strings that the schema says shouldn't be strings. Only strict
  // JSON ('{', '['); leave anything else alone so we don't disturb
  // legitimately stringy fields. Best-effort: if parse fails or the value
  // doesn't match the declared type after parsing, leave it for the runtime's
  // own validators to reject with a useful error.
  function coerceArgs(toolName, args) {
    const tool = toolByName.get(toolName);
    const schema = tool && tool.inputSchema;
    if (!schema || !schema.properties || !args || typeof args !== 'object') return args;
    for (const [key, propSchema] of Object.entries(schema.properties)) {
      const v = args[key];
      if (typeof v !== 'string') continue;
      const expected = propSchema?.type;
      const wantsContainer =
        expected === 'object' ||
        expected === 'array' ||
        (Array.isArray(expected) && (expected.includes('object') || expected.includes('array')));
      if (!wantsContainer) continue;
      const trimmed = v.trim();
      if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) continue;
      try {
        const parsed = JSON.parse(trimmed);
        const parsedType = Array.isArray(parsed) ? 'array' : typeof parsed;
        const matches = Array.isArray(expected)
          ? expected.includes(parsedType)
          : expected === parsedType;
        if (matches) args[key] = parsed;
      } catch {
        /* leave for downstream validator */
      }
    }
    return args;
  }

  // -- Tool execution --

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: rawArgs } = request.params;
    const tool = toolByName.get(name);
    if (!tool) {
      return {
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
        isError: true,
      };
    }
    const args = coerceArgs(name, rawArgs);
    if (name === 'start_session' && orderedExamples && args?.platform === order.platform && args.graph !== 'execute') {
      args.public_read_examples = orderedExamples;
    }
    if (typeof options.toolCallPolicy === 'function') {
      const rejection = await options.toolCallPolicy({ name, args });
      if (rejection) {
        return {
          content: [{ type: 'text', text: JSON.stringify(rejection, null, 2) }],
          structuredContent: rejection,
          isError: true,
        };
      }
    }

    // Progress notifications. When the client request carried
    // `_meta.progressToken`, the SDK exposes it on `extra._meta` and gives us
    // `extra.sendNotification` for sending `notifications/progress` bound to
    // that token. Clients that honor this (Claude Desktop via MCP SDK with
    // `resetTimeoutOnProgress: true`) reset their per-request timeout each
    // time a progress arrives — turning a 4-minute hard deadline into a
    // sliding window that survives long-running tools (end_drive on a real
    // RE session does heavy synthesis + audit + handoff prose composition).
    //
    // Two emit paths:
    //  - Explicit phase boundaries inside the tool (e.g. endDrive's
    //    progress({stage: '...'}) calls). Names what's running so the user
    //    sees specific status, not just "still working".
    //  - 30s heartbeat for tools that don't emit explicit progress. Fires only
    //    when no explicit progress arrived in the last interval, so
    //    instrumented tools don't double-emit.
    let progressCount = 0;
    let lastProgressAt = Date.now();
    let progress;
    let heartbeat;
    const progressToken = extra && extra._meta ? extra._meta.progressToken : undefined;
    if (progressToken !== undefined && extra && typeof extra.sendNotification === 'function') {
      progress = ({ stage, current, total } = {}) => {
        progressCount += 1;
        lastProgressAt = Date.now();
        extra
          .sendNotification({
            method: 'notifications/progress',
            params: {
              progressToken,
              progress: typeof current === 'number' ? current : progressCount,
              ...(typeof total === 'number' ? { total } : {}),
              ...(typeof stage === 'string' ? { message: stage } : {}),
            },
          })
          .catch(() => {
            /* notification send failure is non-fatal */
          });
      };
      heartbeat = setInterval(() => {
        if (Date.now() - lastProgressAt >= 30000) {
          progress({ stage: 'still working' });
        }
      }, 30000);
    }

    const archiveLookup = (name === 'get_network_log' || name === 'find_in_page') && args?.session_id === 'saved_order' && resumeOrder;
    try {
      // The archive handle points to local data scoped by the embedding. It has no live session.
      // Phase admissibility — hard tool blocking per the session-phase state
      // machine. Tools not in the current phase's allowedTools (or, when
      // budget is exhausted, not in allowedToolsWhenExhausted) are rejected
      // here without running. Universal tools (control plane, memory reads,
      // escape valve) bypass; tools called without a session (start_session,
      // etc.) bypass too. After admission, tickPhaseCounter increments the
      // per-phase round counter and engages the soft-block flag when the
      // budget is hit.
      // In an ordered public read a save called while still driving ends the
      // drive first. Only when end_drive itself needs the author does its
      // answer come back instead of the save.
      if (name === 'save_strategy' && args && args.session_id && resumeOrder) {
        let held;
        try {
          held = await recovery.withPublicReadOrder(resumeOrder, () => klura.advanceOrderedSave(args.session_id, args));
        } catch (err) {
          return { content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }], isError: true };
        }
        if (held !== undefined) {
          return { content: [{ type: 'text', text: JSON.stringify(held, null, 2) }], isError: true };
        }
      }
      if (args && args.session_id && !archiveLookup) {
        try {
          klura.assertToolAdmissibleBySessionId(args.session_id, name);
        } catch (err) {
          if (err instanceof klura.ToolNotAdmissibleError) {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      ok: false,
                      error: 'tool_not_admissible',
                      phase: err.phase,
                      tool: err.toolName,
                      message: err.reason,
                    },
                    null,
                    2,
                  ),
                },
              ],
              isError: true,
            };
          }
          throw err;
        }
      }

      // Pending-interruption / pending-checkpoint gates. A prior tool call
      // returned a handover resolution; every subsequent tool call on the same
      // session must echo the relevant token + an ack (user_response /
      // viewer_result) or cancel with {cancelled: true, reason}. Tools that
      // deliberately resolve the matching pending state opt out via
      // `skipInterruptionGate` / `skipCheckpointGate` on their registry entry.
      if (args && args.session_id && !archiveLookup && !tool.skipInterruptionGate) {
        klura.assertNoPendingInterruption(args.session_id, {
          interruption_token: args.interruption_token,
          user_response: args.user_response,
          viewer_result: args.viewer_result,
          cancelled: args.cancelled,
          reason: args.reason,
        });
      }
      if (args && args.session_id && !archiveLookup && !tool.skipCheckpointGate) {
        klura.assertNoPendingCheckpoint(args.session_id, {
          checkpoint_token: args.checkpoint_token,
          user_response: args.user_response,
          viewer_result: args.viewer_result,
          cancelled: args.cancelled,
          reason: args.reason,
        });
      }

      // An embedding may resume a matched directory in a fresh blank context.
      // A caller asking for a detail URL still opens that exact URL.
      const resumeDirectory = order?.resume_from_directory === true && resumeOrder && name === 'start_session' &&
        args.platform === resumeOrder.platform && args.capability === resumeOrder.capability &&
        (!args.identity || args.identity === 'default') && (!args.graph || args.graph === 'discover') &&
        (args.url === resumeOrder.startUrl || args.url === 'about:blank');
      const archivedLinks = resumeDirectory ? require('./dist/response/session-observations').savedOrderResumeLinks(resumeOrder) : [];
      const dispatch = () => tool.handler(archivedLinks.length ? {...args, url:'about:blank'} : args, { progress });
      const invoke = () => resumeOrder && tool.responseSurface !== 'consumer'
        ? recovery.withPublicReadOrder(resumeOrder,dispatch) : dispatch();
      let result = await (withVerifier && tool.responseSurface !== 'consumer' ? withVerifier(verifyRead, invoke) : invoke());
      if (archivedLinks.length && result?.sessionId && result.url === 'about:blank') {
        const observations = recovery.savedOrderFields(resumeOrder);
        const listings = recovery.savedOrderListings(resumeOrder);
        result = { ...result, resumed_from:archivedLinks[0].document_url, links_matching_requested_inputs:archivedLinks,
          ...(listings.length ? {observed_public_listings:listings} : {}),
          ...(observations.length ? {observed_public_fields:observations} : {}),
          resume_next_step:'The live page is blank. The entries are recorded HTML. Each document_url identifies the source listing. For a missing field, inspect one matching detail. If detail_capture is present, inspect its saved_order response first. Navigate to the directory itself only if its live controls are needed.' };
      }
      await observeToolCallResult({ name, args, result });

      if (tool.responseSurface === 'consumer') {
        const kind =
          result && typeof result === 'object' && typeof result.kind === 'string'
            ? result.kind
            : 'consumer_result';
        return {
          content: [{ type: 'text', text: `Consumer result: ${kind}` }],
          structuredContent: result,
        };
      }

      // Inject sticky LIFT obligation reminder. Fires on every tool response
      // between the first mutating perform_action and either a successful
      // save_strategy or end_drive ok:true. Once-per-session semantics → no
      // token-binding needed (see runtime/docs/gates.md §once-vs-many).
      // klura.formatToolResult hoists the obligation message into a leading
      // [klura obligation]: <message> text block so the model reads it as a
      // top-level directive rather than buried inside the JSON-stringified
      // payload — that hoist + the imperative wording in
      // session-obligations.ts is the primary mechanism. If a model still
      // ends_turn with an open obligation despite reading the hoisted block,
      // treat that as a runtime weakness worth surfacing, not a harness gap to
      // paper over.
      if (args && args.session_id) {
        try {
          const obligation = klura.getSessionObligation(args.session_id, name);
          if (obligation && result && typeof result === 'object' && !Array.isArray(result)) {
            result = { ...result, _session_obligation: obligation };
          }
        } catch {
          /* non-fatal */
        }
      }

      // Convert to MCP content blocks (screenshots become image blocks)
      const blocks = klura.formatToolResult(name, result);
      return {
        content: blocks.map((b) =>
          b.type === 'image'
            ? { type: 'image', data: b.data, mimeType: b.mediaType }
            : { type: 'text', text: b.text },
        ),
      };
    } catch (err) {
      try {
        await observeToolCallResult({ name, args, error: err });
      } catch {
        /* result-observer failures do not replace the tool failure */
      }
      // Attach the LIFT obligation to error responses too. Without this, every
      // perform_action / read rejection drops the "save still owed" anchor
      // exactly when the agent might otherwise end the turn after the
      // user-facing goal looks done. It rides as a SEPARATE TRAILING block, not
      // prepended into the message string — a save_strategy rejection's audit
      // text must stay on top so it isn't pushed below the fold (the banner is
      // also suppressed entirely on the LIFT-flow tools via getSessionObligation,
      // so it won't fire on a save_strategy rejection in the first place).
      let obligationBlock = null;
      if (args && args.session_id) {
        try {
          const obligation = klura.getSessionObligation(args.session_id, name);
          if (obligation && obligation.message) {
            obligationBlock = { type: 'text', text: `[klura obligation]: ${obligation.message}` };
          }
        } catch {
          /* non-fatal */
        }
      }

      // klura's audit-style rejections (`invalid_<kind>: ...` and
      // `invalid_<kind>_rejected (<reason>)`) are iteration steps, not tool
      // errors — the agent's expected next move is to re-call the same tool
      // with audit_token + audit_answers. Returning these with `isError: true`
      // makes the SDK surface them as tool errors, which Claude reads as "task
      // failed, here's why" and reflexively wraps up with text (end_turn)
      // instead of continuing the iteration loop. Send them as normal text
      // results so the model treats them as data.
      const msg = typeof err.message === 'string' ? err.message : String(err);
      if (/^invalid_[a-z_]+:/.test(msg)) {
        return {
          content: [{ type: 'text', text: msg }, ...(obligationBlock ? [obligationBlock] : [])],
        };
      }
      return {
        content: [
          { type: 'text', text: `Error: ${msg}` },
          ...(obligationBlock ? [obligationBlock] : []),
        ],
        isError: true,
      };
    } finally {
      if (heartbeat) clearInterval(heartbeat);
    }
  });

  return server;
}

module.exports = {
  createKluraMcpServer,
  readRuntimeBuildInfo,
  assertRuntimeBuildFresh,
  assertLoadedRuntimeBuildCurrent,
};
