import type { CaptureEvent, HttpRequestPayload } from '../working-dir/schema';
// Private observations from a live, anonymous public document. These values
// describe discovery. They are never a replacement for an installed call.
import type { Session } from '../drivers/types/session';
import type { BrowserDriver } from '../drivers/interface';
import type { InterceptedRequest } from '../drivers/types/network';
import {
  containsCredential,
  isSecretLeafKey,
  REDACTED_CREDENTIAL_VALUE,
} from '../gate/credential-secrets';
import {
  parseBoundedRecord,
  parseJsonPointer,
  type JsonPointerV1,
} from '../public/contracts/common';
import { parseStrictJson, type JsonValueV1 } from '../public/contracts/json';
import { resolveJsonPointer } from '../public/contracts/value-expression';
import type { PublicReadOrder } from '../working-dir/public-read-order';
import { responseSetCookie } from './captured-body';

export interface ObservedPublicFields {
  example_index: number;
  script_index: number;
  fields: Record<string, string>;
  values: Record<string, JsonValueV1>;
}

export interface PageFieldObservation extends ObservedPublicFields {
  url: string;
  requestTime: number;
}

interface FieldSelection {
  url: string;
  example_index: number;
  script_index: number;
  fields: Record<string, JsonPointerV1>;
}

export interface ArchivedPublicFields extends FieldSelection {
  source: 'archived_json_ld';
  values: Record<string, JsonValueV1>;
}

export interface LivePublicFields extends FieldSelection {
  source: 'live_json_ld';
  values: Record<string, JsonValueV1>;
}

interface FieldBlockHint {
  multiple: boolean;
  uniqueIndex: number | undefined;
  hint: string;
}

export interface PublicDocumentFieldChoices {
  url: string;
  example_index: number;
  choices: Array<{ script_index: number; pointers: string[] }>;
  next_step: string;
}

type EligibleRequest = InterceptedRequest & { timestamp: number };

function eligible(request: InterceptedRequest, origin: string): request is EligibleRequest {
  const url = URL.canParse(request.url) ? new URL(request.url) : undefined;
  return (
    url?.origin === origin &&
    !url.username &&
    !url.password &&
    !url.hash &&
    ![...url.searchParams.keys()].some(isSecretLeafKey) &&
    request.method === 'GET' &&
    request.isNavigation === true &&
    Number.isFinite(request.timestamp) &&
    request.status === 200 &&
    (request.postData === null || request.postData === undefined) &&
    !request.redirectUrl &&
    // A cookie the response sets is no credential; only an unconfirmed request
    // that may have carried one keeps such a document out.
    (request.documentCredentialHeaders === 'absent' ||
      (!request.documentCredentialHeaders && !responseSetCookie(request))) &&
    !Object.keys(request.headers).some(isSecretLeafKey) &&
    request.responseMimeType === 'text/html'
  );
}

export function fieldsForCapture(
  session: Session,
  request: InterceptedRequest,
): ObservedPublicFields[] {
  if (
    !session.publicReadOrderKey ||
    !session.publicReadOrderOrigin ||
    session.originBlockedObservations?.length ||
    (session.identity && session.identity !== 'default') ||
    !eligible(request, session.publicReadOrderOrigin)
  )
    return [];
  return (session.publicPageObservations ?? [])
    .filter((row) => row.requestTime === request.timestamp && row.url === request.url)
    .map(({ url: _url, requestTime: _time, ...observation }) => observation);
}

function fieldSelection(order: PublicReadOrder, value: unknown): FieldSelection {
  const spec = parseBoundedRecord(value, 'public_read_fields', 4);
  if (
    Object.keys(spec).some(
      (key) => !['url', 'example_index', 'script_index', 'fields'].includes(key),
    )
  )
    throw Error('Unknown public_read_fields option.');
  const example = spec.example_index;
  const index = spec.script_index === undefined ? 0 : spec.script_index;
  if (
    typeof example !== 'number' ||
    !Number.isInteger(example) ||
    example < 0 ||
    example >= (order.examples[order.capability]?.length ?? 0) ||
    typeof index !== 'number' ||
    !Number.isInteger(index) ||
    index < 0 ||
    index > 31
  )
    throw Error('Invalid public example or JSON-LD script index.');
  const paths = Object.entries(parseBoundedRecord(spec.fields, 'public_read_fields.fields', 12));
  if (!paths.length) throw Error('Select at least one published field.');
  const fields = Object.fromEntries(
    paths.map(([name, path]) => {
      if (
        !/^[a-zA-Z]\w{0,63}$/.test(name) ||
        ['constructor', 'prototype'].includes(name) ||
        isSecretLeafKey(name) ||
        typeof path !== 'string' ||
        !path.startsWith('/') ||
        path.length > 256 ||
        path.split('/').some(isSecretLeafKey)
      )
        throw Error('Select a named public field with a nonempty JSON pointer.');
      return [name, parseJsonPointer(path, 'public_read_fields.pointer')];
    }),
  );
  if (typeof spec.url !== 'string' || !URL.canParse(spec.url))
    throw Error('Select the exact open document URL.');
  const target = new URL(spec.url);
  if (
    target.origin !== order.origin ||
    target.username ||
    target.password ||
    target.hash ||
    [...target.searchParams.keys()].some(isSecretLeafKey)
  )
    throw Error('Expected an anonymous document from the current public order.');
  return { url: target.href, example_index: example, script_index: index, fields };
}

