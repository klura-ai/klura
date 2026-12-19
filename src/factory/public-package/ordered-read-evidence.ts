// One report over everything an ordered public read has captured. The author
// collects evidence; this decides what that evidence can be saved as, and when
// it cannot be saved yet, names the single next step. `save_strategy` and
// `get_network_log(public_read_urls)` both answer from this report, so a check
// and a save can never disagree.
import { isDeepStrictEqual } from 'node:util';
import type { InterceptedRequest } from '../../drivers/types/network';
import type { JsonValueV1 } from '../../public/contracts/json';
import {
  followAppendedQueryRedirects,
  matchAnonymousGetCapture,
  redirectShapeProblem,
  responseSetCookie,
} from '../../response/captured-body';
import { appendedQueryRedirectProblem } from '../../public/contracts/appended-query';
import { savedPublishedRowSelection } from '../../response/published-json-rows';
import type { Strategy } from '../../strategies/skills';
import { encodeLowercasePathSegment } from '../../utils/url-segment';
import type { PublicReadOrder } from '../../working-dir/public-read-order';
import { discoverObservedPage, inferObservedPageUrl } from './discovered-page';
import type { ReadDraftInput } from './saved-read-review';

/** Readers the runtime can derive from retained evidence, most stable first. */
export const DERIVED_READERS = ['json_rows', 'fields', 'rows', 'expression'] as const;
export type DerivedReader = (typeof DERIVED_READERS)[number];

type RowsArgument = Parameters<typeof discoverObservedPage>[3];
export type CaptureState =
  | 'captured'
  | 'missing'
  | 'credentialed'
  | 'not_ok'
  | 'clipped'
  | 'encoded';

export interface OrderedReadEvidence {
  address: { template?: string; problem?: string };
  examples: Array<{ input: JsonValueV1; address?: string; capture: CaptureState; status?: number }>;
  /** Per reader: `ready`, or why it cannot be saved yet. */
  readers: Partial<Record<DerivedReader, string>>;
  ready?: { reader: DerivedReader; address: string };
  next_step: string;
}

export interface OrderedReadDerivation {
  evidence: OrderedReadEvidence;
  /** Present when one reader covers every example. */
  derived?: {
    strategy: Strategy;
    draft: ReadDraftInput;
    address: string;
    reader: DerivedReader;
    rows: RowsArgument;
  };
}

export interface OrderedReadEvidenceInput {
  order: PublicReadOrder;
  /** Captures of this ordered session, already carrying their retained observations. */
  captures: readonly InterceptedRequest[];
  /** Row selection and listing addresses the author last checked with public_read_rows. */
  rowSelection?: unknown;
  rowUrls?: readonly string[];
  review?: ReadDraftInput;
  /** Why the newest reader preview in this session was not kept as evidence. */
  previewProblem?: { url: string; reason: string; capture?: boolean };
  /** Author overrides. Without them the runtime infers both. */
  address?: string;
  reader?: DerivedReader;
  rows?: unknown;
  jsonRows?: unknown;
  readDraftId?: string;
}

const HOW_TO_RETAIN: Record<DerivedReader, string> = {
  json_rows: 'get_network_log with public_read_urls and public_read_json_rows',
  fields: 'get_network_log(public_read_fields) on each example document',
  rows: 'get_network_log with public_read_urls and public_read_rows',
  expression:
    'js_eval with keep_read_draft:true on each example document, returning one object such as ({items: [...]})',
};

function scalarValues(input: JsonValueV1): string[] {
  const values =
    input !== null && typeof input === 'object' && !Array.isArray(input)
      ? Object.values(input)
      : [input];
  return values.map((value) => (typeof value === 'string' ? value : JSON.stringify(value)));
}

/** True when a page address on the origin carries every value of the example
 *  as a whole path segment or query value. */
