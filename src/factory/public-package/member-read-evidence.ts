import fs from 'node:fs';
import path from 'node:path';
import { PublicCallerV1, type PublicCallResultV1 } from '../../consumer/call';
import { getKluraHome } from '../../paths';
import {
  PublicContractError,
  parseCapabilityId,
  sha256Digest,
  type CapabilityIdV1,
} from '../../public/contracts/common';
import type { PublicAuthenticationContractV1 } from '../../public/contracts/authentication';
import { canonicalJson, type JsonValueV1 } from '../../public/contracts/json';
import type { PublicReadCapabilityV1, PublicToolPackageV1 } from '../../public/contracts/package';
import type {
  PublicPackageCallFixtureV1,
  PublicPackageRunFixtureV1,
} from '../../public/contracts/fixture';
import { readRuntimeBuildId } from '../../strategies/post-save-verification-proof';
import { writeJsonAtomically } from '../../utils/owner-file-lock';
import { compilePublicPackageSource, type PublicPackageSourceV1 } from './compiler';
import { installedRead, installedCollection } from './installed-read';
import { syntheticMemberFixture, syntheticMemberRunFixture } from './member-fixture';
import type { ParsedFixtureReviewV1 } from './capability-review';
import type { ParsedExportReviewV1 } from './export-review';
import { smokeRealm, type SmokeSessionProviderV1 } from './smoke-session';
import { recordingPublicCaller } from './smoke-executors';

type Execution = Omit<PublicReadCapabilityV1, 'description'>;

