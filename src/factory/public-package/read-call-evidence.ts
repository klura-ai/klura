import fs from 'node:fs';
import { createRequire } from 'node:module';
import {
  identifierFields,
  matchesIdentifierFields,
  requestedDetailIdentifiers,
} from './fixture-identifiers';
import path from 'node:path';
import { compilePublicPackageSource, type PublicPackageSourceV1 } from './compiler';
import { installedRead } from './installed-read';
import { PublicCallerV1 } from '../../consumer/call';
import type { PublicHttpResponseV1 } from '../../consumer/execution/node-http';
import { resolveJsonPointer } from '../../public/contracts/value-expression';
import {
  containsCredential,
  isSecretLeafKey,
  redactEmbeddedKeys,
} from '../../gate/credential-secrets';
import { writeJsonAtomically } from '../../utils/owner-file-lock';
import { getKluraHome } from '../../paths';
import {
  PublicContractError,
  sha256Digest,
  type StableContractIdV1,
} from '../../public/contracts/common';
import {
  packageFixtureFileName,
  parsePublicPackageFixtureBytes,
  type PublicPackageCallFixtureV1,
} from '../../public/contracts/fixture';
import { canonicalJson, type JsonValueV1 } from '../../public/contracts/json';
import type { PublicReadCapabilityV1 } from '../../public/contracts/package';
import { readRuntimeBuildId } from '../../strategies/post-save-verification-proof';
import type { ParsedExportReviewV1 } from './export-review';

// The worker can ask for one receipt per example. Hash the loaded runtime once
// per batch, retaining the full build identity separately on the receipt.
type PreviousReadBuild = { build: string; digest: string };
type RuntimeIdentity = {
  build: string;
  lock: string;
  digest: string;
  previous: PreviousReadBuild[];
};
let runtimeIdentity: RuntimeIdentity | undefined;

// The build-info script ships beside the compiled runtime, outside src/.
type BuildInfoModule = {
  computePublicReadEvidenceIdentity(root: string): {
    digest: string;
    previous: PreviousReadBuild[];
  };
  registeredLegacyReadRuntimes(
    receiptDir: string,
    execution: string,
    canonicalOnly?: boolean,
  ): PreviousReadBuild[];
};
const loadModule = createRequire(__filename);
function buildInfo(): BuildInfoModule {
  return loadModule('../../../scripts/write-build-info.js') as BuildInfoModule;
}

// Default Array#sort order (UTF-16 code units), kept explicit for stable digests.
function byCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function reviewedFixtures(
  review: ParsedExportReviewV1,
  name: string,
): ParsedExportReviewV1['capabilities'][string]['fixtures'] {
  const reviewed = review.capabilities[name];
  if (!reviewed) throw Error(`The export review has no capability ${name}.`);
  return reviewed.fixtures;
}

function publicReadRuntimeIdentity(): RuntimeIdentity {
  const build = readRuntimeBuildId();
  const root = path.resolve(__dirname, '../../..');
  const stat = fs.statSync(path.join(root, 'node_modules', '.package-lock.json'), {
    throwIfNoEntry: false,
    bigint: true,
  });
  const lock = stat ? [stat.dev, stat.ino, stat.size, stat.ctimeNs].join('/') : '';
  if (runtimeIdentity?.build === build && runtimeIdentity.lock === lock) return runtimeIdentity;
  const identity = buildInfo().computePublicReadEvidenceIdentity(root);
  runtimeIdentity = { build, lock, ...identity };
  return runtimeIdentity;
}

type FixtureFile = { name: string; value: unknown };

export function readCallEvidenceKey(
  platform: string,
  review: ParsedExportReviewV1,
  name: string,
  capability: PublicReadCapabilityV1,
): string | undefined {
  if (
    capability.authentication.mode !== 'none' ||
    capability.visibility !== 'public' ||
    capability.effect !== 'read' ||
    capability.collection ||
    !reviewedFixtures(review, name).every((f) => f.kind === 'call')
  ) {
    return undefined;
  }
  return keyForReadRuntime(publicReadRuntimeIdentity().digest, platform, review, name, capability);
}

