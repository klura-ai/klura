// Post-commit verification for a just-saved strategy.
//
// `save_strategy` commits a strategy, then emits the `post_save_validation_consent`
// checkpoint. When the agent resolves that checkpoint with consent, the runtime
// calls `verifySavedStrategy` — it runs the saved strategy end-to-end through
// `execute()`. A strategy that doesn't actually work (wrong header, stale token,
// bad endpoint) is archived to `.broken.json` here, in the same turn, so it
// never reaches another session's warm run.
//
// Verification loads one exact active tier and runs the full prereq chain with
// those immutable strategy bytes as an execution override, inside a run-scoped
// fresh verification context (`withFreshVerificationPool`).
// A boolean `body.ok` is the local factory's explicit semantic signal: false
// fails validation even on HTTP 2xx. A 2xx body without that field proves only
// end-to-end transport; published semantic outcomes remain the signed package
// manifest's responsibility. An explicit `body.ok:true` over a collection the
// strategy declared proves transport too, and no more, whenever that collection
// fails a structural integrity check (`execution/collection-emptiness.ts`) — no
// rows at all, a declared item field null in every row, two runs that disagree,
// or two pages that overlap. Each carries the same strength as a bare 2xx and
// goes to semantic review with its evidence attached.
// The irreducible "did the mutation hit the right entity" question stays at the
// mutating-verification + user layer.

import { execute } from '../execution';
import type { ExecuteResult } from '../execution/types';
import { collectExecutionDiagnosticEvidence } from '../execution/diagnostic-evidence';
import { captureExportObservation } from '../factory/public-package/verification-sample';
import {
  classifyFactoryExecutionResult,
  describeFactoryExecutionFailure,
  isOversizeBodyEnvelope,
  type FactoryExecutionClassification,
} from '../execution/result-classification';
import {
  assessCollectionIntegrity,
  assessDeclaredCollectionEmptiness,
  describeDeclaredCollectionEmptiness,
  type CollectionIntegrityFinding,
  type DeclaredCollectionEmptiness,
  type SemanticReviewReason,
} from '../execution/collection-emptiness';
import { loadConfig } from '../config/handler';
import {
  capturePostSaveVerificationTarget,
  loadCurrentPostSaveVerificationTarget,
  loadStrategy,
  stampPostSaveValidationProof,
  type Strategy,
} from './skills';
import { archivePostSaveValidationTarget } from './post-save-verification-store';
import {
  createPostSaveVerificationProof,
  type PostSaveVerificationProofV1,
  type PostSaveVerificationTarget,
} from './post-save-verification-proof';
import {
  loadStrategyCandidate,
  promoteStrategyCandidate,
  writeStrategyCandidateExecutionEvidence,
  type StrategyCandidateRef,
} from './strategy-candidates';
import type { BrowserPool } from '../drivers/types/session';
import { refUrl, REF_LINKS, TOOL_NAMES } from '../vocab';
import {
  coldRunNotice,
  emptyCollectionMessage,
  integrityEvidence,
  integrityMessage,
  narrowResultRemedy,
} from './verify-saved-strategy-messages';
import { markHealed } from './health';
import { withFreshVerificationPool } from '../pool/fresh-context-pool';
import { navigationReachMissFrom, type NavigationReachMiss } from '../execution/navigation-reach';
import { EXECUTE_RESULT_BODY_INLINE_BUDGET } from '../response/response-size';
import {
  isPackageCandidate,
  packageResultIssues,
} from '../factory/public-package/package-readiness';

export { coldRunNotice };

export interface VerifySavedStrategyResult {
  /** True only when the local strategy explicitly returned `body.ok:true`. */
  ok: boolean;
  failure_stage?: ExecuteResult['failure_stage'];
  /** Structural strength of the factory-side verification. */
  classification: FactoryExecutionClassification;
  /** The HTTP status `execute()` returned; 0 when execute threw. */
  status: number;
  /** True when transport failure or explicit `body.ok:false` caused archival. */
  archived: boolean;
  /** Bounded response evidence for LLM review; absent when validation was not run. */
  body_preview?: string;
  /** Agent-facing reason or rejection envelope for non-passed results. */
  message?: string;
  /** Exact strategy artifact and runtime build against which verification ran. */
  proof?: PostSaveVerificationProofV1;
  /** False when the target changed before the proof could be committed. */
  proof_current?: boolean;
  /** Typed reason a 2xx run was routed to semantic review instead of promotion. */
  semantic_review_reason?: SemanticReviewReason;
  /** Body keys whose declared collection came back empty. */
  collection_keys?: string[];
  /** Every collection-integrity finding that routed this run to semantic review. */
  collection_integrity?: CollectionIntegrityFinding[];
  /** Why the response this run returned cannot be signed as a package outcome.
   *  Present only under `audit.packageReadiness: "require"`, and only when
   *  something stands in the way. */
  package_readiness?: string[];
}

