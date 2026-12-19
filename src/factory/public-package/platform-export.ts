import { loadSavedReadReview } from './saved-read-review';
import { asIdentifierSlug } from '../../validators';
import fs from 'node:fs';
export { mergeReviewedPackageUpdate, sameBrowserProgram } from './package-update';
import path from 'node:path';
import {
  parseSessionName,
  parseExactRecord,
  PublicContractError,
  sha256Digest,
  type CapabilityIdV1,
  type PackageIdV1,
  type PackageVersionV1,
  type Sha256DigestV1,
  type StableContractIdV1,
} from '../../public/contracts/common';
import { calculateAuthenticationContractDigest } from '../../public/contracts/authentication';
import { canonicalJson, type JsonValueV1 } from '../../public/contracts/json';
import {
  assessPackageFixtureCoverage,
  PACKAGE_FIXTURE_KINDS,
  PACKAGE_FIXTURE_SCHEMA_VERSION,
  packageFixtureFileName,
  parsePublicPackageFixtureBytes,
  planPackageFixtureCoverage,
} from '../../public/contracts/fixture';
import { TOOLS_PACKAGE_LAYOUT_V1 } from './tools-layout';
import {
  assertExportingRuntimeInRange,
  parseExportReview,
  parsePlatform,
  parseToolsRepositoryPath,
  type ParsedExportReviewV1,
} from './export-review';
import { buildCapabilitySource, type ParsedFixtureReviewV1 } from './capability-review';
import type { PublicHttpResponseV1 } from '../../consumer/execution/node-http';
import type {
  PublicBrowserIdentityV1,
  PublicDeniedResourceV1,
  PublicExecutionDiagnosticV1,
} from '../../consumer/execution/node-http';
import { collectStrategyOutcomeSelectors } from '../../consumer/execution/public-browser/outcome-selectors';
import type { PublicReadCapabilityV1 } from '../../public/contracts/package';
import { projectOutcome } from '../../public/contracts/outcome-projection';
import { validateJsonSchema } from '../../public/contracts/json-schema';
import { planScrapeRun } from '../../consumer/scrape/planner';
import { listPlatformSkills, loadStrategies, type Strategy } from '../../strategies/skills';
import {
  assessPostSaveVerificationProof,
  POST_SAVE_PROOF_ASSESSMENT_KINDS,
} from '../../strategies/post-save-verification-proof';
import {
  compilePublicPackageSource,
  assertPackageRuntimeRange,
  browserFeatureExportRange,
  type CompiledPublicPackageV1,
  type PublicPackageSourceV1,
  type PublicReadCapabilitySourceV1,
} from './compiler';
import {
  savedMemberFixture,
  savedMemberRunFixture,
  verifyReviewedMemberExamples,
} from './member-read-evidence';
import { syntheticMemberFixture } from './member-fixture';
import { installedRead } from './installed-read';
import {
  isolatedReadReceiptSummary,
  loadReadCallEvidence,
  readCallEvidenceKey,
  readExecutionProfile,
  type ReadExecutionProfile,
  replayReadCallEvidence,
  reserveReadCall,
  retainReadCallEvidence,
} from './read-call-evidence';
import {
  assessExportTreeManifest,
  createExportTreeManifest,
  type ExportTreeManifestV1,
} from './export-tree';
import {
  emptyCollections,
  isNullableCollectionField,
  uniformlyNullCollectionFields,
} from './collection-integrity';
import { hasExecutedPostSaveStamp } from '../../strategies/verification-status';
import {
  smokeRealm,
  smokeSession,
  observeLoginCheck,
  SmokeRealmsV1,
  type LoginCheckObservationV1,
  type SmokeSessionProviderV1,
} from './smoke-session';
import {
  recordingPublicCaller,
  smokeCall,
  smokeRun,
  type SmokeExecutionV1,
  type SmokeRunContextV1,
  type SmokeRunExecutionV1,
  type SmokeRunFixtureV1,
} from './smoke-executors';

export const PACKAGE_EXPORT_AUDIT_CODES = {
  invalidExport: 'invalid_export',
  platformNotFound: 'platform_not_found',
  capabilityNotSaved: 'capability_not_saved',
  fixtureCoverageIncomplete: 'fixture_coverage_incomplete',
  strategyNotExportable: 'strategy_not_exportable',
  strategyNotVerified: 'strategy_not_verified',
  strategyVerificationStale: 'strategy_verification_stale',
  smokeFailed: 'smoke_failed',
  targetExists: 'target_exists',
} as const;

export type PackageExportAuditCodeV1 =
  (typeof PACKAGE_EXPORT_AUDIT_CODES)[keyof typeof PACKAGE_EXPORT_AUDIT_CODES];

/** What one live response looked like to the outcome contracts, kept short
 *  enough to read inside an audit rejection. */
export interface ObservedSmokeResponseV1 {
  strategy_id: StableContractIdV1;
  status: number;
  media_type: string | null;
  body_kind: PublicHttpResponseV1['body_kind'];
  body_preview: string;
  /** The whole body, when it is small enough to carry. A reviewer widening a
   *  schema to what the package's own call returned needs the answer itself,
   *  not its first few hundred characters. */
  body?: PublicHttpResponseV1['body'];
  denied_resources?: PublicDeniedResourceV1[];
  /** Which of the capability's declared selectors matched the responding page. */
  selector_matches?: Record<string, boolean>;
  browser_identity?: PublicBrowserIdentityV1;
}

export interface PackageExportAuditIssueV1 {
  code: PackageExportAuditCodeV1;
  path: string;
  message: string;
  remedy: string;
  login_check?: LoginCheckObservationV1;
  diagnostic?: PublicExecutionDiagnosticV1;
  observed?: ObservedSmokeResponseV1[];
}

const OBSERVED_BODY_PREVIEW_BYTES = 800;
const OBSERVED_BODY_BYTES = 64 * 1024;

function observedSmokeResponses(
  responses: ReadonlyArray<{ strategy_id: StableContractIdV1; response: PublicHttpResponseV1 }>,
  capabilities: readonly PublicReadCapabilityV1[],
): ObservedSmokeResponseV1[] {
  return responses.map(({ strategy_id, response }) => {
    const body = canonicalJson(response.body);
    const selectorMatches = recordedSelectorMatches({ strategy_id, response }, capabilities);
    return {
      strategy_id,
      status: response.status,
      media_type: response.media_type,
      body_kind: response.body_kind,
      body_preview:
        body.length > OBSERVED_BODY_PREVIEW_BYTES
          ? `${body.slice(0, OBSERVED_BODY_PREVIEW_BYTES)}… (${body.length} chars)`
          : body,
      ...(body.length > OBSERVED_BODY_BYTES ? {} : { body: response.body }),
      ...(response.denied_resources === undefined || response.denied_resources.length === 0
        ? {}
        : { denied_resources: response.denied_resources }),
      ...(selectorMatches === undefined ? {} : { selector_matches: selectorMatches }),
      ...(response.browser_identity === undefined
        ? {}
        : { browser_identity: response.browser_identity }),
    };
  });
}

export type PlatformPackageExportResultV1 =
  | {
      kind: 'package_exported';
      platform: string;
      package_id: PackageIdV1;
      version: PackageVersionV1;
      package_digest: Sha256DigestV1;
      manifest_digest: Sha256DigestV1;
      target_directory: string;
      package_source_path: string;
      registry_path: string;
      fixture_paths: string[];
      verification_source?: 'saved_package_draft';
      export_tree: ExportTreeManifestV1;
      capabilities: CapabilityIdV1[];
      git_changed: false;
      published: false;
    }
  | {
      kind: 'export_audit_failed';
      platform: string;
      package_id: string | null;
      issues: PackageExportAuditIssueV1[];
      files_written: false;
      git_changed: false;
      published: false;
    };

export interface PlatformPackageExportDependenciesV1 {
  /** A private order selects the exact locally approved identity and state. */
  required_member_scope?: string;
  /** Require saved evidence for every capability before any transport or session is opened. */
  require_saved_evidence?: boolean | readonly string[];
  /** Save-path verification journals the dispatch and retains its checked response before
   *  promotion. */
  retain_draft_attempt?: boolean;
  /** Reopen an exact installed consumer receipt locally after delegated verification. */
  require_saved_profile?: ReadExecutionProfile;
  discovery_examples?: ReadonlyArray<{ input: JsonValueV1; data: JsonValueV1 }>;
  /** Live draft progress only. Carries no data and grants no export evidence. */
  on_second_discovery_example?: () => void;
  load_platform_capabilities?: (platform: string) => string[];
  load_strategies?: (platform: string, capability: string) => Strategy[];
  smoke_call?: (
    capability: PublicReadCapabilityV1,
    input: JsonValueV1,
    session?: JsonValueV1,
  ) => Promise<SmokeExecutionV1>;
  /** Establishes a consent realm's session for the smoke; the default runs
   *  the realm's grant in a headless kernel browser. */
  smoke_session?: SmokeSessionProviderV1;
  /** Supplies browser state locally for an existing test login. The exporter
   *  checks the realm before using this state and keeps it out of fixtures. */
  smoke_login_session?: SmokeSessionProviderV1;
  smoke_browser_headless?: boolean;
  smoke_run?: (
    capability: PublicReadCapabilityV1,
    fixture: SmokeRunFixtureV1,
    context: SmokeRunContextV1,
  ) => Promise<SmokeRunExecutionV1>;
}

type VerifiedPlatformPackageDraftV1 = {
  kind: 'package_draft_verified';
  executionProfile?: ReadExecutionProfile;
  package_digest: Sha256DigestV1;
  export: () => PlatformPackageExportResultV1;
  member_scope?: string;
  retainEvidence: () => void;
  checkedAtMs: number;
  example: {
    fresh: boolean;
    status: number;
    body: JsonValueV1;
    input: JsonValueV1;
    result: JsonValueV1;
  };
};

