import fs from 'node:fs';
import path from 'node:path';
import { getKluraHome } from '../../paths';
import {
  parseExactRecord,
  PublicContractError,
  sha256Digest,
  type CapabilityIdV1,
  type PackageIdV1,
  type PackageVersionV1,
  type Sha256DigestV1,
  type StableContractIdV1,
} from '../../public/contracts/common';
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
import { validateJsonSchema } from '../../public/contracts/json-schema';
import { listPlatformSkills, loadStrategies, type Strategy } from '../../strategies/skills';
import {
  assessPostSaveVerificationProof,
  POST_SAVE_PROOF_ASSESSMENT_KINDS,
} from '../../strategies/post-save-verification-proof';
import {
  compilePublicPackageSource,
  type CompiledPublicPackageV1,
  type PublicPackageSourceV1,
  type PublicReadCapabilitySourceV1,
} from './compiler';
import { createExportTreeManifest, type ExportTreeManifestV1 } from './export-tree';
import {
  emptyCollections,
  isNullableCollectionField,
  uniformlyNullCollectionFields,
} from './collection-integrity';
import { hasExecutedPostSaveStamp } from '../../strategies/verification-status';
import {
  consentRealm,
  smokeSession,
  SmokeRealmsV1,
  type SmokeSessionProviderV1,
} from './smoke-session';
import {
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
  smoke_run?: (
    capability: PublicReadCapabilityV1,
    fixture: SmokeRunFixtureV1,
    context: SmokeRunContextV1,
  ) => Promise<SmokeRunExecutionV1>;
}