export interface VerifyStrategyCandidateResult extends VerifySavedStrategyResult {
  candidate_id: string;
  state: 'candidate' | 'active';
  active: boolean;
  path: string;
  evidence_digest?: string;
  evidence_reviewable?: boolean;
  /** Digest of the package compiled and exercised by the installed read verifier. */
  verified_package_digest?: string;
  semantic_review_required?: boolean;
}

export function previewBody(body: unknown): string {
  let s: string;
  if (typeof body === 'string') s = body;
  else {
    try {
      if (
        body &&
        typeof body === 'object' &&
        !Array.isArray(body) &&
        typeof (body as Record<string, unknown>).error === 'string'
      ) {
        const record = body as Record<string, unknown>;
        const decisionFirst: Record<string, unknown> = { error: record.error };
        for (const key of ['details', 'diagnosis', 'needs_rediscovery', 'executionState']) {
          if (key in record) decisionFirst[key] = record[key];
        }
        for (const [key, value] of Object.entries(record)) {
          if (!(key in decisionFirst)) decisionFirst[key] = value;
        }
        s = JSON.stringify(decisionFirst);
      } else {
        s = JSON.stringify(body);
      }
    } catch {
      s = String(body);
    }
  }
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > 800 ? `${s.slice(0, 800)}…` : s;
}

/**
 * One verification firing of an exact strategy, plus every collection-integrity
 * assessment that applies to what came back.
 *
 * Every execution the assessors need happens inside a single
 * `withFreshVerificationPool` scope, so check B's re-run and check C's page-2
 * run reuse the context the first run established rather than paying for a new
 * browser each.
 */
interface VerificationRun {
  result: Awaited<ReturnType<typeof execute>>;
  classification: FactoryExecutionClassification;
  emptiness: DeclaredCollectionEmptiness | null;
  /** Emptiness, when present, is the sole finding — the later checks need rows. */
  integrity: CollectionIntegrityFinding[];
  /** What stops this run's response from being a package outcome; empty when
   *  nothing does or the question was not asked. */
  packageIssues: string[];
  /**
   * Set when a prereq navigation resolved somewhere other than its target, so
   * the strategy never ran against the page it reads. Distinct from every
   * failure classification: there is no evidence the strategy is wrong.
   */
  reachMiss: NavigationReachMiss | null;
  /**
   * Which browser state produced this run.
   *
   * `fresh` is the default and the stronger proof: nothing the authoring
   * session established was available. `platform_session` means the fresh run
   * was stopped by a gate holding the requested URL, and the platform's own
   * primed session was used instead — a real proof of the strategy, under
   * weaker conditions, and recorded as such rather than passed off as fresh.
   */
  sessionContext: 'fresh' | 'platform_session';
}

/**
 * A gate standing in front of the page, as opposed to a page that moved.
 *
 * The distinction is structural, not a guess about the destination: when the
 * origin carries the requested URL as a parameter on wherever it sent us, it is
 * holding that URL to return to afterwards. Consent walls, login walls and
 * interstitials all do this; a renamed or withdrawn page does not.
 *
 * It matters because a fresh verification context cannot clear a gate that
 * wants a human. Reddit's JS challenge is machine-solvable and a fresh context
 * re-solves it every time, so that path stays honest; a Google consent
 * interstitial is not, and refusing the capability over it says nothing true
 * about the strategy.
 */
function isGateInFront(miss: NavigationReachMiss | null): boolean {
  return Boolean(miss?.requested_carried_as_parameter);
}

/**
 * The same question, asked of a failed result rather than a thrown error.
 *
 * The cascade does not always throw: when a prereq's navigation misses, the
 * error is usually folded into an `all_strategies_failed` body and the run
 * returns normally. Reading only the throw path meant two google-maps
 * capabilities sat behind a consent gate the retry was written to clear.
 * `navigation_reach_misses` is the structured field the cascade stamps for
 * exactly this — no prose is parsed.
 */
function resultShowsGateInFront(result: Awaited<ReturnType<typeof execute>> | null): boolean {
  const body = result?.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const misses = (body as { navigation_reach_misses?: unknown }).navigation_reach_misses;
  if (!Array.isArray(misses)) return false;
  return misses.some((m) => isGateInFront(m as NavigationReachMiss));
}