type ExportAuditFailureV1 = Extract<PlatformPackageExportResultV1, { kind: 'export_audit_failed' }>;

/**
 * Builds one PR-ready tools-repository directory from reviewed local skills.
 * The export stops before git, signing, registry deployment, or activation.
 */
export async function exportPlatformPackageToTools(
  value: unknown,
  dependencies: PlatformPackageExportDependenciesV1 = {},
): Promise<PlatformPackageExportResultV1> {
  const prepared = await preparePlatformPackage(value, dependencies);
  return prepared.kind === 'package_draft_verified' ? prepared.export() : prepared;
}

/** The ordinary MCP and CLI export paths never dispatch a smoke call. */
export async function exportVerifiedPlatformPackageToTools(
  value: unknown,
): Promise<PlatformPackageExportResultV1> {
  let requiredScope: string | undefined;
  if (value && typeof value === 'object' && Object.hasOwn(value, 'capability')) {
    let platform = '';
    try {
      const input = parseExactRecord(value, 'platform_export', [
        'platform',
        'tools_repository_path',
        'capability',
      ]);
      platform = parsePlatform(input.platform);
      const capability = asIdentifierSlug(input.capability, 'platform_export.capability');
      const saved = loadSavedReadReview(platform, capability);
      if (!saved)
        return auditFailure(platform, null, [
          {
            code: PACKAGE_EXPORT_AUDIT_CODES.strategyNotVerified,
            path: 'platform_export.capability',
            message: 'No saved package review for ' + capability + '.',
            remedy: 'Verify the public read during save, or supply a reviewed package contract.',
          },
        ]);
      requiredScope = saved.memberScope;
      value = {
        platform,
        tools_repository_path: input.tools_repository_path,
        review: saved.review,
      };
    } catch (error) {
      return platformExportError(platform, null, error);
    }
  }
  return exportPlatformPackageToTools(value, {
    require_saved_evidence: true,
    required_member_scope: requiredScope,
  });
}

// Use the same compilation as export, including its browser program digest.
// A source capability still contains null for compiler-owned fields.
export function inspectReviewedReadDraftEvidence(
  home: string,
  platform: string,
  name: string,
  rawReview: unknown,
  strategy: Strategy,
): ReturnType<typeof isolatedReadReceiptSummary> {
  platform = parsePlatform(platform);
  name = asIdentifierSlug(name, 'platform_export.capability');
  const review = parseExportReview(rawReview);
  const reviewed = review.capabilities[name];
  if (!Object.hasOwn(review.capabilities, name) || !reviewed) return null;
  const single = { ...review, capabilities: { [name]: reviewed } };
  const built = buildPackageSource(platform, single, () => [strategy]);
  if ('issues' in built) return null;
  const capability = built.compiled.package.capabilities[name as CapabilityIdV1];
  if (!capability) return null;
  return isolatedReadReceiptSummary(home, platform, single, name, capability);
}

export function verifyPublicReadPackageDraft(
  value: unknown,
  draft: { capability: string; strategy: Strategy },
  dependencies: PlatformPackageExportDependenciesV1 = {},
): Promise<VerifiedPlatformPackageDraftV1 | ExportAuditFailureV1> {
  return preparePlatformPackage(value, dependencies, {
    capability: draft.capability,
    strategy: structuredClone(draft.strategy),
  });
}

type FixtureFileV1 = { name: string; value: unknown };
type SmokeCallV1 = NonNullable<PlatformPackageExportDependenciesV1['smoke_call']>;
type DraftV1 = { capability: string; strategy: Strategy };
type BuiltPackageV1 = { source: PublicPackageSourceV1; compiled: CompiledPublicPackageV1 };
type ReadCallRecorderV1 = ReturnType<typeof reserveReadCall>;
type DiscoverySampleV1 = {
  input: JsonValueV1;
  expected: { result: { data: JsonValueV1 } };
  responses?: Parameters<typeof liveResultMatches>[3];
};

/** Draft preflight only executes GET or HEAD without browser interaction. */
function readOnlyDraftCapability(
  capability: PublicReadCapabilityV1 | undefined,
): PublicReadCapabilityV1 {
  const safeMethod = (method: string): boolean => method === 'GET' || method === 'HEAD';
  if (
    !capability ||
    capability.browser_resources?.egress_rules.some((rule) => !rule.methods.every(safeMethod)) ||
    capability.strategies.some((strategy) =>
      strategy.kind === 'http_request'
        ? !safeMethod(strategy.request.method)
        : Boolean(strategy.interaction),
    )
  ) {
    throw new PublicContractError(
      'platform_export.review.capabilities',
      'draft preflight only executes GET or HEAD without browser interaction',
    );
  }
  return capability;
}

// A visible member read owns the private scope selected at its last successful
// save. Its internal login check must come from that exact same session.
function collectMemberScopes(
  platform: string,
  pkg: CompiledPublicPackageV1['package'],
  dependencies: PlatformPackageExportDependenciesV1,
  draft: boolean,
  draftScope: string | undefined,
): Map<string, string> {
  const memberScopes = new Map<string, string>();
  for (const [name, cap] of Object.entries(pkg.capabilities)) {
    if (cap.visibility !== 'public' || cap.authentication.mode !== 'required') continue;
    const realm = smokeRealm(pkg, cap);
    if (realm?.contract.kind !== 'login') continue;
    // An explicitly supplied login can represent a different account from
    // the last save. Only reuse its receipt when the caller pins the scope.
    if (!draft && dependencies.smoke_login_session && !dependencies.required_member_scope) continue;
    const scope = draft ? draftScope : loadSavedReadReview(platform, name)?.memberScope;
    if (dependencies.required_member_scope && scope !== dependencies.required_member_scope)
      throw new PublicContractError(
        'platform_export.review.capabilities.' + name,
        'The saved member proof belongs to a different named session or session state.',
      );
    if (!scope) continue;
    memberScopes.set(name, scope);
    const check = realm.contract.check.capability;
    if (realm.check_capability.visibility !== 'internal') continue;
    if (memberScopes.has(check) && memberScopes.get(check) !== scope)
      throw new PublicContractError(
        'platform_export.review.capabilities.' + name,
        'Member capabilities sharing this login check were verified under different sessions.',
      );
    memberScopes.set(check, scope);
  }
  if (dependencies.required_member_scope && !memberScopes.size)
    throw new PublicContractError(
      'platform_export.review.capabilities',
      'The requested member proof requires a reviewed account read.',
    );
  return memberScopes;
}

/** Saved private member proofs for every fixture of one capability, or null
 *  when any one is missing. */
async function savedMemberFiles(
  built: BuiltPackageV1,
  name: string,
  spec: ParsedExportReviewV1['capabilities'][string],
  scope: string,
): Promise<Array<FixtureFileV1 & { checkedAtMs: number }> | null> {
  const members = await Promise.all(
    spec.fixtures.map(async (fixture) => {
      const proof =
        fixture.kind === 'run'
          ? await savedMemberRunFixture(
              built.source,
              built.compiled.package,
              name as CapabilityIdV1,
              fixture,
              scope,
            )
          : savedMemberFixture(
              built.compiled.package,
              name as CapabilityIdV1,
              fixture.input,
              scope,
            );
      return proof && { ...proof, name: packageFixtureFileName(fixture.fixture_id, fixture.kind) };
    }),
  );
  return members.length && members.every((file) => file !== null) ? members : null;
}

// An expanded order can use each independently verified example from
// the same compiled behavior and profile. Keep a batch-only success
// (such as a zero-hit search alongside a populated one) batch-scoped.
async function batchScopedEvidence(
  platform: string,
  review: ParsedExportReviewV1,
  name: string,
  capability: PublicReadCapabilityV1,
  source: PublicPackageSourceV1,
  profile: ReadExecutionProfile,
  discoveryExamples: PlatformPackageExportDependenciesV1['discovery_examples'],
  previousCheck: number | undefined,
): Promise<{
  remaining: ParsedFixtureReviewV1[];
  files: FixtureFileV1[];
  previousCheck: number | undefined;
}> {
  const spec = review.capabilities[name];
  if (!spec)
    throw new PublicContractError('platform_export.review.capabilities.' + name, 'is not reviewed');
  const remaining: ParsedFixtureReviewV1[] = [];
  const files: FixtureFileV1[] = [];
  for (const fixture of spec.fixtures) {
    const single = { ...review, capabilities: { [name]: { ...spec, fixtures: [fixture] } } };
    // A call-only review keys every one of its single-fixture reviews.
    const singleKey = readCallEvidenceKey(platform, single, name, capability);
    const saved =
      singleKey === undefined
        ? null
        : await loadReadCallEvidence(
            platform,
            singleKey,
            single,
            name,
            capability,
            source,
            profile,
          );
    if (!saved) {
      remaining.push(fixture);
      continue;
    }
    const expected = discoveryExamples?.find(
      (ex) => canonicalJson(ex.input) === canonicalJson(fixture.input),
    );
    const [first] = saved.files;
    if (!first)
      throw new PublicContractError(
        'platform_export.review.capabilities.' + name,
        'saved evidence has no fixture',
      );
    const sample = first.value as DiscoverySampleV1;
    if (
      discoveryExamples &&
      (!expected ||
        (canonicalJson(expected.data) !== canonicalJson(sample.expected.result.data) &&
          !liveResultMatches(capability, expected.data, sample.expected.result, sample.responses)))
    )
      throw new PublicContractError(
        'platform_export.review.capabilities.' + name,
        'The saved example differs from the current discovery result. Inspect the observations before another request.',
      );
    files.push(...saved.files);
    previousCheck = Math.min(previousCheck ?? saved.checkedAtMs, saved.checkedAtMs);
  }
  return { remaining, files, previousCheck };
}

