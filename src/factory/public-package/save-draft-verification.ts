import { AsyncLocalStorage } from 'node:async_hooks';
import { parseExportReview } from './export-review';
import type { ReadExecutionProfile } from './read-call-evidence';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { memberStateForOrigins } from './smoke-session';
import { pool } from '../../runtime-state';
import { withOwnerFileLockAsync, writeJsonAtomically } from '../../utils/owner-file-lock';
import { stageValidatedStrategyCandidate, type Strategy } from '../../strategies/skills';
import { localReviewFile, type ReadDraftInput } from './saved-read-review';
export { reviewedReadDraftInput } from './saved-read-review';
import { captureExportObservation } from './verification-sample';
import { verifyPublicReadPackageDraft } from './platform-export';
import {
  loadStrategyCandidate,
  promoteStrategyCandidate,
  writeStrategyCandidateExecutionEvidence,
  type StrategyCandidateRef,
} from '../../strategies/strategy-candidates';
import { createPostSaveVerificationProof } from '../../strategies/post-save-verification-proof';
import type { VerifyStrategyCandidateResult } from '../../strategies/verify-saved-strategy';
import { markHealed } from '../../strategies/health';

/** An embedding can run a public read's installed check in the consumer's
 * environment. The return value selects a receipt to replay. It cannot grant
 * approval, activate a candidate, or supply the expected result. */
type PublicReadVerificationRunner = (request: {
  platform: string;
  capability: string;
  strategy: Strategy;
  review: ReadDraftInput['review'];
  examples?: ReadDraftInput['examples'];
  requireSavedEvidence?: true;
}) => Promise<ReadExecutionProfile>;

const publicVerification = new AsyncLocalStorage<PublicReadVerificationRunner>();

export function withPublicReadVerificationRunner<T>(
  runner: PublicReadVerificationRunner,
  operation: () => T,
): T {
  return publicVerification.run(runner, operation);
}

export function stageAndVerifyReviewedRead(
  input: ReadDraftInput,
  capability: string,
  strategy: Strategy,
  sessionId?: string,
  changelog?: string,
): Promise<VerifyStrategyCandidateResult> {
  const lock = localReviewFile(input.platform, capability) + '.save.lock';
  return withOwnerFileLockAsync(
    lock,
    async () => {
      const candidate = stageValidatedStrategyCandidate(
        input.platform,
        capability,
        strategy,
        sessionId,
      );
      return verifyReviewedReadDraft(input, candidate, changelog, sessionId);
    },
    {
      onLocked: () =>
        new Error(
          'A save for this reviewed function is already running. Wait for its result before changing the candidate.',
        ),
    },
  );
}