async function runVerification(
  platform: string,
  capability: string,
  strategy: Strategy,
  args: Record<string, unknown>,
  pool: BrowserPool,
  identity?: string,
): Promise<VerificationRun> {
  if (identity && identity !== 'default') {
    return runVerificationIn(
      platform,
      capability,
      strategy,
      args,
      pool,
      'platform_session',
      identity,
    );
  }
  const fresh = await runVerificationIn(platform, capability, strategy, args, pool, 'fresh');
  // Only a gate earns the second attempt. Every other failure — a bad selector,
  // a stale endpoint, an empty collection — is a verdict on the strategy, and
  // re-running it with more state would launder exactly the dependency the
  // fresh context exists to expose.
  if (!isGateInFront(fresh.reachMiss) && !resultShowsGateInFront(fresh.result)) return fresh;
  const primed = await runVerificationIn(
    platform,
    capability,
    strategy,
    args,
    pool,
    'platform_session',
  );
  // A gate on the retry too: report the fresh run, whose reach-miss names the
  // gate. Nothing was proved either way.
  const primedStillGated = isGateInFront(primed.reachMiss) || resultShowsGateInFront(primed.result);
  return primedStillGated ? fresh : primed;
}

/**
 * What stops a run's response from being signed as a package outcome.
 *
 * Asked only under `audit.packageReadiness: "require"`, of a read strategy
 * whose run returned data: a failed run has nothing to describe, and a
 * strategy that changes something on the site is never packaged.
 */
function packageIssuesFor(
  strategy: Strategy,
  classification: FactoryExecutionClassification,
  body: unknown,
  args: Record<string, unknown>,
): string[] {
  if (loadConfig().audit.packageReadiness !== 'require') return [];
  if (classification !== 'explicit_success' && classification !== 'transport_accepted') return [];
  if (!isPackageCandidate(strategy)) return [];
  return packageResultIssues(strategy, body, args);
}

/**
 * Agent-facing prose for a run that returned data a package cannot carry. The
 * strategy works; what has to change is what it returns, and the session that
 * can change it is the one reading this.
 */
function packageReadinessMessage(capability: string, issues: string[]): string {
  return (
    `post_save_validation_not_packagable: the saved \`${capability}\` strategy runs, but what it ` +
    `returned cannot ship in a package:` +
    issues.map((issue) => `\n  - ${issue}`).join('') +
    `\n  Change what the strategy returns and re-save this session. See ${refUrl(REF_LINKS.packageExport)}.`
  );
}