export function archivedPublicFields(order: PublicReadOrder, value: unknown): ArchivedPublicFields {
  const selection = fieldSelection(order, value);
  const doc = order.captures().find((r) => r.url === selection.url);
  const recorded = (doc?.observed_public_fields ?? []).filter(
    (r) => r.example_index === selection.example_index,
  );
  let sample = recorded.find((r) => r.script_index === selection.script_index);
  if ((value as { script_index?: number }).script_index === undefined) {
    const matching = recorded.filter((r) =>
      Object.values(selection.fields).every((pointer) => Object.values(r.fields).includes(pointer)),
    );
    if (matching.length > 1)
      throw Error('More than one recorded block matches. Specify script_index.');
    if (matching.length === 1) sample = matching[0];
  }
  if (!sample) throw Error('No fields recorded for this document, example and script.');
  const values = Object.fromEntries(
    Object.entries(selection.fields).map(([name, pointer]) => {
      const source = Object.keys(sample.fields).find((key) => sample.fields[key] === pointer);
      if (source === undefined)
        throw Error('The stored observation does not contain the selected pointer.');
      const observed = sample.values[source];
      if (observed === undefined)
        throw Error('The stored observation does not contain the selected pointer.');
      return [name, observed];
    }),
  );
  return { source: 'archived_json_ld', ...selection, script_index: sample.script_index, values };
}

// A failed selection can identify another published block without returning
// its content. Only indexes into caller-supplied field names leave the page.
async function fieldBlockHint(
  driver: BrowserDriver,
  session: Session,
  url: string,
  fields: Record<string, string>,
): Promise<FieldBlockHint | undefined> {
  const names = Object.keys(fields);
  const paths = Object.values(fields).map((pointer) =>
    pointer
      .slice(1)
      .split('/')
      .map((token) => token.replace(/~1/g, '/').replace(/~0/g, '~')),
  );
  const expression = `(() => {
    const blocks = document.querySelectorAll('script[type="application/ld+json"]');
    const paths = ${JSON.stringify(paths)};
    const matches = [];
    let budget = 262144;
    let complete = blocks.length <= 32;
    for (let index=0; index < Math.min(blocks.length,32); index++) {
      const text = blocks[index].textContent;
      if (!text) continue;
      if (text.length > 65536 || text.length > budget) { complete = false; continue; }
      budget -= text.length;
      let record;
      try { record = JSON.parse(text); } catch { continue; }
      const found = [];
      paths.forEach((tokens, field) => {
        let value = record;
        for (const token of tokens) {
          if (value === null || typeof value !== 'object' || !Object.hasOwn(value,token) ||
              (Array.isArray(value) && !/^(0|[1-9][0-9]*)$/.test(token))) return;
          value = value[token];
        }
        found.push(field);
      });
      if (found.length) matches.push({index,found});
    }
    return {url:location.href,matches,complete};
  })()`;
  const raw = (await driver.evaluateExpression(session, expression, { timeoutMs: 5000 })) as {
    url?: string;
    complete?: boolean;
    matches?: Array<{ index: number; found: number[] } | null | undefined>;
  } | null;
  if (raw?.url !== url || !Array.isArray(raw.matches)) return;
  const matches = raw.matches
    .slice(0, 32)
    .filter(
      (m): m is { index: number; found: number[] } =>
        !!m &&
        Number.isInteger(m.index) &&
        m.index >= 0 &&
        m.index < 32 &&
        Array.isArray(m.found) &&
        m.found.length > 0 &&
        m.found.length <= names.length &&
        m.found.every((f) => Number.isInteger(f) && f >= 0 && f < names.length),
    );
  if (!matches.length) return;
  const full = matches.filter((m) => new Set(m.found).size === names.length);
  const hints = [...matches]
    .sort((a, b) => b.found.length - a.found.length || a.index - b.index)
    .slice(0, 3)
    .map((m) => `script_index ${m.index} has ${m.found.map((f) => names[f]).join(', ')}`);
  return {
    multiple: full.length > 1,
    uniqueIndex: raw.complete === true && full.length === 1 ? full[0]?.index : undefined,
    hint:
      ` On this page: ${hints.join('. ')}` +
      '. Select the intended record and confirm the remaining paths.',
  };
}