type VerifiedPlatformPackageDraftV1 = {
  kind: 'package_draft_verified';
  package_digest: Sha256DigestV1;
  export: () => PlatformPackageExportResultV1;
  retainEvidence: () => void;
  example: { status: number; body: JsonValueV1 };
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

async function preparePlatformPackage(
  value: unknown,
  dependencies: PlatformPackageExportDependenciesV1,
  draft?: { capability: string; strategy: Strategy },
): Promise<VerifiedPlatformPackageDraftV1 | ExportAuditFailureV1> {
  let platform = '';
  let packageId: string | null = null;
  try {
    const input = parseExactRecord(value, 'platform_export', [
      'platform',
      'tools_repository_path',
      'review',
    ]);
    platform = parsePlatform(input.platform);
    const repositoryPath = parseToolsRepositoryPath(input.tools_repository_path);
    const review = parseExportReview(input.review);
    packageId = review.package_id;
    if (draft) {
      const reviewed = review.capabilities[draft.capability];
      if (
        Object.keys(review.capabilities).length !== 1 ||
        reviewed?.contract.visibility !== 'public' ||
        reviewed.contract.authentication.mode !== 'none'
      ) {
        throw new PublicContractError(
          'platform_export.review.capabilities',
          'draft preflight requires one matching unauthenticated public read',
        );
      }
    }
    const loadCapabilities = draft
      ? () => [draft.capability]
      : (dependencies.load_platform_capabilities ?? defaultPlatformCapabilities);
    const loadLocalStrategies = draft
      ? () => [draft.strategy]
      : (dependencies.load_strategies ?? loadStrategies);
    const issues = auditPlatformExport(
      platform,
      review,
      repositoryPath,
      loadCapabilities,
      loadLocalStrategies,
      Boolean(draft),
    );
    if (issues.length > 0) return auditFailure(platform, packageId, issues);
    const built = buildPackageSource(platform, review, loadLocalStrategies);
    if ('issues' in built) return auditFailure(platform, packageId, built.issues);
    const packageDigest = sha256Digest(built.compiled.bytes);
    const evidenceKey = sha256Digest(
      canonicalJson([1, platform, packageDigest, input.review] as JsonValueV1),
    );
    const evidenceDir = path.join(getKluraHome(), 'draft-package-evidence');
    const evidencePath = path.join(evidenceDir, evidenceKey + '.json');
    if (draft) {
      const capability = built.compiled.package.capabilities[draft.capability as CapabilityIdV1];
      const safeMethod = (method: string): boolean => method === 'GET' || method === 'HEAD';
      if (
        !capability ||
        capability.browser_resources?.egress_rules.some(
          (rule) => !rule.methods.every(safeMethod),
        ) ||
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
    }
    const retained =
      !draft && process.env.KLURA_PUBLIC_READ_DRAFT_CONFIG
        ? readDraftFixtures(evidencePath, evidenceKey)
        : null;
    const fixtures =
      retained ??
      (await runSmokeFixtures(
        review,
        built.compiled,
        dependencies.smoke_call ?? smokeCall,
        dependencies.smoke_run ?? smokeRun,
        new SmokeRealmsV1(dependencies.smoke_session ?? smokeSession),
      ));
    if (fixtures.issues.length > 0) {
      return auditFailure(platform, packageId, fixtures.issues);
    }
    const first = fixtures.files[0]?.value as
      | { responses?: Array<{ response?: PublicHttpResponseV1 }> }
      | undefined;
    const response = first?.responses?.[0]?.response;
    return {
      kind: 'package_draft_verified',
      package_digest: packageDigest,
      example: { status: response?.status ?? 200, body: response?.body ?? null },
      retainEvidence: () => {
        if (!draft) return;
        fs.mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
        const temporary = fs.mkdtempSync(path.join(evidenceDir, '.draft-'));
        try {
          const file = path.join(temporary, 'proof.json');
          const payload = JSON.stringify(fixtures.files);
          fs.writeFileSync(
            file,
            JSON.stringify({ key: evidenceKey, payload, digest: sha256Digest(payload) }),
            { mode: 0o600 },
          );
          fs.renameSync(file, evidencePath);
        } finally {
          fs.rmSync(temporary, { recursive: true, force: true });
        }
      },
      export: () => {
        try {
          const target = path.join(
            repositoryPath,
            TOOLS_PACKAGE_LAYOUT_V1.packagesDirectoryName,
            review.package_id,
          );
          if (fs.existsSync(target)) {
            return auditFailure(platform, packageId, [existingTargetIssue(target)]);
          }
          const written = writeToolsPackage(repositoryPath, review, built, fixtures.files);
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
      },
    };
  } catch (error) {
    return platformExportError(platform, packageId, error);
  }
}

function readDraftFixtures(
  file: string,
  key: string,
): { issues: []; files: Array<{ name: string; value: unknown }> } | null {
  if (!fs.existsSync(file)) return null;
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (
    record.key !== key ||
    typeof record.payload !== 'string' ||
    sha256Digest(record.payload) !== record.digest
  )
    return null;
  const files = JSON.parse(record.payload);
  if (!Array.isArray(files) || files.length !== 1) return null;
  for (const fixture of files) {
    if (!/^[a-z0-9][a-z0-9-]*\.call\.json$/.test(fixture.name)) return null;
    parsePublicPackageFixtureBytes(Buffer.from(JSON.stringify(fixture.value)), fixture.name);
  }
  return { issues: [], files };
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
  repositoryPath: string,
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
  const target = path.join(
    repositoryPath,
    TOOLS_PACKAGE_LAYOUT_V1.packagesDirectoryName,
    review.package_id,
  );
  if (fs.existsSync(target)) {
    issues.push(existingTargetIssue(target));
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
  return { source, compiled: compilePublicPackageSource(source) };
}

async function runSmokeFixtures(
  review: ParsedExportReviewV1,
  compiled: CompiledPublicPackageV1,
  call: NonNullable<PlatformPackageExportDependenciesV1['smoke_call']>,
  run: NonNullable<PlatformPackageExportDependenciesV1['smoke_run']>,
  realms: SmokeRealmsV1,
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
    for (const fixture of capabilityReview.fixtures) {
      const fixturePath = `platform_export.review.capabilities.${capabilityId}.fixtures.${fixture.fixture_id}`;
      validateJsonSchema(fixture.input, capability.input_schema, `${fixturePath}.input`);
      const captured =
        fixture.kind === PACKAGE_FIXTURE_KINDS.call
          ? await captureCallFixtureEvidence(
              capability,
              capabilityId,
              fixture,
              review,
              compiled,
              call,
              realms,
              fixturePath,
            )
          : await captureRunFixtureEvidence(
              capability,
              capabilityId,
              fixture,
              review,
              compiled,
              run,
              fixturePath,
            );
      if ('issue' in captured) {
        issues.push(captured.issue);
        continue;
      }
      const name = packageFixtureFileName(fixture.fixture_id, fixture.kind);
      try {
        parsePublicPackageFixtureBytes(renderJsonFileBytes(captured.value), `fixture ${name}`);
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
      files.push({ name, value: captured.value });
    }
    const ceiling = await proveCollectionCeilings(
      capability,
      capabilityId,
      capabilityReview,
      review,
      compiled,
      run,
    );
    if (ceiling !== null) issues.push(ceiling);
  }
  return { issues, files };
}

/** Runs a collection once to its own declared ceilings. A fixture proves the
 *  recorded page replays; this proves the package can actually reach the item
 *  and page limits it signs, against the live site, without tripping a budget
 *  it declared for itself or emitting an item its own schema rejects. */
async function proveCollectionCeilings(
  capability: PublicReadCapabilityV1,
  capabilityId: string,
  capabilityReview: ParsedExportReviewV1['capabilities'][string],
  review: ParsedExportReviewV1,
  compiled: CompiledPublicPackageV1,
  run: NonNullable<PlatformPackageExportDependenciesV1['smoke_run']>,
): Promise<PackageExportAuditIssueV1 | null> {
  if (capability.collection === null) return null;
  const seed = capabilityReview.fixtures.find(
    (fixture): fixture is Extract<ParsedFixtureReviewV1, { kind: 'run' }> =>
      fixture.kind === PACKAGE_FIXTURE_KINDS.run,
  );
  if (seed === undefined) return null;
  const proofPath = `platform_export.review.capabilities.${capabilityId}.collection.run_policy`;
  const execution = await run(
    capability,
    { input: seed.input, caller_bounds: {}, input_mode_id: seed.input_mode_id },
    {
      capabilities: compiled.package.capabilities,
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

async function captureCallFixtureEvidence(
  capability: PublicReadCapabilityV1,
  capabilityId: string,
  fixture: Extract<ParsedFixtureReviewV1, { kind: typeof PACKAGE_FIXTURE_KINDS.call }>,
  review: ParsedExportReviewV1,
  compiled: CompiledPublicPackageV1,
  call: NonNullable<PlatformPackageExportDependenciesV1['smoke_call']>,
  realms: SmokeRealmsV1,
  fixturePath: string,
): Promise<{ value: unknown } | { issue: PackageExportAuditIssueV1 }> {
  // A consent realm is the exporter's to establish, exactly as a consumer's
  // first call does; a login realm needs the user, so its smoke runs without
  // a session.
  const realm = consentRealm(compiled.package, capability);
  const contractId =
    capability.authentication.mode === 'none'
      ? null
      : capability.authentication.authentication_contract_id;
  const session =
    realm === null || contractId === null ? null : await realms.session(contractId, realm);
  if (session?.kind === 'unavailable') {
    return {
      issue: {
        code: PACKAGE_EXPORT_AUDIT_CODES.smokeFailed,
        path: fixturePath,
        message: `Consumer smoke could not establish the ${contractId} consent realm: ${session.reason}`,
        remedy:
          'Make the realm grant record the choice on login_url under the realm rules and let its check land on an authenticated outcome; the first consumer call runs exactly this.',
      },
    };
  }
  const execution = await call(capability, fixture.input, session?.state);
  if (execution.result.kind === 'outcome' && execution.result.outcome_class === 'success') {
    // A nullable field empty in every row is a declared enhancement only when
    // the smoke could not hold the session that would fill it; under the
    // realm's own session, or with no realm at all, it is a broken extractor.
    const success = execution.result;
    const partial = uniformlyNullCollectionFields(success.data).filter(
      (entry) =>
        capability.authentication.mode === 'none' ||
        session !== null ||
        !isNullableCollectionField(
          capability.outcomes,
          success.outcome_id,
          entry.collection,
          entry.field,
        ),
    );
    const empty = emptyCollections(success.data);
    if (empty.length > 0) {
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
  fixturePath: string,
): Promise<{ value: unknown } | { issue: PackageExportAuditIssueV1 }> {
  const execution = await run(
    capability,
    {
      input: fixture.input,
      caller_bounds: fixture.caller_bounds,
      input_mode_id: fixture.input_mode_id,
    },
    {
      capabilities: compiled.package.capabilities,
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
function smokeRemedy(diagnostic: PublicExecutionDiagnosticV1 | undefined): string {
  if (diagnostic === undefined) {
    return 'Correct the typed outcome, request budget, or saved strategy so it accepts the observed response, then retry.';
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
    return 'The page program returned a result its signed contract refuses. If the program reads what the page renders, declare the denied resources the page needs to render it; otherwise correct the program or its result shape, then retry.';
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
} {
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
    fs.renameSync(staging, targetDirectory);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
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