export function addressCarriesInput(url: string, origin: string, input: JsonValueV1): boolean {
  if (!url.startsWith(origin + '/')) return false;
  const parts = new Set(url.slice(origin.length).split(/[/?&=]/));
  return scalarValues(input).every((value) => {
    const encoded = encodeURIComponent(value);
    return (
      parts.has(encoded) ||
      parts.has(encoded.replace(/%20/g, '+')) ||
      (value !== '.' && value !== '..' && parts.has(encodeLowercasePathSegment(value)))
    );
  });
}

/** The captured page that carries every value of one example in its address. */
function addressCarrying(
  input: JsonValueV1,
  origin: string,
  captures: readonly InterceptedRequest[],
): string | undefined {
  const [only, ...rest] = scalarValues(input);
  if (only !== undefined && !rest.length && only.startsWith(origin + '/')) return only;
  return captures
    .filter(
      (doc) =>
        doc.isNavigation && doc.method === 'GET' && addressCarriesInput(doc.url, origin, input),
    )
    .at(-1)?.url;
}

/** The one page whose retained reader was previewed with every example as
 *  `args`: a fixed page that lists all records. */
function fixedReaderPage(
  examples: readonly JsonValueV1[],
  origin: string,
  captures: readonly InterceptedRequest[],
): string | undefined {
  return captures
    .filter(
      (doc) =>
        doc.isNavigation &&
        doc.url.startsWith(origin + '/') &&
        examples.every((example) =>
          doc.observed_retained_document?.previews?.some((preview) =>
            isDeepStrictEqual(preview.input, example),
          ),
        ),
    )
    .at(-1)?.url;
}

function exampleAddresses(
  input: OrderedReadEvidenceInput,
  examples: readonly JsonValueV1[],
): Array<string | undefined> {
  const { order, captures } = input;
  return examples.map((example, index) => {
    const retained = captures
      .filter(
        (doc) =>
          doc.isNavigation &&
          doc.observed_public_fields?.some((field) => field.example_index === index),
      )
      .at(-1)?.url;
    const listed = input.rowUrls?.length === examples.length ? input.rowUrls[index] : undefined;
    return (
      retained ??
      addressCarrying(example, order.origin, captures) ??
      // A listing address given as the document a redirect reached stands for its request.
      (listed === undefined
        ? undefined
        : (captures.find((doc) => doc.redirectedTo === listed)?.url ?? listed))
    );
  });
}

/** Example addresses that are documents reached by a redirect Klura does not
 *  follow, with the redirect named: why the requested address cannot be used. */
function unfollowedRedirects(
  captures: readonly InterceptedRequest[],
  urls: readonly string[],
): string[] {
  return urls.flatMap((url) => {
    const at = captures.findIndex(
      (doc) =>
        doc.method === 'GET' &&
        typeof doc.redirectUrl === 'string' &&
        URL.canParse(doc.redirectUrl, doc.url) &&
        new URL(doc.redirectUrl, doc.url).href === url,
    );
    const hop = captures[at];
    if (!hop) return [];
    const earlier = captures.some(
      (doc, index) =>
        index < at &&
        doc.method === 'GET' &&
        typeof doc.redirectUrl === 'string' &&
        URL.canParse(doc.redirectUrl, doc.url) &&
        new URL(doc.redirectUrl, doc.url).href === hop.url,
    );
    const again = captures.some(
      (doc) => doc.url === url && (doc.redirectedTo !== undefined || doc.redirectUrl !== undefined),
    );
    const shape =
      earlier || again
        ? 'the chain has more than one redirect, and Klura follows one redirect only'
        : appendedQueryRedirectProblem(hop.url, url);
    return shape ? [`${hop.url} redirected to ${url}: ${shape}`] : [];
  });
}