interface RetainedEvidenceV1 {
  pending: ParsedExportReviewV1;
  verifiedFiles: FixtureFileV1[];
  previousExamples: FixtureFileV1[];
  draftKey: string | undefined;
  draftProfile: ReadExecutionProfile | undefined;
  previousCheck: number | undefined;
}

async function loadRetainedEvidence(
  platform: string,
  review: ParsedExportReviewV1,
  built: BuiltPackageV1,
  dependencies: PlatformPackageExportDependenciesV1,
  draft: DraftV1 | undefined,
  memberDraft: boolean,
  memberScopes: ReadonlyMap<string, string>,
  browserMode: { headless?: boolean },
): Promise<RetainedEvidenceV1> {
  const requiredProfile = dependencies.require_saved_profile;
  const out: RetainedEvidenceV1 = {
    pending: { ...review, capabilities: { ...review.capabilities } },
    verifiedFiles: [],
    previousExamples: [],
    draftKey: undefined,
    draftProfile: undefined,
    previousCheck: undefined,
  };
  for (const [name, spec] of Object.entries(review.capabilities)) {
    const capability = built.compiled.package.capabilities[name as CapabilityIdV1];
    if (!capability) {
      throw new PublicContractError(
        'platform_export.review.capabilities.' + name,
        'Reviewed capability is absent from the compiled package.',
      );
    }
    const isDraft = draft?.capability === name;
    const scope = memberScopes.get(name);
    if (scope && (!draft || memberDraft) && capability.authentication.mode !== 'none') {
      const members = await savedMemberFiles(built, name, spec, scope);
      if (members) {
        out.verifiedFiles.push(...members);
        if (isDraft) out.previousCheck = Math.min(...members.map((file) => file.checkedAtMs));
        Reflect.deleteProperty(out.pending.capabilities, name);
        continue;
      }
    }
    const key = readCallEvidenceKey(platform, review, name, capability);
    const profile = readExecutionProfile(capability, {
      ...browserMode,
      injected: Boolean(draft && dependencies.smoke_call),
    });
    if (isDraft) {
      out.draftProfile = profile;
      out.draftKey = key;
    }
    // Offline assembly can be performed on a different host. Once the caller
    // selects a verification environment, a receipt from another one cannot satisfy it.
    if (
      requiredProfile &&
      (!key || (requiredProfile.transport === 'node_http') !== (profile.transport === 'node_http'))
    ) {
      throw new PublicContractError(
        'platform_export.review',
        'The selected profile does not match the reviewed read transport.',
      );
    }
    const targetProfile =
      requiredProfile ??
      (draft || profile.isolated || dependencies.smoke_browser_headless !== undefined
        ? profile
        : undefined);
    const files =
      key &&
      (await loadReadCallEvidence(
        platform,
        key,
        review,
        name,
        capability,
        built.source,
        targetProfile,
      ));
    if (files) {
      out.verifiedFiles.push(...files.files);
      if (isDraft) out.previousCheck = files.checkedAtMs;
      Reflect.deleteProperty(out.pending.capabilities, name);
    } else if (
      key &&
      isDraft &&
      !dependencies.require_saved_evidence &&
      dependencies.retain_draft_attempt &&
      spec.fixtures.length > 1
    ) {
      const batch = await batchScopedEvidence(
        platform,
        review,
        name,
        capability,
        built.source,
        profile,
        dependencies.discovery_examples,
        out.previousCheck,
      );
      out.previousExamples.push(...batch.files);
      out.previousCheck = batch.previousCheck;
      out.pending.capabilities[name] = { ...spec, fixtures: batch.remaining };
    }
  }
  return out;
}

function unprovedCapabilities(
  missing: string[],
  required: boolean | readonly string[] | undefined,
): string[] {
  if (required === true) return missing;
  if (Array.isArray(required)) return missing.filter((name) => required.includes(name));
  return [];
}

function smokeRealms(
  dependencies: PlatformPackageExportDependenciesV1,
  call: SmokeCallV1,
): SmokeRealmsV1 {
  return new SmokeRealmsV1(async (realm) => {
    if (realm.contract.kind === 'consent') {
      return (dependencies.smoke_session ?? smokeSession)(realm);
    }
    const session = await dependencies.smoke_login_session?.(realm);
    if (!session) return { kind: 'unavailable', reason: 'no local test session was supplied' };
    if (session.kind === 'unavailable') return session;
    const { result } = await call(
      realm.check_capability,
      realm.contract.check.input,
      session.state,
    );
    if (
      result.kind !== 'outcome' ||
      result.outcome_class !== 'success' ||
      !realm.contract.check.authenticated_outcome_ids.includes(result.outcome_id)
    ) {
      return {
        kind: 'unavailable',
        reason: 'the reviewed check did not confirm this login',
        login_check: observeLoginCheck(result),
      };
    }
    return session;
  });
}

function assertDiscoveryExamplesMatch(
  discoveryExamples: NonNullable<PlatformPackageExportDependenciesV1['discovery_examples']>,
  files: readonly FixtureFileV1[],
  draftCapability: PublicReadCapabilityV1 | undefined,
  draftName: string | undefined,
  recordFailure: ReadCallRecorderV1 | undefined,
): void {
  const examples = new Map(
    discoveryExamples.map((example) => [canonicalJson(example.input), example.data]),
  );
  for (const file of files) {
    const sample = file.value as DiscoverySampleV1;
    const input = canonicalJson(sample.input);
    const expected = examples.get(input);
    if (
      expected === undefined ||
      (canonicalJson(expected) !== canonicalJson(sample.expected.result.data) &&
        !(
          draftCapability &&
          liveResultMatches(draftCapability, expected, sample.expected.result, sample.responses)
        ))
    ) {
      recordFailure?.('replay');
      throw new PublicContractError(
        'platform_export.review.capabilities.' + String(draftName),
        'The installed call returned different data for the same example used during discovery. Inspect the selected fields and inputs.',
      );
    }
    examples.delete(input);
  }
  if (examples.size)
    throw new PublicContractError(
      'platform_export.review',
      'A discovery example is missing from the reviewed fixtures.',
    );
}