function keyForReadRuntime(
  runtime: string,
  platform: string,
  review: ParsedExportReviewV1,
  name: string,
  capability: PublicReadCapabilityV1,
): string {
  const execution: Omit<PublicReadCapabilityV1, 'description'> & { description?: string } = {
    ...capability,
  };
  delete execution.description;
  const inputs = reviewedFixtures(review, name).map((f) => canonicalJson(f.input));
  inputs.sort(byCodeUnits);
  return sha256Digest(
    canonicalJson(
      JSON.parse(
        JSON.stringify([3, runtime, platform, review.package_id, name, execution, inputs]),
      ) as JsonValueV1,
    ),
  );
}

export type ReadExecutionProfile = {
  surface: 'installed_mcp' | 'injected_smoke';
  os: string;
  arch: string;
  node: string;
  isolated: boolean;
  transport: 'headless' | 'headed' | 'node_http';
};

export function readExecutionProfile(
  capability: PublicReadCapabilityV1,
  options: { headless?: boolean; injected?: boolean } = {},
): ReadExecutionProfile {
  const browser = capability.strategies.some(
    (s) => s.kind !== 'http_request' || s.context === 'browser',
  );
  const isolated =
    process.platform === 'linux' &&
    process.env.KLURA_APIFY_TEST_RUN === '1' &&
    process.env.KLURA_APIFY_ISOLATED_HEADFUL === '1';
  const headless = options.headless ?? !isolated;
  let transport: ReadExecutionProfile['transport'] = 'node_http';
  if (browser) transport = headless ? 'headless' : 'headed';
  return {
    surface: options.injected ? 'injected_smoke' : 'installed_mcp',
    os: process.platform,
    arch: process.arch,
    node: process.versions.node,
    isolated,
    transport,
  };
}

function profileFile(profile: ReadExecutionProfile): string {
  return profile.surface + '-' + sha256Digest(canonicalJson(profile)) + '.json';
}
function evidenceDir(platform: string, name: string, key: string, home = getKluraHome()): string {
  return path.join(home, 'draft-package-evidence', platform, name, key);
}

type ReadCallFailure = { code: string; path: string; diagnostic?: string; required_key?: string };
type ReadCallFailureRecorder = (check: 'consumer' | 'replay', findings?: ReadCallFailure[]) => void;

/** Describe a prior failed reservation, keeping only well-formed findings. */
function priorFailureReason(prior: unknown): string | undefined {
  if (!isRecord(prior) || prior.state !== 'failed') return undefined;
  let reason =
    'The identical read previously failed its ' +
    (prior.check === 'replay' ? 'offline replay' : 'consumer execution') +
    ' check.';
  if (!Array.isArray(prior.findings)) return reason;
  for (const finding of prior.findings as unknown[]) {
    if (
      !isRecord(finding) ||
      typeof finding.path !== 'string' ||
      !/^[a-zA-Z0-9_.-]{1,300}$/.test(finding.path) ||
      typeof finding.code !== 'string' ||
      !/^[a-z_]{1,64}$/.test(finding.code)
    )
      continue;
    const diagnostic =
      typeof finding.diagnostic === 'string' && /^[a-z_]{1,64}$/.test(finding.diagnostic)
        ? ` (${finding.diagnostic})`
        : '';
    const field =
      finding.diagnostic === 'page_program_rejected' &&
      typeof finding.required_key === 'string' &&
      /^[A-Za-z0-9_.-]{1,128}$/.test(finding.required_key)
        ? ` Required non-null field: ${finding.required_key}.`
        : '';
    reason += ` ${finding.path}: ${finding.code}${diagnostic}.${field}`;
  }
  return reason;
}

/** Reserve an exact live read before dispatch. A killed process leaves an
 * observation gap; another save can reuse a completed receipt but cannot infer
 * that an interrupted request never reached the site. */
