import fs from 'node:fs';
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

export function reviewedReadDraftInput(platform: string, capability: string): unknown {
  const config = process.env.KLURA_PUBLIC_READ_DRAFT_CONFIG;
  if (!config) return undefined;
  const input = JSON.parse(fs.readFileSync(config, 'utf8'));
  return input.platform === platform && Object.hasOwn(input.review?.capabilities ?? {}, capability)
    ? input
    : undefined;
}

export async function verifyReviewedReadDraft(
  input: unknown,
  ref: StrategyCandidateRef,
  changelog?: string,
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
    message,
  });
  const strategy = loadStrategyCandidate(ref);
  if (!strategy) return rejected('Package preflight could not load the exact candidate.');
  const checked = await verifyPublicReadPackageDraft(input, {
    capability: ref.capability,
    strategy,
  });
  if (checked.kind === 'export_audit_failed') {
    return rejected(checked.issues.map((issue) => `${issue.path}: ${issue.message}`).join('\n'));
  }
  const proof = createPostSaveVerificationProof(ref.platform, ref.capability, strategy);
  const observation = {
    classification: 'explicit_success' as const,
    status: checked.example.status,
    checked_at_ms: Date.now(),
  };
  const evidence = writeStrategyCandidateExecutionEvidence(
    ref,
    {
      post_save_validation: 'passed',
      post_save_verification: proof,
      candidate_verification: observation,
    },
    { ...observation, body: checked.example.body },
  );
  checked.retainEvidence();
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
    evidence_digest: evidence.evidence_digest,
    evidence_reviewable: evidence.reviewable,
  };
}