async function preparePlatformPackage(
  value: unknown,
  dependencies: PlatformPackageExportDependenciesV1,
  draft?: DraftV1,
): Promise<VerifiedPlatformPackageDraftV1 | ExportAuditFailureV1> {
  let platform = '';
  let packageId: string | null = null;
  try {
    const destinationRequired =
      !draft ||
      (value !== null &&
        typeof value === 'object' &&
        Object.hasOwn(value, 'tools_repository_path'));
    const input = parseExactRecord(
      value,
      'platform_export',
      destinationRequired
        ? ['platform', 'tools_repository_path', 'review']
        : ['platform', 'review'],
    );
    platform = parsePlatform(input.platform);
    const repositoryPath =
      draft && input.tools_repository_path === undefined
        ? null
        : parseToolsRepositoryPath(input.tools_repository_path);
    const review = parseExportReview(input.review);
    packageId = review.package_id;
    if (Object.values(review.capabilities).some((cap) => cap.contract.effect === 'write')) {
      throw new PublicContractError(
        'platform_export.review.capabilities',
        'automatic fixture capture only executes reads; install reviewed actions locally to invoke them explicitly',
      );
    }
    const reviewed = draft && review.capabilities[draft.capability];
    const auth = reviewed?.contract.authentication;
    const memberDraft = Boolean(draft && auth && auth.mode !== 'none');
    const requiredProfile = dependencies.require_saved_profile;
    if (
      requiredProfile &&
      (!draft ||
        auth?.mode !== 'none' ||
        dependencies.require_saved_evidence !== true ||
        requiredProfile.surface !== 'installed_mcp')
    ) {
      throw new PublicContractError(
        'platform_export.review',
        'Selecting an external profile requires an offline public draft replay.',
      );
    }
    if (draft) {
      if (reviewed?.contract.visibility !== 'public')
        throw Error('A draft requires a matching public read.');
      if (!memberDraft && Object.keys(review.capabilities).length !== 1)
        throw Error('An anonymous draft requires one matching public read.');
    }
    const loadCapabilities = draft
      ? () => Object.keys(review.capabilities)
      : (dependencies.load_platform_capabilities ?? defaultPlatformCapabilities);
    const otherStrategies = dependencies.load_strategies ?? loadStrategies;
    const loadLocalStrategies = (p: string, n: string): Strategy[] =>
      draft?.capability === n ? [draft.strategy] : otherStrategies(p, n);
    const issues = auditPlatformExport(
      platform,
      review,
      loadCapabilities,
      loadLocalStrategies,
      Boolean(draft),
    );
    if (issues.length > 0) return auditFailure(platform, packageId, issues);
    const built = buildPackageSource(platform, review, loadLocalStrategies);
    if ('issues' in built) return auditFailure(platform, packageId, built.issues);
    const inputIssues = validateReviewedExamples(review, built.compiled);
    if (inputIssues.length) return auditFailure(platform, packageId, inputIssues);
    const packageDigest = sha256Digest(built.compiled.bytes);
    const draftCapability = draft
      ? readOnlyDraftCapability(
          built.compiled.package.capabilities[draft.capability as CapabilityIdV1],
        )
      : undefined;
    const browserMode =
      dependencies.smoke_browser_headless === undefined
        ? {}
        : { headless: dependencies.smoke_browser_headless };
    const call: SmokeCallV1 =
      dependencies.smoke_call ??
      (async (capability, input, session): Promise<SmokeExecutionV1> => {
        if (!draft) return smokeCall(capability, input, session, browserMode);
        const { caller, responses, diagnostics } = recordingPublicCaller({
          ...browserMode,
          stopOnRefusedDocument: true,
        });
        const result = await installedRead(built.source, draft.capability, input, caller);
        return { result, responses, diagnostics };
      });
    const run: NonNullable<PlatformPackageExportDependenciesV1['smoke_run']> =
      dependencies.smoke_run ??
      ((capability, fixture, context) => smokeRun(capability, fixture, context, browserMode));
    let draftScope: string | undefined;
    if (memberDraft && draft) {
      draftScope = await verifyReviewedMemberExamples(
        platform,
        built.source,
        built.compiled.package,
        review,
        draft.capability as CapabilityIdV1,
        dependencies.discovery_examples ?? [],
        dependencies.smoke_login_session,
      );
    }
    const memberScopes = collectMemberScopes(
      platform,
      built.compiled.package,
      dependencies,
      Boolean(draft),
      draftScope,
    );
    const { pending, verifiedFiles, previousExamples, draftKey, draftProfile, previousCheck } =
      await loadRetainedEvidence(
        platform,
        review,
        built,
        dependencies,
        draft,
        memberDraft,
        memberScopes,
        browserMode,
      );
    const missing = Object.keys(pending.capabilities);
    const retained = missing.length === 0;
    const unproved = unprovedCapabilities(
      missing,
      memberDraft ? true : dependencies.require_saved_evidence,
    );
    if (unproved.length) {
      return auditFailure(
        platform,
        packageId,
        unproved.map((name) => ({
          code: PACKAGE_EXPORT_AUDIT_CODES.strategyNotVerified,
          path: 'platform_export.review.capabilities.' + name,
          message: 'Missing current package execution evidence for ' + name + '.',
          remedy: 'Verify the function at save time, then repeat the local export.',
        })),
      );
    }
    if (!draft && !retained && repositoryPath) {
      const target = path.join(
        repositoryPath,
        TOOLS_PACKAGE_LAYOUT_V1.packagesDirectoryName,
        review.package_id,
      );
      if (fs.existsSync(target))
        return auditFailure(platform, packageId, [existingTargetIssue(target)]);
    }
    if (draft && !memberDraft && dependencies.retain_draft_attempt && !draftKey) {
      throw new PublicContractError(
        'platform_export.review.capabilities.' + draft.capability,
        'The save verifier currently supports single public call capabilities without a collection contract.',
      );
    }
    // A draft key is always recorded together with its execution profile.
    const recordFailure =
      draft && draftKey && draftProfile && !retained && dependencies.retain_draft_attempt
        ? reserveReadCall(platform, draft.capability, draftKey, draftProfile)
        : undefined;
    const smokeExamples = draft ? dependencies.discovery_examples : undefined;
    const onSecondExample =
      draft && !memberDraft ? dependencies.on_second_discovery_example : undefined;
    const fixtures = retained
      ? { issues: [], files: [] as FixtureFileV1[] }
      : await runSmokeFixtures(
          pending,
          built.compiled,
          call,
          run,
          smokeRealms(dependencies, call),
          dependencies.smoke_login_session !== undefined,
          smokeExamples,
          draft?.capability,
          onSecondExample,
        );
    if (fixtures.issues.length > 0) {
      recordFailure?.(
        'consumer',
        fixtures.issues.map((issue) => ({
          code: issue.code,
          path: issue.path,
          diagnostic: issue.diagnostic?.kind,
          required_key:
            issue.diagnostic?.kind === 'page_program_rejected'
              ? issue.diagnostic.required_key
              : undefined,
        })),
      );
      return auditFailure(platform, packageId, fixtures.issues);
    }
    // Preserve the original local observation separately from the reduced export fixture.
    // A save whose installed call just ran in the isolated verifier
    // (require_saved_profile) has no local run of its own; that recorded call
    // is this save's observation. Without it the campaign falls back to a cold
    // host request, which origins that only admit the verifier refuse.
    let freshValue: unknown;
    if (!retained) freshValue = fixtures.files[0]?.value;
    else if (dependencies.require_saved_profile) freshValue = verifiedFiles[0]?.value;
    const freshFile = freshValue as
      | { input: JsonValueV1; responses?: Array<{ response?: PublicHttpResponseV1 }> }
      | undefined;
    if (draft && draftKey && !retained && draftCapability) {
      try {
        fixtures.files = await replayReadCallEvidence(
          [...previousExamples, ...fixtures.files],
          review,
          draft.capability,
          draftCapability,
          built.source,
        );
      } catch (error) {
        recordFailure?.('replay');
        throw error;
      }
    }
    fixtures.files.unshift(...verifiedFiles);
    if (dependencies.discovery_examples && !memberDraft) {
      assertDiscoveryExamplesMatch(
        dependencies.discovery_examples,
        fixtures.files,
        draftCapability,
        draft?.capability,
        recordFailure,
      );
    }
    const checkedAtMs = previousCheck ?? Date.now();
    if (draft && draftKey && draftProfile && recordFailure)
      retainReadCallEvidence(
        platform,
        draft.capability,
        draftKey,
        fixtures.files,
        checkedAtMs,
        draftProfile,
      );
    const first = fixtures.files[0]?.value as
      | {
          input: JsonValueV1;
          expected?: { result?: JsonValueV1 };
          responses?: Array<{ response?: PublicHttpResponseV1 }>;
        }
      | undefined;
    const freshResponse =
      freshFile &&
      first?.input !== undefined &&
      canonicalJson(freshFile.input) === canonicalJson(first.input)
        ? freshFile.responses?.[0]?.response
        : undefined;
    const response = first?.responses?.[0]?.response;
    return {
      kind: 'package_draft_verified',
      ...(draftProfile
        ? { executionProfile: dependencies.require_saved_profile ?? draftProfile }
        : {}),
      ...(draftScope ? { member_scope: draftScope } : {}),
      checkedAtMs,
      package_digest: packageDigest,
      example: {
        fresh: !!freshResponse,
        status: response?.status ?? 200,
        body: freshResponse?.body ?? null,
        input: first?.input ?? null,
        result: first?.expected?.result ?? null,
      },
      retainEvidence: () => {
        if (draft && draftKey && draftProfile && !retained && !recordFailure)
          retainReadCallEvidence(
            platform,
            draft.capability,
            draftKey,
            fixtures.files,
            checkedAtMs,
            draftProfile,
          );
      },
      export: () =>
        exportWrittenPackage(
          platform,
          packageId,
          repositoryPath,
          review,
          built,
          fixtures.files,
          packageDigest,
          retained,
        ),
    };
  } catch (error) {
    return platformExportError(platform, packageId, error);
  }
}

function exportWrittenPackage(
  platform: string,
  packageId: string | null,
  repositoryPath: string | null,
  review: ParsedExportReviewV1,
  built: BuiltPackageV1,
  files: FixtureFileV1[],
  packageDigest: Sha256DigestV1,
  retained: boolean,
): PlatformPackageExportResultV1 {
  try {
    if (!repositoryPath)
      throw new PublicContractError(
        'platform_export.tools_repository_path',
        'Supply a tools repository when exporting the saved function.',
      );
    const written = writeToolsPackage(repositoryPath, review, built, files);
    if (!written)
      return auditFailure(platform, packageId, [
        existingTargetIssue(
          path.join(
            repositoryPath,
            TOOLS_PACKAGE_LAYOUT_V1.packagesDirectoryName,
            review.package_id,
          ),
        ),
      ]);
    return {
      kind: 'package_exported',
      platform,
      package_id: review.package_id,
      version: review.version,
      package_digest: packageDigest,
      manifest_digest: built.compiled.manifest_digest,
      target_directory: written.targetDirectory,
      package_source_path: written.packageSourcePath,
      registry_path: written.registryPath,
      fixture_paths: written.fixturePaths,
      ...(retained ? { verification_source: 'saved_package_draft' as const } : {}),
      export_tree: written.exportTree,
      capabilities: Object.keys(built.compiled.package.capabilities).sort(
        compareText,
      ) as CapabilityIdV1[],
      git_changed: false,
      published: false,
    };
  } catch (error) {
    return platformExportError(platform, packageId, error);
  }
}

function platformExportError(
  platform: string,
  packageId: string | null,
  error: unknown,
): ExportAuditFailureV1 {
  return auditFailure(platform, packageId, [
    {
      code: PACKAGE_EXPORT_AUDIT_CODES.invalidExport,
      path: error instanceof PublicContractError ? error.field : 'platform_export',
      message: error instanceof Error ? error.message : String(error),
      remedy: 'Correct the export input and retry.',
    },
  ]);
}

