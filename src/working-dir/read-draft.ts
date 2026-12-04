// A private authoring handoff. Reading a draft returns source text only.
import type { Session } from '../drivers/types/session';
import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { containsCredential, REDACTED_CREDENTIAL_VALUE } from '../gate/credential-secrets';
import { asIdentifierSlug, asPlatformSlug } from '../validators';
import { updateJsonFile } from '../utils/owner-file-lock';
import { logbookPath } from './layout';

interface ReadDraft {
  id: string;
  origin: string;
  expression: string;
}

function filename(platform: string, capability: string): string {
  return path.join(
    path.dirname(logbookPath(asPlatformSlug(platform, 'platform'))),
    'read-drafts',
    asIdentifierSlug(capability, 'capability') + '.json',
  );
}

function draftId(origin: string, expression: string): string {
  return createHash('sha256')
    .update(JSON.stringify([origin, expression]))
    .digest('hex');
}

// A credential-like word followed by an assignment, or by a token-shaped literal.
const SECRET_ASSIGNMENT =
  /\b(?:authorization|bearer|password|passwd|cookie|token|secret|api[_-]?key)\b\s*(?:['"]\s*)?[:=]/i;
const SECRET_LITERAL =
  /\b(?:authorization|bearer|password|passwd|cookie|token|secret|api[_-]?key)\b\s+['"]?[a-z\d._/-]{8}/i;

function safeSource(expression: unknown): expression is string {
  return (
    typeof expression === 'string' &&
    expression.trim().length > 0 &&
    expression.length <= 4096 &&
    !containsCredential(expression) &&
    !expression.includes(REDACTED_CREDENTIAL_VALUE) &&
    !SECRET_ASSIGNMENT.test(expression) &&
    !SECRET_LITERAL.test(expression)
  );
}

function isReadDraft(value: unknown): value is ReadDraft {
  if (!value || typeof value !== 'object') return false;
  const row = value as { id?: unknown; origin?: unknown; expression?: unknown };
  return (
    typeof row.origin === 'string' &&
    URL.canParse(row.origin) &&
    new URL(row.origin).protocol === 'https:' &&
    new URL(row.origin).origin === row.origin &&
    safeSource(row.expression) &&
    row.id === draftId(row.origin, row.expression)
  );
}

function isRecordList(rows: unknown): boolean {
  if (!Array.isArray(rows) || rows.length === 0) return false;
  const first: unknown = rows[0];
  if (!first || typeof first !== 'object' || Array.isArray(first)) return false;
  return Object.keys(first).length > 0;
}

const codec = {
  read(text: string | null): ReadDraft[] {
    if (text === null) return [];
    const parsed: unknown = JSON.parse(text);
    const rows: unknown[] = Array.isArray(parsed) ? parsed : [];
    if (!Array.isArray(parsed) || rows.length > 5 || !rows.every(isReadDraft)) {
      throw Error('Invalid private read draft.');
    }
    return rows.map(({ id, origin, expression }) => ({ id, origin, expression }));
  },
  write: (rows: ReadDraft[]) => JSON.stringify(rows),
};

export function readDrafts(platform: string, capability: string): ReadDraft[] {
  try {
    return codec.read(fs.readFileSync(filename(platform, capability), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export interface KeptReadDraft {
  id: string;
  platform: string;
  capability: string;
  origin: string;
}

export function keepReadDraft(
  platform: string,
  capability: string,
  origin: string,
  expression: string,
): KeptReadDraft {
  if (
    !safeSource(expression) ||
    !URL.canParse(origin) ||
    new URL(origin).protocol !== 'https:' ||
    new URL(origin).origin !== origin
  )
    throw Error('Expected a public HTTPS origin and source without credentials.');
  const file = filename(platform, capability);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const id = draftId(origin, expression);
  updateJsonFile(
    file,
    codec,
    (rows) =>
      rows[0]?.id === id
        ? null
        : [{ id, origin, expression }, ...rows.filter((r) => r.id !== id)].slice(0, 5),
    { mode: 0o600, fsync: true },
  );
  return { id, platform, capability, origin };
}

export function draftCapability(session: Session): string | undefined {
  const declared = session.declaredCapabilities;
  return session.platform &&
    session.status === 'active' &&
    session.graph === 'discover' &&
    (!session.identity || session.identity === 'default') &&
    !session.originBlockedObservations?.length &&
    declared?.length === 1
    ? declared[0]?.capability
    : undefined;
}

/** Resolve references against the active public capability and the current page. */
export function readDraftForPage(session: Session, id: unknown, page: string): ReadDraft {
  const capability = draftCapability(session);
  if (!capability || !session.platform || typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))
    throw Error('Expected a retained public read draft for the active capability.');
  const origin = URL.canParse(page) ? new URL(page).origin : undefined;
  const draft = readDrafts(session.platform, capability).find(
    (row) => row.id === id && row.origin === origin,
  );
  if (!draft) throw Error('The read draft does not match this capability and page origin.');
  return draft;
}

// Remember only the source of the most recent record preview in memory. A
// subsequent note may retain it as a candidate. No page values are stored.
type Navigation = NonNullable<Session['domNavigations']>[number];
const retainedOnPage = new WeakMap<
  Session,
  {
    capability: string;
    navigation: Navigation;
    id: string;
  }
>();

export function keepSessionReadDraft(
  session: Session,
  capability: string,
  page: string,
  expression: string,
  before?: Navigation,
): KeptReadDraft {
  const platform = session.platform;
  if (!platform) throw Error('Expected a retained public read draft for the active capability.');
  const draft = keepReadDraft(platform, capability, new URL(page).origin, expression);
  if (before && before === session.domNavigations?.at(-1) && before.url === page) {
    retainedOnPage.set(session, { capability, navigation: before, id: draft.id });
  }
  return draft;
}

export function retainedReadDraftId(session: Session, capability: string): string | undefined {
  const draft = retainedOnPage.get(session);
  if (
    draft &&
    draft.capability === capability &&
    draftCapability(session) === capability &&
    draft.navigation === session.domNavigations?.at(-1)
  )
    return draft.id;
}

interface Preview {
  navigation: Navigation;
  capability: string;
  expression: string;
}
const previews = new WeakMap<Session, Preview>();

export function clearPreview(session: Session): void {
  previews.delete(session);
  retainedOnPage.delete(session);
}

export function rememberRecordPreview(
  session: Session,
  expression: string,
  result: unknown,
  before?: Navigation,
): void {
  const capability = draftCapability(session);
  if (
    !capability ||
    !/^(?:get|list|search|find|read)_/.test(capability) ||
    !before ||
    before !== session.domNavigations?.at(-1) ||
    !URL.canParse(before.url) ||
    new URL(before.url).protocol !== 'https:' ||
    !result ||
    typeof result !== 'object' ||
    ('ok' in result && result.ok === false) ||
    Object.hasOwn(result, 'error') ||
    Object.hasOwn(result, 'err') ||
    !safeSource(expression)
  )
    return;
  const collections = Array.isArray(result) ? [result] : Object.values(result);
  if (collections.some(isRecordList))
    previews.set(session, { capability, navigation: before, expression });
}

export async function draftForNote(
  session: Session,
  capability: string,
  currentUrl: () => Promise<string>,
): Promise<KeptReadDraft | undefined> {
  const preview = previews.get(session);
  if (
    !preview ||
    preview.capability !== capability ||
    draftCapability(session) !== capability ||
    (await currentUrl()) !== preview.navigation.url ||
    previews.get(session) !== preview ||
    preview.navigation !== session.domNavigations?.at(-1) ||
    draftCapability(session) !== capability ||
    !session.platform
  )
    return;
  const draft = keepReadDraft(
    session.platform,
    capability,
    new URL(preview.navigation.url).origin,
    preview.expression,
  );
  previews.delete(session);
  return draft;
}
