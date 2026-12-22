import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { JsonValueV1 } from '../public/contracts/json';
import { load } from '../html/document-query';
import type { InterceptedRequest } from '../drivers/types/network';
import type { Session } from '../drivers/types/session';
import {
  containsCredential,
  isSecretLeafKey,
  REDACTED_CREDENTIAL_VALUE,
} from '../gate/credential-secrets';
import { captureBodyWasClipped } from './captured-body';
import { publicDocumentProblem } from './public-read-rows';

type RetainedScalar = string | number;
export type RetainedData = Record<string, RetainedScalar | Array<Record<string, RetainedScalar>>>;
export interface RetainedDocumentObservation {
  id: string;
  body_sha256: string;
  data: RetainedData;
  /** One preview per caller input, for a reader that takes the input as `args`
   *  on a page whose address does not carry it. */
  previews?: Array<{ input: JsonValueV1; data: RetainedData }>;
}

const MAX_RETAINED_ROWS = 256;
const MAX_INPUT_PREVIEWS = 5;

// Only keep bounded scalar fields that also occur in the original public HTML.
// DOM mutations, unrelated browser state and generated values cannot establish a fixture.
export function retainedCaptureProblem(doc: InterceptedRequest | undefined): string | undefined {
  // A retained reader is checked against the original HTML the anonymous
  // request returned; a cookie that response sets does not make it personal.
  const problem = publicDocumentProblem(doc);
  if (problem) return problem;
  if (doc?.documentCredentialHeaders !== 'absent')
    return 'anonymous document headers were not confirmed';
  if (
    doc.responseBodyFormat !== 'text' ||
    typeof doc.responseBody !== 'string' ||
    !doc.responseBody.length ||
    doc.responseBody.length > 1_000_000 ||
    captureBodyWasClipped(doc)
  )
    return 'the complete bounded HTML was unavailable';
}

const fieldName = (name: string): boolean =>
  /^[a-zA-Z]\w{0,63}$/.test(name) &&
  !['prototype', 'constructor'].includes(name) &&
  !isSecretLeafKey(name);
const publicScalar = (value: unknown): value is RetainedScalar =>
  typeof value === 'string'
    ? Boolean(value.trim()) &&
      value.length <= 512 &&
      !value.includes(REDACTED_CREDENTIAL_VALUE) &&
      !containsCredential(value)
    : Number.isSafeInteger(value);

/** Every scalar the reader returned, or undefined when the shape is not a
 *  bounded record of scalars and at most one bounded list of such records. */
function retainedScalars(result: unknown): RetainedScalar[] | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return;
  const entries = Object.entries(result);
  if (!entries.length || entries.length > 16 || !entries.every(([name]) => fieldName(name))) return;
  const scalars: RetainedScalar[] = [];
  let lists = 0;
  for (const [, value] of entries) {
    if (!Array.isArray(value)) {
      if (!publicScalar(value)) return;
      scalars.push(value);
      continue;
    }
    if (++lists > 1 || !value.length || value.length > MAX_RETAINED_ROWS) return;
    for (const row of value as unknown[]) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return;
      const cells = Object.entries(row);
      if (
        !cells.length ||
        cells.length > 16 ||
        !cells.every(([name, cell]) => fieldName(name) && publicScalar(cell))
      )
        return;
      scalars.push(...cells.map(([, cell]) => cell as RetainedScalar));
    }
  }
  return scalars;
}

const normalize = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** Scalars published in the document's data scripts (JSON-LD, application/json).
 *  They are document content, not executable script, and are read as data. */
function publishedDataValues(html: ReturnType<typeof load>): Set<string> {
  const values = new Set<string>();
  const visit = (value: unknown, depth: number): void => {
    if (values.size > 50_000 || depth > 32) return;
    if (typeof value === 'string' || typeof value === 'number')
      values.add(normalize(String(value)));
    else if (Array.isArray(value)) for (const item of value) visit(item, depth + 1);
    else if (value && typeof value === 'object')
      for (const item of Object.values(value)) visit(item, depth + 1);
  };
  html('script[type="application/ld+json"],script[type="application/json"]').each((_, node) => {
    try {
      visit(JSON.parse(html(node).text()), 0);
    } catch {
      /* not JSON: not data */
    }
  });
  return values;
}

