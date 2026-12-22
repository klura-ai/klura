import {
  directoryExpression,
  directoryInput,
  selectedDirectoryAnchors,
  type DirectorySelection,
} from './public-directory';
// Reconstruct a list independently of the strategy that will be installed.
// Every selected row keeps its own document address and its position.
import { isDeepStrictEqual } from 'node:util';
import { load } from '../html/document-query';
import {
  containsCredential,
  isSecretLeafKey,
  REDACTED_CREDENTIAL_VALUE,
} from '../gate/credential-secrets';
import type { InterceptedRequest } from '../drivers/types/network';
import {
  parseExactRecord,
  parseBoundedRecord,
  parseJsonPointer,
  type JsonPointerV1,
} from '../public/contracts/common';
import { parseStrictJson, type JsonValueV1 } from '../public/contracts/json';
import { resolveJsonPointer } from '../public/contracts/value-expression';
import { captureBodyWasClipped, responseSetCookie } from './captured-body';

function invalid(message: string): never {
  throw Error('invalid_strategy: observed_rows ' + message);
}
function fieldName(value: unknown, where?: string): string {
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z]\w{0,63}$/.test(value) ||
    ['constructor', 'prototype'].includes(value) ||
    isSecretLeafKey(value)
  )
    return invalid(
      'needs public result field names' +
        (where ? ` (${where} received ${shown(value)})` : '') +
        ': a name such as "title" or "url" — a letter, then letters, digits or _.',
    );
  return value;
}

type CardSelection = {
  row: string;
  label_selector?: string;
  fields: Record<string, { selector: string; multiple?: boolean; optional?: boolean }>;
};
type CardFields = Record<string, string | string[]>;

/** Cheerio node types are string enum members; compare their text value. */
const isElementNode = (node: import('domhandler').AnyNode): node is import('domhandler').Element =>
  (node.type as string) === 'tag';

export interface ObservedRowsSelection {
  collection: string;
  container: string;
  links: string;
  returnExternalLinks: boolean;
  urlField: string;
  labelField: string;
  detail: Record<string, JsonPointerV1>;
  scriptIndex: number | undefined;
  directory: DirectorySelection | undefined;
  cards: CardSelection | undefined;
}