export function reserveReadCall(
  platform: string,
  name: string,
  key: string,
  profile: ReadExecutionProfile,
): ReadCallFailureRecorder {
  const file = path.join(evidenceDir(platform, name, key), profileFile(profile)) + '.attempt';
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(file, JSON.stringify({ state: 'started', at: Date.now() }), {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    let reason = 'An identical read is already in progress or was interrupted.';
    try {
      reason = priorFailureReason(JSON.parse(fs.readFileSync(file, 'utf8'))) ?? reason;
    } catch {
      /* A partially written reservation may still represent a sent request. */
    }
    throw new PublicContractError(
      'platform_export.review.capabilities.' + name,
      reason +
        ' Inspect the retained candidate before another site request. Saving the same read again repeats ' +
        'this refusal: change what the read does. For a read derived from retained evidence, editing the ' +
        'strategy body changes nothing; preview the changed reader (for example one that returns fewer ' +
        'rows) with js_eval keep_read_draft:true, then call save_strategy with only platform, capability ' +
        'and session_id.',
    );
  }
  return (check, findings) => {
    writeJsonAtomically(
      file,
      { state: 'failed', check, findings: findings?.slice(0, 16), at: Date.now() },
      { mode: 0o600, fsync: true },
    );
  };
}
export function retainReadCallEvidence(
  platform: string,
  name: string,
  key: string,
  files: FixtureFile[],
  checkedAtMs: number,
  profile: ReadExecutionProfile,
): void {
  const target = path.join(evidenceDir(platform, name, key), profileFile(profile));
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const payload = JSON.stringify(files);
  const originalBuild = readRuntimeBuildId();
  writeJsonAtomically(
    target,
    {
      key,
      profile,
      checkedAtMs,
      payload,
      runtime_build_id: originalBuild,
      digest: sha256Digest(canonicalJson([key, profile, checkedAtMs, payload, originalBuild])),
    },
    { mode: 0o600, fsync: true },
  );
}

export async function loadReadCallEvidence(
  platform: string,
  key: string,
  review: ParsedExportReviewV1,
  name: string,
  capability: PublicReadCapabilityV1,
  source?: PublicPackageSourceV1,
  profile?: ReadExecutionProfile,
): Promise<{ files: FixtureFile[]; checkedAtMs: number; profile: ReadExecutionProfile } | null> {
  const records = matchingReceipts(
    getKluraHome(),
    platform,
    key,
    review,
    name,
    capability,
    profile,
  );
  if (!records.length) return null;
  const wanted = profileFile(profile ?? readExecutionProfile(capability));
  const preferred = records.filter((record) => record.file === wanted);
  const choices = preferred.length ? preferred : records;
  if (new Set(choices.map((record) => record.file)).size > 1) {
    throw new PublicContractError(
      'platform_export.review.capabilities.' + name,
      'Several execution profiles have evidence. Select the intended verification environment.',
    );
  }
  choices.sort((a, b) => b.checkedAtMs - a.checkedAtMs);
  const [record] = choices;
  if (!record) return null;
  const files = await replayReadCallEvidence(record.files, review, name, capability, source);
  return { files, checkedAtMs: record.checkedAtMs, profile: record.profile };
}

// Recompute historical keys for the exact same compiled capability and ordered
// inputs. Registration binds a verified earlier build to this execution runtime.
function compatibleReadEvidenceKeys(
  home: string,
  platform: string,
  review: ParsedExportReviewV1,
  name: string,
  capability: PublicReadCapabilityV1,
): Array<{ key: string; build: string }> {
  const canonical = capability.strategies.some(
    (s) => s.kind === 'browser_page_script' && s.canonical_document_url,
  );
  const dir = path.join(home, 'draft-package-evidence', platform, name);
  const identity = publicReadRuntimeIdentity();
  const registered = buildInfo().registeredLegacyReadRuntimes(dir, identity.digest, canonical);
  const older = [...identity.previous, ...registered];
  return older.map(({ digest, build }) => ({
    key: keyForReadRuntime(digest, platform, review, name, capability),
    build,
  }));
}

function matchingReceipts(
  home: string,
  platform: string,
  key: string,
  review: ParsedExportReviewV1,
  name: string,
  capability: PublicReadCapabilityV1,
  profile?: ReadExecutionProfile,
  isolatedOnly = false,
): MatchingReceipt[] {
  function read(candidate: string, originalBuild?: string): MatchingReceipt[] {
    const dir = evidenceDir(platform, name, candidate, home);
    let filenames: string[];
    try {
      filenames = fs.readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const wanted = profile && profileFile(profile);
    return filenames.flatMap((file) => {
      if (wanted ? file !== wanted : !/^installed_mcp-[a-f0-9]{64}\.json$/.test(file)) return [];
      const record = readRecord(dir, file, candidate, name);
      if (
        originalBuild &&
        (record.originalBuild !== originalBuild || record.profile.surface !== 'installed_mcp')
      )
        return [];
      if (isolatedOnly && (!record.profile.isolated || record.profile.transport === 'headless'))
        return [];
      return [{ ...record, file }];
    });
  }
  const direct = read(key);
  if (direct.length || profile?.surface === 'injected_smoke') return direct;
  if (readCallEvidenceKey(platform, review, name, capability) !== key) return [];
  return compatibleReadEvidenceKeys(home, platform, review, name, capability).flatMap((older) =>
    read(older.key, older.build),
  );
}

type SavedReadRecord = {
  files: FixtureFile[];
  checkedAtMs: number;
  profile: ReadExecutionProfile;
  digest: string;
  originalBuild?: string;
};
type MatchingReceipt = SavedReadRecord & { file: string };

function readRecord(dir: string, selected: string, key: string, name: string): SavedReadRecord {
  const text = fs.readFileSync(path.join(dir, selected), 'utf8');
  const invalid = (): PublicContractError =>
    new PublicContractError(
      'platform_export.review.capabilities.' + name,
      'Saved read evidence is inconsistent. Inspect or repair the retained record before exporting.',
    );
  let record: unknown;
  try {
    record = JSON.parse(text);
  } catch {
    throw invalid();
  }
  if (!isRecord(record)) throw invalid();
  const build = record.runtime_build_id;
  if (build !== undefined && (typeof build !== 'string' || !/^[a-f0-9]{64}$/.test(build)))
    throw invalid();
  const originalBuild = typeof build === 'string' ? build : undefined;
  const { payload, checkedAtMs } = record;
  if (record.key !== key || !isRecord(record.profile)) throw invalid();
  // Bound to its file name and digest below; a forged shape fails both checks.
  const profile = record.profile as ReadExecutionProfile;
  if (
    profileFile(profile) !== selected ||
    typeof payload !== 'string' ||
    typeof checkedAtMs !== 'number' ||
    !Number.isSafeInteger(checkedAtMs) ||
    checkedAtMs <= 0
  )
    throw invalid();
  const digest = sha256Digest(
    canonicalJson([key, profile, checkedAtMs, payload, ...(originalBuild ? [originalBuild] : [])]),
  );
  if (record.digest !== digest) throw invalid();
  return {
    originalBuild,
    digest,
    files: JSON.parse(payload) as FixtureFile[],
    checkedAtMs,
    profile,
  };
}

/** Planning metadata only. The export still replays every selected fixture. */
export function isolatedReadReceiptSummary(
  home: string,
  platform: string,
  review: ParsedExportReviewV1,
  name: string,
  capability: PublicReadCapabilityV1,
): { key: string; digests: string[]; checkedAtMs: number } | null {
  const key = readCallEvidenceKey(platform, review, name, capability);
  if (!key) return null;
  const receipts = matchingReceipts(home, platform, key, review, name, capability, undefined, true);
  return {
    key,
    digests: receipts.map((receipt) => receipt.digest).sort(byCodeUnits),
    checkedAtMs: receipts.reduce((latest, receipt) => Math.max(latest, receipt.checkedAtMs), 0),
  };
}

/** Read-only planning lookup. The package must contain all the exact response
 * bytes and expectations accepted by an installed consumer in isolated mode.
 * Package release numbers and fixture filenames are distribution metadata. */
export function inspectIsolatedReadEvidence(
  home: string,
  platform: string,
  name: string,
  source: PublicPackageSourceV1,
  review: ParsedExportReviewV1,
  fixtures: FixtureFile[],
): { checkedAtMs: number } | null {
  const capability =
    compilePublicPackageSource(source).package.capabilities[
      name as keyof typeof source.package.capabilities
    ];
  if (!capability || source.package.package_id !== review.package_id || !fixtures.length)
    return null;
  const key = readCallEvidenceKey(platform, review, name, capability);
  if (!key) return null;
  const records = matchingReceipts(home, platform, key, review, name, capability, undefined, true);
  if (!records.length) return null;
  const signature = (file: FixtureFile): string => {
    const value = parsePublicPackageFixtureBytes(JSON.stringify(file.value), 'saved call fixture');
    if (value.kind !== 'call' || value.capability !== name)
      throw Error('Stored call scope changed.');
    const content: Omit<PublicPackageCallFixtureV1, 'version'> & {
      version?: PublicPackageCallFixtureV1['version'];
    } = { ...value };
    delete content.version;
    return sha256Digest(canonicalJson(content as unknown as JsonValueV1));
  };
  const expected = fixtures.map(signature).sort(byCodeUnits).join(',');
  let checkedAtMs = 0;
  for (const receipt of records) {
    if (receipt.files.map(signature).sort(byCodeUnits).join(',') === expected)
      checkedAtMs = Math.max(checkedAtMs, receipt.checkedAtMs);
  }
  if (!checkedAtMs)
    throw new PublicContractError(
      'platform_export.review.capabilities.' + name,
      'The packaged fixtures differ from the saved MCP responses.',
    );
  return checkedAtMs ? { checkedAtMs } : null;
}

// Fixtures contain JSON, including projected HTML and script text in its leaves.
// These values belong to a newly parsed fixture and can be masked before replay.
function scrubFixtureText(value: JsonValueV1, removed: Set<string>): JsonValueV1 {
  let scrubbed = value;
  if (typeof value === 'string') scrubbed = redactEmbeddedKeys(value, removed);
  else if (Array.isArray(value)) scrubbed = value.map((child) => scrubFixtureText(child, removed));
  else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) value[key] = scrubFixtureText(child, removed);
  }
  return scrubbed;
}