async function runVerificationIn(
  platform: string,
  capability: string,
  strategy: Strategy,
  args: Record<string, unknown>,
  pool: BrowserPool,
  sessionContext: 'fresh' | 'platform_session',
  identity?: string,
): Promise<VerificationRun> {
  const audit = loadConfig().audit;
  const runIn = async (verificationPool: BrowserPool): Promise<VerificationRun> => {
    const fire = (callArgs: Record<string, unknown>): ReturnType<typeof execute> =>
      execute(platform, capability, callArgs, verificationPool, null, {
        _strategyOverride: [strategy],
        _suppressStrategyState: true,
        ...(identity ? { identity } : {}),
        // The fresh pool strips the browser context's storage; this carries the
        // same exclusion to the Node fire path, which reads the cookie jar off
        // disk and would otherwise hand the run the discovery state it exists
        // to exclude.
        ...(sessionContext === 'fresh' ? { _suppressPersistedCookies: true } : {}),
      });
    let result: Awaited<ReturnType<typeof execute>>;
    const capture =
      process.env.KLURA_CAPTURE_EXPORT_SAMPLES === '1' && isPackageCandidate(strategy);
    try {
      if (capture) {
        const observed = await collectExecutionDiagnosticEvidence(() => fire(args));
        result = { ...observed.result, diagnosticEvidence: observed.evidence };
      } else {
        result = await fire(args);
      }
    } catch (err) {
      // A navigation that never arrived is not a verdict on the strategy, so it
      // is carried out of here as its own fact rather than collapsing into the
      // transport-failure branch that archives.
      const miss = navigationReachMissFrom(err);
      if (!miss) throw err;
      return {
        result: { status: 0, body: { error: 'verification_target_unreachable' } } as Awaited<
          ReturnType<typeof execute>
        >,
        classification: 'not_run',
        emptiness: null,
        integrity: [],
        packageIssues: [],
        reachMiss: miss,
        sessionContext,
      };
    }
    const classification = classifyFactoryExecutionResult(result);
    const packageIssues = packageIssuesFor(strategy, classification, result.body, args);
    if (classification !== 'explicit_success') {
      return {
        result,
        classification,
        emptiness: null,
        integrity: [],
        packageIssues,
        reachMiss: null,
        sessionContext,
      };
    }
    const emptiness = assessDeclaredCollectionEmptiness(strategy, result.body);
    if (emptiness) {
      return {
        result,
        classification,
        emptiness,
        integrity: [emptiness],
        packageIssues,
        reachMiss: null,
        sessionContext,
      };
    }
    const integrity = await assessCollectionIntegrity({
      strategy,
      body: result.body,
      args,
      rerun: fire,
      stability: audit.verifyCollectionStability,
      pagination: audit.verifyPaginationDisjointness,
      // The ceiling the delivery path will apply to this exact body. Measuring
      // it here is what stops a strategy from being verified against bytes its
      // own caller never receives.
      deliveryBudgetChars: EXECUTE_RESULT_BODY_INLINE_BUDGET,
    });
    return {
      result,
      classification,
      emptiness: null,
      integrity,
      packageIssues,
      reachMiss: null,
      sessionContext,
    };
  };

  // The fresh pool is what strips browser storage; the platform-session attempt
  // runs on the ordinary pool so the primed state is present.
  const run =
    sessionContext === 'fresh' ? await withFreshVerificationPool(pool, runIn) : await runIn(pool);
  if (
    run.result.diagnosticEvidence &&
    ['explicit_success', 'transport_accepted'].includes(run.classification) &&
    !run.emptiness &&
    run.integrity.length === 0 &&
    run.packageIssues.length === 0
  ) {
    // Recording an optional artifact must not change the verifier's verdict.
    try {
      captureExportObservation(
        { platform, capability, identity },
        strategy,
        args,
        run.result,
        sessionContext,
      );
    } catch (error) {
      process.emitWarning(
        `Could not save the local export example for ${platform}/${capability} (${(error as NodeJS.ErrnoException).code || 'capture failed'})`,
      );
    }
  }
  return run;
}

/**
 * Run the just-saved `{platform, capability}` strategy via `execute()`. On a
 * clean explicit run the active file is stamped
 * `runtime_meta.post_save_validation: "passed"`. A transport-only 2xx — and an
 * explicit `body.ok` over a declared collection that came back empty — is
 * stamped `"transport_passed"`. On an execute throw, non-2xx status, or
 * explicit `body.ok:false`, the strategy is archived to `.broken.json` and a
 * `post_save_validation_failed:` envelope is returned for the agent to fix and
 * re-save this session.
 */