function captureState(
  captures: readonly InterceptedRequest[],
  address: string | undefined,
): { capture: CaptureState; status?: number } {
  if (!address || !URL.canParse(address)) return { capture: 'missing' };
  const match = matchAnonymousGetCapture(captures, new URL(address));
  if (match.reason === 'captured') return { capture: 'captured' };
  if (match.reason === 'clipped' || match.reason === 'encoded') return { capture: match.reason };
  if ('detail' in match && match.detail === 'credentialed') return { capture: 'credentialed' };
  // The only other detailed miss is `not_ok`.
  if ('detail' in match)
    return {
      capture: 'not_ok',
      ...(typeof match.status === 'number' ? { status: match.status } : {}),
    };
  return { capture: 'missing' };
}

function readerProblem(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/^invalid_strategy: /, '').replace(/^observed_page_url /, '');
}

/** What `discoverObservedPage` needs for one reader, or why nothing is retained for it. */
function rowsFor(
  reader: DerivedReader,
  input: OrderedReadEvidenceInput,
  urls: readonly string[],
): { rows: RowsArgument } | { missing: string } {
  const { captures, order } = input;
  switch (reader) {
    case 'fields':
      return captures.some((doc) => urls.includes(doc.url) && doc.observed_public_fields?.length)
        ? { rows: undefined }
        : { missing: 'no JSON-LD fields are retained' };
    case 'json_rows': {
      const selection = input.jsonRows ?? savedPublishedRowSelection(urls, captures);
      return selection === undefined
        ? { missing: 'no rows from a published JSON script are retained' }
        : { rows: { json: selection } };
    }
    case 'rows': {
      const selection = input.rows ?? input.rowSelection;
      return selection === undefined
        ? { missing: 'no row selection is retained' }
        : { rows: { selection, review: input.review } };
    }
    case 'expression': {
      const id =
        input.readDraftId ??
        captures
          .filter((doc) => doc.observed_retained_document && doc.url.startsWith(order.origin + '/'))
          .at(-1)?.observed_retained_document?.id;
      return id === undefined
        ? { missing: 'no reader expression is retained' }
        : { rows: { readDraftId: id } };
    }
  }
}