/** Scan what the fixture keeps. Credential headers are always removed, and their
 * values must not reappear anywhere in the kept data. Public headers stay only
 * when `keepHeaders` is set: a projected fixture stores none, so a public header
 * that echoes a cookie value (a geo header naming the city cookie) is not kept
 * and is not a reason to refuse. */
function publicFixture(
  fixture: PublicPackageCallFixtureV1,
  name: string,
  keepHeaders: boolean,
): PublicPackageCallFixtureV1 {
  const removed = new Set<string>();
  const embedded = new Set<string>();
  for (const { response } of fixture.responses) {
    const safe: Record<string, string> = {};
    for (const [header, value] of Object.entries(response.headers)) {
      if (isSecretLeafKey(header) || header === 'proxy-authorization') {
        removed.add(value);
        if (header === 'cookie' || header === 'set-cookie') {
          for (const match of value.matchAll(/(?:^|[;,])[^=;,]+=(?:"([^"]+)"|([^;,]+))/g)) {
            // Set-Cookie attributes are public metadata; only cookie pairs can
            // carry the credential.
            if (/^(?:[;,]\s*)?(?:path|domain|expires|max-age|samesite)=/i.test(match[0])) continue;
            removed.add((match[1] ?? match[2] ?? '').trim());
          }
        } else if (/^Bearer |^Basic /i.test(value))
          removed.add(value.slice(value.indexOf(' ') + 1));
      } else safe[header] = value;
    }
    response.headers = keepHeaders ? safe : {};
    response.body = scrubFixtureText(response.body, embedded);
  }
  const bytes = JSON.stringify(fixture);
  if (
    containsCredential(fixture) ||
    [...embedded].some((value) => value.includes('\\')) ||
    [...removed, ...embedded].some(
      (value) =>
        value &&
        (value.length >= 8
          ? bytes.includes(JSON.stringify(value).slice(1, -1))
          : bytes.includes(JSON.stringify(value))),
    )
  ) {
    throw new PublicContractError(
      'platform_export.review.capabilities.' + name,
      'The fixture contains a credential field or value. Supply a public sample before retaining or exporting it.',
    );
  }
  return fixture;
}