// A tag, optionally followed by one id, class, attribute-presence or bounded
// data attribute qualifier. Qualifiers never start with a tag character.
const SELECTOR_TAG = /^[A-Za-z][\w-]*/;
const SELECTOR_QUALIFIERS = [
  /^[#.][A-Za-z_][\w-]*$/,
  /^\[[A-Za-z_][\w-]*\]$/,
  /^\[data-[a-zA-Z][\w-]*="\w[\w-]{0,63}"\]$/,
];
function simpleSelector(input: string): boolean {
  const qualifier = input.slice(SELECTOR_TAG.exec(input)?.[0].length ?? 0);
  return !qualifier || SELECTOR_QUALIFIERS.some((pattern) => pattern.test(qualifier));
}

export function parseObservedRows(value: unknown): ObservedRowsSelection {
  const spec = parseExactRecord(value, 'observed_rows', [
    'collection',
    'container',
    'links',
    'url_field',
    'label_field',
    'detail_fields',
    ...(value && typeof value === 'object' && Object.hasOwn(value, 'return_external_links')
      ? ['return_external_links']
      : []),
    ...(value && typeof value === 'object' && Object.hasOwn(value, 'cards') ? ['cards'] : []),
    ...(value && typeof value === 'object' && Object.hasOwn(value, 'directory')
      ? ['directory']
      : []),
    ...(value && typeof value === 'object' && Object.hasOwn(value, 'detail_script_index')
      ? ['detail_script_index']
      : []),
  ]);
  const index = spec.detail_script_index;
  if (
    index !== undefined &&
    (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > 31)
  )
    return invalid('needs a zero-based detail script index from 0 to 31.');
  // Accept one tag with a single bounded qualifier. Stable data attributes
  // can identify rows even when several unrelated elements use the same key.
  const selector = (input: unknown): string => {
    if (typeof input !== 'string' || input.length > 160 || !simpleSelector(input) || !input)
      return invalid(
        `needs a tag, id, class or attribute-presence selector; received ${shown(input)}. ` +
          'Use a tag with at most one qualifier: main, div.card, a#id, a[data-id] or a[data-kind="value"]. ' +
          'Substring matches such as a[href*="/x/"] and descendant chains are not accepted here.',
      );
    return input;
  };
  const detail = Object.fromEntries(
    Object.entries(parseBoundedRecord(spec.detail_fields, 'observed_rows.detail_fields', 12)).map(
      ([name, value]) => {
        const pointer = parseJsonPointer(value, 'observed_rows.detail_fields');
        if (!pointer.startsWith('/') || pointer.split('/').some(isSecretLeafKey))
          return invalid(
            `needs public detail field pointers: detail_fields.${name} is ${JSON.stringify(value)}. ` +
              'detail_fields reads published JSON-LD on each linked detail page, e.g. {"price":"/offers/price"}. ' +
              'For text on the listing card itself use cards.fields with a selector, and leave detail_fields {}.',
          );
        return [fieldName(name, 'detail_fields key'), pointer] as const;
      },
    ),
  );
  const external = spec.return_external_links;
  if (external !== undefined && typeof external !== 'boolean')
    return invalid('return_external_links must be a boolean.');
  if (
    external &&
    (Object.keys(detail).length || index !== undefined || spec.directory !== undefined)
  )
    return invalid(
      'external links can only be returned as data from the selected rows, without linked detail reads or a directory.',
    );
  const urlField = fieldName(spec.url_field, 'url_field'),
    labelField = fieldName(spec.label_field, 'label_field');
  if (
    urlField === labelField ||
    Object.hasOwn(detail, urlField) ||
    Object.hasOwn(detail, labelField)
  )
    return invalid('needs distinct row field names.');
  let directory: DirectorySelection | undefined;
  if (spec.directory !== undefined) {
    const config = parseExactRecord(spec.directory, 'observed_rows.directory', [
      'row',
      'fields',
      'input',
      'match_field',
      'match',
    ]);
    const fields = Object.fromEntries(
      Object.entries(parseBoundedRecord(config.fields, 'observed_rows.directory.fields', 12)).map(
        ([name, css]) => [fieldName(name), selector(css)],
      ),
    );
    const matchField = fieldName(config.match_field);
    if (
      !Object.hasOwn(fields, matchField) ||
      !['equals', 'ends_with_words'].includes(String(config.match)) ||
      Object.keys(fields).some(
        (k) => k === labelField || k === urlField || Object.hasOwn(detail, k),
      )
    )
      return invalid(
        'needs distinct directory fields, one selected filter field and a supported comparison.',
      );
    directory = {
      row: selector(config.row),
      fields,
      input: fieldName(config.input),
      match_field: matchField,
      match: config.match as DirectorySelection['match'],
    };
  }
  let cards: CardSelection | undefined;
  const descendant = (css: unknown): string => {
    if (typeof css !== 'string' || css.length > 160 || css.split(' ').length > 3)
      return invalid('needs a short descendant selector inside each card.');
    return css.split(' ').map(selector).join(' ');
  };
  const cardRow = (css: unknown): string => {
    // A repeated link card can include promotional rows with a marked class.
    const except =
      typeof css === 'string' &&
      css.length <= 160 &&
      /^(.+):not\(\[class\*="([A-Za-z_][\w-]{0,47})"\]\)$/.exec(css);
    return except ? `${selector(except[1])}:not([class*="${except[2] ?? ''}"])` : selector(css);
  };
  const cardField = (css: unknown): string => {
    if (typeof css === 'string' && css.length <= 160 && css.includes(' + ')) {
      const adjacent = css.split(' + ');
      if (adjacent.length === 2) return adjacent.map(selector).join(' + ');
    }
    return descendant(css);
  };
  if (spec.cards !== undefined) {
    if (directory) return invalid('select either result cards or a filtered directory.');
    const config = parseBoundedRecord(spec.cards, 'observed_rows.cards', 3);
    const keys = [
      'row',
      'fields',
      ...(Object.hasOwn(config, 'label_selector') ? ['label_selector'] : []),
    ];
    parseExactRecord(config, 'observed_rows.cards', keys);
    const fields = Object.fromEntries(
      Object.entries(parseBoundedRecord(config.fields, 'cards.fields', 12)).map(([name, v]) => {
        const field = fieldName(name);
        if (field === urlField || field === labelField || Object.hasOwn(detail, field))
          return invalid('needs distinct card fields.');
        const value = parseBoundedRecord(v, 'cards.fields.' + field, 3);
        if (
          Object.keys(value).some((k) => !['selector', 'multiple', 'optional'].includes(k)) ||
          [value.multiple, value.optional].some(
            (flag) => flag !== undefined && typeof flag !== 'boolean',
          )
        )
          return invalid('invalid card field options.');
        return [
          field,
          {
            selector: cardField(value.selector),
            ...(value.multiple === true ? { multiple: true } : {}),
            ...(value.optional === true ? { optional: true } : {}),
          },
        ];
      }),
    );
    cards = {
      row: cardRow(config.row),
      fields,
      ...(Object.hasOwn(config, 'label_selector')
        ? { label_selector: descendant(config.label_selector) }
        : {}),
    };
  }
  return {
    collection: fieldName(spec.collection),
    container: selector(spec.container),
    links: cards ? descendant(spec.links) : selector(spec.links),
    returnExternalLinks: external === true,
    urlField,
    labelField,
    detail,
    scriptIndex: index,
    directory,
    cards,
  };
}

// A cookie the response sets does not personalise it: ordered navigations
// start with the site's cookies cleared, so only the request decides whether
// the document is anonymous. An older capture without the browser's
// confirmation of its request headers cannot show the request carried none.
const cookieListingProblem =
  'the response set a cookie and the browser did not confirm that the request carried none';

export function publicDocumentProblem(doc: InterceptedRequest | undefined): string | undefined {
  if (
    !doc?.isNavigation ||
    doc.method !== 'GET' ||
    (doc.postData !== null && doc.postData !== undefined)
  )
    return 'the capture is not a document GET';
  if (doc.redirectUrl || ('redirected' in doc && doc.redirected))
    return 'the navigation was redirected';
  if (doc.status !== 200) return 'the document did not return HTTP 200';
  // Archived captures are parsed from disk, so the header record may be absent.
  const headers = doc.headers as Partial<InterceptedRequest>['headers'];
  if (!headers || Object.keys(headers).some(isSecretLeafKey))
    return 'anonymous request headers could not be established';
  if (doc.documentCredentialHeaders === 'present') return 'the browser sent credential headers';
  if (doc.documentCredentialHeaders === 'unconfirmed')
    return 'the browser could not confirm the document request headers';
  if (!/^text\/html(?:\s*;|$)/i.test(doc.responseMimeType ?? ''))
    return 'the response was not HTML';
  if (responseSetCookie(doc) && doc.documentCredentialHeaders !== 'absent')
    return cookieListingProblem;
}

export function publicDocument(doc: InterceptedRequest | undefined): boolean {
  return publicDocumentProblem(doc) === undefined;
}

/** The original public title helps the author identify a record even when the
 * remainder of the captured response was clipped. */
export function capturedPublicDocumentTitle(
  doc: InterceptedRequest,
  origin: string,
): string | undefined {
  if (
    !publicDocument(doc) ||
    doc.responseBodyFormat !== 'text' ||
    typeof doc.responseBody !== 'string' ||
    publicUrl(doc.url, origin, origin) !== doc.url
  )
    return;
  const head = doc.responseBody.slice(0, 65536);
  if (!/<\/title\s*>/i.test(head)) return;
  const titles = load(head, { sourceCodeLocationInfo: true })('head > title');
  if (titles.length !== 1 || !titles[0]?.sourceCodeLocation?.endTag) return;
  const title = titles.text().replace(/\s+/g, ' ').trim();
  if (
    title &&
    title.length <= 256 &&
    !containsCredential(title) &&
    !title.includes(REDACTED_CREDENTIAL_VALUE)
  )
    return title;
}

function publicUrl(raw: string, base: string, origin: string): string | undefined {
  if (!raw.trim() || !URL.canParse(raw, base)) return undefined;
  const url = new URL(raw, base);
  return url.origin === origin &&
    !url.username &&
    !url.password &&
    !url.hash &&
    url.href.length <= 2048 &&
    ![...url.searchParams.keys()].some(isSecretLeafKey) &&
    !containsCredential(url.href)
    ? url.href
    : undefined;
}

// Serialized into generated one-document readers. Never used to authorize
// navigation. Only plain public HTTPS destinations can be returned this way.
export function returnedExternalLink(url: URL): boolean {
  // Some public live articles select a published entry by its post UUID.
  // Match the whole query so that additional or encoded fields cannot travel
  // alongside that identifier. This helper also runs in the installed reader.
  const plain = !url.href.includes('?');
  const publishedPost =
    /^\?post=[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      url.search,
    );
  return (
    url.protocol === 'https:' &&
    !url.port &&
    !url.username &&
    !url.password &&
    url.href.length <= 2048 &&
    !url.href.includes('#') &&
    (plain || publishedPost) &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(url.hostname) &&
    !/\.(?:localhost|local|localdomain|internal|lan|home|onion|arpa)$/.test(url.hostname)
  );
}

function rowLink(
  raw: string,
  base: string,
  origin: string,
  returnExternalLinks: boolean,
): string | undefined {
  const local = publicUrl(raw, base, origin);
  if (local || !returnExternalLinks || !URL.canParse(raw, base)) return local;
  const url = new URL(raw, base);
  if (url.origin !== origin && returnedExternalLink(url) && !containsCredential(url.href))
    return url.href;
}

// Two citations can point at different passages of the same publisher URL.
function citedLinkKey(url: string, label: string): string {
  return JSON.stringify([url, label]);
}

/** Discovery feedback for a caller-supplied URL. A redirect is reported only
 * when the captured HTTP response points directly to the open document. */
export function publicDetailCapture(
  requests: readonly InterceptedRequest[],
  origin: string,
  requested: string,
  opened: string,
): { opened: string; redirected: boolean; problem: string | undefined } | undefined {
  if (
    publicUrl(requested, origin, origin) !== requested ||
    publicUrl(opened, origin, origin) !== opened
  )
    return;
  const lastDocument = (url: string): InterceptedRequest | undefined =>
    requests.filter((row) => row.isNavigation && row.url === url).at(-1);
  const original = lastDocument(requested);
  if (
    requested !== opened &&
    (original?.method !== 'GET' ||
      ![301, 302, 303, 307, 308].includes(original.status ?? 0) ||
      !original.redirectUrl ||
      publicUrl(original.redirectUrl, requested, origin) !== opened)
  )
    return;
  const doc = lastDocument(opened);
  if (!doc) return;
  return { opened, redirected: requested !== opened, problem: publicDocumentProblem(doc) };
}

type Selection = ObservedRowsSelection;
export type ListingObservation = {
  example_index: number;
  selection?: {
    collection: string;
    container: string;
    links: string;
    url_field: string;
    label_field: string;
    detail_fields: Record<string, string>;
    detail_script_index?: number;
    return_external_links?: true;
    directory?: DirectorySelection;
    cards?: CardSelection;
  };
  container: string;
  links: string;
  anchors: Array<{
    label: string;
    url: string;
    fields?: Record<string, string>;
    card_fields?: CardFields;
  }>;
  directory_inputs?: string[];
};
export type TimedListingObservation = ListingObservation & { url: string; timestamp: number };

/** Fixed DOM reader shared by observation and the generated consumer script. */
export function listingExpression(spec: Selection): string {
  if (spec.cards) return cardListingExpression(spec.container, spec.links, spec.cards);
  return `(() => {
    const region=document.querySelectorAll(${JSON.stringify(spec.container)});
    if(region.length!==1) return null;
    const links=region[0].querySelectorAll(${JSON.stringify(spec.links)});
    if(links.length>256) return null;
    const anchors=[];
    for(const a of links){
      if(a.tagName!=='A'||!a.getAttribute('href')||a.closest('form,template,noscript,[inert],[hidden],[aria-hidden="true"]')) return null;
      const label=(a.getAttribute('aria-label') || a.textContent || '').replace(/\\s+/g,' ').trim();
      if(label.length>512 || a.href.length>2048) return null;
      anchors.push({label,url:a.href});
    }
    return {url:location.href,anchors};
  })()`;
}

export function listingForCapture(
  session: import('../drivers/types/session').Session,
  doc: InterceptedRequest,
): ListingObservation | undefined {
  if (
    !session.publicReadOrderKey ||
    !publicDocument(doc) ||
    session.originBlockedObservations?.length ||
    (session.identity && session.identity !== 'default')
  )
    return undefined;
  const found = session.publicListingObservations?.find(
    (s) => s.url === doc.url && s.timestamp === doc.timestamp,
  );
  if (!found) return undefined;
  return withoutTiming(found);
}

const withoutTiming = ({
  url: _url,
  timestamp: _time,
  ...observation
}: TimedListingObservation): ListingObservation => observation;

export function rowSelectionFields(spec: Selection): NonNullable<ListingObservation['selection']> {
  return {
    collection: spec.collection,
    container: spec.container,
    links: spec.links,
    url_field: spec.urlField,
    label_field: spec.labelField,
    detail_fields: spec.detail,
    ...(spec.returnExternalLinks ? { return_external_links: true as const } : {}),
    ...(spec.directory ? { directory: spec.directory } : {}),
    ...(spec.cards ? { cards: spec.cards } : {}),
    ...(spec.scriptIndex === undefined ? {} : { detail_script_index: spec.scriptIndex }),
  };
}

export function listingGroups(
  list: ListingObservation,
): Array<{ example_index: number; anchors: ListingObservation['anchors'] }> {
  const directory = list.selection?.directory;
  if (!directory) return [{ example_index: list.example_index, anchors: list.anchors }];
  return (list.directory_inputs ?? []).map((text, example_index) => ({
    example_index,
    anchors: selectedDirectoryAnchors(list.anchors, directory, text),
  }));
}

// Only the matching, already open ordered page is inspected. The bounded
// projection survives a clipped HTML journal without retaining the full page.
export async function retainClippedListing(
  session: import('../drivers/types/session').Session,
  driver: import('../drivers/interface').BrowserDriver,
  order: import('../working-dir/public-read-order').PublicReadOrder,
  spec: Selection,
  urls: string[],
  requests: InterceptedRequest[],
): Promise<ListingObservation | undefined> {
  if (
    session.graph !== 'discover' ||
    session.publicReadOrderKey !== order.key ||
    session.platform !== order.platform ||
    session.publicReadOrderOrigin !== order.origin ||
    session.originBlockedObservations?.length ||
    (session.identity && session.identity !== 'default')
  )
    throw Error('Retaining links requires the matching anonymous discovery order.');
  const selection = rowSelectionFields(spec);
  const url = await driver.getUrl(session);
  const doc = requests.filter((r) => r.isNavigation && r.url === url).at(-1);
  if (
    !doc ||
    !urls.includes(url) ||
    !publicDocument(doc) ||
    (!spec.directory && !captureBodyWasClipped(doc))
  )
    return;
  if (
    session.publicReadOrderOrigin !== order.origin ||
    typeof doc.timestamp !== 'number' ||
    !Number.isFinite(doc.timestamp) ||
    publicUrl(url, order.origin, order.origin) !== url ||
    session.domNavigations?.at(-1)?.url !== url
  )
    return invalid('cannot bind the open listing to its recorded navigation.');
  const timestamp = doc.timestamp;
  const prior = listingForCapture(session, doc);
  if (
    prior?.container === spec.container &&
    prior.links === spec.links &&
    isDeepStrictEqual(prior.selection, selection) &&
    prior.example_index === urls.indexOf(url)
  )
    return prior;
  const directory = spec.directory;
  const inputs = directory
    ? (order.examples[order.capability] ?? []).map((input) =>
        directoryInput(input, directory.input),
      )
    : undefined;
  const expression = spec.directory
    ? directoryExpression(spec.container, spec.links, spec.directory, JSON.stringify(inputs))
    : listingExpression(spec);
  const raw = (await driver.evaluateExpression(session, expression, { timeoutMs: 5000 })) as {
    url: string;
    anchors: Array<ListingObservation['anchors'][number] | null | undefined>;
  } | null;
  if (
    !raw ||
    raw.url !== url ||
    !Array.isArray(raw.anchors) ||
    raw.anchors.length > 256 ||
    Buffer.byteLength(JSON.stringify(raw.anchors)) > 16384
  )
    return invalid('needs one bounded result container on the current page.');
  const anchors = raw.anchors.map((a) => {
    if (
      !a ||
      typeof a.label !== 'string' ||
      typeof a.url !== 'string' ||
      !a.label.trim() ||
      a.label.length > 512 ||
      a.label.includes(REDACTED_CREDENTIAL_VALUE) ||
      containsCredential(a.label) ||
      a.url === url ||
      rowLink(a.url, url, order.origin, spec.returnExternalLinks) !== a.url
    )
      return invalid('found a nonpublic or invalid listing entry.');
    if (spec.cards)
      return {
        url: a.url,
        label: a.label,
        card_fields: checkedCardFields(a.card_fields, spec.cards),
      };
    if (spec.directory)
      return {
        url: a.url,
        label: a.label,
        fields: publicDirectoryFields(a.fields, spec.directory),
      };
    return { url: a.url, label: a.label };
  });
  const anchorKey = (a: { url: string; label: string }): string =>
    spec.returnExternalLinks ? citedLinkKey(a.url, a.label) : a.url;
  if (new Set(anchors.map(anchorKey)).size !== anchors.length)
    return invalid('found duplicate listing links.');
  const latest = (await driver.getInterceptedRequests(session))
    .filter((r) => r.isNavigation && r.url === url)
    .at(-1);
  if (
    !latest ||
    !publicDocument(latest) ||
    latest.timestamp !== timestamp ||
    session.originBlockedObservations?.length ||
    (await driver.getUrl(session)) !== url
  )
    return invalid('the listing changed while reading its links.');
  const sample = {
    selection,
    example_index: urls.indexOf(url),
    ...(inputs ? { directory_inputs: inputs } : {}),
    container: spec.container,
    links: spec.links,
    anchors,
  };
  const other = (session.publicListingObservations ?? []).filter((row) => row.url !== url);
  if (other.length >= 5) return invalid('the session already holds five listing documents.');
  session.publicListingObservations = [...other, { url, timestamp, ...sample }];
  return sample;
}

/** Self-contained so the generated browser reader can enforce the same identity. */
export function recordDescribesPage(obj: JsonValueV1, url: string): boolean {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || !obj['@type']) return false;
  const main = obj.mainEntityOfPage;
  const id =
    obj.url ??
    (main && typeof main === 'object' && !Array.isArray(main) ? (main['@id'] ?? main.url) : main) ??
    obj['@id'];
  if (typeof id !== 'string' || !URL.canParse(id)) return false;
  const canonical = new URL(id);
  canonical.hash = '';
  return canonical.href === url;
}

