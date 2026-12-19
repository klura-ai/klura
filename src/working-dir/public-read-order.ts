import { listingGroups, type ListingObservation } from '../response/public-read-rows';
import type { ObservedPublicFields } from '../response/public-read-fields';
// A private recovery index links an interrupted anonymous order to the exact
// archived bytes. Only first-party document navigations enter discovery again.
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { canonicalJson, type JsonValueV1 } from '../public/contracts/json';
import { asIdentifierSlug, asPlatformSlug } from '../validators';
import { isSecretLeafKey } from '../gate/credential-secrets';
import { isAppendedQueryRedirect } from '../public/contracts/appended-query';
import type { Session } from '../drivers/types/session';
import type { InterceptedRequest } from '../drivers/types/network';
import type { SessionArchive } from './schema';
import { sessionArchivePath, logbookPath } from './layout';
import { writeJsonAtomically } from '../utils/owner-file-lock';

type Scope = { platform: string; capability: string; origin: string; key: string };
export type PublicReadOrder = Scope & {
  examples: Record<string, JsonValueV1[]>;
  startUrl: string;
  purpose: string;
  hasArchive: boolean;
  captures: () => InterceptedRequest[];
};
const context = new AsyncLocalStorage<PublicReadOrder>();
export const activePublicReadOrder = (): PublicReadOrder | undefined => context.getStore();
export function withPublicReadOrder<T>(order: PublicReadOrder, run: () => T): T {
  return context.run(order, run);
}

function digest(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}
const validId = /^sess_[a-f0-9]{12}$/;
function folder(scope: Scope): string {
  return path.join(path.dirname(logbookPath(scope.platform)), 'public-read-resume', scope.key);
}

export function createPublicReadOrder(
  platform: string,
  examples: Record<string, JsonValueV1[]>,
  startUrl: string,
  purpose: string,
): PublicReadOrder {
  asPlatformSlug(platform, 'public order platform');
  const names = Object.keys(examples);
  if (names.length !== 1 || !purpose || !purpose.trim())
    throw Error('A resumable order needs one reviewed read and its purpose.');
  const capability = asIdentifierSlug(names[0], 'public order capability');
  const start = new URL(startUrl);
  if (
    !['https:', 'http:'].includes(start.protocol) ||
    start.username ||
    start.password ||
    [...start.searchParams.keys()].some(isSecretLeafKey)
  )
    throw Error('Expected an anonymous public order URL.');
  const key = digest(canonicalJson([1, platform, capability, start.href, purpose, examples]));
  const scope = { platform, capability, key, origin: start.origin };
  const dir = folder(scope);
  let ids: string[] = [];
  try {
    ids = fs.readdirSync(dir).filter((id) => validId.test(id));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  let snapshot: InterceptedRequest[] | undefined;
  start.hash = '';
  return {
    ...scope,
    examples,
    purpose,
    startUrl: start.href,
    hasArchive: ids.length > 0,
    captures() {
      snapshot ??= loadDocuments(scope, ids);
      return snapshot;
    },
  };
}

export function indexInterruptedPublicRead(archive: SessionArchive, bytes: string): void {
  const stamp = archive.meta.public_read_order;
  if (
    !stamp ||
    !validId.test(archive.session_id) ||
    !/^[a-f0-9]{64}$/.test(stamp.key) ||
    archive.meta.outcome !== 'no_save' ||
    archive.meta.declared_capabilities?.length !== 1 ||
    archive.meta.declared_capabilities[0] !== archive.meta.capability ||
    !archive.meta.capability
  )
    return;
  const scope = {
    ...stamp,
    platform: asPlatformSlug(archive.platform, 'platform'),
    capability: archive.meta.capability,
  };
  writeJsonAtomically(
    path.join(folder(scope), archive.session_id),
    { digest: digest(bytes), at: archive.meta.ended_at },
    { mode: 0o600 },
  );
}

// The private recovery record written by indexInterruptedPublicRead.
interface RecoveryRef {
  digest: string;
  at: number;
}

/** A recorded redirect that only appended query pairs to an anonymous address on
 *  the origin, linked to the next recorded document GET at such an address: kept
 *  without a body, so that document can stand for the requested address (see
 *  followAppendedQueryRedirects). The archive keeps no Location of its own. */
function appendedQueryHop(
  row: SessionArchive['http'][number],
  later: readonly SessionArchive['http'][number][],
  origin: string,
): InterceptedRequest | undefined {
  if (
    row.method !== 'GET' ||
    !row.redirected ||
    !row.redirectAppendedQuery ||
    typeof row.status !== 'number' ||
    row.status < 300 ||
    row.status > 399 ||
    !URL.canParse(row.url)
  )
    return undefined;
  const url = new URL(row.url);
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    [...url.searchParams.keys()].some(isSecretLeafKey)
  )
    return undefined;
  const target = later.find((next) => next.method === 'GET' && next.isNavigation)?.url;
  if (
    target === undefined ||
    !isAppendedQueryRedirect(url.href, target) ||
    [...new URL(target).searchParams.keys()].some(isSecretLeafKey)
  )
    return undefined;
  return {
    method: 'GET',
    url: url.href,
    headers: {},
    postData: null,
    status: row.status,
    redirectUrl: target,
    responseBody: null,
    ...(row.isNavigation ? { isNavigation: true } : {}),
  };
}

