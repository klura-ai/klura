import {
  observeRetainedDocument,
  retainedCaptureProblem,
  type RetainedData,
} from '../../response/retained-document';
import { readDrafts } from '../../working-dir/read-draft';
import { documentPattern } from './document-pattern';
import { encodeLowercasePathSegment } from '../../utils/url-segment';
import { documentScope, resolveDocumentUrl } from '../../execution/document-url';
import { jsonRowsReader } from '../../response/published-json-rows';
import { directoryInput, directoryTerm } from '../../response/public-directory';
import { parseObservedRows } from '../../response/public-read-rows';
import { followAppendedQueryRedirects } from '../../response/captured-body';
import { observedListReader } from './discovered-list';
import type { JsonValueV1 } from '../../public/contracts/json';
// Discovery can authorize a fixed single-document reader. Additional detail
// requests run only under an existing reviewed browser contract.
import { isDeepStrictEqual } from 'node:util';
import type { InterceptedRequest } from '../../drivers/types/network';
import {
  parseBrowserResourcePolicy,
  browserRouteMatches,
  type BrowserRouteMatcherV1,
} from '../../consumer/execution/public-browser/resource-policy';

import { isSecretLeafKey } from '../../gate/credential-secrets';
import { parseJsonPointer, parseString } from '../../public/contracts/common';
import type { ReadDraftInput } from './saved-read-review';
import type { Strategy } from '../../strategies/skills';
import { validatePlaceholderReferences } from '../../strategies/validate/selectors';
import { validateStrategyShape } from '../../strategies/validate/shape';
import type { PublicReadOrder } from '../../working-dir/public-read-order';
import { discoveredReadReview, namedPublicReadExamples } from './discovered-read';
import { inputSchemaFromParams } from './package-readiness';
import { isHollowRecord, type InferredSchemaV1 } from './outcome-shape';

function reject(reason: string): never {
  throw Error('invalid_strategy: observed_page_url ' + reason);
}

// Suggest a shortcut only when every named input varies and maps unambiguously
// to a whole path segment or query value. Save still validates the template.
export function inferObservedPageUrl(
  origin: string,
  urls: readonly string[],
  examples: readonly JsonValueV1[],
): string | undefined {
  if (urls.length < 2 || urls.length !== examples.length || new Set(urls).size !== urls.length)
    return;
  const records = examples.filter(
    (value): value is Record<string, JsonValueV1> =>
      value !== null && typeof value === 'object' && !Array.isArray(value),
  );
  const [firstRecord] = records;
  const [firstUrl] = urls;
  if (records.length !== examples.length || !firstRecord || firstUrl === undefined) return;
  const names = Object.keys(firstRecord);
  if (
    !names.length ||
    names.some((name) => !/^[A-Za-z]\w{0,63}$/.test(name) || isSecretLeafKey(name)) ||
    records.some(
      (record) =>
        Object.keys(record).length !== names.length ||
        names.some(
          (name) =>
            !Object.hasOwn(record, name) ||
            (typeof record[name] === 'string'
              ? /[\uD800-\uDFFF]/u.test(record[name])
              : !Number.isSafeInteger(record[name])),
        ),
    )
  )
    return;
  if (
    urls.some(
      (value) =>
        !URL.canParse(value) || new URL(value).origin !== origin || !value.startsWith(origin + '/'),
    )
  )
    return;
  const [name] = names;
  if (
    name &&
    names.length === 1 &&
    records.every((record, i) => record[name] === urls[i]) &&
    documentPattern(origin, urls)
  )
    return '{{' + name + '}}';
  const used = new Set<string>();
  // Query parameters name themselves: the same names in another order are the same address shape.
  const ordered = urls.map((url) => sameQueryOrder(url, firstUrl));
  const parts = ordered.map((url) => url.slice(origin.length).split(/([/?&=])/));
  const first = parts[0];
  if (!first) return;
  if (parts.some((row) => row.length !== first.length)) return;
  const filledSlots = first.map((part, index) => {
    if (parts.every((row) => row[index] === part)) return part;
    if (first[index - 1] !== '/' && first[index - 1] !== '=') return;
    const pathArgument = first[index - 1] === '/' && !first.slice(0, index).includes('?');
    const candidates = names.filter((name) => {
      const values = records.map((record) => String(record[name] as string | number));
      // A query value may spell a space as `+`; a path segment may not.
      const formEncoded = first[index - 1] === '=';
      return (
        values.every(
          (v, i) =>
            parts[i]?.[index] === encodeURIComponent(v) ||
            (formEncoded && parts[i]?.[index] === encodeURIComponent(v).replace(/%20/g, '+')),
        ) ||
        (names.length === 1 &&
          pathArgument &&
          values.every(
            (v, i) =>
              v !== '.' && v !== '..' && parts[i]?.[index] === encodeLowercasePathSegment(v),
          ))
      );
    });
    const [candidate] = candidates;
    if (candidates.length !== 1 || candidate === undefined) return;
    used.add(candidate);
    return `{{${candidate}}}`;
  });
  if (filledSlots.some((part) => part === undefined)) return;
  const slots = filledSlots.filter((part): part is string => part !== undefined);
  // An input with the same value in every example sits in a part that does
  // not change. Place it only where exactly one whole part spells that value.
  for (const name of names.filter((candidate) => !used.has(candidate))) {
    const value = String(firstRecord[name] as string | number);
    if (!records.every((record) => String(record[name] as string | number) === value)) return;
    const places = slots
      .map((part, index) => ({ part, index }))
      .filter(
        ({ part, index }) =>
          (first[index - 1] === '/' || first[index - 1] === '=') &&
          !part.startsWith('{{') &&
          (part === encodeURIComponent(value) ||
            (first[index - 1] === '=' && part === encodeURIComponent(value).replace(/%20/g, '+'))),
      );
    const [place] = places;
    if (places.length !== 1 || !place) return;
    slots[place.index] = `{{${name}}}`;
    used.add(name);
  }
  if (used.size !== names.length) return;
  return origin + slots.join('');
}

