import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ConsumerRunServiceV1 } from '../../consumer/runs';
import { parseScrapeCallerBounds } from '../../public/contracts/scrape-policy';
import { parseRunId } from '../../consumer/scrape/journal';
import type { PublicReadCapabilityV1 } from '../../public/contracts/package';
import type { PublicCallerV1, PublicCallResultV1 } from '../../consumer/call';
import { KluraConsumerClientV1, type ConsumerWaitRunResultV1 } from '../../consumer/client';
import {
  ConsumerDaemonRoutesV1,
  createConsumerExecutionServices,
} from '../../consumer/daemon-routes';
import { LocalPackageInstallerV1 } from '../../consumer/local-package';
import { MCP_STRUCTURED_CONTENT_MAX_BYTES_V1 } from '../../consumer/mcp-tools';
import { readConsumerRuntimeVersion } from '../../consumer/runtime-version';
import { SessionStoreV1 } from '../../consumer/sessions/store';
import { calculateAuthenticationContractDigest } from '../../public/contracts/authentication';
import { PackageStoreV1 } from '../../consumer/store/package-store';
import {
  localPackageIdForPlatform,
  sha256Digest,
  type CapabilityIdV1,
} from '../../public/contracts/common';
import { canonicalJson, type JsonValueV1 } from '../../public/contracts/json';
import { compilePublicPackageSource, type PublicPackageSourceV1 } from './compiler';

// Install into a disposable consumer home. The only transport substitution is
// the in-process link to the normal daemon call route and the supplied executor
// which records responses (live) or serves recorded responses (offline).
type VerificationSession = { contractId: string; state: JsonValueV1 };
interface InstalledVerifier {
  client: Client;
  consumer: KluraConsumerClientV1;
  packageId: string;
  artifact: { version: string; package_digest: string };
  capability: PublicReadCapabilityV1;
  home: string;
}

// The part of the MCP server object `mcp-server.js` returns that this file uses.
interface VerifierServer {
  connect(transport: Transport): Promise<void>;
  close(): Promise<void>;
}

interface McpServerModule {
  createKluraMcpServer: (options: {
    consumerClient: KluraConsumerClientV1;
    allowedToolNames: string[];
  }) => Promise<VerifierServer>;
}

type InstalledRunResult = Extract<ConsumerWaitRunResultV1, { result: unknown }>['result'];