/** Values the markup publishes in attributes a reader shows: link and image
 *  addresses (also resolved against the document), times, titles and labels. */
function attributeValues(html: ReturnType<typeof load>, base: string | undefined): Set<string> {
  const values = new Set<string>();
  html('[href],[src],[datetime],[title],[alt],[content],[aria-label]').each((_, node) => {
    for (const name of ['href', 'src', 'datetime', 'title', 'alt', 'content', 'aria-label']) {
      const value = html(node).attr(name);
      if (typeof value !== 'string' || !value.trim()) continue;
      values.add(normalize(value));
      if ((name === 'href' || name === 'src') && base && URL.canParse(value, base))
        values.add(new URL(value, base).href);
      if (values.size > 50_000) return;
    }
  });
  return values;
}

/** The first returned value the captured document does not contain, if any. */
function missingDocumentValue(
  body: string,
  scalars: readonly RetainedScalar[],
  base?: string,
): RetainedScalar | undefined {
  const html = load(body);
  const published = publishedDataValues(html);
  for (const value of attributeValues(html, base)) published.add(value);
  html('script,style,noscript,template').remove();
  const text = normalize(html.root().text());
  return scalars.find((value) => {
    const wanted = normalize(String(value));
    return !text.includes(wanted) && !published.has(wanted);
  });
}

export function observeRetainedDocument(
  doc: InterceptedRequest | undefined,
  id: string,
  result: unknown,
): RetainedDocumentObservation | undefined {
  if (!doc || retainedCaptureProblem(doc) || typeof doc.responseBody !== 'string') return;
  const scalars = retainedScalars(result);
  if (!scalars || missingDocumentValue(doc.responseBody, scalars, doc.url) !== undefined) return;
  return {
    id,
    body_sha256: createHash('sha256').update(doc.responseBody).digest('hex'),
    data: structuredClone(result) as RetainedData,
  };
}

/** Names the first returned value that is not public text or an integer. */
function unfitValue(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const describe = (value: unknown): string => {
    if (value === null) return 'null';
    if (value === '') return 'an empty string';
    if (Array.isArray(value)) return 'a list';
    if (typeof value === 'object') return 'an object';
    if (typeof value === 'string') return 'text that is too long or holds a credential';
    return 'a ' + typeof value;
  };
  const advice =
    ' Each value must be non-empty text or an integer: leave a field out of a row when it has no value there, ' +
    'and return text as the document shows it.';
  for (const [name, value] of Object.entries(result)) {
    if (!Array.isArray(value)) {
      if (!publicScalar(value)) return `Field \`${name}\` is ${describe(value)}.` + advice;
      continue;
    }
    for (const [index, row] of value.entries()) {
      if (!row || typeof row !== 'object' || Array.isArray(row))
        return `Row ${index + 1} of \`${name}\` is ${describe(row)}, not a record.` + advice;
      for (const [cell, cellValue] of Object.entries(row as Record<string, unknown>)) {
        if (!publicScalar(cellValue))
          return (
            `Row ${index + 1} of \`${name}\` has \`${cell}\` as ${describe(cellValue)}.` + advice
          );
      }
    }
  }
  return undefined;
}