/** The single-document navigation policy. `redirected`: the evidence reached
 *  each requested address through one redirect that appended query pairs, so
 *  the rule follows exactly that hop and the budgets count it. */
function documentPolicy(
  origin: string,
  route: BrowserRouteMatcherV1,
  redirected: boolean,
): ReturnType<typeof parseBrowserResourcePolicy> {
  const requests = redirected ? 2 : 1;
  return parseBrowserResourcePolicy(
    {
      egress_rules: [
        {
          rule_id: 'document',
          phase: 'navigation',
          origin,
          methods: ['GET'],
          resource_types: ['document'],
          route,
          max_requests: requests,
          max_encoded_request_body_bytes: 0,
          max_encoded_response_bytes: 1_000_000,
          ...(redirected ? { redirect_appended_query: true } : {}),
        },
      ],
      max_requests_per_browser_task: requests,
      max_encoded_request_body_bytes_per_browser_task: 0,
      max_encoded_response_bytes_per_browser_task: 1_000_000,
      max_proxy_wire_bytes_per_browser_task: 2_000_000,
      max_single_request_body_bytes: 0,
      max_single_response_bytes: 1_000_000,
      service_workers: 'block',
      downloads: 'block',
      popups: 'block',
      websockets: 'block',
      webtransport: 'block',
      webrtc_direct_egress: 'block',
      browser_cache: 'block',
    },
    'observed_page_url.browser_resources',
    false,
    true,
  );
}