function cheapestReader(
  captures: readonly InterceptedRequest[],
  urls: readonly string[],
): DerivedReader {
  const docs = captures.filter(
    (doc) => urls.includes(doc.url) && typeof doc.responseBody === 'string',
  );
  const bodies = docs.map((doc) => doc.responseBody as string);
  if (bodies.length && bodies.every((body) => body.includes('application/ld+json'))) {
    // Field observations refuse a cookie-setting document whose request the
    // browser did not confirm; a reader expression can still read its JSON-LD.
    return docs.some((doc) => responseSetCookie(doc) && doc.documentCredentialHeaders !== 'absent')
      ? 'expression'
      : 'fields';
  }
  if (
    bodies.length &&
    bodies.every((body) => /<script[^>]+type=["']application\/json["']/i.test(body))
  )
    return 'json_rows';
  return 'rows';
}

/** Address parts that change between the examples without being one whole
 *  caller input: what keeps the addresses from sharing a template. */
function uncarriedParts(
  origin: string,
  urls: readonly string[],
  examples: readonly JsonValueV1[],
): string[][] {
  const rows = urls.map((url) => url.slice(origin.length).split(/[/?&=]/));
  const first = rows[0];
  if (!first || rows.some((row) => row.length !== first.length)) return [];
  const decode = (part: string): string => {
    try {
      return decodeURIComponent(part.replace(/\+/g, ' '));
    } catch {
      return part;
    }
  };
  const found: string[][] = [];
  first.forEach((part, index) => {
    if (rows.every((row) => row[index] === part)) return;
    const values = rows.map((row) => decode(row[index] ?? ''));
    const carried = values.every((value, row) => {
      const example = examples[row];
      return (
        example !== undefined &&
        scalarValues(example).some((input) => input === value || input.toLowerCase() === value)
      );
    });
    if (!carried) found.push(values);
  });
  return found;
}

/** The example with percent-escapes and form-encoded spaces decoded, when it has any. */
function decodedInput(input: JsonValueV1): JsonValueV1 | undefined {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const plain: Record<string, JsonValueV1> = {};
  for (const [name, value] of Object.entries(input)) {
    plain[name] = value;
    if (typeof value !== 'string' || !/%[0-9A-Fa-f]{2}|\+/.test(value)) continue;
    try {
      plain[name] = decodeURIComponent(value.replace(/\+/g, ' '));
    } catch {
      /* not an encoding: keep the value */
    }
  }
  return isDeepStrictEqual(plain, input) ? undefined : plain;
}

/** A fixed page whose retained reader was previewed with some examples as `args`, but not all. */
function partlyPreviewedPage(
  examples: readonly JsonValueV1[],
  origin: string,
  captures: readonly InterceptedRequest[],
): { url: string; done: number; missing: number } | undefined {
  for (const doc of captures
    .filter((row) => row.isNavigation && row.url.startsWith(origin + '/'))
    .reverse()) {
    const previews = doc.observed_retained_document?.previews;
    if (!previews?.length) continue;
    const missing = examples.findIndex(
      (example) => !previews.some((preview) => isDeepStrictEqual(preview.input, example)),
    );
    if (missing >= 0)
      return {
        url: doc.url,
        done:
          examples.length -
          examples.filter(
            (example) => !previews.some((preview) => isDeepStrictEqual(preview.input, example)),
          ).length,
        missing,
      };
  }
  return undefined;
}

/** A captured page whose path carries an example value across several segments. */
function segmentSpanner(
  input: JsonValueV1,
  origin: string,
  captures: readonly InterceptedRequest[],
): { url: string; value: string } | undefined {
  const values = scalarValues(input).filter((value) => /[^/]\/[^/]/.test(value));
  for (const doc of captures
    .filter((row) => row.isNavigation && row.method === 'GET' && row.url.startsWith(origin + '/'))
    .reverse()) {
    const path = '/' + (doc.url.slice(origin.length + 1).split(/[?#]/)[0] ?? '') + '/';
    const value = values.find((candidate) =>
      path
        .toLowerCase()
        .includes('/' + candidate.split('/').map(encodeURIComponent).join('/').toLowerCase() + '/'),
    );
    if (value) return { url: doc.url, value };
  }
  return undefined;
}

/** A captured page that carries an example value only inside a larger address part. */
function partialCarrier(
  input: JsonValueV1,
  origin: string,
  captures: readonly InterceptedRequest[],
): { url: string; part: string; value: string } | undefined {
  const values = scalarValues(input).filter((value) => value.length > 1);
  for (const doc of captures
    .filter((row) => row.isNavigation && row.method === 'GET' && row.url.startsWith(origin + '/'))
    .reverse()) {
    for (const raw of doc.url.slice(origin.length).split(/[/?&=]/)) {
      let part = raw;
      try {
        part = decodeURIComponent(raw.replace(/\+/g, ' '));
      } catch {
        /* keep the raw part */
      }
      const value = values.find(
        (candidate) =>
          part.length > candidate.length && part.toLowerCase().includes(candidate.toLowerCase()),
      );
      if (value) return { url: doc.url, part, value };
    }
  }
  return undefined;
}

const WHOLE_PARTS =
  'A saved read fills only whole path segments or query values from caller inputs. Either find an address ' +
  "on this site where each input appears whole (the site's own search or filter control often produces one), or make " +
  'the changing parts the caller inputs: abort this session and start a new one whose args and public_read_examples ' +
  'carry them as whole values.';

function noTemplateStep(
  evidence: OrderedReadEvidence,
  input: OrderedReadEvidenceInput,
  urls: readonly string[],
): string {
  const redirects = unfollowedRedirects(input.captures, urls).slice(0, 3);
  if (redirects.length) {
    return (
      'The example pages were reached by redirects Klura does not follow: ' +
      redirects.join('; ') +
      '. A saved read requests the address built from the caller inputs and follows at most one redirect, ' +
      'and only to the same address with new query pairs appended. Pass `address` with an address on this site ' +
      'that answers each input directly, each caller input as a whole {{name}} path segment or query value, ' +
      'or abort this session and say which redirect blocked the read.'
    );
  }
  const examples = evidence.examples.map((row) => row.input);
  const parts = uncarriedParts(input.order.origin, urls, examples).slice(0, 3);
  if (!parts.length) {
    // An input with one value in every example cannot be told apart from a fixed part of the
    // address.
    const records = examples.filter(
      (example): example is Record<string, JsonValueV1> =>
        example !== null && typeof example === 'object' && !Array.isArray(example),
    );
    const constant =
      records.length === examples.length && records.length > 1
        ? Object.keys(records[0] ?? {}).filter((name) =>
            records.every((record) => isDeepStrictEqual(record[name], records[0]?.[name])),
          )
        : [];
    if (constant.length) {
      return (
        `Input ${constant.map((name) => '`' + name + '`').join(', ')} has the same value in every example, so Klura ` +
        'cannot tell where it sits in the address. Pass `address` with each caller input as a whole {{name}} path ' +
        'segment or query value, or use examples whose values differ for every input.'
      );
    }
    return (
      'The example addresses share no template. Pass `address` with each caller input as a whole {{name}} path ' +
      'segment or query value.'
    );
  }
  return (
    'The example addresses share no template: ' +
    parts.map((values) => values.map((value) => JSON.stringify(value)).join(' / ')).join('; ') +
    ' changes between the examples and is not one whole caller input. ' +
    WHOLE_PARTS
  );
}

function unkeptPreviewStep(problem: { url: string; reason: string; capture?: boolean }): string {
  // How the page was loaded is not something a rewritten reader changes.
  if (problem.capture) {
    return (
      `The last reader preview on ${problem.url} was not kept as evidence: ${problem.reason}. That is about how ` +
      'the page was loaded, not about the reader, so rewriting the reader will not change it. Open the page again ' +
      "with perform_action navigate (Klura clears the site's cookies first) and preview once more. If the same " +
      'reason returns, this page cannot be read anonymously: read the data from the request that delivers it ' +
      '(get_network_log), or abort and say which page it was.'
    );
  }
  return (
    `The last reader preview on ${problem.url} was not kept as evidence: ${problem.reason} Correct the reader and ` +
    'preview it again with js_eval keep_read_draft:true for each example, then call save_strategy with only platform, ' +
    'capability and session_id.'
  );
}

/** Why one example's capture cannot be used, and what changes that. */
function unusableStep(
  evidence: OrderedReadEvidence,
  index: number,
  captures: readonly InterceptedRequest[],
): string {
  const row = evidence.examples[index];
  if (!row) return '';
  const redirect =
    row.capture === 'not_ok' && row.address
      ? redirectShapeProblem(captures, row.address)
      : undefined;
  if (redirect)
    return (
      `Example ${index + 1} cannot be read from its address: ${redirect}. Use an address the site answers ` +
      'directly, or one it redirects only by appending query pairs.'
    );
  const why: Record<Exclude<CaptureState, 'captured' | 'missing'>, string> = {
    credentialed:
      'was sent with site cookies or answered from the browser cache; open it again with perform_action ' +
      'navigate, which clears both',
    not_ok: `answered HTTP ${String(row.status ?? '')}; choose an example that exists or the address it redirects to`,
    clipped:
      'was clipped during capture: the document is larger than a capture keeps. Retain only its rows, with no ' +
      'page visit: get_network_log({"session_id":"<session>","public_read_urls":' +
      JSON.stringify(evidence.examples.map((example) => example.address ?? '')) +
      ',"public_read_rows":{"collection":"items","container":"main","links":"a.title","url_field":"url",' +
      '"label_field":"title","detail_fields":{},"cards":{"row":"div.card","fields":{"price":{"selector":"span.price"}}}}}) ' +
      "— replace main, a.title, div.card and span.price with this page's own selectors (a tag with at most one " +
      '#id, .class or [attribute]). A page that publishes its rows in a JSON script uses public_read_json_rows instead',
    encoded: 'was recorded as base64, not as a document',
  };
  return `Example ${index + 1} (${row.address ?? ''}) ${why[row.capture as keyof typeof why]}.`;
}

function nextStep(
  evidence: OrderedReadEvidence,
  input: OrderedReadEvidenceInput,
  urls: readonly string[],
): string {
  // An encoded example value never matches its own address: say that before anything else.
  for (const [index, row] of evidence.examples.entries()) {
    const plain = decodedInput(row.input);
    const address = row.address ?? input.rowUrls?.[index];
    if (
      plain !== undefined &&
      (addressCarrying(plain, input.order.origin, input.captures) !== undefined ||
        (address !== undefined && addressCarriesInput(address, input.order.origin, plain)))
    ) {
      return (
        `Example ${index + 1} (${JSON.stringify(row.input)}) is URL-encoded, and its page address carries the plain ` +
        'text. Caller inputs are plain text that Klura encodes: abort this session and start a new one with ' +
        `${JSON.stringify(plain)} style values in args and public_read_examples.`
      );
    }
  }
  // Addresses that cannot share a template are not worth opening one by one.
  if (
    !evidence.address.template &&
    urls.length === evidence.examples.length &&
    urls.length > 1 &&
    !input.address
  ) {
    return noTemplateStep(evidence, input, urls);
  }
  const unopened = evidence.examples.findIndex((row) => row.capture === 'missing');
  const unopenedRow = evidence.examples[unopened];
  if (unopenedRow) {
    const row = unopenedRow;
    if (!row.address && input.previewProblem) return unkeptPreviewStep(input.previewProblem);
    const partly = row.address
      ? undefined
      : partlyPreviewedPage(
          evidence.examples.map((example) => example.input),
          input.order.origin,
          input.captures,
        );
    if (partly) {
      return (
        `The reader on ${partly.url} is previewed for ${partly.done} of ${evidence.examples.length} examples; ` +
        `example ${partly.missing + 1} (${JSON.stringify(evidence.examples[partly.missing]?.input)}) is not. Preview it ` +
        'there: js_eval with keep_read_draft:true and args set to that example. A preview that returns no rows is not ' +
        'kept, because an example needs at least one record: then replace that example with an input that has records ' +
        '(abort this session and start a new one with other args and public_read_examples).'
      );
    }
    const spanning = row.address
      ? undefined
      : segmentSpanner(row.input, input.order.origin, input.captures);
    if (spanning) {
      return (
        `No captured page carries example ${unopened + 1} (${JSON.stringify(row.input)}) whole in its address: ` +
        `${JSON.stringify(spanning.value)} spans several path segments of ${spanning.url}. A saved read fills one whole ` +
        'path segment per caller input. Use one input per segment, with the same number of segments in every example: ' +
        'abort this session and start a new one whose args and public_read_examples are split that way.'
      );
    }
    const partial = row.address
      ? undefined
      : partialCarrier(row.input, input.order.origin, input.captures);
    if (partial) {
      return (
        `No captured page carries example ${unopened + 1} (${JSON.stringify(row.input)}) whole in its address: ` +
        `${partial.url} has ${JSON.stringify(partial.value)} only inside ${JSON.stringify(partial.part)}. ` +
        WHOLE_PARTS
      );
    }
    return row.address
      ? `Open example ${unopened + 1} once with perform_action navigate: ${row.address}`
      : `No captured page carries example ${unopened + 1} (${JSON.stringify(row.input)}) in its address. Open the page ` +
          'that shows it. If one fixed page lists every record and the input only selects rows, write a reader that ' +
          'takes the input as `args` and returns the matching rows, and preview it there once per example: js_eval ' +
          'with keep_read_draft:true and args set to that example.';
  }
  const unusable = evidence.examples.findIndex((row) => row.capture !== 'captured');
  if (unusable >= 0) return unusableStep(evidence, unusable, input.captures);
  if (!evidence.address.template) {
    return noTemplateStep(evidence, input, urls);
  }
  const tried = DERIVED_READERS.filter(
    (reader) => evidence.readers[reader] !== undefined && evidence.readers[reader] !== 'ready',
  );
  const retained = tried.find(
    (reader) => !/^no .* (is|are) retained$/.test(evidence.readers[reader] ?? ''),
  );
  if (retained)
    return `The ${retained} reader is retained but not complete: ${evidence.readers[retained] ?? ''}`;
  if (input.previewProblem) return unkeptPreviewStep(input.previewProblem);
  const cheapest = input.reader ?? cheapestReader(input.captures, urls);
  return (
    `Every example is captured and no reader is retained. Retain one: ${HOW_TO_RETAIN[cheapest]}. Then call ` +
    'save_strategy again with only platform, capability and session_id.'
  );
}

export function orderedReadEvidence(given: OrderedReadEvidenceInput): OrderedReadDerivation {
  // A document reached by one redirect that only appended query pairs stands
  // for the address that was requested: the template is built on that address.
  const input = { ...given, captures: followAppendedQueryRedirects(given.captures) };
  const { order, captures } = input;
  const examples = order.examples[order.capability] ?? [];
  const fixedPage = input.address ? undefined : fixedReaderPage(examples, order.origin, captures);
  const found = fixedPage ? examples.map(() => fixedPage) : exampleAddresses(input, examples);
  const urls = found.filter((url): url is string => url !== undefined);
  let template = input.address ?? fixedPage;
  let problem: string | undefined;
  if (!template) {
    if (urls.length !== examples.length) problem = 'not every example has a captured page address';
    else template = inferObservedPageUrl(order.origin, urls, examples);
    if (!template && !problem) {
      problem =
        'the example addresses differ in more than the caller inputs, or share no fixed path segment';
    }
  }
  const evidence: OrderedReadEvidence = {
    address: template ? { template } : { problem },
    examples: examples.map((example, index) => ({
      input: example,
      ...(found[index] ? { address: found[index] } : {}),
      ...captureState(captures, found[index]),
    })),
    readers: {},
    next_step: '',
  };
  let derived: OrderedReadDerivation['derived'];
  if (template) {
    // A fixed page is evidence for the expression reader only: no other reader takes args.
    const fallback: readonly DerivedReader[] = fixedPage ? ['expression'] : DERIVED_READERS;
    for (const reader of input.reader ? [input.reader] : fallback) {
      const retained = rowsFor(reader, input, urls);
      if ('missing' in retained) {
        evidence.readers[reader] = retained.missing;
        continue;
      }
      try {
        const built = discoverObservedPage(order, template, captures, retained.rows);
        evidence.readers[reader] = 'ready';
        derived ??= { ...built, address: template, reader, rows: retained.rows };
      } catch (error) {
        evidence.readers[reader] = readerProblem(error);
      }
    }
  }
  if (derived) {
    evidence.ready = { reader: derived.reader, address: derived.address };
    evidence.next_step = 'Call save_strategy with only platform, capability and session_id.';
  } else {
    evidence.next_step = nextStep(evidence, input, urls);
  }
  return { evidence, ...(derived ? { derived } : {}) };
}

export function evidenceRejection(evidence: OrderedReadEvidence): string {
  return (
    'invalid_strategy: evidence_incomplete — ' +
    evidence.next_step +
    '\n' +
    JSON.stringify(evidence)
  );
}