// A previously visited detail may have complete structured data even when
// no separate field-observation tool was called. An explicit index selects
// a script. Automatic selection additionally needs an unambiguous self URL.
type DetailSample = {
  script_index: number;
  values: Record<string, JsonValueV1>;
  requireSelf: boolean;
};
type RowAnchor = {
  url: string;
  label: string;
  base: string;
  fields?: Record<string, string>;
  card_fields?: CardFields;
};

function capturedDetailSamples(
  doc: InterceptedRequest | undefined,
  spec: Selection,
): DetailSample[] {
  if (!doc || !publicDocument(doc)) return [];
  const fields = Object.entries(spec.detail);
  const retained =
    doc.observed_public_fields?.filter(
      (sample) =>
        (spec.scriptIndex === undefined || spec.scriptIndex === sample.script_index) &&
        fields.every(
          ([key, pointer]) => sample.fields[key] === pointer && Object.hasOwn(sample.values, key),
        ),
    ) ?? [];
  if (retained.length) return retained.map((s) => ({ ...s, requireSelf: false }));
  if (doc.responseBodyFormat !== 'text' || typeof doc.responseBody !== 'string') return [];
  const clipped = captureBodyWasClipped(doc);
  if (clipped && spec.scriptIndex === undefined) return [];
  const $ = load(doc.responseBody, { sourceCodeLocationInfo: true });
  $('template,noscript').remove();
  const scripts = $('script[type="application/ld+json"]').toArray();
  if (spec.scriptIndex === undefined && scripts.length > 32) return [];
  const matches = scripts.slice(0, 32).flatMap((script, index) => {
    if (
      (spec.scriptIndex !== undefined && index !== spec.scriptIndex) ||
      !script.sourceCodeLocation?.endTag
    )
      return [];
    const text = $(script).text();
    if (!text || Buffer.byteLength(text) > 65536 || text.includes(REDACTED_CREDENTIAL_VALUE))
      return [];
    try {
      const obj = parseStrictJson(text, 'archived public JSON-LD', 65536, 20);
      if (containsCredential(obj)) return [];
      if (spec.scriptIndex === undefined && !recordDescribesPage(obj, doc.url)) return [];
      const values = Object.fromEntries(
        fields.map(([key, pointer]) => [
          key,
          resolveJsonPointer(obj, pointer, 'observed_rows.detail_fields'),
        ]),
      );
      if (Buffer.byteLength(JSON.stringify(values)) > 4096) return [];
      return [{ script_index: index, values, requireSelf: spec.scriptIndex === undefined }];
    } catch {
      return [];
    }
  });
  return matches.length === 1 ? matches : [];
}

function publicDirectoryFields(
  value: unknown,
  directory: DirectorySelection,
): Record<string, string> {
  const keys = Object.keys(directory.fields);
  const fail = (): never =>
    invalid('needs bounded public text fields on every matching directory row.');
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length
  )
    return fail();
  const fields = value as Record<string, unknown>;
  const result: Record<string, string> = {};
  for (const key of keys) {
    const text = fields[key];
    if (
      !Object.hasOwn(fields, key) ||
      typeof text !== 'string' ||
      !text.trim() ||
      text.length > 512 ||
      text.includes(REDACTED_CREDENTIAL_VALUE) ||
      containsCredential(text)
    )
      return fail();
    result[key] = text;
  }
  return result;
}