function auditPlatformExport(
  platform: string,
  review: ParsedExportReviewV1,
  loadCapabilities: (platform: string) => string[],
  loadLocalStrategies: (platform: string, capability: string) => Strategy[],
  verifyingDraft = false,
): PackageExportAuditIssueV1[] {
  const issues: PackageExportAuditIssueV1[] = [];
  const saved = loadCapabilities(platform).sort(compareText);
  const reviewed = Object.keys(review.capabilities).sort(compareText);
  if (saved.length === 0) {
    issues.push({
      code: PACKAGE_EXPORT_AUDIT_CODES.platformNotFound,
      path: `skills.${platform}`,
      message: `No active saved capabilities exist for ${platform}.`,
      remedy: 'Finish discovery and post-save verification before exporting the platform.',
    });
    return issues;
  }
  const missingReviewed = reviewed.filter((capability) => !saved.includes(capability));
  if (missingReviewed.length > 0) {
    issues.push({
      code: PACKAGE_EXPORT_AUDIT_CODES.capabilityNotSaved,
      path: 'platform_export.review.capabilities',
      message:
        `Reviewed capabilities ${JSON.stringify(missingReviewed)} are not active saved ` +
        `capabilities. Active capabilities are ${JSON.stringify(saved)}.`,
      remedy: 'Finish and verify every reviewed capability, or remove it from this package review.',
    });
  }
  issues.push(...auditFixtureCoverage(review));
  for (const capability of reviewed) {
    const strategies = loadLocalStrategies(platform, capability);
    // The reviewed block names the tier, so the audit looks for the strategy
    // the maintainer actually reviewed rather than assuming one tier.
    const reviewedTier = review.capabilities[capability]?.http ? 'fetch' : 'page-script';
    const selected = strategies.find((strategy) => strategy.strategy === reviewedTier);
    if (!selected) {
      issues.push({
        code: PACKAGE_EXPORT_AUDIT_CODES.strategyNotExportable,
        path: `skills.${platform}.${capability}`,
        message: `This capability is reviewed as ${reviewedTier}, but no active ${reviewedTier} strategy is saved for it.`,
        remedy: `Save and verify a ${reviewedTier} strategy for this read capability, or review it at the tier that is saved; unsupported tiers remain local.`,
      });
      continue;
    }
    if (verifyingDraft) continue;
    // The local `body.ok` convention is how a factory strategy, which carries
    // no outcome contract, signals semantic success. A package does carry one:
    // the reviewed outcomes classify the live smoke response below, and that is
    // the semantic verification a published capability is held to. What the
    // export needs from the local stamp is that these exact bytes were executed.
    if (!hasExecutedPostSaveStamp(selected)) {
      issues.push({
        code: PACKAGE_EXPORT_AUDIT_CODES.strategyNotVerified,
        path: `skills.${platform}.${capability}.runtime_meta.post_save_validation`,
        message: `The selected ${reviewedTier} has not been executed by post-save verification.`,
        remedy:
          'Run the saved capability with grounded sample input and complete its validation checkpoint.',
      });
    } else {
      const proofAssessment = assessPostSaveVerificationProof(
        selected,
        selected.runtime_meta?.post_save_verification,
        { platform, capability },
      );
      if (proofAssessment.kind === POST_SAVE_PROOF_ASSESSMENT_KINDS.current) continue;
      issues.push({
        code: PACKAGE_EXPORT_AUDIT_CODES.strategyVerificationStale,
        path: `skills.${platform}.${capability}.runtime_meta.post_save_verification`,
        message: `The selected ${reviewedTier} post-save proof is ${proofAssessment.kind}.`,
        remedy: `Run exact post-save verification for the current ${reviewedTier}; local saving and execution remain available.`,
      });
    }
  }
  return issues;
}

function existingTargetIssue(target: string): PackageExportAuditIssueV1 {
  return {
    code: PACKAGE_EXPORT_AUDIT_CODES.targetExists,
    path: target,
    message: 'The target package directory already exists.',
    remedy:
      'Export a new package ID or use the version-update workflow; create-only export never overwrites reviewed source.',
  };
}

function auditFixtureCoverage(review: ParsedExportReviewV1): PackageExportAuditIssueV1[] {
  const plan = planPackageFixtureCoverage(
    Object.fromEntries(
      Object.entries(review.capabilities).map(([capabilityId, capabilityReview]) => [
        capabilityId,
        { collection: capabilityReview.contract.collection },
      ]),
    ),
  );
  const covered = Object.entries(review.capabilities).flatMap(([capabilityId, capabilityReview]) =>
    capabilityReview.fixtures.map((fixture) => ({
      capability: capabilityId,
      kind: fixture.kind,
    })),
  );
  return assessPackageFixtureCoverage(plan, covered).map((issue) => ({
    code: PACKAGE_EXPORT_AUDIT_CODES.fixtureCoverageIncomplete,
    path: `platform_export.review.capabilities.${issue.capability}.fixtures`,
    message: `Reviewed fixture coverage: ${issue.capability} ${issue.message}.`,
    remedy:
      'Review one grounded call fixture per capability and one run fixture per collection capability; run fixtures are only valid on collection capabilities.',
  }));
}

function buildPackageSource(
  platform: string,
  review: ParsedExportReviewV1,
  loadLocalStrategies: (platform: string, capability: string) => Strategy[],
):
  | { source: PublicPackageSourceV1; compiled: CompiledPublicPackageV1 }
  | { issues: PackageExportAuditIssueV1[] } {
  const capabilities: Record<string, PublicReadCapabilitySourceV1> = {};
  // A saved strategy the public profile cannot express is that capability's
  // finding, not the package's: each is reported under its own review path,
  // all of them at once, so one retry can address every one.
  const issues: PackageExportAuditIssueV1[] = [];
  for (const [capabilityId, capabilityReview] of Object.entries(review.capabilities)) {
    const tier = capabilityReview.http ? 'fetch' : 'page-script';
    const local = loadLocalStrategies(platform, capabilityId).find(
      (strategy) => strategy.strategy === tier,
    );
    if (!local) {
      throw new PublicContractError(
        `skills.${platform}.${capabilityId}`,
        `${tier} disappeared after export audit`,
      );
    }
    try {
      capabilities[capabilityId] = buildCapabilitySource(local, capabilityReview);
    } catch (error) {
      if (!(error instanceof PublicContractError)) throw error;
      issues.push({
        code: PACKAGE_EXPORT_AUDIT_CODES.invalidExport,
        path: `platform_export.review.capabilities.${capabilityId}`,
        message: error.message,
        remedy:
          'Correct this capability at the named field, or leave it out of the review so it stays local; the other reviewed capabilities are unaffected.',
      });
    }
  }
  if (issues.length > 0) return { issues };
  const source: PublicPackageSourceV1 = {
    package_source_schema_version: 1,
    package: {
      package_schema_version: 1,
      package_id: review.package_id,
      version: review.version,
      authentication_contracts:
        review.authentication_contracts as PublicPackageSourceV1['package']['authentication_contracts'],
      capabilities: capabilities as PublicPackageSourceV1['package']['capabilities'],
    },
  };
  const compiled = compilePublicPackageSource(source);
  const release = review.registry_manifest.releases[0];
  release.runtime_range = browserFeatureExportRange(compiled.package, release.runtime_range);
  assertPackageRuntimeRange(compiled.package, release.runtime_range);
  assertExportingRuntimeInRange(release.state, release.runtime_range);
  return { source, compiled };
}

/** Check the whole review before opening a session or starting any example. */
function validateReviewedExamples(
  review: ParsedExportReviewV1,
  compiled: CompiledPublicPackageV1,
): PackageExportAuditIssueV1[] {
  const issues: PackageExportAuditIssueV1[] = [];
  const capabilities = compiled.package.capabilities;
  for (const [name, reviewed] of Object.entries(review.capabilities)) {
    const capability = capabilities[name as CapabilityIdV1];
    if (!capability) continue;
    for (const fixture of reviewed.fixtures) {
      const path = `platform_export.review.capabilities.${name}.fixtures.${fixture.fixture_id}`;
      try {
        if (fixture.kind === PACKAGE_FIXTURE_KINDS.run) {
          const plan = planScrapeRun(
            capability,
            capabilities,
            fixture.input,
            fixture.caller_bounds,
            fixture.input_mode_id ?? undefined,
          );
          if (fixture.expected_items && capability.collection) {
            if (fixture.expected_items.length > plan.effective_bounds.policy.max_items) {
              throw new PublicContractError(
                `${path}.expected_items`,
                'exceeds the effective item limit',
              );
            }
            for (const [index, row] of fixture.expected_items.entries()) {
              validateJsonSchema(
                row,
                capability.collection.item_schema,
                `${path}.expected_items[${index}]`,
              );
            }
          }
        } else {
          validateJsonSchema(fixture.input, capability.input_schema, `${path}.input`);
        }
      } catch (error) {
        if (!(error instanceof PublicContractError)) throw error;
        issues.push({
          code: PACKAGE_EXPORT_AUDIT_CODES.invalidExport,
          path,
          message: error.message,
          remedy: 'Correct the named example to match the installed capability contract.',
        });
      }
    }
  }
  return issues;
}