const hash = (value: unknown): string => sha256Digest(canonicalJson(value as JsonValueV1));
function execution(cap: PublicReadCapabilityV1): Execution {
  const rest: Execution & { description?: string } = { ...cap };
  delete rest.description;
  return rest;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function safeRead(cap: PublicReadCapabilityV1): boolean {
  const read = (s: string): boolean => s === 'GET' || s === 'HEAD';
  return (
    cap.effect === 'read' &&
    !cap.control &&
    !cap.browser_resources?.egress_rules.some((rule) => !rule.methods.every(read)) &&
    cap.strategies.every((s) =>
      s.kind === 'http_request' ? read(s.request.method) : !s.interaction,
    )
  );
}
/** A named profile can sign into a different account. Bind its origin-filtered
 * state too, without copying credentials into receipts or exported packages. */
export function memberEvidenceScope(
  platform: string,
  identity: string,
  state: JsonValueV1,
): string {
  if (!identity || identity === 'default') throw Error('Select a named member identity.');
  return hash(['member-session-v1', platform, identity, state]);
}

type Binding = {
  cap: PublicReadCapabilityV1;
  contract: PublicAuthenticationContractV1;
  check: PublicReadCapabilityV1;
  file: string;
  key: string;
};
type Observed = { outcome: string; case_id: string; data_digest: string };
type SavedObservation = Observed & { checkedAtMs: number };

function binding(
  pkg: PublicToolPackageV1,
  name: CapabilityIdV1,
  input: JsonValueV1,
  scope: string,
  home = getKluraHome(),
): Binding | null {
  const cap = pkg.capabilities[name];
  if (cap?.visibility === 'public' && cap.authentication.mode !== 'required') return null;
  if (!cap || cap.authentication.mode === 'none' || !safeRead(cap)) return null;
  const contract = pkg.authentication_contracts[cap.authentication.authentication_contract_id];
  const check = contract && pkg.capabilities[contract.check.capability];
  if (!contract || contract.kind !== 'login' || !check || check.collection || !safeRead(check))
    return null;
  const key = hash([
    'member-call-v2',
    scope,
    readRuntimeBuildId(),
    pkg.package_id,
    name,
    execution(cap),
    contract,
    execution(check),
    input,
  ]);
  const file = path.join(home, 'member-read-evidence', pkg.package_id, name, key + '.json');
  return { cap, contract, check, file, key };
}

function observation(result: PublicCallResultV1): Observed {
  if (result.kind !== 'outcome' || result.outcome_class !== 'success') {
    const code = result.kind === 'failure' ? result.code : result.kind;
    throw Error('The installed member read did not pass: ' + code);
  }
  return { outcome: result.outcome_id, case_id: result.case_id, data_digest: hash(result.data) };
}
function read(b: Binding): SavedObservation | null {
  let bytes;
  try {
    bytes = fs.readFileSync(b.file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const proof: unknown = JSON.parse(bytes);
  if (!isRecord(proof)) throw Error('Invalid saved member read evidence.');
  const { checked_at: checkedAt, observed } = proof;
  if (
    proof.key !== b.key ||
    proof.surface !== 'installed_mcp_isolated_headed' ||
    typeof checkedAt !== 'number' ||
    !Number.isSafeInteger(checkedAt) ||
    proof.digest !== hash([b.key, proof.surface, checkedAt, observed]) ||
    !isRecord(observed) ||
    !/^[a-f0-9]{64}$/.test(String(observed.data_digest))
  )
    throw Error('Invalid saved member read evidence.');
  // The digest above binds the stored observation written by store().
  return { ...(observed as Observed), checkedAtMs: checkedAt };
}
function store(b: Binding, observed: Observed): void {
  const surface = 'installed_mcp_isolated_headed';
  const checked_at = Date.now();
  fs.mkdirSync(path.dirname(b.file), { recursive: true, mode: 0o700 });
  writeJsonAtomically(
    b.file,
    {
      key: b.key,
      surface,
      checked_at,
      observed,
      digest: hash([b.key, surface, checked_at, observed]),
    },
    { mode: 0o600, fsync: true },
  );
}

export function savedMemberFixture(
  pkg: PublicToolPackageV1,
  name: CapabilityIdV1,
  input: JsonValueV1,
  scope: string,
  expected?: JsonValueV1,
): { value: PublicPackageCallFixtureV1; checkedAtMs: number } | null {
  const b = binding(pkg, name, input, scope);
  const proof = b && read(b);
  if (!b || !proof) return null;
  if (expected !== undefined && proof.data_digest !== hash(expected))
    throw Error('The saved read differs from the expected member data.');
  return {
    value: syntheticMemberFixture(b.cap, name, pkg.version, proof.outcome, proof.case_id),
    checkedAtMs: proof.checkedAtMs,
  };
}

function requireIsolatedVerifier(): void {
  if (
    process.platform !== 'linux' ||
    process.env.KLURA_APIFY_TEST_RUN !== '1' ||
    process.env.KLURA_APIFY_ISOLATED_HEADFUL !== '1'
  )
    throw Error('Verify a member read in isolated headed Chrome.');
}

function reserveAttempt(b: Binding, state: JsonValueV1): string {
  fs.mkdirSync(path.dirname(b.file), { recursive: true, mode: 0o700 });
  // An interrupted attempt covers these same credentials. A replacement
  // session can retry a failed check without resetting successful evidence.
  const attempt = b.file + '.' + hash(state) + '.attempt';
  try {
    fs.writeFileSync(attempt, 'started\n', { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST')
      throw Error(
        'This member read already has a pending or failed attempt. Inspect it before another site visit.',
        { cause: err },
      );
    throw err;
  }
  return attempt;
}

type RunSpec = Extract<ParsedFixtureReviewV1, { kind: 'run' }>;

function runBinding(
  pkg: PublicToolPackageV1,
  name: CapabilityIdV1,
  spec: RunSpec,
  scope: string,
  home = getKluraHome(),
): Binding | null {
  const b = binding(pkg, name, spec.input, scope, home);
  const collection = b?.cap.collection;
  if (!b || !collection || collection.task_kinds.some((task) => task.capability !== name))
    return null;
  // The call key binds the whole owner, including its topology, plus the login check.
  const key = hash(['member-run-v1', b.key, spec.caller_bounds, spec.input_mode_id]);
  return { ...b, key, file: path.join(path.dirname(b.file), key + '.json') };
}

function savedMemberRunObservation(
  pkg: PublicToolPackageV1,
  name: CapabilityIdV1,
  spec: RunSpec,
  scope: string,
): SavedObservation | null {
  const b = runBinding(pkg, name, spec, scope);
  const proof = b && read(b);
  if (proof && (!spec.expected_items || proof.data_digest !== hash(spec.expected_items)))
    throw Error('The reviewed list differs from the verified member rows.');
  return proof;
}

/** Recheck the private receipts used by an exported member read without a
 * browser or model. The caller also checks the digest of the delivered tree. */
export function inspectMemberExportProof(
  home: string,
  source: PublicPackageSourceV1,
  review: ParsedExportReviewV1,
  capability: string,
  scope: string,
  treeDigest: string,
): { digest: string; checkedAtMs: number } | null {
  const pkg = compilePublicPackageSource(source).package;
  const name = parseCapabilityId(capability, 'member_read.capability');
  const cap = pkg.capabilities[name];
  const realm = cap && smokeRealm(pkg, cap);
  if (
    !realm ||
    realm.contract.kind !== 'login' ||
    cap.authentication.mode !== 'required' ||
    cap.visibility !== 'public' ||
    !/^[a-f0-9]{64}$/.test(treeDigest)
  )
    return null;
  const check = realm.contract.check.capability;
  if (
    Object.keys(review.capabilities).length !== 2 ||
    !review.capabilities[name] ||
    !review.capabilities[check] ||
    realm.check_capability.visibility !== 'internal'
  )
    return null;
  const witnesses = [];
  for (const id of [name, check]) {
    const fixtures = review.capabilities[id]?.fixtures;
    if (!fixtures?.length) return null;
    for (const spec of fixtures) {
      const b =
        spec.kind === 'run'
          ? runBinding(pkg, id, spec, scope, home)
          : binding(pkg, id, spec.input, scope, home);
      const proof = b && read(b);
      if (
        !b ||
        !proof ||
        (spec.kind === 'run' &&
          (!spec.expected_items || proof.data_digest !== hash(spec.expected_items)))
      )
        return null;
      witnesses.push({ key: b.key, proof });
    }
  }
  const checkedAtMs = Math.min(...witnesses.map((entry) => entry.proof.checkedAtMs));
  const digest = hash(['verified-member-export-v1', treeDigest, name, scope, review, witnesses]);
  return { digest, checkedAtMs };
}

export async function savedMemberRunFixture(
  source: PublicPackageSourceV1,
  pkg: PublicToolPackageV1,
  name: CapabilityIdV1,
  spec: RunSpec,
  scope: string,
): Promise<{ value: PublicPackageRunFixtureV1; checkedAtMs: number } | null> {
  const proof = savedMemberRunObservation(pkg, name, spec, scope);
  if (!proof) return null;
  return {
    value: await syntheticMemberRunFixture(
      source,
      name,
      spec.input_mode_id,
      proof.outcome,
      proof.case_id,
    ),
    checkedAtMs: proof.checkedAtMs,
  };
}

async function verifyMemberRun(
  source: PublicPackageSourceV1,
  pkg: PublicToolPackageV1,
  name: CapabilityIdV1,
  spec: RunSpec,
  scope: string,
  session: { contractId: string; state: JsonValueV1 },
  expectations: ReadonlyMap<string, JsonValueV1>,
): Promise<void> {
  requireIsolatedVerifier();
  const b = runBinding(pkg, name, spec, scope);
  if (
    !b ||
    !b.cap.collection ||
    b.cap.authentication.mode !== 'required' ||
    b.cap.authentication.authentication_contract_id !== session.contractId ||
    !spec.expected_items ||
    !spec.caller_bounds ||
    typeof spec.caller_bounds !== 'object' ||
    Array.isArray(spec.caller_bounds)
  )
    throw Error('A member run needs a reviewed collection, login and independent expected rows.');
  const [firstTask] = b.cap.collection.task_kinds;
  if (!firstTask)
    throw Error('A member run needs a reviewed collection, login and independent expected rows.');
  const outcomes = b.cap.outcomes.filter(
    (o) => firstTask.page_outcome_ids.includes(o.outcome_id) && o.class === 'success',
  );
  const candidates = new Set<string>();
  for (const o of outcomes)
    for (const c of o.cases) {
      try {
        await syntheticMemberRunFixture(source, name, spec.input_mode_id, o.outcome_id, c.case_id);
        candidates.add(JSON.stringify([o.outcome_id, c.case_id]));
      } catch (error) {
        // Unsupported projections may coexist with a supported success case.
        if (!(error instanceof PublicContractError && error.field === 'member_fixture'))
          throw error;
      }
    }
  if (!candidates.size)
    throw Error('No reviewed page case can produce a replayable synthetic member collection.');
  const attempt = reserveAttempt(b, session.state);
  try {
    const live = recordingPublicCaller({ headless: false }).caller;
    const check = observation(
      await live.call(b.check, b.contract.check.input, { browser_storage_state: session.state }),
    );
    if (!b.contract.check.authenticated_outcome_ids.some((id) => id === check.outcome))
      throw Error('The reviewed login check did not confirm this session.');
    const observedCalls = new Map<string, Observed>();
    const cases = new Set<string>();
    let pageCount = 0;
    const ownerDigest = hash(execution(b.cap));
    class Witness extends PublicCallerV1 {
      override async call(
        ...args: Parameters<PublicCallerV1['call']>
      ): ReturnType<PublicCallerV1['call']> {
        if (hash(execution(args[0])) !== ownerDigest)
          throw Error('Unexpected member page capability.');
        const result = await live.call(...args);
        const observed = observation(result);
        cases.add(JSON.stringify([observed.outcome, observed.case_id]));
        pageCount++;
        const key = canonicalJson(args[1]);
        if (expectations.has(key)) {
          if (observed.data_digest !== hash(expectations.get(key)))
            throw Error('The member page differs from its independent example.');
          observedCalls.set(key, observed);
        }
        return result;
      }
    }
    const { result, items } = await installedCollection(
      source,
      name,
      spec.input,
      spec.caller_bounds,
      spec.input_mode_id,
      new Witness(),
      session,
    );
    const witness = [...cases][0];
    if (
      result.kind !== 'scrape_outcome' ||
      result.stop.kind !== 'source_exhausted' ||
      pageCount < 2 ||
      hash(items) !== hash(spec.expected_items) ||
      cases.size !== 1 ||
      !witness ||
      !candidates.has(witness)
    )
      throw Error(
        'The installed member list did not prove the reviewed rows and pagination to source exhaustion.',
      );
    const [outcome, case_id] = JSON.parse(witness) as [string, string];
    for (const [input, observed] of observedCalls) {
      const page = binding(pkg, name, JSON.parse(input) as JsonValueV1, scope);
      if (page && !read(page)) store(page, observed);
    }
    const checkKey = binding(pkg, b.contract.check.capability, b.contract.check.input, scope);
    if (checkKey && b.check.visibility === 'internal' && !read(checkKey)) store(checkKey, check);
    store(b, { outcome, case_id, data_digest: hash(items) });
  } catch (error) {
    writeJsonAtomically(attempt, { state: 'failed', at: Date.now() }, { mode: 0o600, fsync: true });
    throw error;
  }
}
/** Only an actual installed call can issue a portable member-read receipt. The
 * independent expected value stays private; a synthetic replay cannot issue one. */
async function verifyInstalledMemberRead(
  source: PublicPackageSourceV1,
  name: string,
  input: JsonValueV1,
  expectedData: JsonValueV1,
  scope: string,
  session: { contractId: string; state: JsonValueV1 },
): Promise<{ reused: boolean }> {
  const id = parseCapabilityId(name, 'member_read.capability');
  const pkg = compilePublicPackageSource(source).package;
  const b = binding(pkg, id, input, scope);
  if (
    !b ||
    b.cap.visibility !== 'public' ||
    b.cap.authentication.mode === 'none' ||
    b.cap.authentication.authentication_contract_id !== session.contractId
  )
    throw Error('A matching reviewed member read and login contract are required.');
  requireIsolatedVerifier();
  const bound: Binding = b;
  const previous = read(b);
  if (previous) {
    if (previous.data_digest !== hash(expectedData))
      throw Error('The saved read differs from the expected member data.');
    return { reused: true };
  }
  const attempt = reserveAttempt(b, session.state);
  const live = recordingPublicCaller({ headless: false }).caller;
  let checked: Observed | undefined;
  class Witness extends PublicCallerV1 {
    override async call(
      ...args: Parameters<PublicCallerV1['call']>
    ): ReturnType<PublicCallerV1['call']> {
      const result = await live.call(...args);
      if (
        !checked &&
        hash(execution(args[0])) === hash(execution(bound.check)) &&
        hash(args[1]) === hash(bound.contract.check.input) &&
        result.kind === 'outcome' &&
        result.outcome_class === 'success' &&
        bound.contract.check.authenticated_outcome_ids.includes(result.outcome_id)
      )
        checked = observation(result);
      return result;
    }
  }
  try {
    const observed = observation(await installedRead(source, name, input, new Witness(), session));
    if (!checked || observed.data_digest !== hash(expectedData))
      throw Error('The installed check or the expected private member data did not match.');
    const checkBinding = binding(pkg, b.contract.check.capability, b.contract.check.input, scope);
    // An internal check may be reused for export on the exact input that the
    // consumer requested. Never certify another visible capability transitively.
    if (checkBinding && b.check.visibility === 'internal' && checkBinding.contract === b.contract)
      store(checkBinding, checked);
    store(b, observed);
    return { reused: false };
  } catch (err) {
    writeJsonAtomically(attempt, { state: 'failed', at: Date.now() }, { mode: 0o600, fsync: true });
    throw err;
  }
}

export async function verifyReviewedMemberExamples(
  platform: string,
  source: PublicPackageSourceV1,
  pkg: PublicToolPackageV1,
  review: ParsedExportReviewV1,
  name: CapabilityIdV1,
  examples: ReadonlyArray<{ input: JsonValueV1; data: JsonValueV1 }>,
  sessionProvider?: SmokeSessionProviderV1,
): Promise<string> {
  const cap = pkg.capabilities[name];
  const realm = cap && smokeRealm(pkg, cap);
  if (
    !cap ||
    cap.authentication.mode !== 'required' ||
    !realm ||
    realm.contract.kind !== 'login' ||
    Object.keys(review.capabilities).some(
      (n) => n !== name && n !== realm.contract.check.capability,
    )
  ) {
    throw Error('Review one required member read with its login check.');
  }
  const specs = review.capabilities[name]?.fixtures;
  if (!specs) throw Error('Review one required member read with its login check.');
  const expectations = new Map<string, JsonValueV1>();
  for (const e of examples) {
    const key = canonicalJson(e.input);
    if (expectations.has(key) && hash(expectations.get(key)) !== hash(e.data))
      throw Error('Two independent member examples disagree for the same input.');
    expectations.set(key, e.data);
  }
  const jobs = specs
    .filter((spec) => spec.kind === 'call')
    .map((spec) => ({
      input: spec.input,
      expected: expectations.get(canonicalJson(spec.input)),
    }));
  if ([...expectations.keys()].some((k) => !jobs.some((j) => canonicalJson(j.input) === k)))
    throw Error('A discovered member example is missing from the review.');
  const runs = specs.filter((spec) => spec.kind === 'run');
  const state = await sessionProvider?.(realm);
  if (!state || state.kind !== 'session' || !state.identity)
    throw Error('Member verification needs the current named session.');
  const scope = memberEvidenceScope(platform, state.identity, state.state);
  const missingRuns: RunSpec[] = [];
  for (const spec of runs) {
    if (!spec.expected_items)
      throw Error('Supply independent expected_items for the reviewed member collection.');
    if (!savedMemberRunObservation(pkg, name, spec, scope)) missingRuns.push(spec);
  }
  const unverified = jobs.filter(
    (job) => !savedMemberFixture(pkg, name, job.input, scope, job.expected),
  );
  if (!unverified.length && !missingRuns.length) return scope;
  const pending: Array<{ input: JsonValueV1; expected: JsonValueV1 }> = [];
  for (const job of unverified) {
    if (job.expected === undefined)
      throw Error('Member verification needs the independent expected result for each new input.');
    pending.push({ input: job.input, expected: job.expected });
  }
  for (const spec of missingRuns) {
    if (!savedMemberRunObservation(pkg, name, spec, scope))
      await verifyMemberRun(
        source,
        pkg,
        name,
        spec,
        scope,
        { contractId: cap.authentication.authentication_contract_id, state: state.state },
        expectations,
      );
  }
  for (const job of pending.filter(
    (job) => !savedMemberFixture(pkg, name, job.input, scope, job.expected),
  ))
    await verifyInstalledMemberRead(source, name, job.input, job.expected, scope, {
      contractId: cap.authentication.authentication_contract_id,
      state: state.state,
    });
  return scope;
}