export function observedListingRows(
  spec: ReturnType<typeof parseObservedRows>,
  origin: string,
  documents: readonly InterceptedRequest[],
  listing: string,
  onDetailScript?: (index: number, requireSelf: boolean) => void,
  input?: unknown,
): Record<string, Record<string, JsonValueV1>[]> {
  const byUrl = new Map(documents.filter((doc) => doc.isNavigation).map((doc) => [doc.url, doc]));
  const doc = byUrl.get(listing);
  if (publicUrl(listing, origin, origin) !== listing)
    return invalid('requires an exact public listing URL on the ordered origin.');
  if (!doc) return invalid('is missing the listing document.');
  const problem = publicDocumentProblem(doc);
  if (problem)
    return invalid(
      'needs a successful anonymous HTML listing: ' +
        problem +
        '. Reading the same capture again cannot supply row evidence.',
    );
  if (doc.responseBodyFormat !== 'text' || typeof doc.responseBody !== 'string')
    return invalid('needs a captured HTML text body for the listing.');
  const sample = publicDocument(doc) ? doc.observed_public_listing : undefined;
  const captured =
    sample?.container === spec.container &&
    sample.links === spec.links &&
    (sample.selection?.return_external_links === true) === spec.returnExternalLinks &&
    isDeepStrictEqual(sample.selection?.directory, spec.directory) &&
    isDeepStrictEqual(sample.selection?.cards, spec.cards)
      ? sample
      : undefined;
  if (captureBodyWasClipped(doc) && !captured)
    return invalid(
      'cannot establish the full row list from a clipped listing. Check public_read_rows while that listing is open.',
    );
  if (
    spec.directory &&
    (!captured ||
      !isDeepStrictEqual(captured.selection?.directory, spec.directory) ||
      !captured.directory_inputs?.includes(directoryInput(input, spec.directory.input)))
  )
    return invalid(
      'needs the selected shared directory recorded for this input. Check public_read_rows while the directory is open.',
    );
  let anchors: RowAnchor[];
  if (spec.directory && captured) {
    anchors = selectedDirectoryAnchors(
      captured.anchors,
      spec.directory,
      directoryInput(input, spec.directory.input),
    ).map((a) => ({ ...a, base: listing }));
  } else if (captureBodyWasClipped(doc) && captured) {
    anchors = captured.anchors.map((a) => ({ ...a, base: listing }));
  } else {
    anchors = staticAnchors(doc.responseBody, listing, origin, spec);
  }
  const rows: Record<string, JsonValueV1>[] = [];
  const seen = new Set<string>(),
    missing: string[] = [];
  const required = Object.entries(spec.detail);
  for (const anchor of anchors) {
    const url = rowLink(anchor.url, anchor.base, origin, spec.returnExternalLinks);
    const key = url && (spec.returnExternalLinks ? citedLinkKey(url, anchor.label) : url);
    if (!url || !key) {
      const issue = `contains a nonpublic or unsupported detail link at row ${rows.length + 1}.`;
      if (spec.returnExternalLinks && URL.canParse(anchor.url, anchor.base)) {
        const source = new URL(anchor.url, anchor.base);
        if (
          source.origin !== origin &&
          source.href.includes('?') &&
          !source.href.includes('#') &&
          !returnedExternalLink(source)
        ) {
          source.search = '';
          if (returnedExternalLink(source) && !containsCredential(source.href)) {
            return invalid(
              issue +
                ' The external source has an unsupported query. Preserve the original destination and report this limitation if the row is required.',
            );
          }
        }
      }
      return invalid(issue);
    }
    if (url === listing)
      return invalid(`contains a self-referencing detail link at row ${rows.length + 1}.`);
    if (seen.has(key)) return invalid(`contains a repeated detail link at row ${rows.length + 1}.`);
    seen.add(key);
    const label = anchor.label;
    if (
      !label ||
      label.length > 512 ||
      label.includes(REDACTED_CREDENTIAL_VALUE) ||
      containsCredential(label)
    )
      return invalid('needs bounded public link labels.');
    const row: Record<string, JsonValueV1> = { [spec.urlField]: url, [spec.labelField]: label };
    if (spec.cards)
      Object.assign(
        row,
        checkedCardFields('card_fields' in anchor ? anchor.card_fields : undefined, spec.cards),
      );
    if (spec.directory)
      Object.assign(
        row,
        publicDirectoryFields('fields' in anchor ? anchor.fields : undefined, spec.directory),
      );
    if (required.length) {
      const matches = capturedDetailSamples(byUrl.get(url), spec);
      const first = matches[0];
      if (!first) {
        missing.push(url);
        continue;
      }
      for (const match of matches) onDetailScript?.(match.script_index, match.requireSelf);
      for (const [key] of required) {
        const value = first.values[key];
        if (
          value === undefined ||
          value === null ||
          value === '' ||
          containsCredential(value) ||
          matches.some((s) => !isDeepStrictEqual(s.values[key], value))
        )
          return invalid('has conflicting or empty detail observations for a selected field.');
        row[key] = value;
      }
    }
    rows.push(row);
  }
  if (missing.length)
    return invalid(
      `is missing matching public detail fields on ${missing.length} of ${anchors.length}` +
        ' rows. First missing links: ' +
        JSON.stringify(missing.slice(0, 5)) +
        '. If you already inspected a JSON-LD script on these pages, set detail_script_index to its observed index to read the captured script offline. Otherwise use public_read_fields on missing details.',
    );
  const data = { [spec.collection]: rows };
  if (Buffer.byteLength(JSON.stringify(data)) > 16384)
    return invalid('exceeds the public result size limit.');
  return data;
}

export const observedRowsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    collection: { type: 'string' },
    container: { type: 'string' },
    links: { type: 'string' },
    url_field: { type: 'string' },
    return_external_links: {
      type: 'boolean',
      description:
        'Return public HTTPS destinations as row values. A single post=<UUID> query may identify a published entry. Other queries, fragments and credentials are rejected. Never opens these links. Use empty detail_fields.',
    },
    label_field: { type: 'string' },
    detail_fields: { type: 'object', additionalProperties: { type: 'string' } },
    cards: {
      type: 'object',
      additionalProperties: false,
      required: ['row', 'fields'],
      description:
        'Repeated records within the container. links selects the title link inside each record. Each field selects visible text inside that record. multiple returns a list of strings. optional permits missing text.',
      properties: {
        row: { type: 'string' },
        label_selector: {
          type: 'string',
          description:
            'Inside each selected link, select its one visible heading when the link also wraps descriptions or badges.',
        },
        fields: {
          type: 'object',
          additionalProperties: {
            type: 'object',
            additionalProperties: false,
            required: ['selector'],
            properties: {
              selector: { type: 'string' },
              multiple: { type: 'boolean' },
              optional: { type: 'boolean' },
            },
          },
        },
      },
    },
    directory: {
      type: 'object',
      additionalProperties: false,
      required: ['row', 'fields', 'input', 'match_field', 'match'],
      properties: {
        row: { type: 'string' },
        fields: { type: 'object', additionalProperties: { type: 'string' } },
        input: { type: 'string' },
        match_field: { type: 'string' },
        match: { enum: ['equals', 'ends_with_words'] },
      },
      description:
        'One shared directory for all inputs. Each row has one selected link and named text fields. Match the caller text on one field.',
    },
    detail_script_index: {
      type: 'integer',
      minimum: 0,
      maximum: 31,
      description:
        'Optional observed JSON-LD script index on the detail pages. Reads the captured values without another page visit.',
    },
  },
  required: ['collection', 'container', 'links', 'url_field', 'label_field', 'detail_fields'],
};

// Shared cardinality and row identity rules. The archive and browser supply
// their own DOM adapters, so the installed check reads the page independently.
function projectCards<N>(
  rows: N[],
  config: CardSelection,
  linkSelector: string,
  dom: {
    find: (root: N, selector: string) => N[];
    text: (el: N) => string;
    link: (el: N) => { url: string; label: string } | null;
  },
): Array<{ url: string; label: string; card_fields: CardFields }> {
  if (rows.length > 256) throw Error('Too many result cards.');
  return rows.map((row) => {
    if (dom.find(row, config.row).length) throw Error('Nested result cards overlap.');
    const links = dom.find(row, linkSelector).map(dom.link);
    const first = links[0];
    if (
      !first ||
      links.some((link) => link?.label !== first.label || link.url !== first.url) ||
      !first.label ||
      first.label.length > 512 ||
      first.url.length > 2048
    )
      throw Error('Each result card needs one unambiguous title and detail link.');
    const fields: CardFields = {};
    for (const [name, field] of Object.entries(config.fields)) {
      const texts = dom.find(row, field.selector).map(dom.text).filter(Boolean);
      if (
        texts.length > 32 ||
        texts.some((text) => text.length > 512) ||
        (!field.optional && !texts.length) ||
        (!field.multiple && texts.some((text) => text !== texts[0]))
      )
        throw Error('Missing, ambiguous or oversized card field: ' + name);
      fields[name] = field.multiple ? texts : (texts[0] ?? '');
    }
    return { ...first, card_fields: fields };
  });
}

const inactiveCardContent =
  'script,style,template,noscript,form,input,textarea,select,button,[contenteditable],[hidden],[inert],[aria-hidden="true"]';

function selectedLinkLabel<N>(
  link: N,
  selector: string,
  find: (root: N, css: string) => N[],
  text: (node: N) => string,
): string {
  // Serialized into the browser reader: keep this body self-contained.
  const matches = find(link, selector);
  const [match] = matches;
  if (matches.length !== 1 || match === undefined)
    throw Error('Each selected link needs one visible label matching ' + selector);
  return text(match);
}

function cardListingExpression(container: string, links: string, config: CardSelection): string {
  const label = config.label_selector
    ? `(${selectedLinkLabel.toString()})(el,${JSON.stringify(config.label_selector)},find,text)`
    : "(el.getAttribute('aria-label')||text(el))";
  return `(() => {
    const regions=document.querySelectorAll(${JSON.stringify(container)});
    if(regions.length!==1) throw Error('Expected one results container');
    const skip=${JSON.stringify(inactiveCardContent)};
    if(regions[0].closest(skip)) throw Error('Expected a visible results container');
    const find=(root,sel)=>Array.from(root.querySelectorAll(sel)).filter(el=>!el.closest(skip));
    const visibleText=node=>node.nodeType===3 ? node.textContent : node.nodeType===1 && !node.matches(skip)
      ? Array.from(node.childNodes,visibleText).join('') : '';
    const text=el=>visibleText(el).replace(/\\s+/g,' ').trim();
    const link=el=>el.tagName==='A' && el.getAttribute('href')?.trim()
      ? {url:el.href,label:${label}.replace(/\\s+/g,' ').trim()} : null;
    const cards=${JSON.stringify(config)};
    const anchors=(${projectCards.toString()})(find(regions[0],cards.row), cards,${JSON.stringify(links)},{find,text,link});
    return {url:location.href,anchors};
  })()`;
}

function checkedCardFields(raw: unknown, config: CardSelection): CardFields {
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    Object.keys(raw).length !== Object.keys(config.fields).length
  )
    return invalid('needs the selected fields for this result card.');
  const checked: CardFields = {};
  for (const [name, field] of Object.entries(config.fields)) {
    const value = (raw as Record<string, unknown>)[name];
    const safe = (v: unknown): v is string =>
      typeof v === 'string' &&
      v.length <= 512 &&
      !containsCredential(v) &&
      !v.includes(REDACTED_CREDENTIAL_VALUE);
    if (field.multiple) {
      if (
        !Array.isArray(value) ||
        value.length > 32 ||
        (!field.optional && !value.length) ||
        !value.every((v): v is string => safe(v) && !!v.trim())
      )
        return invalid('invalid card list field ' + name);
      checked[name] = [...value];
    } else {
      if (!safe(value) || (!field.optional && !value.trim()))
        return invalid('invalid card text field ' + name);
      checked[name] = value;
    }
  }
  return checked;
}