async function runSmokeFixtures(
  review: ParsedExportReviewV1,
  compiled: CompiledPublicPackageV1,
  call: NonNullable<PlatformPackageExportDependenciesV1['smoke_call']>,
  run: NonNullable<PlatformPackageExportDependenciesV1['smoke_run']>,
  realms: SmokeRealmsV1,
  loginSessionSupplied: boolean,
  discoveryExamples?: PlatformPackageExportDependenciesV1['discovery_examples'],
  discoveryCapability?: string,
  onSecondExample?: () => void,
): Promise<{
  issues: PackageExportAuditIssueV1[];
  files: Array<{ name: string; value: unknown }>;
}> {
  const issues: PackageExportAuditIssueV1[] = [];
  const files: Array<{ name: string; value: unknown }> = [];
  for (const [capabilityId, capabilityReview] of Object.entries(review.capabilities)) {
    const capability = compiled.package.capabilities[capabilityId as CapabilityIdV1];
    if (!capability) {
      issues.push({
        code: PACKAGE_EXPORT_AUDIT_CODES.invalidExport,
        path: `platform_export.review.capabilities.${capabilityId}`,
        message: 'Reviewed capability is absent from the compiled package.',
        remedy: 'Correct the reviewed capability contract so it compiles into the package.',
      });
      continue;
    }
    let session: SmokeRunContextV1['session'];
    const realm = smokeRealm(compiled.package, capability);
    if (
      realm?.contract.kind === 'login' &&
      capabilityReview.fixtures.some((f) => f.kind === 'run')
    ) {
      issues.push({
        code: PACKAGE_EXPORT_AUDIT_CODES.smokeFailed,
        path: 'platform_export.review.capabilities.' + capabilityId + '.fixtures',
        message: 'This member collection lacks a verified synthetic run example.',
        remedy:
          'Verify the supported cursor collection at save time with a named session and independent expected_items.',
      });
      continue;
    }
    if (
      realm &&
      capability.authentication.mode !== 'none' &&
      (realm.contract.kind === 'consent' ||
        loginSessionSupplied ||
        capability.authentication.mode === 'required')
    ) {
      const contractId = capability.authentication.authentication_contract_id;
      const established = await realms.session(contractId, realm);
      if (established.kind === 'unavailable') {
        issues.push({
          code: PACKAGE_EXPORT_AUDIT_CODES.smokeFailed,
          path: `platform_export.review.capabilities.${capabilityId}.fixtures`,
          message: `Consumer smoke could not establish the ${contractId} ${realm.contract.kind} realm: ${established.reason}`,
          ...(established.login_check ? { login_check: established.login_check } : {}),
          remedy:
            'Supply a session that passes the reviewed authentication check, then retry the export.',
        });
        continue;
      }
      session = {
        browser_storage_state: established.state,
        reference: {
          authentication_contract_id: contractId,
          session_name: parseSessionName('export-smoke', 'smoke.session_name'),
          generation: 1,
          state_digest: sha256Digest(canonicalJson(established.state)),
          authentication_contract_digest: calculateAuthenticationContractDigest(realm.contract),
        },
      };
    }
    const ceilingSeed = capabilityReview.fixtures.find(
      (fixture): fixture is Extract<ParsedFixtureReviewV1, { kind: 'run' }> =>
        fixture.kind === PACKAGE_FIXTURE_KINDS.run,
    );
    const initialIssueCount = issues.length;
    const callExamples = capabilityId === discoveryCapability ? discoveryExamples : undefined;
    let verifiedAtCeilings = false;
    for (const [index, fixture] of capabilityReview.fixtures.entries()) {
      if (
        onSecondExample &&
        capabilityId === discoveryCapability &&
        index === 1 &&
        !issues.length &&
        files.length === 1 &&
        fixture.kind === 'call' &&
        capabilityReview.fixtures[0]?.kind === 'call' &&
        canonicalJson(capabilityReview.fixtures[0].input) !== canonicalJson(fixture.input) &&
        discoveryExamples?.some(
          (example) => canonicalJson(example.input) === canonicalJson(fixture.input),
        )
      ) {
        onSecondExample();
      }
      const fixturePath = `platform_export.review.capabilities.${capabilityId}.fixtures.${fixture.fixture_id}`;
      const captured =
        fixture.kind === PACKAGE_FIXTURE_KINDS.call
          ? await captureCallFixtureEvidence(
              capability,
              capabilityId,
              fixture,
              review,
              call,
              session?.browser_storage_state,
              fixturePath,
              callExamples,
            )
          : await captureRunFixtureEvidence(
              capability,
              capabilityId,
              fixture,
              review,
              compiled,
              run,
              session,
              fixturePath,
            );
      if ('issue' in captured) {
        const diagnostic = captured.issue.diagnostic;
        const readDraft = capabilityId === discoveryCapability;
        if (
          readDraft &&
          diagnostic?.kind === 'egress_rejected' &&
          diagnostic.method !== 'GET' &&
          diagnostic.method !== 'HEAD'
        ) {
          issues.push({
            ...captured.issue,
            remedy:
              'The read blocked a ' +
              diagnostic.method +
              ' request. Keep the read-only rules. ' +
              'If the site triggered it while loading server-rendered HTML, test the reviewed reader with site_javascript disabled.',
          });
          break;
        }
        issues.push(captured.issue);
        if (
          'discoveryMismatch' in captured ||
          (readDraft && diagnostic?.kind === 'navigation_refused')
        )
          break;
        continue;
      }
      const name = packageFixtureFileName(fixture.fixture_id, fixture.kind);
      let exportValue: unknown = captured.value;
      try {
        if (realm?.contract.kind === 'login') {
          const locations = sessionValueLocations(captured.value, session?.browser_storage_state);
          if (locations.length > 0) {
            throw new Error(
              `fixture evidence contains a value from the test session (location: ${locations.join(', ')})`,
            );
          }
          const observed = parsePublicPackageFixtureBytes(
            renderJsonFileBytes(captured.value),
            'private member fixture',
          );
          if (observed.kind !== 'call') throw Error('A member call example is required.');
          const result = observed.expected.result;
          if (
            !result ||
            typeof result !== 'object' ||
            Array.isArray(result) ||
            typeof result.outcome_id !== 'string' ||
            typeof result.case_id !== 'string'
          ) {
            throw Error('The private read did not identify the verified outcome and case.');
          }
          exportValue = syntheticMemberFixture(
            capability,
            observed.capability,
            review.version,
            result.outcome_id,
            result.case_id,
          );
        }
        parsePublicPackageFixtureBytes(renderJsonFileBytes(exportValue), `fixture ${name}`);
      } catch (error) {
        issues.push({
          code: PACKAGE_EXPORT_AUDIT_CODES.smokeFailed,
          path: fixturePath,
          message: `Captured smoke evidence does not replay as a public fixture: ${
            error instanceof Error ? error.message : String(error)
          }`,
          remedy:
            'Correct the reviewed contract or saved strategy so captured responses fit the public fixture contract, then retry.',
        });
        continue;
      }
      files.push({ name, value: exportValue });
      if (
        fixture.kind === PACKAGE_FIXTURE_KINDS.run &&
        ceilingSeed &&
        canonicalJson(fixture.caller_bounds) === '{}' &&
        fixture.input_mode_id === ceilingSeed.input_mode_id &&
        canonicalJson(fixture.input) === canonicalJson(ceilingSeed.input)
      ) {
        // The captured successful run already used the package's own bounds.
        verifiedAtCeilings = true;
      }
    }
    if (!ceilingSeed || verifiedAtCeilings || issues.length !== initialIssueCount) continue;
    const ceiling = await proveCollectionCeilings(
      capability,
      capabilityId,
      ceilingSeed,
      review,
      compiled,
      run,
      session,
    );
    if (ceiling !== null) issues.push(ceiling);
  }
  return { issues, files };
}

type CapturedSmokeFixture = {
  input: unknown;
  expected: unknown;
  responses: ReturnType<typeof canonicalSmokeResponses>;
  [key: string]: unknown;
};

function sessionValueLocations(
  fixture: CapturedSmokeFixture,
  state: JsonValueV1 | undefined,
): string[] {
  if (state === null || state === undefined || typeof state !== 'object' || Array.isArray(state))
    return [];
  const values = (entries: JsonValueV1 | undefined): string[] =>
    Array.isArray(entries)
      ? entries.flatMap((entry) => {
          if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return [];
          return typeof entry.value === 'string' && entry.value.length >= 12 ? [entry.value] : [];
        })
      : [];
  const secrets = values(state.cookies);
  if (Array.isArray(state.origins)) {
    for (const origin of state.origins) {
      if (origin !== null && typeof origin === 'object' && !Array.isArray(origin)) {
        secrets.push(...values(origin.localStorage));
      }
    }
  }
  const needles = secrets.map((secret) => JSON.stringify(secret).slice(1, -1));
  const contains = (value: unknown): boolean => {
    const serialized = JSON.stringify(value);
    return needles.some((needle) => serialized.includes(needle));
  };
  // The original whole-fixture check is authoritative. Only static location
  // labels leave this function, even when a match occurs in an object key.
  if (!contains(fixture)) return [];
  const locations = [];
  if (contains(fixture.input)) locations.push('input');
  if (fixture.responses.some(({ response }) => contains(response.headers)))
    locations.push('response_headers');
  if (fixture.responses.some(({ response }) => contains(response.body)))
    locations.push('response_body');
  if (contains(fixture.expected)) locations.push('expected');
  return locations.length ? locations : ['fixture_metadata'];
}

/** Runs a collection once to its own declared ceilings. A fixture proves the
 *  recorded page replays; this proves the package can actually reach the item
 *  and page limits it signs, against the live site, without tripping a budget
 *  it declared for itself or emitting an item its own schema rejects. */
async function proveCollectionCeilings(
  capability: PublicReadCapabilityV1,
  capabilityId: string,
  seed: Extract<ParsedFixtureReviewV1, { kind: 'run' }>,
  review: ParsedExportReviewV1,
  compiled: CompiledPublicPackageV1,
  run: NonNullable<PlatformPackageExportDependenciesV1['smoke_run']>,
  session?: SmokeRunContextV1['session'],
): Promise<PackageExportAuditIssueV1 | null> {
  if (capability.collection === null) return null;
  const proofPath = `platform_export.review.capabilities.${capabilityId}.collection.run_policy`;
  const execution = await run(
    capability,
    { input: seed.input, caller_bounds: {}, input_mode_id: seed.input_mode_id },
    {
      capabilities: compiled.package.capabilities,
      ...(session === undefined ? {} : { session }),
      artifact: {
        package_id: review.package_id,
        version: review.version,
        package_digest: sha256Digest(compiled.bytes),
        capability: capabilityId as CapabilityIdV1,
        runtime_range: review.registry_manifest.releases[0].runtime_range,
      },
    },
  );
  const result = execution.result;
  const reachedOwnCeiling =
    result.kind === 'scrape_outcome' ||
    (result.kind === 'scrape_partial' && result.stop === 'run_budget_exhausted');
  if (reachedOwnCeiling) return null;
  return {
    code: PACKAGE_EXPORT_AUDIT_CODES.smokeFailed,
    path: proofPath,
    message:
      `Running the collection to its declared ceilings stopped with ${JSON.stringify(result)}; ` +
      'a signed package must reach its own max_items and max_pages on the live site.',
    remedy:
      'Correct the item schema, pagination, or durable budgets this capability declares, then retry the export.',
    ...(execution.diagnostics[0] === undefined ? {} : { diagnostic: execution.diagnostics[0] }),
    ...(execution.responses.length === 0
      ? {}
      : { observed: observedSmokeResponses(execution.responses, [capability]) }),
  };
}