export function discoverObservedPage(
  order: PublicReadOrder,
  value: unknown,
  captured: readonly InterceptedRequest[],
  rows?: ObservedPageRows,
): { strategy: Strategy; draft: ReadDraftInput } {
  // A document reached by one redirect that only appended query pairs stands
  // for the requested address (see followAppendedQueryRedirects).
  const documents = followAppendedQueryRedirects(captured);
  const template = parseString(value, 'observed_page_url', 4096);
  const origin = order.origin;
  const direct = /^\{\{([A-Za-z]\w{0,63})\}\}$/.exec(template)?.[1];
  if (
    !direct &&
    (!origin.startsWith('https://') ||
      !template.startsWith(origin + '/') ||
      /[#\\\s]/.test(template))
  )
    return reject('must be an HTTPS page on the ordered origin.');
  const placeholder = /\{\{([a-zA-Z]\w{0,63})\}\}/g;
  const names = [...new Set(Array.from(template.matchAll(placeholder), (m) => m[0].slice(2, -2)))];
  const directory = rows && 'selection' in rows && parseObservedRows(rows.selection).directory;
  if (directory) {
    if (names.length) return reject('requires one fixed shared directory address.');
    names.push(directory.input);
  }
  // A fixed page lists every record and the reader takes the caller inputs as
  // `args`. Only a retained reader can do that: it was previewed per input.
  const fixed = !names.length && Boolean(rows && 'readDraftId' in rows);
  if (fixed) {
    const first = (order.examples[order.capability] ?? [])[0];
    if (first && typeof first === 'object' && !Array.isArray(first))
      names.push(...Object.keys(first));
  }
  if (
    !names.length ||
    names.some(
      (n) =>
        !/^[A-Za-z]\w{0,63}$/.test(n) ||
        isSecretLeafKey(n) ||
        ['constructor', 'prototype'].includes(n),
    )
  )
    return reject(
      'needs named public caller inputs in the address. Put each caller input as a whole {{name}} path ' +
        'segment or query value of the page address (for example ?month={{month}}). If the address carries no input ' +
        'but the page has a filter control for it (a date picker, search box or select), use that control once: the ' +
        'request it sends usually carries the input (often a JSON GET such as /api/...?date_from=...), which you save ' +
        'as a `fetch` strategy with public_read.fields. When one fixed page lists every record and an input only picks ' +
        'rows by an exact text value, keep the fixed address and add observed_rows.directory ' +
        '{row, fields, input, match_field, match: "equals" | "ends_with_words"}.',
    );
  const inputs = namedPublicReadExamples(order.examples[order.capability] ?? [], names);
  const pattern = direct
    ? documentPattern(
        origin,
        inputs.map((input) => input[direct]),
      )
    : undefined;
  if (direct && !pattern)
    return reject('needs distinct canonical document addresses with a shared bounded route.');
  const route = pattern ? documentScope(pattern).route : templateRoute(template, origin, names);
  let policy = documentPolicy(origin, route, false);
  const firstInput = inputs[0];
  if (!firstInput || inputs.length < 2)
    return reject('needs two distinct ordered examples to establish the address and fields.');
  if (
    directory &&
    new Set(inputs.map((input) => directoryTerm(directoryInput(input, directory.input)))).size !==
      inputs.length
  )
    return reject('needs distinct directory input values.');
  // Infer case folding only from the actual document URLs of this order.
  // A case-preserving capture takes precedence when the evidence is ambiguous.
  const capturedUrls = new Set(
    documents.filter((doc) => doc.isNavigation && doc.status === 200).map((doc) => doc.url),
  );
  const argumentName = names.length === 1 ? names[0] : undefined;
  const pathSlot = argumentName ? '{{' + argumentName + '}}' : '';
  const simplePath =
    !direct &&
    !directory &&
    pathSlot &&
    (template.split('?')[0] ?? '').split('/').includes(pathSlot);
  const pathOffset = template.indexOf('?') < 0 ? template.length : template.indexOf('?');
  const observedVariants =
    simplePath && argumentName
      ? inputs.map((input) => {
          const text = String(input[argumentName] as string | number);
          const raw = template.replaceAll(pathSlot, () => encodeURIComponent(text));
          const folded =
            template
              .slice(0, pathOffset)
              .replaceAll(pathSlot, () => encodeLowercasePathSegment(text)) +
            template.slice(pathOffset).replaceAll(pathSlot, () => encodeURIComponent(text));
          return { raw, folded };
        })
      : [];
  const lowercase =
    observedVariants.some((v) => v.raw !== v.folded) &&
    observedVariants.every(
      (v) => capturedUrls.has(v.folded) && (v.raw === v.folded || !capturedUrls.has(v.raw)),
    );
  const urls = new Set<string>();
  const pages = inputs.map((input) => {
    if (Object.keys(input).length !== names.length || !names.every((n) => Object.hasOwn(input, n)))
      return reject('must use every ordered input and only its documented scalar arguments.');
    const url =
      direct && pattern
        ? resolveDocumentUrl(pattern, input[direct])
        : template.replace(placeholder, (_slot, name: string, offset: number) => {
            const argument = input[name];
            if (
              typeof argument !== 'string' &&
              !(typeof argument === 'number' && Number.isSafeInteger(argument))
            )
              return reject('needs scalar string or integer arguments.');
            return lowercase && offset < pathOffset
              ? encodeLowercasePathSegment(String(argument))
              : encodeURIComponent(String(argument));
          });
    if (new URL(url).href !== url) return reject('needs a canonical public document URL.');
    if (
      (!directory && !fixed && urls.has(url)) ||
      !browserRouteMatches(policy.egress_rules[0].route, new URL(url))
    )
      return reject('needs distinct matching public pages.');
    urls.add(url);
    return { input, url: capturedSpelling(url, documents) };
  });
  const redirected = pages.some(
    ({ url }) =>
      documents.filter((doc) => doc.isNavigation && doc.url === url).at(-1)?.redirectedTo !==
      undefined,
  );
  if (redirected) {
    if (direct || (rows && 'review' in rows && rows.review))
      return reject(
        'reached its example documents through a redirect that appended query pairs; only a page address ' +
          'template built from caller inputs, without a reviewed browser contract, can follow that redirect. ' +
          'Save the read from the ordered evidence (save_strategy with only platform, capability and session_id).',
      );
    policy = documentPolicy(origin, route, true);
  }
  const { expression, examples, fields } = observedPageReader(
    order,
    direct,
    rows,
    pages,
    documents,
    fixed,
  );
  if (
    (direct || (rows && 'readDraftId' in rows)) &&
    examples.every((example) => isDeepStrictEqual(example.data, examples[0]?.data))
  )
    return reject(
      fixed
        ? 'needs different results for different example inputs; the previews returned the same data, so the reader does not use `args`.'
        : 'needs distinct observed product or document data for different document URLs.',
    );
  const namesOfFields = Object.keys(fields).sort((a, b) =>
    Buffer.compare(Buffer.from(a), Buffer.from(b)),
  );
  const strategy: Strategy = {
    schema_version: 1,
    strategy: 'page-script',
    origin,
    notes: {
      anchor_type: 'dom',
      params: Object.fromEntries(
        names.map((n) => [
          n,
          {
            kind: direct ? 'url' : 'text',
            source: 'caller',
            description: n,
            example: firstInput[n],
          },
        ]),
      ),
    },
    prerequisites: [
      {
        kind: 'js-eval',
        name: 'published_fields',
        binds: 'published_fields',
        url: pattern ?? template,
        ...(directory
          ? { args_template: { [directory.input]: '{{' + directory.input + '}}' } }
          : {}),
        ...(fixed
          ? { args_template: Object.fromEntries(names.map((n) => [n, '{{' + n + '}}'])) }
          : {}),
        ...(direct
          ? { document_url_input: direct, args_template: { [direct]: template } }
          : {
              url_query_encoding: 'component',
              ...(route.path.kind === 'template'
                ? { url_path_encoding: lowercase ? 'lowercase_segment' : 'segment' }
                : {}),
            }),
        expression: direct
          ? `(async () => { if (location.href !== args[${JSON.stringify(direct)}]) throw Error('Unexpected document URL'); return await (${expression}); })()`
          : expression,
        return_shape: { kind: 'object', required_keys: namesOfFields },
      },
    ],
    response: { from: 'published_fields', format: 'json' },
  };
  validateStrategyShape(strategy);
  validatePlaceholderReferences(strategy);
  if (rows && 'review' in rows && rows.review)
    return { strategy, draft: { ...rows.review, examples } };
  const draft = discoveredReadReview({
    platform: order.platform,
    capability: order.capability,
    origin,
    description: order.purpose,
    inputSchema: inputSchemaFromParams(strategy),
    examples,
    fields,
    projection: {
      kind: 'json_pointer',
      pointer: parseJsonPointer('', 'observed_page.output'),
    },
    bodyKind: 'json_object',
    browserResources: policy,
    strategyBlock: {
      tier: 'page-script',
      strategy_id: 'read_document',
      wait: { kind: 'dom_content_loaded' },
      interaction: null,
      expect: {
        wait: null,
        egress_rule_ids: [],
        minimum_matching_requests: 0,
        maximum_matching_requests: 0,
      },
      request_body_limits: {
        max_encoded_request_body_bytes_per_script: 0,
        max_single_request_body_bytes: 0,
        max_encoded_request_body_bytes_by_rule: {},
      },
      replay: 'safe_read',
    },
  });
  // The page program may only insist on what the signed result requires: a
  // descriptive field the schema lets a later page leave out must not fail the
  // read one step earlier.
  const reviewed = draft.review.capabilities[order.capability] as
    | { contract?: { outcomes?: Array<{ output_schema?: InferredSchemaV1 }> } }
    | undefined;
  const signed = reviewed?.contract?.outcomes?.[0]?.output_schema;
  const [reader] = strategy.prerequisites as Array<{
    return_shape: { kind: string; required_keys: string[] };
  }>;
  if (reader && signed?.type === 'object') {
    reader.return_shape.required_keys = namesOfFields.filter((name) =>
      signed.required.includes(name),
    );
    validateStrategyShape(strategy);
  }
  return { strategy, draft };
}

// A restart can offer the exact save call from archived observations without navigating again.
interface RetainedDocumentReview {
  purpose: string;
  examples: NonNullable<ReadDraftInput['examples']>;
  save_arguments: {
    platform: string;
    capability: string;
    read_draft_id: string;
    observed_page_url: string;
  };
}

type ObservedPageRows =
  | { selection: unknown; review?: ReadDraftInput }
  | { json: unknown }
  | { readDraftId: string };

interface ObservedReader {
  expression: string;
  examples: Array<{ input: JsonValueV1; data: JsonValueV1 }>;
  fields: Record<string, unknown>;
}

function observedPageReader(
  order: PublicReadOrder,
  direct: string | undefined,
  rows: ObservedPageRows | undefined,
  pages: Array<{ input: JsonValueV1; url: string }>,
  documents: readonly InterceptedRequest[],
  fixed: boolean,
): ObservedReader {
  if (!rows) return observedStructuredReader(pages, documents);
  if ('readDraftId' in rows)
    return retainedDocumentReader(order, direct, rows.readDraftId, pages, documents, fixed);
  if ('json' in rows) return jsonRowsReader(rows.json, pages, documents);
  return observedListReader(order, rows.selection, pages, documents, rows.review);
}

export function retainedDocumentReview(
  order: PublicReadOrder,
  documents: readonly InterceptedRequest[],
): RetainedDocumentReview | undefined {
  const inputs = order.examples[order.capability];
  if (!inputs || inputs.length < 2) return;
  const first = inputs[0];
  if (!first || typeof first !== 'object' || Array.isArray(first)) return;
  const [name, extra] = Object.keys(first);
  if (!name || extra || typeof first[name] !== 'string') return;
  const doc = documents.filter((row) => row.isNavigation && row.url === first[name]).at(-1);
  const id = doc?.observed_retained_document?.id;
  if (!id) return;
  const template = '{{' + name + '}}';
  try {
    const { draft } = discoverObservedPage(order, template, documents, { readDraftId: id });
    if (!draft.examples?.length) return;
    return {
      purpose: order.purpose,
      examples: draft.examples,
      save_arguments: {
        platform: order.platform,
        capability: order.capability,
        read_draft_id: id,
        observed_page_url: template,
      },
    };
  } catch {
    return;
  }
}

export function retainedDocumentSave(
  order: PublicReadOrder,
  documents: readonly InterceptedRequest[],
): RetainedDocumentReview['save_arguments'] | undefined {
  return retainedDocumentReview(order, documents)?.save_arguments;
}

/** `url` with its query parameters in the order `like` names them, when both
 *  carry exactly the same parameter names once each. */
function sameQueryOrder(url: string, like: string): string {
  const [path, query] = url.split('?', 2) as [string, string | undefined];
  const reference = like.split('?', 2)[1];
  if (query === undefined || reference === undefined || /#/.test(url)) return url;
  const pairs = query.split('&');
  const names = pairs.map((pair) => pair.split('=')[0]);
  const order = reference.split('&').map((pair) => pair.split('=')[0]);
  if (
    new Set(names).size !== names.length ||
    names.length !== order.length ||
    !order.every((name) => names.includes(name))
  )
    return url;
  return path + '?' + order.map((name) => pairs[names.indexOf(name)]).join('&');
}

/** The captured address for a filled template. A browser address may spell a
 *  query space as `+` where the template fills `%20`, or name the same query
 *  parameters in another order: the same request. */
function capturedSpelling(url: string, documents: readonly InterceptedRequest[]): string {
  const navigations = documents.filter((doc) => doc.isNavigation);
  if (navigations.some((doc) => doc.url === url)) return url;
  const query = url.indexOf('?');
  if (query < 0) return url;
  const spellings = (candidate: string): string[] => [
    candidate,
    candidate.slice(0, query) + candidate.slice(query).replace(/%20/g, '+'),
  ];
  const match = navigations
    .map((doc) => doc.url)
    .reverse()
    .find((captured) => spellings(url).includes(sameQueryOrder(captured, url)));
  return match ?? url;
}

function retainedDocumentReader(
  order: PublicReadOrder,
  direct: string | undefined,
  id: string,
  pages: Array<{ input: JsonValueV1; url: string }>,
  documents: readonly InterceptedRequest[],
  fixed = false,
): {
  expression: string;
  examples: Array<{ input: JsonValueV1; data: RetainedData }>;
  fields: Record<string, string>;
} {
  const draft = readDrafts(order.platform, order.capability).find(
    (row) => row.id === id && row.origin === order.origin,
  );
  if (!draft) {
    return reject(
      'needs a retained reader for this capability: read_draft_id ' +
        id +
        ' is not one kept for ' +
        order.platform +
        '/' +
        order.capability +
        ' on ' +
        order.origin +
        '. Preview the reader with js_eval ' +
        'keep_read_draft:true on each ordered document' +
        (direct ? '' : ' (the page address with each example filled in)') +
        ' and pass the read_draft_id that preview returns.',
    );
  }
  const examples = pages.map(({ input, url }) => {
    const doc = documents.filter((d) => d.isNavigation && d.url === url).at(-1);
    const problem = retainedCaptureProblem(doc);
    if (problem)
      return reject('cannot use ' + url + ' as an anonymous example because ' + problem + '.');
    const saved = doc?.observed_retained_document;
    const previewed = fixed
      ? saved?.previews?.find((preview) => isDeepStrictEqual(preview.input, input))?.data
      : saved?.data;
    const checked = saved?.id === id && previewed && observeRetainedDocument(doc, id, previewed);
    if (
      !checked ||
      checked.body_sha256 !== saved.body_sha256 ||
      isHollowRecord(checked.data, input)
    )
      return reject(
        'needs a successful preview of this exact reader on the ordered document ' +
          url +
          (fixed ? ' with args ' + JSON.stringify(input) : '') +
          ' using keep_read_draft.',
      );
    return { input, data: checked.data };
  });
  const firstData = examples[0]?.data;
  if (!firstData) return reject('needs the same scalar fields and types on each ordered document.');
  const keys = Object.keys(firstData);
  if (
    examples.some(
      ({ data }) =>
        Object.keys(data).length !== keys.length ||
        keys.some((key) => !Object.hasOwn(data, key) || typeof data[key] !== typeof firstData[key]),
    )
  )
    return reject('needs the same scalar fields and types on each ordered document.');
  return {
    expression: draft.expression,
    examples,
    fields: Object.fromEntries(keys.map((k) => [k, '/' + k])),
  };
}

function observedStructuredReader(
  pages: Array<{ input: JsonValueV1; url: string }>,
  documents: readonly InterceptedRequest[],
): {
  examples: Array<{ input: JsonValueV1; data: Record<string, JsonValueV1> }>;
  expression: string;
  fields: Record<string, string>;
} {
  const observations = pages.map(({ input, url }, index) => {
    const doc = documents.filter((d) => d.isNavigation && d.url === url).at(-1);
    const matches = doc?.observed_public_fields?.filter((f) => f.example_index === index);
    const sample = matches?.[0];
    if (!sample || matches.length !== 1 || doc?.status !== 200 || doc.method !== 'GET')
      return reject(
        `needs one observed JSON-LD field selection on the exact document for example ${index}. ` +
          'Retain JSON-LD fields for each ordered document with get_network_log(public_read_fields). When the data ' +
          'is elsewhere in the page (for example an embedded state script), preview your reader with js_eval ' +
          'keep_read_draft:true on each ordered document and pass its read_draft_id together with observed_page_url.',
      );

    if (
      !Number.isInteger(sample.script_index) ||
      sample.script_index < 0 ||
      sample.script_index > 31
    )
      return reject('has an invalid stored script index.');
    if (isHollowRecord(sample.values, input) || !Object.keys(sample.values).length)
      return reject('needs populated public data beyond the caller input.');
    return { input, sample };
  });
  const first = observations[0]?.sample;
  if (!first) return reject('needs an observed field selection.');
  if (
    observations.some(
      ({ sample: s }) =>
        s.script_index !== first.script_index || !isDeepStrictEqual(s.fields, first.fields),
    )
  )
    return reject('needs the same published field paths and script index across examples.');
  const namesOfFields = Object.keys(first.fields).sort((left, right) =>
    Buffer.compare(Buffer.from(left), Buffer.from(right)),
  );
  const paths = namesOfFields.map((name) => [
    name,
    parseJsonPointer(first.fields[name], 'observed field')
      .slice(1)
      .split('/')
      .map((token) => token.replace(/~1/g, '/').replace(/~0/g, '~')),
  ]);
  const expression = `(() => {
    const node = document.querySelectorAll('script[type="application/ld+json"]')[${first.script_index}];
    if (!node || node.textContent.length > 65536) throw Error('Missing bounded structured data');
    const record = JSON.parse(node.textContent);
    return Object.fromEntries(${JSON.stringify(paths)}.map(([name, path]) => [name, path.reduce((value, key) => {
      if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) throw Error('Missing published field');
      return value[key];
    }, record)]));
  })()`;
  const examples = observations.map(({ input, sample }) => ({
    input,
    data: sample.values,
  }));
  return { examples, expression, fields: first.fields };
}

export function templateRoute(
  template: string,
  origin: string,
  names: string[],
): BrowserRouteMatcherV1 {
  const [pathname = '', query, extra] = template.slice(origin.length).split('?');
  if (extra !== undefined) return reject('has an invalid query.');
  const slot = (part: string): boolean => names.some((name) => part === '{{' + name + '}}');
  const path = pathname
    .split('/')
    .map((part) => {
      if (slot(part)) return ':slug';
      if (!/^[A-Za-z0-9._~-]*$/.test(part) || part === '..' || part === '.')
        return reject('needs canonical path segments and whole input slots.');
      return part;
    })
    .join('/');
  const keys =
    query
      ?.split('&')
      .map((pair) => {
        const [key = '', val = '', trailing] = pair.split('=');
        // An empty value ("start_at=") is a public literal like any other: the
        // site's own search form sends it.
        if (
          trailing !== undefined ||
          !/^[\w-]+$/.test(key) ||
          isSecretLeafKey(key) ||
          !(slot(val) || /^[a-zA-Z0-9._~-]*$/.test(val))
        )
          return reject(
            'needs named query keys with public literal values or whole input slots; ' +
              JSON.stringify(pair.slice(0, 80)) +
              ' is neither.',
          );
        return key;
      })
      .sort() ?? [];
  // A route made only of caller inputs reaches every page of that shape on the
  // origin. This generated route is an anonymous GET read, the one case the
  // route parser admits it for (see validatePathTemplate).
  return {
    path: { kind: path.includes(':slug') ? 'template' : 'exact', value: path },
    query: keys.length ? { kind: 'keys', required: keys, allowed: keys } : { kind: 'none' },
  };
}