function staticAnchors(
  html: string,
  listing: string,
  origin: string,
  spec: Selection,
): RowAnchor[] {
  const $ = load(html);
  const base = publicUrl($('base[href]').first().attr('href') ?? listing, listing, origin);
  if (!base) return invalid('has a nonpublic document base.');
  const container = $(spec.container);
  if (container.length !== 1) return invalid('needs exactly one matching results container.');
  if (spec.cards) {
    if (container.closest(inactiveCardContent).length)
      return invalid('needs a visible results container.');
    $(inactiveCardContent).remove();
    const root = container[0];
    if (!root) return invalid('needs exactly one matching results container.');
    type Node = typeof root;
    const find = (el: Node, css: string): Node[] => $(el).find(css).toArray();
    const text = (el: Node): string => $(el).text().replace(/\s+/g, ' ').trim();
    const link = (el: Node): { url: string; label: string } | null => {
      const href = $(el).attr('href')?.trim();
      if (!isElementNode(el) || el.name !== 'a' || !href || !URL.canParse(href, base)) return null;
      const label = spec.cards?.label_selector
        ? selectedLinkLabel(el, spec.cards.label_selector, find, text)
        : ($(el).attr('aria-label') || text(el)).replace(/\s+/g, ' ').trim();
      return { url: new URL(href, base).href, label };
    };
    return projectCards(find(root, spec.cards.row), spec.cards, spec.links, {
      find,
      text,
      link,
    }).map((a) => ({ ...a, base }));
  }
  const anchors = container.find(spec.links).toArray();
  // Match the consumer output limit without returning a silently shortened list.
  if (anchors.length > 256) return invalid('exceeds 256 rows. Select a bounded results page.');
  return anchors.map((element) => {
    const anchor = $(element);
    const href = anchor.attr('href');
    if (
      element.tagName !== 'a' ||
      !href ||
      anchor.closest('form,template,noscript,[inert],[hidden],[aria-hidden="true"]').length
    )
      return invalid('needs visible result anchors with a public href.');
    return {
      url: href,
      label: (anchor.attr('aria-label') || anchor.text()).replace(/\s+/g, ' ').trim(),
      base,
    };
  });
}

// A small discovery hint from the same document as the visible result link.
// Neither the row selector nor the sample is package verification evidence.
const hidden =
  'script,style,template,noscript,svg,img,iframe,object,form,input,button,select,textarea,[contenteditable],[hidden],[inert],[aria-hidden="true"]';
const safeClass = /^[a-zA-Z_][\w-]{0,47}$/;
const normalize = (text: string): string =>
  text.replace(/\s+/g, ' ').trim().normalize('NFC').toLowerCase();

type SearchForm = import('../working-dir/schema').DomFormObservedPayload;

function capturedGetForms($: ReturnType<typeof load>, page: URL, base: URL): SearchForm[] {
  const externalOwners = new Set(
    $('[form]')
      .toArray()
      .map((el) => $(el).attr('form')),
  );
  const hiddenControl = '[hidden],[inert],[disabled],[aria-hidden="true"],template,noscript';
  const forms: SearchForm[] = [];
  for (const el of $('form').toArray()) {
    const form = $(el);
    const id = form.attr('id');
    const action = form.attr('action') || page.origin + page.pathname;
    if (
      (form.attr('method') || 'get').toLowerCase() !== 'get' ||
      !URL.canParse(action, base) ||
      (id && externalOwners.has(id)) ||
      form.closest(hiddenControl).length ||
      form.find('[formaction],[formmethod],[form]').length
    )
      continue;
    const controls = form.find('[name]').toArray();
    if (
      !controls.length ||
      controls.length > 8 ||
      controls.some(
        (control) =>
          !['input', 'textarea', 'select', 'button'].includes(control.name) ||
          $(control).closest(hiddenControl).length,
      )
    )
      continue;
    forms.push({
      url: page.href,
      action: new URL(action, base).href,
      method: 'GET',
      fields: controls.map((control) => ({
        name: control.attribs.name ?? '',
        type:
          control.name === 'input' ? (control.attribs.type || 'text').toLowerCase() : control.name,
      })),
    });
  }
  return forms;
}

function declaresSearchParameter(forms: SearchForm[], page: URL, param: string): boolean {
  return forms.some(
    (form) =>
      form.action === page.origin + page.pathname &&
      form.fields.length === 1 &&
      form.fields[0]?.name === param &&
      ['search', 'text'].includes(form.fields[0].type),
  );
}

type DeclaredSearch = { action: string; field: string };
type QueryMismatch = { action: string; submitted_key: string; field_names: string[] };
export function observedPublicSearchForm(
  forms: readonly SearchForm[] | undefined,
  page: string,
  origin: string,
  terms: readonly (string | undefined)[],
): DeclaredSearch | QueryMismatch | undefined {
  if (!forms || !URL.canParse(page) || new URL(page).origin !== origin) return;
  const location = new URL(page);
  const submitted = [...location.searchParams];
  const [only] = submitted;
  const query =
    submitted.length === 1 &&
    only &&
    terms.includes(only[1]) &&
    /^[A-Za-z][\w-]{0,63}$/.test(only[0]) &&
    !isSecretLeafKey(only[0])
      ? only[0]
      : undefined;
  const candidates = new Map<string, DeclaredSearch>();
  const mismatches = new Map<string, QueryMismatch>();
  let submittedKeySeen = false;
  for (const form of forms) {
    if (
      form.url !== page ||
      form.method !== 'GET' ||
      typeof form.action !== 'string' ||
      !URL.canParse(form.action, page) ||
      !Array.isArray(form.fields) ||
      !form.fields.length ||
      form.fields.length > 8
    )
      continue;
    const action = new URL(form.action, page);
    if (
      action.origin !== origin ||
      action.username ||
      action.password ||
      action.hash ||
      containsCredential(action.pathname) ||
      !/^\/[\w./~-]{0,255}$/.test(action.pathname)
    )
      continue;
    if (
      !form.fields.every(
        // Saved form observations come from disk and may hold null entries.
        (f: SearchForm['fields'][number] | null | undefined) =>
          /^[A-Za-z][\w-]{0,63}$/.test(f?.name ?? '') && !isSecretLeafKey(f?.name ?? ''),
      )
    )
      continue;
    const field = form.fields[0];
    if (!field) continue;
    if (form.fields.length === 1 && field.type === 'search' && !action.search) {
      const candidate = { action: action.href, field: field.name };
      candidates.set(JSON.stringify(candidate), candidate);
    } else if (
      query &&
      action.pathname === location.pathname &&
      (!action.search || action.href === page) &&
      form.fields.length > 1 &&
      form.fields.some((f) => ['search', 'text'].includes(f.type)) &&
      form.fields.every((f) =>
        ['search', 'text', 'hidden', 'date', 'month', 'number', 'select'].includes(f.type),
      )
    ) {
      const names = form.fields.map((f) => f.name);
      if (names.includes(query)) {
        submittedKeySeen = true;
        continue;
      }
      const mismatch = {
        action: origin + action.pathname,
        submitted_key: query,
        field_names: names,
      };
      mismatches.set(JSON.stringify(mismatch), mismatch);
    }
  }
  if (candidates.size === 1) return candidates.values().next().value;
  if (!candidates.size && !submittedKeySeen && mismatches.size === 1)
    return mismatches.values().next().value;
}

// A route observed in an interrupted public search is a discovery hint. Row
// verification still checks the selected fields with the installed reader.
// Compare the captured main content, including complete headings in clipped
// documents. Matching navigation or a canonical tag alone says too little.
type UnchangedListing = {
  query_url: string;
  base_url: string;
  matching_linked_headings: number;
  clipped: boolean;
};
type SearchCardFieldHints = {
  row: string;
  complete_source_rows: number;
  fields: Array<{
    selector: string;
    attr?: 'href';
    sample?: string;
    matching_rows: number;
    other_sample?: string;
  }>;
};
type SavedSubmission = {
  example_index: number;
  archive_i: number;
  input_field: string;
  document: 'clipped' | 'captured';
  listing_check_unavailable?: string;
};
type ExampleSeen = {
  example_index: number;
  document: 'missing' | 'ambiguous' | 'clipped' | 'captured';
  urls?: string[];
  url?: string;
  selector_hint?: SearchCardFieldHints;
  listing_check_unavailable?: string;
};
type ArchivedSearchRoute =
  | {
      submitted_form_mismatch: QueryMismatch;
      saved_submissions?: SavedSubmission[];
      selector_hint?: { archive_i: number } & SearchCardFieldHints;
    }
  | { unchanged_listing: UnchangedListing }
  | (DeclaredSearch & { examples: ExampleSeen[] });
type CitationSelection = {
  collection: string;
  container: string;
  links: string;
  url_field: string;
  label_field: string;
  detail_fields: Record<string, string>;
  return_external_links: true;
  cards: { row: string; label_selector?: string; fields: { publisher: { selector: string } } };
};
type CitationRow = Record<string, JsonValueV1> & { publisher: string; link: string };
type PublicSearchRow = {
  selector: string;
  matches: number;
  html: string;
  observed_page_url?: string;
};
type CapturedSearchEvidence =
  | { document: 'no_recorded_navigation_response' }
  | { document: 'captured'; sample: PublicSearchRow }
  | { document: 'same_linked_headings'; unchanged_listing: UnchangedListing }
  | {
      document: 'anonymous_listing_unavailable';
      reason: string;
      selector_hint?: SearchCardFieldHints;
    }
  | { document: 'captured_structure'; selector_hint: SearchCardFieldHints };