/** Why a preview on a captured public document was not retained as evidence. */
export function retainedResultProblem(
  doc: InterceptedRequest | undefined,
  result: unknown,
): string {
  if (Array.isArray(result)) {
    return (
      'The reader returned a bare list. Return one object with the list under a name, for example ' +
      '({items: [...]}); each row holds named text or integer fields.'
    );
  }
  if (
    result &&
    typeof result === 'object' &&
    Object.values(result).some((value) => Array.isArray(value) && !value.length)
  ) {
    return (
      'The reader returned no rows for this example. An example is evidence only when it has at least one record: ' +
      'use an example input that has records (a current date range, an existing category), replacing the example if needed.'
    );
  }
  const scalars = retainedScalars(result);
  if (!scalars) {
    const unfit = unfitValue(result);
    if (unfit) return unfit;
    return (
      'A retained reader returns one object of named public text or integer fields, with at most one list of such ' +
      'records under a name (up to 256 rows of up to 16 fields, no empty, null or nested values).'
    );
  }
  const missing =
    typeof doc?.responseBody === 'string'
      ? missingDocumentValue(doc.responseBody, scalars, doc.url)
      : undefined;
  return missing === undefined
    ? 'The document could not be checked against the returned values.'
    : 'The returned value ' +
        JSON.stringify(String(missing).slice(0, 80)) +
        ' does not occur in the captured document: ' +
        'neither in its visible text, its link, image, time or label attributes, nor its JSON-LD or JSON data scripts. ' +
        // The preview read it from the live page, so the page added it after
        // the document loaded. Rewriting the reader cannot change that.
        'The live page shows it, so the page builds it with JavaScript after the document loads, and a reader of the ' +
        'document cannot return it. Find the request that delivers these rows with get_network_log and read that ' +
        'response instead (a fetch strategy with public_read for a public GET), or return values the document itself publishes.';
}

const observations = new WeakMap<
  Session,
  Map<string, { order: string; time: number; sample: RetainedDocumentObservation }>
>();
export function rememberRetainedDocument(
  session: Session,
  doc: InterceptedRequest,
  sample: RetainedDocumentObservation,
  input?: JsonValueV1,
): void {
  const time = doc.timestamp;
  if (!session.publicReadOrderKey || typeof time !== 'number' || !Number.isFinite(time)) return;
  const rows: NonNullable<ReturnType<typeof observations.get>> =
    observations.get(session) ??
    new Map<string, { order: string; time: number; sample: RetainedDocumentObservation }>();
  if (input !== undefined) {
    // Previews of one reader on one unchanged document accumulate per input.
    const prior = rows.get(doc.url);
    const kept =
      prior &&
      prior.order === session.publicReadOrderKey &&
      prior.time === time &&
      prior.sample.id === sample.id &&
      prior.sample.body_sha256 === sample.body_sha256
        ? (prior.sample.previews ?? [])
        : [];
    sample = {
      ...sample,
      previews: [
        ...kept.filter((preview) => !isDeepStrictEqual(preview.input, input)),
        { input: structuredClone(input), data: sample.data },
      ].slice(-MAX_INPUT_PREVIEWS),
    };
  }
  rows.set(doc.url, { order: session.publicReadOrderKey, time, sample });
  if (rows.size > 5) {
    const oldest = rows.keys().next();
    if (!oldest.done) rows.delete(oldest.value);
  }
  observations.set(session, rows);
}
export function retainedDocumentForCapture(
  session: Session,
  doc: InterceptedRequest,
): RetainedDocumentObservation | undefined {
  const row = observations.get(session)?.get(doc.url);
  if (
    row &&
    row.order === session.publicReadOrderKey &&
    row.time === doc.timestamp &&
    !session.originBlockedObservations?.length &&
    (!session.identity || session.identity === 'default') &&
    doc.isNavigation &&
    doc.documentCredentialHeaders === 'absent' &&
    !retainedCaptureProblem(doc)
  )
    return row.sample;
}

/** `capture` marks a problem with how the page was loaded (a cookie, a
 *  credential header, a clipped body) rather than with what the reader returned. */
export interface PreviewProblem {
  url: string;
  reason: string;
  capture?: boolean;
}
const previewProblems = new WeakMap<Session, PreviewProblem>();
/** Why the newest ordered preview was not kept, so a save can repeat the reason. */
export function rememberPreviewProblem(
  session: Session,
  problem: PreviewProblem | undefined,
): void {
  if (problem) previewProblems.set(session, problem);
  else previewProblems.delete(session);
}
export function previewProblem(session: Session): PreviewProblem | undefined {
  return previewProblems.get(session);
}