// Same structure: equal keys, matching value types, rows where discovery had
// rows. A null on either side matches any value: a live row may leave out an
// optional field that the discovery row filled, or fill one it left out.
function sameShape(expected: JsonValueV1 | undefined, actual: JsonValueV1 | undefined): boolean {
  if (expected === null || actual === null) return expected !== undefined && actual !== undefined;
  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) return false;
    if ((expected.length === 0) !== (actual.length === 0)) return false;
    return expected.length === 0 || actual.every((row) => sameShape(expected[0], row));
  }
  if (expected && actual && typeof expected === 'object' && typeof actual === 'object') {
    const keys = Object.keys(expected);
    return (
      keys.length === Object.keys(actual).length &&
      keys.every((key) => Object.hasOwn(actual, key) && sameShape(expected[key], actual[key]))
    );
  }
  return typeof expected === typeof actual;
}

// Rows a result lists at its top level, as canonical text.
function listedRows(value: JsonValueV1): Set<string> {
  const rows = new Set<string>();
  if (value && typeof value === 'object' && !Array.isArray(value))
    for (const list of Object.values(value))
      if (Array.isArray(list)) for (const row of list) rows.add(canonicalJson(row));
  return rows;
}

/** A live public read (a feed, a ranking) returns different values on every
 * call. The installed check still proves the extractor when its result is
 * exactly what the reviewed outcome reads from the installed call's own
 * recorded response, in the shape discovery observed, and still lists a row
 * discovery saw: a feed that moved on keeps part of it, while a call that
 * read another record or ignored its input shares nothing. */
function liveResultMatches(
  capability: PublicReadCapabilityV1,
  expected: JsonValueV1,
  result: { outcome_id?: unknown; data?: JsonValueV1 } | undefined,
  responses:
    | ReadonlyArray<{
        strategy_id: StableContractIdV1;
        response: PublicHttpResponseV1 | Omit<PublicHttpResponseV1, 'html_selector_exists'>;
      }>
    | undefined,
): boolean {
  const data = result?.data;
  if (data === undefined || !sameShape(expected, data) || !responses?.length) return false;
  const seen = listedRows(expected);
  if (![...listedRows(data)].some((row) => seen.has(row))) return false;
  const want = canonicalJson(data);
  return capability.outcomes.some(
    (outcome) =>
      outcome.outcome_id === result?.outcome_id &&
      outcome.cases.some((entry) =>
        responses.some(({ strategy_id, response }) => {
          if (!entry.strategy_ids.includes(strategy_id)) return false;
          try {
            const projected = projectOutcome(entry.projection, response as PublicHttpResponseV1);
            return projected !== null && canonicalJson(projected) === want;
          } catch {
            return false;
          }
        }),
      ),
  );
}

// Report a structural position from the independently observed data. Never
// include values or arbitrary keys returned by the live site in diagnostics.
function firstDifference(
  expected: JsonValueV1,
  actual: JsonValueV1 | undefined,
  at = '$',
): string | undefined {
  if (expected === actual) return undefined;
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) return at + '.length';
    for (const [index, value] of expected.entries()) {
      const nested = firstDifference(value, actual[index], `${at}[${index}]`);
      if (nested) return nested;
    }
    return undefined;
  }
  if (
    expected &&
    actual &&
    typeof expected === 'object' &&
    typeof actual === 'object' &&
    !Array.isArray(expected) &&
    !Array.isArray(actual)
  ) {
    for (const [name, value] of Object.entries(expected)) {
      const field = /^[A-Za-z]\w{0,63}$/.test(name) ? '.' + name : '[field]';
      const nested = firstDifference(
        value,
        Object.hasOwn(actual, name) ? actual[name] : undefined,
        at + field,
      );
      if (nested) return nested;
    }
    return Object.keys(actual).length === Object.keys(expected).length ? undefined : at;
  }
  return at;
}

async function captureCallFixtureEvidence(
  capability: PublicReadCapabilityV1,
  capabilityId: string,
  fixture: Extract<ParsedFixtureReviewV1, { kind: typeof PACKAGE_FIXTURE_KINDS.call }>,
  review: ParsedExportReviewV1,
  call: NonNullable<PlatformPackageExportDependenciesV1['smoke_call']>,
  session: JsonValueV1 | undefined,
  fixturePath: string,
  discoveryExamples?: PlatformPackageExportDependenciesV1['discovery_examples'],
): Promise<
  { value: CapturedSmokeFixture } | { issue: PackageExportAuditIssueV1; discoveryMismatch?: true }
> {
  const execution = await call(capability, fixture.input, session);
  if (execution.result.kind === 'outcome' && execution.result.outcome_class === 'success') {
    // A nullable field empty in every row is a declared enhancement only when
    // the smoke could not hold the session that would fill it; under the
    // realm's own session, or with no realm at all, it is a broken extractor.
    const success = execution.result;
    if (discoveryExamples) {
      const expected = discoveryExamples.find(
        (example) => canonicalJson(example.input) === canonicalJson(fixture.input),
      );
      const position = expected ? firstDifference(expected.data, success.data) : '$';
      if (
        position &&
        !(expected && liveResultMatches(capability, expected.data, success, execution.responses))
      )
        return {
          discoveryMismatch: true,
          issue: {
            code: PACKAGE_EXPORT_AUDIT_CODES.smokeFailed,
            path: fixturePath,
            message:
              'The installed call returned different data from discovery at ' + position + '.',
            remedy:
              'Check the selected fields and row identities for this example before another live verification.',
          },
        };
    }
    const partial = uniformlyNullCollectionFields(success.data).filter(
      (entry) =>
        capability.authentication.mode === 'none' ||
        session !== undefined ||
        !isNullableCollectionField(
          capability.outcomes,
          success.outcome_id,
          entry.collection,
          entry.field,
        ),
    );
    const empty = emptyCollections(success.data);
    // An observed zero-hit query can accompany a populated example. The full
    // batch is compared with the installed consumer before any receipt is saved.
    const expectedEmpty =
      empty.length > 0 &&
      discoveryExamples?.some(
        (example) =>
          canonicalJson(example.input) === canonicalJson(fixture.input) &&
          canonicalJson(example.data) === canonicalJson(success.data),
      ) &&
      empty.every((key) =>
        discoveryExamples.some(
          ({ data }) =>
            data !== null &&
            typeof data === 'object' &&
            !Array.isArray(data) &&
            Array.isArray(data[key]) &&
            data[key].length > 0,
        ),
      );
    if (empty.length > 0 && !expectedEmpty) {
      return {
        issue: {
          code: PACKAGE_EXPORT_AUDIT_CODES.smokeFailed,
          path: fixturePath,
          message: `Consumer smoke returned a success with no rows in ${empty.join(', ')}; a fixture that returns nothing cannot show the outcome contract describes real data.`,
          remedy:
            'Give the fixture an input whose result has rows. An empty listing is a legitimate answer for a caller, but it proves nothing about the extractor at export.',
        },
      };
    }
    if (partial.length > 0) {
      const observed = observedSmokeResponses(execution.responses, [capability]);
      return {
        issue: {
          code: PACKAGE_EXPORT_AUDIT_CODES.smokeFailed,
          path: fixturePath,
          message: `Consumer smoke returned a success whose rows never carry ${partial
            .map((entry) => `${entry.collection}.${entry.field} (null in all ${entry.rows} rows)`)
            .join(
              ', ',
            )}; no sibling field is null in only some rows, so nothing shows the extractor emits meaningful nulls.`,
          remedy:
            'Make the extractor read the field from what the public browser renders, or remove the field from the contract: a column that is null for every public caller must not be signed.',
          ...(observed.length === 0 ? {} : { observed }),
        },
      };
    }
  }
  if (execution.result.kind !== 'outcome' || execution.result.outcome_class !== 'success') {
    return {
      issue: smokeFailedIssue(
        fixturePath,
        execution.result,
        execution.diagnostics[0],
        execution.responses,
        [capability],
      ),
    };
  }
  return {
    value: {
      fixture_schema_version: PACKAGE_FIXTURE_SCHEMA_VERSION,
      kind: PACKAGE_FIXTURE_KINDS.call,
      version: review.version,
      capability: capabilityId,
      input: fixture.input,
      responses: canonicalSmokeResponses(execution.responses, [capability]),
      expected: { result: execution.result },
      caller_bounds: null,
      input_mode_id: null,
    },
  };
}

async function captureRunFixtureEvidence(
  capability: PublicReadCapabilityV1,
  capabilityId: string,
  fixture: Extract<ParsedFixtureReviewV1, { kind: typeof PACKAGE_FIXTURE_KINDS.run }>,
  review: ParsedExportReviewV1,
  compiled: CompiledPublicPackageV1,
  run: NonNullable<PlatformPackageExportDependenciesV1['smoke_run']>,
  session: SmokeRunContextV1['session'],
  fixturePath: string,
): Promise<{ value: CapturedSmokeFixture } | { issue: PackageExportAuditIssueV1 }> {
  const execution = await run(
    capability,
    {
      input: fixture.input,
      caller_bounds: fixture.caller_bounds,
      input_mode_id: fixture.input_mode_id,
    },
    {
      capabilities: compiled.package.capabilities,
      ...(session === undefined ? {} : { session }),
      artifact: {
        package_id: review.package_id,
        version: review.version,
        package_digest: sha256Digest(compiled.bytes),
        capability: capabilityId as CapabilityIdV1,
        runtime_range: review.registry_manifest.releases[0].runtime_range,
      },
    },
  );
  if (execution.result.kind !== 'scrape_outcome') {
    return {
      issue: smokeFailedIssue(
        fixturePath,
        execution.result,
        execution.diagnostics[0],
        execution.responses,
        [capability],
      ),
    };
  }
  if (
    fixture.expected_items &&
    canonicalJson(execution.items) !== canonicalJson(fixture.expected_items)
  ) {
    return {
      issue: {
        code: PACKAGE_EXPORT_AUDIT_CODES.smokeFailed,
        path: `${fixturePath}.expected_items`,
        message: 'The completed list differs from the reviewed rows in length, order or content.',
        remedy: 'Check the pagination and projected rows against the independent example.',
      },
    };
  }
  const expectedResult: Record<string, unknown> = { ...execution.result };
  delete expectedResult.run_id;
  return {
    value: {
      fixture_schema_version: PACKAGE_FIXTURE_SCHEMA_VERSION,
      kind: PACKAGE_FIXTURE_KINDS.run,
      version: review.version,
      capability: capabilityId,
      input: fixture.input,
      responses: canonicalSmokeResponses(
        execution.responses,
        Object.values(compiled.package.capabilities),
      ),
      expected: { result: expectedResult, items: execution.items },
      caller_bounds: fixture.caller_bounds,
      input_mode_id: fixture.input_mode_id,
    },
  };
}