/** The value of the first listed key present on a row, as `'key' in row` sees it. */
function firstRowValue(row: object, keys: readonly string[]): unknown {
  const key = keys.find((name) => name in row);
  return key === undefined ? undefined : (row as Record<string, unknown>)[key];
}

function sameSearchHeadings(
  doc: InterceptedRequest,
  documents: readonly InterceptedRequest[],
  origin: string,
): UnchangedListing | undefined {
  const page = new URL(doc.url);
  if (!page.search || !publicUrl(page.href, origin, origin)) return;
  const bare = page.origin + page.pathname;
  const base = documents.filter((entry) => entry.url === bare && entry.isNavigation).at(-1);
  if (!base) return;
  function linkedHeadings(
    entry: InterceptedRequest,
  ): Array<{ url: string; title: string }> | undefined {
    const problem = publicDocumentProblem(entry);
    if (
      (problem && problem !== cookieListingProblem) ||
      entry.responseBodyFormat !== 'text' ||
      !/^text\/html(?:\s*;|$)/i.test(entry.responseMimeType ?? '') ||
      typeof entry.responseBody !== 'string' ||
      entry.responseBody.length > 512000
    )
      return;
    const $ = load(entry.responseBody, { sourceCodeLocationInfo: true });
    const canonical = $('link[rel="canonical"]');
    const href = canonical.attr('href');
    if (
      canonical.length !== 1 ||
      !href ||
      publicUrl(href, entry.url, origin) !== bare ||
      $('base[href]').length
    )
      return;
    $(hidden + ',nav,aside,footer,[role="navigation"]').remove();
    if ($('main').length !== 1) return;
    const headings = $('main').find('h1,h2,h3,h4,h5,h6').toArray();
    if (headings.length > 256) return;
    const items: Array<{ url: string; title: string }> = [];
    for (const node of headings) {
      if (!node.sourceCodeLocation?.endTag) continue;
      const heading = $(node),
        anchors = heading.find('a[href]').add(heading.closest('a[href]'));
      const anchor = anchors[0];
      if (
        anchors.length !== 1 ||
        !anchor ||
        !isElementNode(anchor) ||
        !anchor.sourceCodeLocation?.endTag
      )
        continue;
      const url = publicUrl(anchors.attr('href') ?? '', entry.url, origin);
      const title = heading.text().replace(/\s+/g, ' ').trim();
      if (url && title) items.push({ url, title });
    }
    return new Set(items.map((item) => item.url)).size >= 3 ? items : undefined;
  }
  const queryHeadings = linkedHeadings(doc);
  if (queryHeadings && isDeepStrictEqual(queryHeadings, linkedHeadings(base))) {
    return {
      query_url: page.href,
      base_url: bare,
      matching_linked_headings: queryHeadings.length,
      clipped: captureBodyWasClipped(doc) || captureBodyWasClipped(base),
    };
  }
}

export function archivedSearchRoute(
  order: import('../working-dir/public-read-order').PublicReadOrder,
): ArchivedSearchRoute | undefined {
  const examples = order.examples[order.capability] ?? [];
  const terms = examples.map((input) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return;
    const values = Object.values(input);
    return values.length === 1 && typeof values[0] === 'string' ? values[0] : undefined;
  });
  if (!terms.length || terms.length > 5 || terms.some((term) => !term)) return;
  const documents = order.captures();
  const candidates = documents.filter((doc) => {
    const page = new URL(doc.url);
    const params = [...page.searchParams];
    const [param] = params;
    return (
      page.origin === order.origin &&
      !page.username &&
      !page.password &&
      page.href.length <= 400 &&
      !page.hash &&
      !containsCredential(page.href) &&
      params.length === 1 &&
      param !== undefined &&
      /^[A-Za-z][\w-]{0,63}$/.test(param[0]) &&
      !isSecretLeafKey(param[0]) &&
      terms.includes(param[1]) &&
      /^\/[\w./~-]{0,255}$/.test(page.pathname) &&
      /^text\/html(?:\s*;|$)/i.test(doc.responseMimeType ?? '')
    );
  });
  if (candidates.length > 10) return;
  const found = new Map<string, DeclaredSearch>();
  const mismatches = new Map<string, QueryMismatch>();
  for (const doc of candidates) {
    if (
      typeof doc.responseBody !== 'string' ||
      doc.responseBody.length > 512000 ||
      captureBodyWasClipped(doc)
    )
      continue;
    const page = new URL(doc.url);
    const field = [...page.searchParams.keys()][0];
    if (field === undefined) continue;
    const $ = load(doc.responseBody);
    const href = $('base[href]').first().attr('href') ?? page.href;
    if (!URL.canParse(href, page)) continue;
    const base = new URL(href, page);
    if (base.origin !== page.origin || base.username || base.password) continue;
    const forms = capturedGetForms($, page, base);
    if (!declaresSearchParameter(forms, page, field)) {
      const clue = observedPublicSearchForm(forms, page.href, page.origin, terms);
      if (clue && 'submitted_key' in clue) mismatches.set(JSON.stringify(clue), clue);
      continue;
    }
    const route = { action: page.origin + page.pathname, field };
    found.set(JSON.stringify(route), route);
  }
  const form = mismatches.size === 1 ? [...mismatches.values()][0] : undefined;
  if (!found.size && form) {
    const submissions = documents.flatMap((doc, archive_i) => {
      const page = new URL(doc.url);
      const params = [...page.searchParams];
      if (
        page.origin + page.pathname !== form.action ||
        page.hash ||
        containsCredential(page.href) ||
        !params.length ||
        !params.every(([key]) => form.field_names.includes(key)) ||
        new Set(params.map(([key]) => key)).size !== params.length ||
        !/^text\/html(?:\s*;|$)/i.test(doc.responseMimeType ?? '')
      )
        return [];
      const matching = params.filter(([, value]) => terms.includes(value));
      const [match] = matching;
      if (matching.length !== 1 || !match) return [];
      const [input_field, value] = match;
      const problem = publicDocumentProblem(doc);
      const submission: SavedSubmission = {
        example_index: terms.indexOf(value),
        archive_i,
        input_field,
        document: captureBodyWasClipped(doc) ? 'clipped' : 'captured',
        ...(problem ? { listing_check_unavailable: problem } : {}),
      };
      return [submission];
    });
    const retained = submissions.slice(-5);
    for (const submission of retained) {
      const document = documents[submission.archive_i];
      const term = terms[submission.example_index];
      if (!document || !term) continue;
      const fields = searchCardFieldHints(document, order.origin, term);
      if (fields)
        return {
          submitted_form_mismatch: form,
          saved_submissions: retained,
          selector_hint: { archive_i: submission.archive_i, ...fields },
        };
    }
    return {
      submitted_form_mismatch: form,
      ...(retained.length ? { saved_submissions: retained } : {}),
    };
  }
  if (found.size === 0) {
    for (const doc of candidates) {
      const unchanged = sameSearchHeadings(doc, documents, order.origin);
      if (unchanged) return { unchanged_listing: unchanged };
    }
  }
  const [route] = [...found.values()];
  if (found.size !== 1 || !route) return;
  const examplesSeen = terms.map((term, example_index): ExampleSeen => {
    const matches = candidates.filter((doc) => {
      const page = new URL(doc.url);
      return (
        page.origin + page.pathname === route.action &&
        term !== undefined &&
        page.searchParams.get(route.field) === term
      );
    });
    const [match] = matches;
    if (!match) return { example_index, document: 'missing' };
    if (matches.length > 1)
      return { example_index, document: 'ambiguous', urls: matches.map((doc) => doc.url) };
    const problem = publicDocumentProblem(match);
    const fields = searchCardFieldHints(match, order.origin, term ?? '');
    return {
      example_index,
      document: captureBodyWasClipped(match) ? 'clipped' : 'captured',
      url: match.url,
      ...(fields ? { selector_hint: fields } : {}),
      ...(problem ? { listing_check_unavailable: problem } : {}),
    };
  });
  return { ...route, examples: examplesSeen };
}

/** Evidence of link presence in the received HTML only. A preview does not
 * establish complete rows, the publisher or the installed reader's output. */
export function capturedCitationLinks(
  doc: InterceptedRequest,
  origin: string,
  preview: unknown[],
): { matched: number; previewed: number } | undefined {
  if (
    !publicDocument(doc) ||
    doc.responseBodyFormat !== 'text' ||
    typeof doc.responseBody !== 'string' ||
    doc.responseBody.length > 512000 ||
    publicUrl(doc.url, origin, origin) !== doc.url ||
    preview.length === 0 ||
    preview.length > 256
  )
    return;
  const wanted = new Set<string>();
  for (const row of preview) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const href = firstRowValue(row, ['href', 'url', 'link']);
    if (typeof href !== 'string' || href.length > 2048 || !URL.canParse(href)) continue;
    const url = new URL(href);
    if (url.origin !== origin && returnedExternalLink(url) && !containsCredential(href))
      wanted.add(url.href);
  }
  if (!wanted.size) return;
  const $ = load(doc.responseBody, { sourceCodeLocationInfo: true });
  const base = $('base[href]').first().attr('href') ?? doc.url;
  if (!URL.canParse(base, doc.url)) return;
  const documentBase = new URL(base, doc.url);
  if (documentBase.origin !== origin || documentBase.username || documentBase.password) return;
  $(hidden).remove();
  const found = new Set<string>();
  $('a[href]').each((_, node) => {
    if (!node.sourceCodeLocation?.startTag) return;
    const href = $(node).attr('href');
    if (!href || !URL.canParse(href, documentBase)) return;
    const url = new URL(href, documentBase).href;
    if (wanted.has(url)) found.add(url);
  });
  if (found.size) return { matched: found.size, previewed: wanted.size };
}