/** Copy only the input branches used by the public result projection. Keep array
 * indices stable for replay, without copying unrelated entries or object keys. */
function projectedFixtureBody(body: JsonValueV1, paths: string[][]): JsonValueV1 {
  if (paths.some((path) => path.length === 0)) return body;
  const branches = new Map<string, string[][]>();
  for (const [key, ...tail] of paths) {
    if (key === undefined) continue;
    const matching = branches.get(key) ?? [];
    matching.push(tail);
    branches.set(key, matching);
  }
  return projectedBranches(body, branches);
}

function projectedBranches(body: JsonValueV1, branches: Map<string, string[][]>): JsonValueV1 {
  let projected: JsonValueV1 = null;
  if (Array.isArray(body)) {
    const items: JsonValueV1[] = [];
    for (const [key, rest] of branches) {
      if (!/^(?:0|[1-9]\d*)$/.test(key) || Number(key) >= body.length) continue;
      const index = Number(key);
      while (items.length <= index) items.push(null);
      // The index is below body.length and parsed JSON arrays have no holes.
      items[index] = projectedFixtureBody(body[index] ?? null, rest);
    }
    projected = items;
  } else if (body !== null && typeof body === 'object') {
    projected = Object.fromEntries(
      [...branches]
        .filter(([key]) => Object.hasOwn(body, key))
        .map(([key, rest]) => [key, projectedFixtureBody(body[key] ?? null, rest)]),
    );
  }
  return projected;
}