async function verifyReviewedReadDraft(
  input: ReadDraftInput,
  ref: StrategyCandidateRef,
  changelog?: string,
  sessionId?: string,
): Promise<VerifyStrategyCandidateResult> {
  const rejected = (message: string): VerifyStrategyCandidateResult => ({
    ok: false,
    classification: 'not_run',
    status: 0,
    archived: false,
    state: 'candidate',
    active: false,
    candidate_id: ref.candidate_id,
    path: ref.path,
    evidence_reviewable: false,
    // The candidate never ran, so review_strategy_candidate has nothing to
    // promote. The only way forward is a corrected save.
    message:
      `public_read_not_verified: ${message}\nThis candidate was not executed and cannot be reviewed or promoted; ` +
      `fix the issue above and call save_strategy again.`,
  });
  const strategy = loadStrategyCandidate(ref);
  if (!strategy) return rejected('Package preflight could not load the exact candidate.');
  let savedProfile: ReadExecutionProfile | undefined;
  const runner = publicVerification.getStore();
  if (runner) {
    const specs = Object.entries(parseExportReview(input.review).capabilities);
    const [spec] = specs;
    if (
      specs.length === 1 &&
      spec &&
      spec[0] === ref.capability &&
      spec[1].contract.authentication.mode === 'none' &&
      !input.memberScope
    ) {
      try {
        savedProfile = await runner({
          platform: input.platform,
          capability: ref.capability,
          strategy,
          review: input.review,
          examples: input.examples,
          ...(input.requireSavedEvidence ? { requireSavedEvidence: true as const } : {}),
        });
        if (
          savedProfile.surface !== 'installed_mcp' ||
          !savedProfile.isolated ||
          savedProfile.os !== 'linux' ||
          !['headed', 'node_http'].includes(savedProfile.transport)
        ) {
          return rejected(
            'The isolated verifier did not return the intended installed consumer profile.',
          );
        }
      } catch (error) {
        return rejected(
          error instanceof Error ? error.message : 'The isolated package check did not finish.',
        );
      }
    } else {
      return rejected('The selected verifier requires a single anonymous public read.');
    }
  }
  let memberOrigins: string[] | undefined;
  let evidenceOptions: {
    require_saved_profile?: ReadExecutionProfile;
    require_saved_evidence?: true;
    retain_draft_attempt?: true;
  };
  if (savedProfile)
    evidenceOptions = { require_saved_profile: savedProfile, require_saved_evidence: true };
  else if (input.requireSavedEvidence) evidenceOptions = { require_saved_evidence: true };
  else evidenceOptions = { retain_draft_attempt: true };
  const checked = await verifyPublicReadPackageDraft(
    { platform: input.platform, review: input.review },
    { capability: ref.capability, strategy },
    {
      ...evidenceOptions,
      discovery_examples: input.examples,
      smoke_login_session: async ({ contract }) => {
        if (!sessionId) return { kind: 'unavailable', reason: 'No active discovery session.' };
        const session = pool.getSession(sessionId);
        if (
          !session.identity ||
          session.identity === 'default' ||
          session.platform !== ref.platform
        )
          return {
            kind: 'unavailable',
            reason: 'Select the named member session for this platform.',
          };
        const visited = new Set(
          (session.visitedUrls ?? []).flatMap((url) => {
            try {
              return [new URL(url).origin];
            } catch {
              return [];
            }
          }),
        );
        const origins = contract.navigation_origins.filter((origin) => visited.has(origin));
        if (!origins.length)
          return {
            kind: 'unavailable',
            reason: 'The session has not visited a reviewed login origin.',
          };
        memberOrigins = origins;
        const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-member-state-'));
        try {
          const file = path.join(temp, 'state.json');
          await pool.driverFor(sessionId).saveStorageState(session, file);
          const state = JSON.parse(fs.readFileSync(file, 'utf8')) as {
            cookies?: { domain: string }[];
            origins?: { origin: string }[];
          };
          return {
            kind: 'session',
            identity: session.identity,
            state: memberStateForOrigins(state, origins),
          };
        } finally {
          fs.rmSync(temp, { recursive: true, force: true });
        }
      },
    },
  );
  if (checked.kind === 'export_audit_failed') {
    return rejected(
      checked.issues.map((issue) => `${issue.path}: ${issue.message} ${issue.remedy}`).join('\n'),
    );
  }
  const proof = createPostSaveVerificationProof(ref.platform, ref.capability, strategy);
  const observation = {
    classification: 'explicit_success' as const,
    status: checked.example.status,
    checked_at_ms: checked.checkedAtMs,
  };
  const evidence = writeStrategyCandidateExecutionEvidence(
    ref,
    {
      post_save_validation: 'passed',
      post_save_verification: proof,
      candidate_verification: observation,
    },
    { ...observation, body: checked.example.result },
  );
  checked.retainEvidence();
  const sample = checked.example;
  if (
    sample.fresh &&
    sample.input &&
    typeof sample.input === 'object' &&
    !Array.isArray(sample.input)
  ) {
    captureExportObservation(
      ref,
      strategy,
      sample.input,
      { status: sample.status, body: sample.body },
      'fresh',
      checked.checkedAtMs,
    );
  }
  const savedReview = checked.member_scope
    ? { review: input.review, member_scope: checked.member_scope, member_origins: memberOrigins }
    : input.review;
  writeJsonAtomically(localReviewFile(ref.platform, ref.capability), savedReview, {
    mode: 0o600,
    fsync: true,
  });
  const activePath = promoteStrategyCandidate(ref, changelog);
  markHealed(ref.platform, ref.capability, ref.tier);
  return {
    ...observation,
    ok: true,
    archived: false,
    state: 'active',
    active: true,
    candidate_id: ref.candidate_id,
    path: activePath,
    proof,
    proof_current: true,
    verified_package_digest: checked.package_digest,
    evidence_digest: evidence.evidence_digest,
    evidence_reviewable: evidence.reviewable,
  };
}