// Recover a citation card described by an earlier author. Interpret only
// explicit selector fragments; the caller selects among independently
// reconstructed row sets. No candidate authorizes access to a publisher.
export function archivedCitationChoices(
  doc: InterceptedRequest,
  origin: string,
  notes: string[],
): Array<{ selection: CitationSelection; rows: number; publishers: string[] }> {
  const mappingNotes = notes.filter((note) => {
    // Preserve the author's attribution. Proximity alone cannot tell a
    // publisher from a nearby date, category or subscription label.
    return (
      note.length <= 16000 &&
      note
        .split(/[.!?]\s/)
        .some(
          (sentence) =>
            /\bpublisher\b/i.test(sentence) && /\bsibling\b|\ba\s*\+\s*[a-z]/i.test(sentence),
        )
    );
  });
  const [note] = mappingNotes;
  if (mappingNotes.length !== 1 || note === undefined) return [];
  return citationRowChoices(doc, origin, note).map(({ selection, values }) => ({
    selection,
    rows: values.length,
    publishers: [...new Set(values.map((v) => v.publisher))].slice(0, 12),
  }));
}

/** A browser preview supplies meaning; independent HTML supplies the data.
 * Require every output cell, count and position to agree before suggesting
 * that the author retain these selectors for another document. */
export function matchCitationPreview(
  doc: InterceptedRequest,
  origin: string,
  expression: string,
  preview: unknown[],
): CitationSelection | undefined {
  if (!expression || expression.length > 16000 || !preview.length || preview.length > 256) return;
  const expected: { link: string; title: string; publisher: string }[] = [];
  for (const row of preview) {
    if (
      !row ||
      typeof row !== 'object' ||
      Array.isArray(row) ||
      !('title' in row) ||
      !('publisher' in row)
    )
      return;
    const link = firstRowValue(row, ['link', 'href', 'url']);
    if (
      typeof link !== 'string' ||
      typeof row.title !== 'string' ||
      typeof row.publisher !== 'string' ||
      link.length > 2048 ||
      row.title.length > 512 ||
      row.publisher.length > 160
    )
      return;
    expected.push({ link, title: row.title, publisher: row.publisher });
  }
  const matches = citationRowChoices(doc, origin, expression).filter((c) =>
    isDeepStrictEqual(c.values, expected),
  );
  const [match] = matches;
  if (matches.length === 1 && match) return match.selection;
}