function minimizeProjectedFixture(
  fixture: PublicPackageCallFixtureV1,
  capability: PublicReadCapabilityV1,
): boolean {
  if (capability.outcomes.length !== 1) return false;
  const [outcome] = capability.outcomes;
  const rule = outcome.cases[0];
  if (
    outcome.cases.length !== 1 ||
    fixture.responses.length !== 1 ||
    !rule ||
    rule.projection.kind !== 'json_object' ||
    rule.matcher.op !== 'all' ||
    !rule.matcher.items.every((item) => item.op === 'status_in' || item.op === 'body_kind') ||
    rule.retry_after !== null
  )
    return false;
  const response = fixture.responses[0]?.response;
  if (!response) return false;
  const tokens = (pointer: string): string[] =>
    pointer === ''
      ? []
      : pointer
          .slice(1)
          .split('/')
          .map((key) => key.replace(/~1/g, '/').replace(/~0/g, '~'));
  const paths: string[][] = [];
  for (const entry of Object.values(rule.projection.entries)) {
    if (entry.kind === 'json_pointer') {
      paths.push(tokens(entry.pointer));
      continue;
    }
    if (entry.include_when !== null || entry.limit !== null || entry.projection.op !== 'object')
      return false;
    const rowFields = Object.values(entry.projection.entries);
    if (
      !rowFields.length ||
      !rowFields.every((field) => field.op === 'get' && field.from === 'raw_item')
    )
      return false;
    const rows = resolveJsonPointer(response.body, entry.items_pointer, 'public fixture rows');
    if (!Array.isArray(rows)) return false;
    const prefix = tokens(entry.items_pointer);
    if (!rows.length) paths.push(prefix);
    for (const field of rowFields) {
      if (field.op !== 'get') return false;
      const suffix = tokens(field.pointer);
      for (let i = 0; i < rows.length; i++) paths.push([...prefix, String(i), ...suffix]);
    }
  }
  response.body = projectedFixtureBody(response.body, paths);
  response.headers = {};
  delete response.selector_matches;
  return true;
}