async function withInstalledVerifier<T>(
  source: PublicPackageSourceV1,
  name: string,
  caller: PublicCallerV1,
  session: VerificationSession | undefined,
  tools: string[],
  verify: (context: InstalledVerifier) => Promise<T>,
): Promise<T> {
  const packageId = localPackageIdForPlatform(
    source.package.package_id,
    'platform_export.package_id',
  );
  const local = { ...source, package: { ...source.package, package_id: packageId } };
  const compiled = compilePublicPackageSource(local);
  const capability = compiled.package.capabilities[name as CapabilityIdV1];
  if (capability?.effect !== 'read' || capability.visibility !== 'public') {
    throw Error('A public read is required for this verifier.');
  }
  const auth = capability.authentication;
  const contract =
    auth.mode === 'none'
      ? undefined
      : compiled.package.authentication_contracts[auth.authentication_contract_id];
  if (
    session
      ? auth.mode === 'none' ||
        auth.authentication_contract_id !== session.contractId ||
        contract?.kind !== 'login'
      : auth.mode !== 'none'
  ) {
    throw Error(
      'The supplied verification session must match the installed read authentication contract.',
    );
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-verify-installed-'));
  const client = new Client({ name: 'klura-package-verifier', version: '1' });
  let server: VerifierServer | undefined;
  try {
    const store = new PackageStoreV1(home);
    const version = readConsumerRuntimeVersion();
    const { artifact } = new LocalPackageInstallerV1(store, version).install({
      package_id: packageId,
      bytes: compiled.bytes,
      source_digest: sha256Digest(canonicalJson(local as unknown as JsonValueV1)),
    });
    if (session && contract) {
      new SessionStoreV1(home).commit({
        package_id: packageId,
        authentication_contract_id: session.contractId,
        session_name: 'verification',
        authentication_contract_digest: calculateAuthenticationContractDigest(contract),
        state: session.state,
      });
    }
    const routes = new ConsumerDaemonRoutesV1(
      createConsumerExecutionServices(store, caller),
      new ConsumerRunServiceV1(store),
    );
    const consumerClient = new KluraConsumerClientV1({
      inline_output_max_bytes: MCP_STRUCTURED_CONTENT_MAX_BYTES_V1,
      invoke_daemon: async <Result>(route: string, body: JsonValueV1, signal?: AbortSignal) =>
        (await routes.invoke('POST', route, body, signal)) as Result,
    });
    const { createKluraMcpServer } = createRequire(__filename)(
      path.resolve(__dirname, '../../../mcp-server.js'),
    ) as McpServerModule;
    server = await createKluraMcpServer({
      consumerClient,
      allowedToolNames: tools,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return await verify({
      client,
      consumer: consumerClient,
      packageId,
      artifact,
      capability,
      home,
    });
  } finally {
    try {
      await client.close();
    } finally {
      try {
        await server?.close();
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    }
  }
}

export async function installedRead(
  source: PublicPackageSourceV1,
  name: string,
  input: JsonValueV1,
  caller: PublicCallerV1,
  session?: VerificationSession,
): Promise<PublicCallResultV1> {
  return withInstalledVerifier(
    source,
    name,
    caller,
    session,
    ['call_package_capability'],
    async ({ client, packageId, artifact, capability }) => {
      const reply = await client.callTool(
        {
          name: 'call_package_capability',
          arguments: {
            package_id: packageId,
            capability: name,
            input,
            ...(session ? { session_name: 'verification' } : {}),
          },
        },
        undefined,
        { timeout: capability.call_timeouts.total_timeout_ms + 60_000 },
      );
      const result = reply.structuredContent as Record<string, unknown> | undefined;
      if (
        reply.isError ||
        result?.kind !== 'call_result' ||
        result.package_id !== packageId ||
        result.version !== artifact.version ||
        result.package_digest !== artifact.package_digest ||
        result.capability !== name ||
        !result.result
      ) {
        throw Error(
          'The installed MCP call did not return the expected package, version, capability and result.',
        );
      }
      return result.result as PublicCallResultV1;
    },
  );
}

/** Runs the installed collection and reads its committed rows through the same MCP tools a
 *  client uses. */
export async function installedCollection(
  source: PublicPackageSourceV1,
  name: string,
  input: JsonValueV1,
  bounds: Record<string, JsonValueV1>,
  mode: string | null,
  caller: PublicCallerV1,
  session?: VerificationSession,
): Promise<{ result: InstalledRunResult; items: JsonValueV1[] }> {
  return withInstalledVerifier(
    source,
    name,
    caller,
    session,
    ['start_scrape_run', 'list_scrape_run_items'],
    async ({ client, consumer, packageId, artifact, capability, home }) => {
      const collection = capability.collection;
      if (!collection) throw Error('The installed capability has no collection.');
      const started = await client.callTool({
        name: 'start_scrape_run',
        arguments: {
          package_id: packageId,
          capability: name,
          input,
          options: {
            ...parseScrapeCallerBounds(bounds, 'verification.bounds'),
            ...(mode === null ? {} : { input_mode_id: mode }),
            ...(session ? { session_name: 'verification' } : {}),
            output: {
              kind: 'file',
              path: path.join(home, 'verification.ndjson'),
              format: 'ndjson',
            },
          },
        },
      });
      const accepted = started.structuredContent as Record<string, unknown> | undefined;
      if (
        started.isError ||
        accepted?.kind !== 'run_accepted' ||
        accepted.package_id !== packageId ||
        accepted.capability !== name ||
        accepted.version !== artifact.version ||
        accepted.package_digest !== artifact.package_digest
      )
        throw Error('The installed collection was not accepted.');
      const runId = parseRunId(accepted.run_id, 'verification.run_id');
      const finished = await consumer.waitRun(runId);
      if (
        finished.kind !== 'run_wait' ||
        !('result' in finished) ||
        finished.package_digest !== artifact.package_digest ||
        finished.result.run_id !== runId
      )
        throw Error('The installed collection did not return a terminal result.');
      const items: JsonValueV1[] = [];
      let after = 0;
      if (finished.result.kind === 'scrape_outcome') {
        for (;;) {
          const reply = await client.callTool({
            name: 'list_scrape_run_items',
            arguments: {
              run_id: runId,
              after_sequence: after,
              limit: 25,
            },
          });
          const result = reply.structuredContent as Record<string, unknown> | undefined;
          const page = result?.page as
            | {
                run_id: string;
                items: { item: JsonValueV1 }[];
                next_after_sequence: number | null;
              }
            | undefined;
          if (
            reply.isError ||
            result?.kind !== 'run_items' ||
            page?.run_id !== runId ||
            !Array.isArray(page.items)
          )
            throw Error('The installed collection returned an invalid item page.');
          items.push(...page.items.map((row) => row.item));
          if (page.next_after_sequence === null) break;
          if (
            items.length > collection.run_policy.max_items ||
            !Number.isSafeInteger(page.next_after_sequence) ||
            page.next_after_sequence <= after
          )
            throw Error('The installed collection returned an invalid cursor.');
          after = page.next_after_sequence;
        }
        if (items.length !== finished.result.summary.items_emitted)
          throw Error('The installed collection is missing committed rows.');
      }
      return { result: finished.result, items };
    },
  );
}