/** Give a fresh full-link order the field paths on its open public document.
 * The model chooses the requested outputs; this hint carries no field values
 * and creates no durable observation or evidence for saving. */
export async function publicDocumentFieldChoices(
  session: Session,
  driver: BrowserDriver,
  order: PublicReadOrder,
  url: string,
): Promise<PublicDocumentFieldChoices | undefined> {
  if (
    session.publicReadOrderKey !== order.key ||
    session.publicReadOrderOrigin !== order.origin ||
    session.platform !== order.platform ||
    session.graph !== 'discover' ||
    (session.identity && session.identity !== 'default') ||
    session.originBlockedObservations?.length
  )
    return;
  const examples = order.examples[order.capability] ?? [];
  const index = examples.findIndex(
    (example) =>
      example &&
      typeof example === 'object' &&
      !Array.isArray(example) &&
      Object.keys(example).length === 1 &&
      Object.values(example)[0] === url,
  );
  if (index < 0) return;
  const current = (): Promise<InterceptedRequest | undefined> =>
    latestNavigation(driver, session, url);
  const before = await current();
  if (!before || !eligible(before, order.origin) || (await driver.getUrl(session)) !== url) return;
  const response = (await driver.evaluateExpression(
    session,
    `(() => {
    const blocks = [];
    let remaining = 65536;
    for (const node of document.querySelectorAll('script[type="application/ld+json"]')) {
      if (blocks.length >= 8) break;
      const text = !node.hasAttribute('src') && node.textContent;
      blocks.push(text && text.length <= remaining ? text : null);
      if (blocks[blocks.length-1]) remaining -= text.length;
    }
    return { url:location.href, blocks };
  })()`,
    { timeoutMs: 1000 },
  )) as { url?: string; blocks?: unknown[] } | null;
  const after = await current();
  if (
    !response ||
    response.url !== url ||
    !Array.isArray(response.blocks) ||
    response.blocks.length > 8 ||
    !after ||
    !eligible(after, order.origin) ||
    after.timestamp !== before.timestamp ||
    (await driver.getUrl(session)) !== url ||
    session.originBlockedObservations?.length
  )
    return;
  const choices: PublicDocumentFieldChoices['choices'] = [];
  for (const [script_index, text] of response.blocks.entries()) {
    if (typeof text !== 'string' || text.includes(REDACTED_CREDENTIAL_VALUE)) continue;
    let block;
    try {
      block = parseStrictJson(text, 'published JSON-LD', 65536, 20);
    } catch {
      continue;
    }
    if (!block || typeof block !== 'object' || Array.isArray(block) || containsCredential(block))
      continue;
    const pointers = Object.keys(block)
      .filter(
        (key) =>
          /^[a-zA-Z]\w{0,63}$/.test(key) &&
          !['prototype', 'constructor'].includes(key) &&
          !isSecretLeafKey(key),
      )
      .slice(0, 16)
      .map((key) => `/${key}`);
    if (pointers.length) choices.push({ script_index, pointers });
  }
  if (choices.length)
    return {
      url,
      example_index: index,
      choices,
      next_step:
        'Select the requested fields with get_network_log(public_read_fields) while this document is open. Use each requested output name as a key and the corresponding observed pointer as its value.',
    };
}

