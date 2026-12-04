import fs from 'node:fs';
import path from 'node:path';
import { getKluraHome } from '../../paths';
import { asPlatformSlug, asIdentifierSlug, ValidationError } from '../../validators';
import { parseSha256Digest } from '../../public/contracts/common';
import type { JsonValueV1 } from '../../public/contracts/json';

export function localReviewFile(
  platform: string,
  capability: string,
  home = getKluraHome(),
): string {
  return path.join(
    home,
    'package-reviews',
    asPlatformSlug(platform, 'platform'),
    asIdentifierSlug(capability, 'capability') + '.json',
  );
}

export type ReadDraftInput = {
  platform: string;
  review: { capabilities: Record<string, unknown> };
  /** An ordered read without independent expected data can only replay an existing receipt. */
  requireSavedEvidence?: true;
  memberScope?: string;
  memberOrigins?: string[];
  examples?: Array<{ input: JsonValueV1; data: JsonValueV1 }>;
};

// The parts of a saved or supplied review file this module reads. Files are
// trusted local state; only the fields named below are checked.
interface ReviewFile {
  platform?: unknown;
  capabilities?: Record<string, unknown>;
  review?: Partial<ReadDraftInput['review']>;
  examples?: ReadDraftInput['examples'];
  member_scope?: unknown;
  member_origins?: unknown;
}

export function reviewedReadDraftInput(
  platform: string,
  capability: string,
): ReadDraftInput | undefined {
  try {
    localReviewFile(platform, capability);
  } catch (error) {
    if (error instanceof ValidationError) return undefined;
    throw error;
  }
  const config = process.env.KLURA_PUBLIC_READ_DRAFT_CONFIG;
  if (config) {
    const supplied = JSON.parse(fs.readFileSync(config, 'utf8')) as ReviewFile;
    if (
      supplied.platform === platform &&
      Object.hasOwn(supplied.review?.capabilities ?? {}, capability)
    ) {
      return {
        platform,
        review: supplied.review as ReadDraftInput['review'],
        examples: supplied.examples,
      };
    }
  }
  return loadSavedReadReview(platform, capability);
}

export function loadSavedReadReview(
  platform: string,
  capability: string,
  home = getKluraHome(),
): ReadDraftInput | undefined {
  const file = localReviewFile(platform, capability, home);
  if (!fs.existsSync(file)) return undefined;
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as ReviewFile;
  const member = Object.hasOwn(saved, 'member_scope');
  const review = member ? saved.review : saved;
  if (
    member &&
    saved.member_origins !== undefined &&
    (!Array.isArray(saved.member_origins) ||
      !saved.member_origins.length ||
      !(saved.member_origins as unknown[]).every((origin) => typeof origin === 'string'))
  )
    throw Error('Invalid origin selection in the saved member review.');
  if (!Object.hasOwn(review?.capabilities ?? {}, capability))
    throw Error('The saved package review does not include the requested capability.');
  return {
    platform,
    review: review as ReadDraftInput['review'],
    ...(member
      ? {
          memberScope: parseSha256Digest(saved.member_scope, 'member_scope'),
          memberOrigins: saved.member_origins as string[] | undefined,
        }
      : {}),
  };
}