function citationRowChoices(
  doc: InterceptedRequest,
  origin: string,
  text: string,
): Array<{ selection: CitationSelection; values: CitationRow[] }> {
  if (
    !publicDocument(doc) ||
    captureBodyWasClipped(doc) ||
    doc.responseBodyFormat !== 'text' ||
    typeof doc.responseBody !== 'string' ||
    doc.responseBody.length > 512000 ||
    publicUrl(doc.url, origin, origin) !== doc.url
  )
    return [];

  const $ = load(doc.responseBody);
  const rows = new Set<string>();
  for (const match of text.matchAll(
    /\b([a-z][a-z0-9-]*)\[(data-[a-z][\w-]*)=(["'])([\w-]{1,64})\3\]/gi,
  ))
    rows.add(`${match[1] ?? ''}[${match[2] ?? ''}="${match[4] ?? ''}"]`);
  const exclusions = new Set<string>();
  for (const match of text.matchAll(/:not\(\[class\*=(["'])([A-Za-z_][\w-]{0,47})\1\]\)/g))
    exclusions.add(`:not([class*="${match[2] ?? ''}"])`);
  if (!exclusions.size) {
    if (/sponsor|promot|exclude|:not\(/i.test(text)) return [];
    exclusions.add('');
  }
  const choices: Array<{ selection: CitationSelection; values: CitationRow[] }> = [];
  for (const base of [...rows].slice(0, 4))
    for (const except of [...exclusions].slice(0, 3)) {
      const row = base + except;
      const cards = $(row).toArray();
      if (cards.length < 1 || cards.length > 256) continue;
      const anchors = cards.map((card) => $(card).find('a[href]'));
      const [firstAnchor] = anchors;
      if (!firstAnchor || anchors.some((link) => link.length !== 1)) continue;
      const sibling = firstAnchor.next()[0]?.name;
      if (
        !sibling ||
        !/^[a-z][a-z0-9-]*$/.test(sibling) ||
        anchors.some((link) => link.next()[0]?.name !== sibling)
      )
        continue;
      const titleTag = firstAnchor.children().first()[0]?.name;
      const useTitleTag =
        titleTag &&
        /^[a-z][a-z0-9-]*$/.test(titleTag) &&
        anchors.every(
          (link) =>
            link.find(titleTag).length === 1 &&
            link.find(titleTag).text().trim() === link.text().trim(),
        );
      if (!useTitleTag && anchors.some((link) => link.children().length)) continue;
      const selection: CitationSelection = {
        collection: 'sources',
        container: 'body',
        links: 'a',
        url_field: 'link',
        label_field: 'title',
        detail_fields: {},
        return_external_links: true,
        cards: {
          row,
          ...(useTitleTag ? { label_selector: titleTag } : {}),
          fields: { publisher: { selector: 'a + ' + sibling } },
        },
      };
      try {
        const values =
          observedListingRows(parseObservedRows(selection), origin, [doc], doc.url).sources ?? [];
        if (
          values.length !== cards.length ||
          !values.every(
            (v): v is CitationRow =>
              typeof v.publisher === 'string' &&
              v.publisher.length <= 160 &&
              typeof v.link === 'string' &&
              URL.canParse(v.link) &&
              new URL(v.link).origin !== origin,
          )
        )
          continue;
        choices.push({ selection, values });
      } catch {
        /* The archive cannot support this candidate. */
      }
    }
  return choices;
}

// A small field menu for authoring. Only complete source elements contribute;
// this never supplies expected values to a save or an installed-package check.
export function searchCardFieldHints(
  doc: InterceptedRequest,
  origin: string,
  term: string,
): SearchCardFieldHints | undefined {
  if (
    !term ||
    term.length > 80 ||
    typeof doc.responseBody !== 'string' ||
    doc.responseBody.length > 512000 ||
    doc.responseBodyFormat !== 'text' ||
    !/^text\/html(?:\s*;|$)/i.test(doc.responseMimeType ?? '') ||
    !URL.canParse(doc.url) ||
    !publicUrl(doc.url, origin, origin)
  )
    return;
  const problem = publicDocumentProblem(doc);
  if (problem && problem !== cookieListingProblem) return;
  const page = new URL(doc.url);
  if (![...page.searchParams.values()].includes(term)) return;
  const $ = load(doc.responseBody, { sourceCodeLocationInfo: true });
  const rawBase = $('base[href]').first().attr('href') ?? page.href;
  if (!URL.canParse(rawBase, page)) return;
  const base = new URL(rawBase, page);
  if (base.origin !== origin || base.username || base.password) return;
  $(hidden + ',nav,aside,footer,[role="navigation"]').remove();
  const headingSelector = 'h1,h2,h3,h4,h5,h6';
  const words = (text: string): string =>
    normalize(text)
      .match(/[\p{L}\p{N}]+/gu)
      ?.join(' ') || '';
  const target = words(term);
  if (target.length < 3) return;
  const heading = $(headingSelector)
    .toArray()
    .find(
      (node) =>
        node.sourceCodeLocation?.endTag &&
        (' ' + words($(node).text()) + ' ').includes(' ' + target + ' ') &&
        $(node).closest('a[href]').length,
    );
  if (!heading) return;
  const anchor = $(heading).closest('a[href]');
  const classes = (node: import('domhandler').Element): string[] =>
    (node.attribs.class ?? '')
      .split(/\s+/)
      .filter((name) => safeClass.test(name) && !containsCredential(name));
  for (const parent of anchor.parents().toArray().slice(0, 6)) {
    if (!['article', 'li', 'section', 'div', 'tr'].includes(parent.name)) continue;
    for (const name of classes(parent).slice(0, 4)) {
      const row = parent.name + '.' + name;
      const matches = $(row).toArray().filter(isElementNode);
      if (
        matches.length < 2 ||
        matches.length > 256 ||
        matches.some((el) => el.parent !== parent.parent)
      )
        continue;
      const records = matches.filter((el) => el.sourceCodeLocation?.endTag);
      if (records.length < 2) continue;
      const links = records.map((record) => {
        const title = $(record).find(headingSelector);
        const a = title.closest('a[href]');
        return title.length === 1 && a.length === 1 && a.parents().toArray().includes(record)
          ? publicUrl(a.attr('href') ?? '', base.href, origin)
          : undefined;
      });
      if (links.some((url) => !url) || new Set(links).size !== records.length) continue;

      // Expose selectors and short text from at most three records. A map is
      // then evaluated against every complete card, with the original markup.
      const fields = new Map<string, { selector: string; attr?: 'href'; sample?: string }>();
      for (const record of records.slice(0, 3)) {
        for (const el of $(record).find('a[href],h1,h2,h3,h4,h5,h6,time,span,p').toArray()) {
          const node = $(el);
          if (
            !el.sourceCodeLocation?.endTag ||
            (node.children().length &&
              el.name !== 'a' &&
              !node.is(headingSelector) &&
              !(
                el.name === 'span' &&
                node.children().length === 1 &&
                node.children().first().is('span')
              ))
          )
            continue;
          const cls = classes(el)[0];
          if (!cls && !node.is(headingSelector + ',time,a')) continue;
          const selector = cls ? el.name + '.' + cls : el.name;
          if (fields.has(selector) || fields.size >= 16 || $(record).find(selector).length !== 1)
            continue;
          if (el.name === 'a') {
            if (
              node.find(headingSelector).length === 1 &&
              publicUrl(node.attr('href') ?? '', base.href, origin)
            )
              fields.set(selector, { selector, attr: 'href' });
          } else {
            const text = node.text().replace(/\s+/g, ' ').trim();
            if (text && text.length <= 160 && !containsCredential(text) && !text.includes('@'))
              fields.set(selector, { selector, sample: text.slice(0, 96) });
          }
        }
      }
      if (!fields.size || ![...fields.values()].some((f) => f.attr === 'href')) continue;
      const menu = [...fields.values()].flatMap((field) => {
        const nodes = records.map((record) => $(record).find(field.selector));
        if (nodes.some((node) => node.length > 1)) return [];
        const present = nodes.filter((node) => node.length);
        const labels = new Set(present.map((node) => node.text().replace(/\s+/g, ' ').trim()));
        const alternate =
          !field.attr && labels.size === 2
            ? [...labels].find(
                (label) =>
                  label !== field.sample &&
                  label.length <= 96 &&
                  !containsCredential(label) &&
                  !label.includes('@'),
              )
            : undefined;
        return [
          {
            ...field,
            matching_rows: present.length,
            ...(alternate ? { other_sample: alternate } : {}),
          },
        ];
      });
      if (menu.some((f) => f.attr === 'href'))
        return { row, complete_source_rows: records.length, fields: menu };
    }
  }
}

const SAMPLE_ROW_TAGS = new Set([
  'a',
  'article',
  'li',
  'ul',
  'ol',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'span',
  'div',
  'p',
  'time',
  'section',
  'small',
  'em',
  'strong',
  'b',
  'i',
  'dl',
  'dt',
  'dd',
  'table',
  'tbody',
  'tr',
  'th',
  'td',
  'br',
]);

export function publicSearchRow(
  capture: InterceptedRequest,
  origin: string,
  link: { label: string; url: string },
  input?: Record<string, unknown>,
): PublicSearchRow | undefined {
  if (
    !publicDocument(capture) ||
    captureBodyWasClipped(capture) ||
    capture.responseBodyFormat !== 'text' ||
    typeof capture.responseBody !== 'string' ||
    capture.responseBody.length > 512000 ||
    !URL.canParse(capture.url)
  )
    return;
  const page = new URL(capture.url);
  if (
    page.origin !== origin ||
    page.hash ||
    page.username ||
    page.password ||
    containsCredential(page.href) ||
    [...page.searchParams.keys()].some(isSecretLeafKey) ||
    ![...page.searchParams.values()].some((term) => normalize(term) === normalize(link.label))
  )
    return;
  const $ = load(capture.responseBody);
  const rawBase = $('base[href]').first().attr('href') ?? page.href;
  if (!URL.canParse(rawBase, page)) return;
  const base = new URL(rawBase, page);
  if (base.origin !== origin || base.username || base.password) return;
  function safeHref(raw: string | undefined): string | undefined {
    if (!raw || !URL.canParse(raw, base)) return;
    const url = new URL(raw, base);
    if (
      url.origin === origin &&
      /^https?:$/.test(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.hash &&
      ![...url.searchParams.keys()].some(isSecretLeafKey) &&
      !containsCredential(url.href) &&
      url.href.length <= 400
    )
      return url.href;
  }
  // A single observation binds an input only when the actual GET form declares
  // the same parameter at the same endpoint. Leave ambiguous forms to discovery.
  let template: string | undefined;
  const submitted = [...page.searchParams],
    named = Object.entries(input ?? {});
  const [firstParam] = submitted,
    [firstInput] = named;
  if (submitted.length === 1 && named.length === 1 && firstParam && firstInput) {
    const [param, text] = firstParam,
      [name, value] = firstInput;
    if (
      /^[A-Za-z][\w-]*$/.test(param) &&
      /^[A-Za-z]\w*$/.test(name) &&
      !isSecretLeafKey(name) &&
      text === value &&
      page.search === '?' + param + '=' + encodeURIComponent(text) &&
      declaresSearchParameter(capturedGetForms($, page, base), page, param)
    )
      template = origin + page.pathname + '?' + param + '={{' + name + '}}';
  }
  $(hidden).remove();
  const anchor = $('a[href]')
    .filter(
      (_, el) =>
        safeHref($(el).attr('href')) === link.url &&
        normalize($(el).attr('aria-label') || $(el).text()) === normalize(link.label),
    )
    .first();
  for (const row of anchor.parents().toArray()) {
    if (!['article', 'li', 'tr', 'div', 'section'].includes(row.name)) continue;
    for (const attr of Object.keys(row.attribs)) {
      if (!/^data-(?:[a-z][a-z-]{0,32}-)?id$/.test(attr) || isSecretLeafKey(attr)) continue;
      const selector = row.name + '[' + attr + ']';
      const records = $(selector).toArray();
      const ids = records.map((el) => (isElementNode(el) ? el.attribs[attr] : undefined));
      if (
        ids.length < 2 ||
        ids.length > 256 ||
        ids.some((id) => !id?.trim()) ||
        new Set(ids).size !== ids.length
      )
        continue;
      const sample = $(row).clone();
      const elements = sample.find('*').addBack().toArray();
      if (elements.length > 96) continue;
      for (const el of elements) {
        if (!isElementNode(el)) continue;
        if (!SAMPLE_ROW_TAGS.has(el.name)) {
          $(el).remove();
          continue;
        }
        const classes = (el.attribs.class ?? '')
          .split(/\s+/)
          .filter((c) => safeClass.test(c) && !isSecretLeafKey(c))
          .slice(0, 8);
        const href = el.name === 'a' ? safeHref(el.attribs.href) : undefined;
        el.attribs = {};
        if (classes.length) el.attribs.class = classes.join(' ');
        if (href) el.attribs.href = href;
        for (const child of [...el.children]) {
          if ((child.type as string) === 'comment') $(child).remove();
        }
      }
      const html = $.html(sample).replace(/>\s+</g, '><').trim();
      if (html.length <= 4096 && !containsCredential(html) && !containsCredential(sample.text()))
        return {
          selector,
          matches: ids.length,
          html,
          ...(template ? { observed_page_url: template } : {}),
        };
    }
  }
}

// Consult the capture buffer after the ordered result links become visible.
// The driver returns its existing capture buffer without requesting the page.
export async function capturedSearchEvidence(
  driver: import('../drivers/interface').BrowserDriver,
  session: import('../drivers/types/session').Session,
  pageUrl: string,
  links: Array<{ label: string; url: string }>,
): Promise<CapturedSearchEvidence | undefined> {
  if (
    !session.publicReadOrderKey ||
    !session.publicReadOrderOrigin ||
    session.graph !== 'discover' ||
    !URL.canParse(pageUrl) ||
    session.originBlockedObservations?.length ||
    (session.identity && session.identity !== 'default')
  )
    return;
  const page = new URL(pageUrl);
  if (
    page.origin !== session.publicReadOrderOrigin ||
    !publicUrl(pageUrl, page.origin, page.origin)
  )
    return;
  const values = [...page.searchParams.values()];
  const orders = Object.values(session.publicReadExamples ?? {});
  const current =
    orders.length === 1
      ? orders[0]?.flatMap((input) => {
          if (!input || typeof input !== 'object' || Array.isArray(input)) return [];
          const fields = Object.values(input);
          return fields.length === 1 && typeof fields[0] === 'string' && values.includes(fields[0])
            ? [fields[0]]
            : [];
        })
      : undefined;
  // An ordered search result can contain headlines longer than the query.
  // An exact submitted term is sufficient to inspect the existing capture.
  if (!links.length && (values.length !== 1 || current?.length !== 1)) return;
  const requests = await driver.getInterceptedRequests(session);
  const capture = requests.filter((doc) => doc.isNavigation && doc.url === pageUrl).at(-1);
  if (
    !capture &&
    session.domNavigations?.at(-1)?.url === pageUrl &&
    requests.some(
      (doc) =>
        doc.isNavigation &&
        doc.method === 'GET' &&
        doc.status === 200 &&
        URL.canParse(doc.url) &&
        new URL(doc.url).origin === page.origin,
    )
  ) {
    return { document: 'no_recorded_navigation_response' as const };
  }
  if (!capture) return;
  const exact = links.find((link) =>
    values.some((term) => normalize(term) === normalize(link.label)),
  );
  const declared = session.declaredCapabilities;
  const sample =
    exact &&
    publicSearchRow(
      capture,
      page.origin,
      exact,
      declared?.length === 1 ? declared[0]?.args : undefined,
    );
  if (sample) return { document: 'captured' as const, sample };
  if (current?.length === 1) {
    const unchanged = sameSearchHeadings(capture, requests, page.origin);
    if (unchanged)
      return { document: 'same_linked_headings' as const, unchanged_listing: unchanged };
  }
  const selectorHint =
    current?.length === 1 && searchCardFieldHints(capture, page.origin, current[0] ?? '');
  const problem = publicDocumentProblem(capture);
  if (
    problem &&
    (problem === cookieListingProblem ||
      capture.documentCredentialHeaders === 'present' ||
      capture.documentCredentialHeaders === 'unconfirmed')
  )
    return {
      document: 'anonymous_listing_unavailable' as const,
      reason: problem,
      ...(selectorHint ? { selector_hint: selectorHint } : {}),
    };
  if (selectorHint) return { document: 'captured_structure' as const, selector_hint: selectorHint };
}

function shown(value: unknown): string {
  return value === undefined ? 'nothing' : JSON.stringify(value);
}