export async function observePublicFields(
  session: Session,
  driver: BrowserDriver,
  order: PublicReadOrder,
  value: unknown,
): Promise<LivePublicFields> {
  if (
    session.publicReadOrderKey !== order.key ||
    session.platform !== order.platform ||
    session.publicReadOrderOrigin !== order.origin ||
    session.graph !== 'discover' ||
    session.originBlockedObservations?.length ||
    (session.identity && session.identity !== 'default')
  )
    throw Error('Field observations require the active anonymous discovery order.');
  const {
    url: target,
    example_index: example,
    script_index: requestedIndex,
    fields,
  } = fieldSelection(order, value);
  const url = await driver.getUrl(session);
  if (url !== target)
    throw Error(
      'The requested document is not the current page. Check the navigation result before recording its fields.',
    );
  const current = (): Promise<InterceptedRequest | undefined> =>
    latestNavigation(driver, session, url);
  const request = await current();
  if (!request || !eligible(request, order.origin) || session.domNavigations?.at(-1)?.url !== url) {
    throw Error(
      'The active page has no matching successful anonymous HTML navigation' +
        (request && responseSetCookie(request) && !request.documentCredentialHeaders
          ? ': its response sets cookies and the browser did not confirm that the request carried none. ' +
            'Navigate to the address again with perform_action so the request is recorded.'
          : '.'),
    );
  }
  // Only the validated integer is inserted into this fixed, main-frame reader.
  // The tool never accepts JavaScript, follows a link or fetches a URL.
  let index = requestedIndex;
  const implicit = (value as { script_index?: number }).script_index === undefined;
  const blocks = implicit
    ? await fieldBlockHint(driver, session, url, fields).catch(() => undefined)
    : undefined;
  if (blocks?.uniqueIndex !== undefined) index = blocks.uniqueIndex;
  else if (blocks && blocks.hint && blocks.multiple)
    throw Error(
      'More than one JSON-LD record matches the selected fields. Specify script_index.' +
        blocks.hint,
    );
  const expression = `(() => {
    const node = document.querySelectorAll('script[type="application/ld+json"]')[${index}];
    const text = node?.textContent;
    return typeof text === 'string' && text.length <= 65536 ? { url:location.href, text } : null;
  })()`;
  const raw = (await driver.evaluateExpression(session, expression, { timeoutMs: 5000 })) as {
    url?: string;
    text?: unknown;
  } | null;
  if (!raw || raw.url !== url || typeof raw.text !== 'string')
    throw Error('No bounded JSON-LD document at the selected index on this page.');
  const json = parseStrictJson(raw.text, 'published JSON-LD', 65536, 20);
  if (raw.text.includes(REDACTED_CREDENTIAL_VALUE) || containsCredential(json)) {
    throw Error('Credential-bearing structured data cannot be retained as a public observation.');
  }
  let values: Record<string, JsonValueV1>;
  try {
    values = Object.fromEntries(
      Object.entries(fields).map(([name, pointer]) => [
        name,
        resolveJsonPointer(json, pointer, 'public_read_fields'),
      ]),
    );
  } catch (error) {
    const hint = (
      blocks ??
      (!implicit
        ? await fieldBlockHint(driver, session, url, fields).catch(() => undefined)
        : undefined)
    )?.hint;
    if (hint && error instanceof Error) throw Error(error.message + hint, { cause: error });
    throw error;
  }
  const serialized = JSON.stringify(values);
  if (Buffer.byteLength(serialized) > 4096)
    throw Error('The observed fields exceed 4096 bytes. Select narrower paths.');
  const latest = await current();
  if (
    !latest ||
    !eligible(latest, order.origin) ||
    latest.timestamp !== request.timestamp ||
    (await driver.getUrl(session)) !== url ||
    session.originBlockedObservations?.length
  )
    throw Error('The public document changed while reading its fields.');
  const observation = { example_index: example, script_index: index, fields, values };
  const other = (session.publicPageObservations ?? []).filter(
    (row) => row.example_index !== example || row.url !== url || row.script_index !== index,
  );
  if (other.filter((row) => row.example_index === example).length >= 6)
    throw Error('This session already holds six document observations for this example.');
  session.publicPageObservations = [
    ...other,
    { ...observation, url, requestTime: request.timestamp },
  ];
  return { source: 'live_json_ld', url, ...observation };
}

/** Coverage describes observations of the same named output fields. It does
 * not certify a result or merge stores that happen to match the same town. */
export function pendingFieldExamples(
  order: PublicReadOrder,
  events: CaptureEvent[],
  fields: Record<string, string>,
): number[] {
  const documents = new Map(
    order.captures().map((doc) => [doc.url, doc.observed_public_fields ?? []]),
  );
  for (const event of events) {
    if (event.kind !== 'http_request') continue;
    const doc = event.payload as HttpRequestPayload;
    if (doc.isNavigation) documents.set(doc.url, doc.observed_public_fields ?? []);
  }
  const observed = new Set<number>();
  for (const samples of documents.values()) {
    for (const sample of samples) {
      if (
        Object.entries(fields).every(
          ([name, pointer]) =>
            sample.fields[name] === pointer && Object.hasOwn(sample.values, name),
        )
      )
        observed.add(sample.example_index);
    }
  }
  return (order.examples[order.capability] ?? []).flatMap((_, index) =>
    observed.has(index) ? [] : [index],
  );
}

async function latestNavigation(
  driver: BrowserDriver,
  session: Session,
  url: string,
): Promise<InterceptedRequest | undefined> {
  return (await driver.getInterceptedRequests(session))
    .filter((r) => r.isNavigation && r.url === url)
    .at(-1);
}
