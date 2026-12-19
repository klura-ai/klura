import type { Session } from '../drivers/types/session';

/** A page observation. It never grants clearance or acknowledges an interruption. */
export interface HumanVerificationRequired {
  kind: 'human_verification_required';
  session_id: string;
  page: string;
}

export function humanVerificationField(
  session: Pick<Session, 'id'>,
  tree: string,
  navStatus: number | null | undefined,
  page = 'main',
): { human_verification?: HumanVerificationRequired } {
  const lines = tree.split('\n').map((line) => line.trim());
  const heading = (texts: string[]): boolean =>
    lines.some((line) => {
      if (!line.startsWith('- heading "')) return false;
      const level = line.lastIndexOf(' [level=');
      const bare = level > 0 && line.endsWith(']') ? line.slice(0, level) : line;
      return texts.some((text) => bare === `- heading "${text}"`);
    });
  const starts = (prefix: string, word: string): boolean =>
    lines.some((line) => {
      const lower = line.toLowerCase();
      if (!lower.startsWith(prefix.toLowerCase() + word.toLowerCase())) return false;
      return !/^\w/.test(line.slice(prefix.length + word.length));
    });
  const interactive =
    heading(["Let's confirm you are human", 'Let’s confirm you are human']) &&
    (starts(
      '- paragraph: Complete the security check before continuing. This step verifies that you are not a ',
      'bot',
    ) ||
      starts('- group "Let\'s confirm you are human Choose ', 'all') ||
      starts('- group "Let’s confirm you are human Choose ', 'all'));
  const verificationPage =
    navStatus === 403 &&
    heading(['Performing security verification']) &&
    tree.toLowerCase().includes('verifies you are not a bot');
  if (!interactive && !verificationPage) return {};
  return {
    human_verification: { kind: 'human_verification_required', session_id: session.id, page },
  };
}
