import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { ExecutionDiagnosticEvidence } from '../../execution/diagnostic-evidence';
import type { ExecuteResult } from '../../execution/types';
import type { Strategy } from '../../strategies/skills';
import {
  postSaveStrategyDigest,
  readRuntimeBuildId,
} from '../../strategies/post-save-verification-proof';
import { redactCredentialValue } from '../../gate/credential-secrets';
import { storageStatePath } from '../../strategies/storage-state';
import { getKluraHome } from '../../paths';

interface StructuralRoute {
  phase: string;
  method: string;
  origin: string;
  path: string;
  query_keys: string[];
}

interface VerificationContext {
  schema_version: number;
  captured_at: string;
  strategy_digest: string;
  identity: string;
  session_digest: string | null;
  session_check: boolean | null;
  omitted_optional_inputs: string[];
  routes: StructuralRoute[];
}

// The default `sort()` order: UTF-16 code units, not locale collation.
function byCodeUnit(a: string, b: string): number {
  return Number(a > b) - Number(a < b);
}

function isOptionalParam(spec: unknown): boolean {
  return (
    typeof spec === 'object' && spec !== null && (spec as { optional?: unknown }).optional === true
  );
}

// Keep only literals already present in the strategy. A path or query key
// discovered solely from a live profile could contain a username or a token.
// An omitted route can subsequently be reviewed from a public-MCP diagnostic.
export function structuralRoutes(
  strategy: Strategy,
  evidence?: Pick<ExecutionDiagnosticEvidence, 'dispatches'>,
): StructuralRoute[] {
  const prerequisite = (Array.isArray(strategy.prerequisites) ? strategy.prerequisites[0] : {}) as {
    url?: string;
    expression?: string;
  };
  const declarations = [
    strategy.origin,
    strategy.baseUrl,
    strategy.endpoint,
    prerequisite.url,
    prerequisite.expression,
  ].filter((value) => typeof value === 'string');
  const declaredOrigin = [prerequisite.url, strategy.origin, strategy.baseUrl]
    .map((value) => {
      try {
        return typeof value === 'string' ? new URL(value).origin : null;
      } catch {
        return null;
      }
    })
    .find(Boolean);
  const routes = new Map<string, StructuralRoute>();
  for (const dispatch of evidence?.dispatches || []) {
    let url;
    try {
      url = new URL(dispatch.url);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' || url.origin !== declaredOrigin || url.username || url.password)
      continue;
    if (
      !['GET', 'HEAD', 'POST'].includes(dispatch.method) ||
      !['navigation', 'page_script', 'runtime_request'].includes(dispatch.phase)
    )
      continue;
    const pathname = url.pathname;
    if (
      pathname.length > 256 ||
      pathname.split('/').some((part) => !/^[A-Za-z0-9_.~-]{0,64}$/.test(part))
    )
      continue;
    const escaped = pathname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const literal = new RegExp(escaped + '(?=[?\x22\x27\x60#]|$)');
    if (!declarations.some((value) => literal.test(value))) continue;
    const keys = [...new Set(url.searchParams.keys())].sort(byCodeUnit);
    if (
      keys.length > 32 ||
      keys.some(
        (key) =>
          !/^[a-zA-Z_][\w.[\]-]{0,63}$/.test(key) ||
          !declarations.some(
            (value) => value.includes(key) || value.includes(encodeURIComponent(key)),
          ),
      )
    )
      continue;
    const route = {
      phase: dispatch.phase,
      origin: url.origin,
      method: dispatch.method,
      path: pathname,
      query_keys: keys,
    };
    routes.set(JSON.stringify(route), route);
  }
  return [...routes.values()].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

export function verificationContext(
  item: { platform: string; capability: string; identity?: string },
  strategy: Strategy,
  args: Record<string, unknown>,
  result: ExecuteResult,
  checkedAtMs = Date.now(),
): VerificationContext {
  const body = result.body as { authenticated?: unknown } | null;
  const params: Record<string, unknown> = strategy.notes?.params || {};
  const optional = Object.entries(params)
    .filter(([name, spec]) => isOptionalParam(spec) && !Object.hasOwn(args, name))
    .map(([name]) => name)
    .sort(byCodeUnit);
  return {
    schema_version: 1,
    captured_at: new Date(checkedAtMs).toISOString(),
    strategy_digest: postSaveStrategyDigest(strategy),
    identity: item.identity || 'default',
    session_digest:
      item.identity && item.identity !== 'default'
        ? accountStateDigest(item.platform, item.identity)
        : null,
    // A named identity alone doesn't establish that the site accepted a login.
    session_check:
      item.capability === 'session_check' && typeof body?.authenticated === 'boolean'
        ? body.authenticated
        : null,
    omitted_optional_inputs: optional,
    routes: structuralRoutes(strategy, result.diagnosticEvidence),
  };
}

// A successful authoring run can be re-used before the next visit. Keep the
// observation private until the active file's runtime stamp, arguments and
// identity are matched by a consumer. An inactive candidate never grants proof.
export function exportObservationPath(
  platform: string,
  capability: string,
  identity: string,
  strategy: Strategy,
): string {
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        platform,
        capability,
        identity,
        postSaveStrategyDigest(strategy),
        readRuntimeBuildId(),
      ]),
    )
    .digest('hex');
  return path.join(getKluraHome(), 'export-observations', key + '.json');
}

export function accountStateDigest(platform: string, identity: string): string | null {
  try {
    return createHash('sha256')
      .update(fs.readFileSync(storageStatePath(platform, identity)))
      .digest('hex');
  } catch {
    return null;
  }
}

export function captureExportObservation(
  item: { platform: string; capability: string; identity?: string },
  strategy: Strategy,
  args: Record<string, unknown>,
  result: ExecuteResult,
  sessionContext: 'fresh' | 'platform_session',
  checkedAtMs = Date.now(),
): void {
  const identity = item.identity || 'default';
  if (sessionContext === 'platform_session' && identity === 'default') return;
  const sessionDigest = identity !== 'default' ? accountStateDigest(item.platform, identity) : null;
  if (identity !== 'default' && !sessionDigest) return;
  const sample = {
    args,
    session_digest: sessionDigest,
    body: result.body,
    status: result.status,
    runtime_build_id: readRuntimeBuildId(),
    session_context: sessionContext,
    verification_context: verificationContext(item, strategy, args, result, checkedAtMs),
  };
  const data = JSON.stringify(sample);
  if (Buffer.byteLength(data) > 2_000_000 || JSON.stringify(redactCredentialValue(sample)) !== data)
    return;
  const destination = exportObservationPath(item.platform, item.capability, identity, strategy);
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temporary = destination + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, data, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, destination);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