export async function verifySavedStrategy(
  platform: string,
  capability: string,
  args: Record<string, unknown>,
  pool: BrowserPool,
  expectedProof?: PostSaveVerificationProofV1,
  identity?: string,
): Promise<VerifySavedStrategyResult> {
  let target: PostSaveVerificationTarget | null;
  if (expectedProof) {
    target =
      expectedProof.platform === platform && expectedProof.capability === capability
        ? loadCurrentPostSaveVerificationTarget(expectedProof)
        : null;
  } else {
    const current = loadStrategy(platform, capability);
    target = current
      ? capturePostSaveVerificationTarget(platform, capability, current.strategy)
      : null;
  }
  if (!target) {
    return {
      ok: false,
      classification: 'not_run',
      status: 0,
      archived: false,
      ...(expectedProof ? { proof: expectedProof, proof_current: false } : {}),
      message:
        `post_save_validation_target_changed: the exact ${platform}/${capability} strategy ` +
        `selected for verification is no longer active. No request was sent and no proof was committed.`,
    };
  }
  const { strategy, proof } = target;
  let status: number;
  let bodyPreview: string;
  let classification: FactoryExecutionClassification = 'transport_failure';
  let failureStage: ExecuteResult['failure_stage'];
  let emptiness: DeclaredCollectionEmptiness | null = null;
  let integrity: CollectionIntegrityFinding[] = [];
  let packageIssues: string[] = [];
  let reachMiss: NavigationReachMiss | null = null;
  let sessionContext: 'fresh' | 'platform_session' = 'fresh';
  try {
    const run = await runVerification(platform, capability, strategy, args, pool, identity);
    status = run.result.status;
    bodyPreview = previewBody(run.result.body);
    classification = run.classification;
    failureStage = run.result.failure_stage;
    emptiness = run.emptiness;
    integrity = run.integrity;
    packageIssues = run.packageIssues;
    reachMiss = run.reachMiss;
    sessionContext = run.sessionContext;
    // An explicit ok:true whose declared collection is empty, or carries rows
    // that fail a structural integrity check, carries exactly the strength of a
    // bare 2xx: transport worked, the semantic outcome is unproven. Route it
    // down the transport branch so it is never stamped "passed". A response a
    // package cannot carry is routed the same way: the strategy ran, and what
    // it was saved to do is not yet done.
    if (
      classification === 'explicit_success' &&
      (integrity.length > 0 || packageIssues.length > 0)
    ) {
      classification = 'transport_accepted';
    }
  } catch (err) {
    status = 0;
    bodyPreview = err instanceof Error ? err.message : String(err);
  }

  if (classification === 'explicit_success') {
    // Stamp the conditions the proof was obtained under, so a gated platform's
    // weaker proof is legible rather than indistinguishable from a fresh one.
    const provenProof =
      sessionContext === 'fresh' ? proof : { ...proof, session_context: sessionContext };
    const proofCurrent = stampPostSaveValidationProof(provenProof, 'passed', true);
    if (proofCurrent) {
      // The verification run itself is health-silent (`_suppressStrategyState`),
      // which is what keeps grading traffic out of caller-visible health. This
      // is the one deliberate write through that wall, and the twin of the
      // `markHealed` on candidate promotion below: a tier that broke, was
      // re-saved, and just proved itself end-to-end must not stay quarantined
      // — health is keyed by capability + tier, so the replacement bytes
      // inherit the prior record. An empty declared collection never reaches
      // here; it is downgraded to `transport_accepted` above and routed to
      // semantic review, which is exactly where "is zero rows right?" belongs.
      markHealed(platform, capability, strategy.strategy);
    }
    return proofCurrent
      ? {
          ok: true,
          classification,
          status,
          archived: false,
          body_preview: bodyPreview,
          proof,
          proof_current: true,
        }
      : {
          ok: false,
          classification,
          status,
          archived: false,
          body_preview: bodyPreview,
          proof,
          proof_current: false,
          message:
            `post_save_validation_target_changed: ${platform}/${capability} changed while its ` +
            `exact saved strategy was being verified. The result was not attached to the new bytes.`,
        };
  }

  if (classification === 'transport_accepted') {
    const provenProof =
      sessionContext === 'fresh' ? proof : { ...proof, session_context: sessionContext };
    const proofCurrent = stampPostSaveValidationProof(provenProof, 'transport_passed', true);
    let message: string | undefined;
    if (!proofCurrent) {
      message =
        `post_save_validation_target_changed: ${platform}/${capability} changed while its ` +
        `exact saved strategy was being verified. The transport result was not attached to the new bytes.`;
    } else if (emptiness) {
      message = emptyCollectionMessage(capability, status, emptiness, bodyPreview);
    } else if (integrity.length > 0) {
      message = integrityMessage(capability, status, integrity, bodyPreview, strategy);
    }
    if (proofCurrent && packageIssues.length > 0) {
      const packaging = packageReadinessMessage(capability, packageIssues);
      message = message ? `${message}\n${packaging}` : packaging;
    }
    return {
      ok: false,
      classification,
      status,
      archived: false,
      body_preview: bodyPreview,
      proof,
      proof_current: proofCurrent,
      ...(emptiness ? { collection_keys: emptiness.keys } : {}),
      ...(integrity.length > 0
        ? {
            semantic_review_reason: (integrity[0] as CollectionIntegrityFinding).reason,
            collection_integrity: integrity,
          }
        : {}),
      ...(packageIssues.length > 0 ? { package_readiness: packageIssues } : {}),
      ...(message ? { message } : {}),
    };
  }
  if (reachMiss) {
    return {
      ok: false,
      classification: 'not_run',
      status,
      archived: false,
      body_preview: bodyPreview,
      proof,
      proof_current: true,
      message:
        `post_save_validation_target_unreachable: \`${capability}\` never reached the page it reads. ` +
        `It asked for ${JSON.stringify(reachMiss.requested)} and the document that loaded was ` +
        `${JSON.stringify(reachMiss.reached)}, so the expression ran against nothing. The strategy ` +
        `is INCOMPLETE, not wrong — what it does may be correct; it does not yet get to where it ` +
        `does it. It has NOT been archived.` +
        (reachMiss.requested_carried_as_parameter
          ? `\n  The destination carries the requested URL as a query parameter, so it is holding it ` +
            `to return to: something stands in front of the page. That is ambient page state — a ` +
            `consent banner, a region gate — and getting through it is the strategy's job, not the ` +
            `runtime's. Add a prereq step that clears it before the read; verification keeps that ` +
            `side effect for the rest of the run. Note this is not an artifact of verification ` +
            `being cookieless: a caller reaching this site with no history hits the same thing.`
          : `\n  The requested URL does not appear on the destination, which reads as a moved, ` +
            `renamed or withdrawn page. Re-check the URL the prereq navigates to.`) +
        `\n  Do not rewrite the expression on this evidence — it never ran. Fix how the strategy ` +
        `gets to the page, then re-save.`,
    };
  }
  if (classification === 'not_run' || classification === 'delivery_unknown') {
    const statusLabel = describeFactoryExecutionFailure(classification, status);
    return {
      ok: false,
      classification,
      status,
      archived: false,
      body_preview: bodyPreview,
      proof,
      proof_current: true,
      message:
        `post_save_validation_inconclusive: ${capability} ${statusLabel}. The active strategy ` +
        `was not archived or retried automatically.`,
    };
  }

  // These exact bytes already passed end-to-end. A later cold run the site
  // refuses (401, 403, 429) shows the requester was turned away, which says
  // nothing new about the strategy; archiving it would discard a proven read.
  const proven =
    strategy.runtime_meta?.post_save_validation === 'passed' &&
    strategy.runtime_meta.post_save_verification?.strategy_digest === proof.strategy_digest;
  if (proven && !failureStage && (status === 401 || status === 403 || status === 429)) {
    return {
      ok: false,
      classification: 'not_run',
      status,
      archived: false,
      body_preview: bodyPreview,
      proof,
      proof_current: true,
      message:
        `post_save_validation_inconclusive: the site refused this run of ${capability} with HTTP ${status}. ` +
        `These exact strategy bytes already passed end-to-end, so the active strategy was kept. Retry later.`,
    };
  }

  const statusLabel = failureStage
    ? 'a failure while evaluating the page expression'
    : describeFactoryExecutionFailure(classification, status);
  const archived = archivePostSaveValidationTarget(
    proof,
    `post-save validation failed: ${statusLabel}`,
  );

  return {
    ok: false,
    classification,
    status,
    archived,
    ...(failureStage ? { failure_stage: failureStage } : {}),
    body_preview: bodyPreview,
    proof,
    proof_current: archived,
    message:
      `post_save_validation_failed: the saved \`${capability}\` strategy returned ${statusLabel} ` +
      `when executed end-to-end — it does not work as saved` +
      (archived ? ' and has been archived (.broken.json).' : '.') +
      coldRunNotice(proof.tier, status) +
      `\n  Response: ${bodyPreview}` +
      `\n  Fix the strategy and re-save it this session — the capability has no working strategy until you do. ` +
      `See ${refUrl(REF_LINKS.selfVerifyingStrategies)}.`,
  };
}