export async function replayReadCallEvidence(
  files: FixtureFile[],
  review: ParsedExportReviewV1,
  name: string,
  capability: PublicReadCapabilityV1,
  source?: PublicPackageSourceV1,
): Promise<FixtureFile[]> {
  const invalid = (): PublicContractError =>
    new PublicContractError(
      'platform_export.review.capabilities.' + name,
      'Recorded responses do not replay to the reviewed successful result. Inspect the saved execution.',
    );
  const required = reviewedFixtures(review, name);
  if (!Array.isArray(files) || files.length !== required.length) throw invalid();
  const checked: FixtureFile[] = [];
  const parsed = files.map((entry) =>
    parsePublicPackageFixtureBytes(JSON.stringify(entry.value), 'saved read fixture'),
  );
  for (const spec of required) {
    const index = parsed.findIndex(
      (fixture) =>
        fixture.kind === 'call' &&
        fixture.capability === name &&
        canonicalJson(spec.input) === canonicalJson(fixture.input),
    );
    if (index < 0) throw invalid();
    const fixture = parsed.splice(index, 1)[0];
    if (fixture?.kind !== 'call') throw invalid();
    // Check only what the fixture keeps: response fields the projection never
    // reads are dropped first. Headers are restored for the check, so a
    // credential they carried cannot reappear in the kept data unnoticed; a
    // projected fixture then keeps none of them.
    const headers = fixture.responses.map(({ response }) => [response, response.headers] as const);
    const minimized = minimizeProjectedFixture(fixture, capability);
    for (const [response, original] of headers) response.headers = original;
    publicFixture(fixture, name, !minimized);
    let i = 0;
    const response = (id: StableContractIdV1): Promise<PublicHttpResponseV1> => {
      const item = fixture.responses[i++];
      if (!item || item.strategy_id !== id) return Promise.reject(invalid());
      return Promise.resolve({
        ...item.response,
        html_selector_exists: (selector: string) =>
          item.response.selector_matches?.[selector] === true,
      });
    };
    // Every transport receives only recorded responses, including page scripts.
    const caller = new PublicCallerV1(
      (_, s) => response(s.request.strategy_id),
      () => 0,
      (_, s) => response(s.strategy_id),
      (_, s) => response(s.request.strategy_id),
      (_, s) => response(s.strategy_id),
    );
    const result = source
      ? await installedRead(source, name, fixture.input, caller)
      : await caller.call(capability, fixture.input);
    if (
      result.kind !== 'outcome' ||
      result.outcome_class !== 'success' ||
      i !== fixture.responses.length ||
      canonicalJson(result as unknown as JsonValueV1) !== canonicalJson(fixture.expected.result)
    )
      throw invalid();
    const ids = requestedDetailIdentifiers(name, fixture.input);
    if (ids.length) {
      const assertions =
        capability.outcomes
          .find((o) => o.outcome_id === result.outcome_id)
          ?.cases.find((c) => c.case_id === result.case_id)?.assertions ?? [];
      const fields = identifierFields({
        capability: name,
        input: fixture.input,
        expected: { data: result.data },
      });
      const covered = ids.every(
        ([key]) =>
          assertions.some(
            (a) => a.kind === 'input_output_equal' && a.input_pointer === '/' + key,
          ) || fields.some(([field]) => field === key || (ids.length === 1 && field === 'id')),
      );
      if (!covered || !matchesIdentifierFields(fields, result.data)) {
        throw new PublicContractError(
          'platform_export.review.capabilities.' + name,
          'The detail result does not prove the requested identifier. Expose its ID or declare an input_output_equal assertion on the matching result field.',
        );
      }
    }
    checked.push({
      name: packageFixtureFileName(spec.fixture_id, spec.kind),
      value: { ...fixture, version: review.version },
    });
  }
  return checked;
}