function smokeFailedIssue(
  fixturePath: string,
  result: unknown,
  diagnostic: PublicExecutionDiagnosticV1 | undefined,
  responses: ReadonlyArray<{ strategy_id: StableContractIdV1; response: PublicHttpResponseV1 }>,
  capabilities: readonly PublicReadCapabilityV1[],
): PackageExportAuditIssueV1 {
  const observed = observedSmokeResponses(responses, capabilities);
  return {
    code: PACKAGE_EXPORT_AUDIT_CODES.smokeFailed,
    path: fixturePath,
    message: `Consumer smoke returned ${JSON.stringify(result)}.`,
    remedy: smokeRemedy(diagnostic),
    ...(diagnostic === undefined ? {} : { diagnostic }),
    ...(observed.length === 0 ? {} : { observed }),
  };
}

/** The next step a smoke failure points at, chosen by what the executor
 *  itself reported rather than by whether anything was reported. */
export function smokeRemedy(diagnostic: PublicExecutionDiagnosticV1 | undefined): string {
  if (diagnostic === undefined) {
    return 'Correct the typed outcome, request budget, or saved strategy so it accepts the observed response, then retry.';
  }
  if (diagnostic.kind === 'navigation_refused') {
    return 'The site refused the main document. Stop this verification and respect its access decision.';
  }
  if (diagnostic.kind === 'deadline_expired') {
    return `The call ran out of time during ${diagnostic.stage}. Declare the denied resources the page was still waiting for, loosen the origin traffic policy if it serialises the page's own loading, or raise call_timeouts, then retry.`;
  }
  if (diagnostic.kind === 'request_budget_exhausted') {
    return `Rule ${diagnostic.rule_id} had used ${diagnostic.rule_requests} of ${diagnostic.rule_limit} requests and the task ${diagnostic.task_requests} of ${diagnostic.task_limit}. Raise the bound that ran out if the task needs that traffic, or remove the rule if the page only loads it for itself, then retry.`;
  }
  if (diagnostic.kind === 'response_limit_exceeded') {
    return `A response admitted by rule ${diagnostic.rule_id} was larger than the ${diagnostic.limit_bytes} bytes it may carry. Raise the rule's response bound if the task reads that response, or remove the rule if the page only loads it for itself, then retry.`;
  }
  if (diagnostic.kind === 'page_program_rejected') {
    if (diagnostic.required_key !== undefined) {
      return (
        'The page program must return a non-null data field named ' +
        JSON.stringify(diagnostic.required_key) +
        '. Check empty-result branches against the declared result shape before another site request.'
      );
    }
    // Name what was refused (origin and path only: query values stay out),
    // so a program that fetches another origin sees which request it lost.
    // The browser's own favicon fetch (no page initiator) is never the
    // program's request; naming it sends a reader after the wrong cause.
    const pageRequests = diagnostic.denied_resources.filter(
      (resource) =>
        !(
          resource.cdp_resource_type === 'Other' &&
          URL.canParse(resource.url) &&
          new URL(resource.url).pathname === '/favicon.ico'
        ),
    );
    const refused = [
      ...new Set(
        pageRequests.map((resource) => {
          const url = URL.canParse(resource.url) ? new URL(resource.url) : null;
          return resource.method + ' ' + (url ? url.origin + url.pathname : resource.resource_type);
        }),
      ),
    ];
    const more = refused.length > 3 ? ` and ${refused.length - 3} more` : '';
    const named = refused.length
      ? ' The page asked for and was refused: ' +
        refused.slice(0, 3).join(', ') +
        more +
        '. A request the program makes itself is refused the same way unless a reviewed rule admits it.'
      : '';
    return (
      'The page program returned a result its signed contract refuses.' +
      named +
      ' If the program reads what the page renders, declare the denied resources the page needs to render it; otherwise correct the program or its result shape, then retry.'
    );
  }
  return 'Add or correct the exact reviewed egress rule described by diagnostic, then retry.';
}

function canonicalSmokeResponses(
  responses: Array<{ strategy_id: StableContractIdV1; response: PublicHttpResponseV1 }>,
  capabilities: readonly PublicReadCapabilityV1[],
): Array<{
  strategy_id: StableContractIdV1;
  response: Omit<PublicHttpResponseV1, 'html_selector_exists'> & {
    selector_matches?: Record<string, boolean>;
  };
}> {
  return responses.map((entry) => {
    const selectorMatches = recordedSelectorMatches(entry, capabilities);
    return {
      strategy_id: entry.strategy_id,
      response: {
        status: entry.response.status,
        headers: entry.response.headers,
        media_type: entry.response.media_type,
        body_kind: entry.response.body_kind,
        body: entry.response.body,
        target_requests: entry.response.target_requests,
        ...(selectorMatches === undefined ? {} : { selector_matches: selectorMatches }),
      },
    };
  });
}

/**
 * Serializes the page evaluations behind a live response's
 * `html_selector_exists` callback into fixture evidence. The selector set is
 * derived structurally from the outcome cases bound to the responding
 * strategy — the same set the live executor evaluated — so fixture replay
 * resolves every selector matcher the outcome evaluation can query.
 */
function recordedSelectorMatches(
  entry: { strategy_id: StableContractIdV1; response: PublicHttpResponseV1 },
  capabilities: readonly PublicReadCapabilityV1[],
): Record<string, boolean> | undefined {
  const evaluate = entry.response.html_selector_exists;
  if (evaluate === undefined) return undefined;
  const selectors = new Set<string>();
  for (const capability of capabilities) {
    for (const selector of collectStrategyOutcomeSelectors(capability, entry.strategy_id)) {
      selectors.add(selector);
    }
  }
  if (selectors.size === 0) return undefined;
  const matches: Record<string, boolean> = {};
  for (const selector of [...selectors].sort(compareText)) {
    matches[selector] = evaluate(selector);
  }
  return matches;
}

function writeToolsPackage(
  repositoryPath: string,
  review: ParsedExportReviewV1,
  built: { source: PublicPackageSourceV1; compiled: CompiledPublicPackageV1 },
  fixtures: Array<{ name: string; value: unknown }>,
): {
  targetDirectory: string;
  packageSourcePath: string;
  registryPath: string;
  fixturePaths: string[];
  exportTree: ExportTreeManifestV1;
} | null {
  const packagesRoot = path.join(repositoryPath, TOOLS_PACKAGE_LAYOUT_V1.packagesDirectoryName);
  const targetDirectory = path.join(packagesRoot, review.package_id);
  const staging = fs.mkdtempSync(path.join(packagesRoot, `.klura-export-${review.package_id}-`));
  const sortedFixtures = [...fixtures].sort((left, right) => compareText(left.name, right.name));
  let exportTree!: ExportTreeManifestV1;
  try {
    const fixturesDirectory = path.join(staging, TOOLS_PACKAGE_LAYOUT_V1.fixturesDirectoryName);
    fs.mkdirSync(fixturesDirectory, { mode: 0o755 });
    writeJson(path.join(staging, TOOLS_PACKAGE_LAYOUT_V1.packageSourceFileName), built.source);
    writeJson(
      path.join(staging, TOOLS_PACKAGE_LAYOUT_V1.registryManifestFileName),
      review.registry_manifest,
    );
    for (const fixture of sortedFixtures) {
      writeJson(path.join(fixturesDirectory, fixture.name), fixture.value);
    }
    exportTree = createExportTreeManifest(staging);
    // Never replace an existing, reviewed directory. A racing first export may
    // have completed between the initial check and the rename.
    if (!fs.existsSync(targetDirectory)) {
      try {
        fs.renameSync(staging, targetDirectory);
      } catch (error) {
        if (!fs.existsSync(targetDirectory)) throw error;
      }
    }
    if (
      fs.existsSync(staging) &&
      assessExportTreeManifest(targetDirectory, exportTree).kind !== 'current'
    )
      return null;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return {
    targetDirectory,
    packageSourcePath: path.join(targetDirectory, TOOLS_PACKAGE_LAYOUT_V1.packageSourceFileName),
    registryPath: path.join(targetDirectory, TOOLS_PACKAGE_LAYOUT_V1.registryManifestFileName),
    fixturePaths: sortedFixtures.map((fixture) =>
      path.join(targetDirectory, TOOLS_PACKAGE_LAYOUT_V1.fixturesDirectoryName, fixture.name),
    ),
    exportTree,
  };
}

function renderJsonFileBytes(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function writeJson(filePath: string, value: unknown): void {
  fs.writeFileSync(filePath, renderJsonFileBytes(value), {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o644,
  });
}

function defaultPlatformCapabilities(platform: string): string[] {
  return (
    listPlatformSkills()
      .find((entry) => entry.platform === platform)
      ?.capabilities.map((capability) => capability.name) ?? []
  );
}

function auditFailure(
  platform: string,
  packageId: string | null,
  issues: PackageExportAuditIssueV1[],
): ExportAuditFailureV1 {
  return {
    kind: 'export_audit_failed',
    platform,
    package_id: packageId,
    issues,
    files_written: false,
    git_changed: false,
    published: false,
  };
}

function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}