/**
 * Verify exactly one inactive read candidate. Active sibling tiers are never
 * loaded, and verification cannot change active health or archive state.
 */
export async function verifyStrategyCandidate(
  ref: StrategyCandidateRef,
  args: Record<string, unknown>,
  pool: BrowserPool,
  changelog?: string,
  identity?: string,
): Promise<VerifyStrategyCandidateResult> {
  const candidate = loadStrategyCandidate(ref);
  if (!candidate) {
    return {
      ok: false,
      classification: 'not_run',
      status: 0,
      archived: false,
      candidate_id: ref.candidate_id,
      state: 'candidate',
      active: false,
      path: ref.path,
      message: `strategy_candidate_missing: ${ref.candidate_id}`,
    };
  }
  if (candidate.strategy !== 'fetch' && candidate.strategy !== 'page-script') {
    return {
      ok: false,
      classification: 'not_run',
      status: 0,
      archived: false,
      candidate_id: ref.candidate_id,
      state: 'candidate',
      active: false,
      path: ref.path,
      message:
        `strategy_candidate_not_verifiable: ${candidate.strategy} candidates are outside the ` +
        `read HTTP verification slice`,
    };
  }

  let status = 0;
  let bodyPreview: string;
  let body: unknown;
  let finalUrl: string | undefined;
  let classification: FactoryExecutionClassification = 'transport_failure';
  let failureStage: ExecuteResult['failure_stage'];
  let emptiness: DeclaredCollectionEmptiness | null = null;
  let integrity: CollectionIntegrityFinding[] = [];
  let packageIssues: string[] = [];
  let reachMiss: NavigationReachMiss | null = null;
  let sessionContext: 'fresh' | 'platform_session' = 'fresh';
  try {
    const run = await runVerification(
      ref.platform,
      ref.capability,
      candidate,
      args,
      pool,
      identity,
    );
    reachMiss = run.reachMiss;
    sessionContext = run.sessionContext;
    status = run.result.status;
    body = run.result.body;
    finalUrl = run.result.finalUrl;
    bodyPreview = previewBody(run.result.body);
    classification = run.classification;
    failureStage = run.result.failure_stage;
    emptiness = run.emptiness;
    integrity = run.integrity;
    packageIssues = run.packageIssues;
    // Same downgrade as the active twin — plus it keeps the candidate inactive
    // and routes it to `review_strategy_candidate`, which is where "are these
    // the right rows?" can actually be answered.
    if (
      classification === 'explicit_success' &&
      (integrity.length > 0 || packageIssues.length > 0)
    ) {
      classification = 'transport_accepted';
    }
  } catch (err) {
    bodyPreview = err instanceof Error ? err.message : String(err);
    body = { error: 'candidate_execute_threw', details: bodyPreview };
  }

  const evidence = {
    ...(failureStage ? { failure_stage: failureStage } : {}),
    classification,
    status,
    checked_at_ms: Date.now(),
    ...(bodyPreview ? { body_preview: bodyPreview } : {}),
  };
  const proof = createPostSaveVerificationProof(ref.platform, ref.capability, candidate);
  let postSaveValidation:
    | { post_save_validation: 'passed' }
    | { post_save_validation: 'transport_passed' }
    | Record<string, never> = {};
  if (classification === 'explicit_success') {
    postSaveValidation = { post_save_validation: 'passed' };
  } else if (classification === 'transport_accepted') {
    postSaveValidation = { post_save_validation: 'transport_passed' };
  }
  const storedEvidence = writeStrategyCandidateExecutionEvidence(
    ref,
    {
      ...postSaveValidation,
      post_save_verification:
        sessionContext === 'fresh' ? proof : { ...proof, session_context: sessionContext },
      candidate_verification: {
        ...evidence,
        // Checks B and C compare two executions, so the review gate cannot
        // re-derive them from the single stored evidence body the way it
        // re-derives the body-only assessments. Carry them on the sidecar.
        ...(integrity.length > 0 ? { collection_integrity: integrity } : {}),
        // Whoever reviews this candidate needs to know a gate forced the
        // weaker conditions; the evidence body alone does not say so.
        ...(sessionContext === 'fresh' ? {} : { session_context: sessionContext }),
      },
    },
    {
      classification,
      status,
      checked_at_ms: evidence.checked_at_ms,
      body,
      ...(finalUrl ? { final_url: finalUrl } : {}),
    },
  );

  if (classification === 'explicit_success') {
    const activePath = promoteStrategyCandidate(ref, changelog);
    // Health is keyed by capability + tier, while candidates are immutable
    // content-addressed replacements. A verified promotion must not inherit a
    // prior candidate's broken state or the executor will skip the replacement
    // before its first normal call.
    markHealed(ref.platform, ref.capability, ref.tier);
    return {
      ok: true,
      classification,
      status,
      archived: false,
      candidate_id: ref.candidate_id,
      state: 'active',
      active: true,
      path: activePath,
      body_preview: bodyPreview,
      evidence_digest: storedEvidence.evidence_digest,
      evidence_reviewable: storedEvidence.reviewable,
      proof,
      proof_current: true,
    };
  }

  const statusLabel = describeFactoryExecutionFailure(classification, status);
  let message: string;
  if (failureStage) {
    message = `strategy_candidate_failed: verification reached page expression evaluation for ${ref.capability}. Inspect the recorded exception and compare the saved document with the discovery example before another visit.`;
  } else if (reachMiss) {
    // Never reached the page it reads, so nothing here is evidence about the
    // strategy. Same inactive resting place as any other non-promotion, but the
    // agent is told not to go fixing an expression that did not run.
    message =
      `strategy_candidate_target_unreachable: verification asked for ` +
      `${JSON.stringify(reachMiss.requested)} and the document that loaded was ` +
      `${JSON.stringify(reachMiss.reached)}, so ${ref.capability} never ran. The candidate remains ` +
      `inactive: it is incomplete rather than wrong — it does not yet get to the page it reads.` +
      (reachMiss.requested_carried_as_parameter
        ? ` The destination carries the requested URL as a query parameter, so it is holding it to ` +
          `return to — something stands in front of the page. That is ambient page state the strategy ` +
          `clears itself, via a prereq step before the read; the side effect persists for the rest of ` +
          `the run. A caller arriving with no history hits the same thing, so this is not an artifact ` +
          `of verification being cookieless.`
        : ` The requested URL does not appear on the destination, which reads as a moved or withdrawn ` +
          `page rather than a gate.`) +
      ` The expression never ran, so do not rewrite it — fix how the strategy reaches the page.`;
  } else if (classification === 'transport_accepted') {
    let unproven: string;
    if (emptiness) {
      unproven =
        `returned an explicit body.ok, but ${describeDeclaredCollectionEmptiness(emptiness)} — ` +
        `transport is proven, reading rows is not`;
    } else if (integrity.length > 0) {
      const plural = integrity.length > 1 ? 's' : '';
      unproven =
        `returned rows that failed ${integrity.length} structural check${plural} over the collection ` +
        `contract:${integrityEvidence(integrity)}`;
    } else if (packageIssues.length > 0) {
      unproven = 'returned data a package cannot carry';
    } else {
      unproven = 'returned no explicit boolean body.ok';
    }
    message =
      `strategy_candidate_semantic_review_required: ${ref.capability} completed transport with ` +
      `HTTP ${status}, but ${unproven}. The candidate remains inactive. ` +
      (storedEvidence.reviewable
        ? `Inspect its exact candidate-bound evidence with ${TOOL_NAMES.reviewStrategyCandidate}, then submit a typed verdict.`
        : `Its exact result exceeded the review artifact bound, so there is nothing reviewable to ` +
          `submit a verdict against — the candidate cannot be promoted until the result is smaller. ` +
          narrowResultRemedy(candidate));
    if (packageIssues.length > 0) {
      message = `${message}\n${packageReadinessMessage(ref.capability, packageIssues)}`;
    }
  } else if (classification === 'not_run') {
    message = `strategy_candidate_not_run: ${ref.capability} was not sent. The candidate remains inactive.`;
  } else if (classification === 'delivery_unknown') {
    message =
      `strategy_candidate_delivery_unknown: ${ref.capability} was sent without confirmation. ` +
      `The candidate remains inactive and must not be retried automatically.`;
  } else {
    // The strategy reported its own typed failure, so the runtime cannot say
    // why. It can say the one structural fact about the run the agent may not
    // have: this executed cold. A mechanism that only exists once the page is
    // an established session — an in-page module registry, a logged-in route,
    // a token the app mints after first visit — is absent here and present in
    // the authoring session, which reads as an inexplicable failure unless the
    // contract is stated. Responsibility sits with the strategy: prereqs run
    // inside this same context and their side effects persist for the run.
    message =
      `strategy_candidate_failed: ${ref.capability} returned ${statusLabel}. The candidate ` +
      `remains inactive and the prior active strategy is unchanged.` +
      (isOversizeBodyEnvelope(body)
        ? ` The bytes arrived — what failed is that the strategy returns the whole payload, which ` +
          `blew the output budget, so a caller gets this envelope instead of data. ` +
          narrowResultRemedy(candidate) +
          ` The evidence body carries a preview (or a trimmed a11y tree) of what came back — pick ` +
          `fields from that rather than re-driving.`
        : '') +
      (!isOversizeBodyEnvelope(body) ? coldRunNotice(ref.tier, status) : '');
  }
  return {
    ok: false,
    classification,
    status,
    archived: false,
    candidate_id: ref.candidate_id,
    state: 'candidate',
    active: false,
    path: ref.path,
    ...(failureStage ? { failure_stage: failureStage } : {}),
    body_preview: bodyPreview,
    evidence_digest: storedEvidence.evidence_digest,
    evidence_reviewable: storedEvidence.reviewable,
    proof,
    proof_current: true,
    ...(classification === 'transport_accepted' && storedEvidence.reviewable
      ? { semantic_review_required: true }
      : {}),
    ...(emptiness ? { collection_keys: emptiness.keys } : {}),
    ...(integrity.length > 0
      ? {
          semantic_review_reason: (integrity[0] as CollectionIntegrityFinding).reason,
          collection_integrity: integrity,
        }
      : {}),
    ...(packageIssues.length > 0 ? { package_readiness: packageIssues } : {}),
    message,
  };
}