function loadDocuments(scope: Scope, ids: string[]): InterceptedRequest[] {
  const rows = new Map<string, InterceptedRequest>();
  const refs = ids.map((id) => ({
    id,
    ref: JSON.parse(fs.readFileSync(path.join(folder(scope), id), 'utf8')) as RecoveryRef,
  }));
  refs.sort((a, b) => a.ref.at - b.ref.at || a.id.localeCompare(b.id));
  for (const { id, ref } of refs) {
    const bytes = fs.readFileSync(sessionArchivePath(scope.platform, id, 'archive'));
    if (digest(bytes) !== ref.digest)
      throw Error('Interrupted order archive changed. Inspect its local recovery record.');
    const archive = JSON.parse(bytes.toString('utf8')) as SessionArchive;
    if (
      archive.platform !== scope.platform ||
      archive.session_id !== id ||
      archive.meta.capability !== scope.capability ||
      archive.meta.public_read_order?.key !== scope.key ||
      archive.meta.public_read_order.origin !== scope.origin
    )
      throw Error('Interrupted order archive has a different scope.');
    for (const [index, row] of archive.http.entries()) {
      const hop = appendedQueryHop(row, archive.http.slice(index + 1), scope.origin);
      if (hop) {
        rows.delete(hop.url);
        rows.set(hop.url, hop);
        continue;
      }
      if (!row.isNavigation || row.method !== 'GET') continue;
      let url: URL;
      try {
        url = new URL(row.url);
      } catch {
        continue;
      }
      if (
        url.origin !== scope.origin ||
        url.username ||
        url.password ||
        [...url.searchParams.keys()].some(isSecretLeafKey)
      )
        continue;
      // A later observed failure for the same document supersedes its earlier copy.
      rows.delete(url.href);
      if (
        row.status !== 200 ||
        row.redirected ||
        (row.postData !== undefined && row.postData !== null) ||
        !row.headers ||
        Object.keys(row.headers).some(isSecretLeafKey) ||
        row.responseBody === undefined ||
        row.responseBody === null ||
        row.responseBodyFormat === 'base64' ||
        !/^(?:text\/html|application\/(?:xhtml\+xml|json))(?:\s*;|$)/i.test(
          row.responseMimeType ?? '',
        )
      )
        continue;
      const {
        observed_retained_document,
        observed_public_fields,
        observed_public_listing,
        observed_public_json_rows,
        ...document
      } = row;
      // A cookie the response set is no credential. It keeps an archived row's
      // observations out only when the browser did not confirm the request.
      const retainObservations =
        row.documentCredentialHeaders === 'absent' ||
        (!row.documentCredentialHeaders && !row.responseSetCookie);
      rows.set(url.href, {
        ...document,
        url: url.href,
        headers: row.headers,
        postData: null,
        status: 200,
        responseBody: row.responseBody,
        // A retained reader was checked against this original anonymous HTML.
        ...(observed_retained_document && row.documentCredentialHeaders === 'absent'
          ? { observed_retained_document }
          : {}),
        ...(observed_public_json_rows &&
        retainObservations &&
        row.documentCredentialHeaders === 'absent'
          ? { observed_public_json_rows }
          : {}),
        ...(observed_public_listing && retainObservations ? { observed_public_listing } : {}),
        ...(observed_public_fields?.length && retainObservations ? { observed_public_fields } : {}),
      });
    }
  }
  return [...rows.values()];
}

export function publicReadCaptures(
  session: Session,
  live: InterceptedRequest[],
  capability?: string,
): InterceptedRequest[] {
  const order = activePublicReadOrder();
  if (
    !order ||
    session.publicReadOrderKey !== order.key ||
    session.platform !== order.platform ||
    (capability !== undefined && capability !== order.capability) ||
    (session.identity && session.identity !== 'default') ||
    session.originBlockedObservations?.length
  )
    return live;
  const currentUrls = new Set(live.map((request) => request.url));
  return [...order.captures().filter((request) => !currentUrls.has(request.url)), ...live];
}

export interface SavedOrderListing {
  document_url: string;
  example_index: number;
  container: string;
  links: string;
  row_count: number;
  observed_rows?: NonNullable<ListingObservation['selection']>;
}

export function savedOrderListings(order: PublicReadOrder): SavedOrderListing[] {
  return order
    .captures()
    .flatMap((doc) => {
      const list = doc.observed_public_listing;
      if (!list) return [];
      return listingGroups(list).map((group) => ({
        document_url: doc.url,
        example_index: group.example_index,
        container: list.container,
        links: list.links,
        row_count: group.anchors.length,
        ...(list.selection ? { observed_rows: list.selection } : {}),
      }));
    })
    .slice(-5);
}

/** Bounded discovery handoff. Each value keeps its actual document address. */
export type SavedOrderField = Omit<ObservedPublicFields, 'values'> & {
  url: string;
  values?: ObservedPublicFields['values'];
};

export function savedOrderFields(order: PublicReadOrder): SavedOrderField[] {
  const rows = order
    .captures()
    .flatMap((doc) =>
      (doc.observed_public_fields ?? []).map((sample) => ({ url: doc.url, ...sample })),
    );
  return rows
    .map((row, index): SavedOrderField => {
      if (index >= rows.length - 5) return row;
      const locator: SavedOrderField = { ...row };
      delete locator.values;
      return locator;
    })
    .slice(-30);
}
