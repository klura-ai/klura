// Parse published JSON as data. The same bounded projection is embedded in
// the installed reader. No page-provided expression is evaluated.
import { publishedNumber } from './published-number';
import { isDeepStrictEqual } from 'node:util';
import type { BrowserDriver } from '../drivers/interface';
import type { Session } from '../drivers/types/session';
import type { PublicReadOrder } from '../working-dir/public-read-order';
import { load } from '../html/document-query';
import {
  containsCredential,
  isSecretLeafKey,
  REDACTED_CREDENTIAL_VALUE,
} from '../gate/credential-secrets';
import type { InterceptedRequest } from '../drivers/types/network';
import { parseBoundedRecord, parseExactRecord, parseJsonPointer } from '../public/contracts/common';
import type { JsonValueV1 } from '../public/contracts/json';
import { captureBodyWasClipped } from './captured-body';
import { publicDocument } from './public-read-rows';

function invalid(message: string): never {
  throw Error('invalid_strategy: observed_json_rows ' + message);
}

const formats = ['scalar', 'unix_seconds', 'unix_ms', 'decimal_comma', 'decimal_point'] as const;
type Format = (typeof formats)[number];

type Source = { kind: 'json_script' | 'json_string_assignment'; name: string };
type GroupSelector = { groups: string; key: string; equals: string };
type ParsedGroup = { groups: string[]; key: string[]; equals: string };
type Selection = Source & {
  group?: ParsedGroup;
  collection: string;
  items: string[];
  fields: Array<{
    name: string;
    path: string[];
    format: Format;
    units?: string[];
    nullIfPresent?: string[][];
  }>;
};
type NumericHint = {
  pointer: string;
  format: 'decimal_comma' | 'decimal_point';
  units: string[];
  null_if_present?: string[];
};
export type PublishedRowCandidate = {
  source: Source;
  group?: GroupSelector;
  items: string;
  fields: string[];
  numeric_fields?: NumericHint[];
  numeric_examples?: Array<{
    example_index: number;
    rows: Array<Record<string, number | null>>;
    bounds_seen: string[];
  }>;
};
type Rows = Record<string, Array<Record<string, Scalar>>>;

function publicGroupKey(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value) &&
    !containsCredential(value) &&
    !isSecretLeafKey(value)
  );
}

export function parseJsonRows(value: unknown): Selection {
  const spec = parseExactRecord(value, 'observed_json_rows', [
    'source',
    'items',
    'collection',
    'fields',
    ...(value && typeof value === 'object' && Object.hasOwn(value, 'group') ? ['group'] : []),
  ]);
  const source = parseExactRecord(spec.source, 'source', ['kind', 'name']);
  const kind = source.kind;
  if (kind !== 'json_script' && kind !== 'json_string_assignment')
    return invalid('needs a JSON script id or a JSON-string assignment name.');
  const name = source.name;
  if (
    typeof name !== 'string' ||
    !/^[a-zA-Z_][\w-]{0,95}$/.test(name) ||
    (kind === 'json_string_assignment' && name.includes('-'))
  )
    return invalid('needs an exact script id or identifier.');
  function safe(key: string): boolean {
    return !['__proto__', 'constructor', 'prototype'].includes(key) && !isSecretLeafKey(key);
  }
  function field(key: unknown): string {
    if (typeof key !== 'string' || !/^[A-Za-z]\w{0,63}$/.test(key) || !safe(key))
      return invalid('needs public output field names.');
    return key;
  }
  function path(v: unknown): string[] {
    const pointer = parseJsonPointer(v, 'published JSON pointer');
    const keys =
      pointer === ''
        ? []
        : pointer
            .slice(1)
            .split('/')
            .map((k) => k.replace(/~1/g, '/').replace(/~0/g, '~'));
    if (keys.length > 12 || keys.some((k) => !k || !safe(k)))
      return invalid('needs a bounded public field path.');
    return keys;
  }
  let group: ParsedGroup | undefined;
  if ('group' in spec) {
    const g = parseExactRecord(spec.group, 'published row group', ['groups', 'key', 'equals']);
    if (!publicGroupKey(g.equals)) return invalid('needs a short public group identifier.');
    const key = path(g.key);
    if (!key.length) return invalid('needs the identifier path on each group.');
    group = { groups: path(g.groups), key, equals: g.equals };
  }
  const fields = Object.entries(parseBoundedRecord(spec.fields, 'published row fields', 12)).map(
    ([key, v]) => {
      const keys = ['pointer', 'format'];
      if (v && typeof v === 'object') {
        if (Object.hasOwn(v, 'units')) keys.push('units');
        if (Object.hasOwn(v, 'null_if_present')) keys.push('null_if_present');
      }
      const f =
        typeof v === 'string'
          ? { pointer: v, format: 'scalar' }
          : parseExactRecord(v, 'row field', keys);
      if (!formats.includes(f.format as Format))
        return invalid('needs a supported scalar, time or decimal format.');
      const units = 'units' in f ? f.units : undefined;
      if (
        units !== undefined &&
        (!['decimal_comma', 'decimal_point'].includes(String(f.format)) ||
          !Array.isArray(units) ||
          units.length > 4 ||
          new Set(units).size !== units.length ||
          units.some((u) => typeof u !== 'string' || !/^[\p{L}\p{Sc}%°²³]{1,8}$/u.test(u)))
      )
        return invalid('needs up to four distinct literal units for a decimal field.');
      let nullIfPresent: string[][] | undefined;
      if ('null_if_present' in f) {
        const guards = f.null_if_present;
        if (
          (f.format !== 'decimal_comma' && f.format !== 'decimal_point') ||
          !Array.isArray(guards) ||
          !guards.length ||
          guards.length > 4 ||
          new Set(guards).size !== guards.length
        )
          return invalid('needs one to four distinct range-field pointers for a numeric field.');
        nullIfPresent = guards.map(path);
        if (nullIfPresent.some((parts) => !parts.length))
          return invalid('needs a nonempty range-field pointer.');
      }
      return {
        name: field(key),
        ...(nullIfPresent ? { nullIfPresent } : {}),
        path: path(f.pointer),
        format: f.format as Format,
        ...(units ? { units: units as string[] } : {}),
      };
    },
  );
  if (!fields.length) return invalid('needs at least one row field.');
  return {
    kind,
    name,
    ...(group ? { group } : {}),
    collection: field(spec.collection),
    items: path(spec.items),
    fields,
  } as const;
}

type Block = { id: string; type: string; text: string };
type Scalar = string | number | boolean | null;

function publishedState(blocks: Block[], spec: Source): unknown {
  const matching = blocks.flatMap((block) => {
    if (spec.kind === 'json_script')
      return block.id === spec.name && block.type.trim().toLowerCase() === 'application/json'
        ? [block.text]
        : [];
    const assignment = /^\s*([a-zA-Z_]\w*)\s*=\s*/.exec(block.text);
    return assignment && assignment[1] === spec.name
      ? [block.text.slice(assignment[0].length).trim().replace(/;$/, '')]
      : [];
  });
  const [text] = matching;
  if (matching.length !== 1 || text === undefined || text.length > 1_000_000)
    throw Error('Missing, ambiguous or oversized published JSON script.');
  // Parser exceptions can include a substring of the original page.
  function parse(text: string): unknown {
    try {
      return JSON.parse(text);
    } catch {
      throw Error('The selected script contains invalid JSON.');
    }
  }
  const state = parse(text);
  if (spec.kind === 'json_script') return state;
  if (typeof state !== 'string') throw Error('Expected a JSON-encoded string assignment.');
  return parse(state);
}

function projectPublishedRows(
  blocks: Block[],
  spec: Selection,
  readState: typeof publishedState,
  readNumber: typeof publishedNumber,
): Rows {
  const state = readState(blocks, spec);
  function at(record: unknown, path: readonly string[], optional = false): unknown {
    return path.reduce((v, k) => {
      if (!v || typeof v !== 'object' || !Object.hasOwn(v, k)) {
        if (optional) return undefined;
        throw Error('Missing published JSON field.');
      }
      return (v as Record<string, unknown>)[k];
    }, record);
  }
  let parent = state;
  if (spec.group) {
    const group = spec.group;
    const groups = at(state, group.groups);
    if (!Array.isArray(groups) || groups.length > 256)
      throw Error('Expected a bounded list of published groups.');
    const matches = groups.filter((g) => at(g, group.key, true) === group.equals);
    if (matches.length !== 1) throw Error('Expected exactly one matching published group.');
    parent = matches[0];
  }
  const rows = at(parent, spec.items);
  if (!Array.isArray(rows) || rows.length > 256)
    throw Error('Expected at most 256 published rows.');
  const result = rows.map(
    (row) =>
      Object.fromEntries(
        spec.fields.map((f) => {
          if (
            f.nullIfPresent?.some((pointer) => {
              const bound = at(row, pointer, true);
              return bound !== undefined && bound !== null;
            })
          )
            return [f.name, null];
          const value = at(row, f.path);
          if (f.format === 'decimal_comma' || f.format === 'decimal_point')
            return [f.name, readNumber(value, f.format, f.units ?? [])];
          if (f.format !== 'scalar') {
            if (typeof value !== 'number' || !Number.isSafeInteger(value))
              throw Error('Expected an integer Unix time.');
            return [
              f.name,
              new Date(value * (f.format === 'unix_seconds' ? 1000 : 1)).toISOString(),
            ];
          }
          if (
            !(
              (typeof value === 'string' && value.trim() && value.length <= 2048) ||
              (typeof value === 'number' && Number.isFinite(value)) ||
              typeof value === 'boolean'
            )
          )
            throw Error('Expected a bounded public scalar field.');
          return [f.name, value];
        }),
      ) as Record<string, Scalar>,
  );
  if (JSON.stringify(result).length > 64000)
    throw Error('Published row projection exceeds the result limit.');
  return { [spec.collection]: result };
}

function capturedBlocks(url: string, docs: readonly InterceptedRequest[]): Block[] | undefined {
  const doc = docs.filter((d) => d.url === url && d.isNavigation).at(-1);
  if (
    !doc ||
    !publicDocument(doc) ||
    captureBodyWasClipped(doc) ||
    doc.responseBodyFormat !== 'text' ||
    typeof doc.responseBody !== 'string' ||
    Buffer.byteLength(doc.responseBody) > 1_000_000
  )
    return;
  const $ = load(doc.responseBody);
  return $('script:not([src])')
    .toArray()
    .map((el) => ({
      id: $(el).attr('id') ?? '',
      type: $(el).attr('type') ?? '',
      text: $(el).text(),
    }));
}

// Suggest a decimal convention only when an actual spelling distinguishes it.
// A lone "275.000" is ambiguous. A currency symbol alone does not resolve it.
function numericFieldHints(rows: unknown[], fields: string[]): NumericHint[] {
  return fields.flatMap((pointer) => {
    const keys = pointer.slice(1).split('/');
    const units = new Set<string>();
    const guards = new Set<string>();
    const leaf = keys.pop() ?? '';
    let comma = true,
      point = true,
      distinguished = false;
    for (const row of rows.slice(0, 24)) {
      const parent = keys.reduce(
        (v, k) =>
          v && typeof v === 'object' && Object.hasOwn(v, k)
            ? (v as Record<string, unknown>)[k]
            : undefined,
        row,
      );
      if (!parent || typeof parent !== 'object' || !Object.hasOwn(parent, leaf)) continue;
      const record = parent as Record<string, unknown>;
      if (leaf === 'amount' || leaf === 'value') {
        for (const key of ['min', 'max', 'minimum', 'maximum']) {
          if (Object.hasOwn(record, key) && record[key] !== null && record[key] !== undefined)
            guards.add('/' + [...keys, key].join('/'));
        }
      }
      const value = record[leaf];
      if (typeof value !== 'string' || value.length > 100) continue;
      const text = value.trim();
      const unit =
        /^(\p{Sc})/u.exec(text)?.[1] ?? /(\p{Sc}|m²|ft²|mq|sqft|kg|km|cm|mm|%)$/u.exec(text)?.[1];
      const labels = unit ? [unit] : [];
      const a = publishedNumber(value, 'decimal_comma', labels),
        b = publishedNumber(value, 'decimal_point', labels);
      if (a === null && b === null) continue;
      if (unit) units.add(unit);
      comma &&= a !== null;
      point &&= b !== null;
      distinguished ||= (a === null) !== (b === null);
    }
    if (!distinguished || comma === point || units.size > 4) return [];
    return [
      {
        pointer,
        format: comma ? 'decimal_comma' : 'decimal_point',
        units: [...units].sort((a, b) => a.localeCompare(b, 'en')),
        ...(guards.size
          ? { null_if_present: [...guards].sort((a, b) => a.localeCompare(b, 'en')) }
          : {}),
      },
    ];
  });
}

type NumericSample = { rows: unknown[]; bounds: string[] };

function listIdentity(candidate: PublishedRowCandidate): string {
  return JSON.stringify([
    candidate.source.kind,
    candidate.source.name,
    candidate.group,
    candidate.items,
  ]);
}

// Display the package reader’s numeric projection before the model chooses output names.
function numericExamples(
  candidate: PublishedRowCandidate,
  samples: ReadonlyArray<Map<string, NumericSample>>,
): PublishedRowCandidate['numeric_examples'] {
  const hints = candidate.numeric_fields?.slice(0, 3);
  if (!hints?.length) return;
  const identity = listIdentity(candidate);
  const spec = parseJsonRows({
    source: candidate.source,
    items: '',
    collection: 'sample',
    fields: Object.fromEntries(hints.map((hint, i) => ['n' + String(i), hint])),
  });
  const allowedBounds = new Set(hints.flatMap((hint) => hint.null_if_present ?? []));
  return samples.flatMap((sample, example_index) => {
    const observed = sample.get(identity);
    if (!observed) return [];
    try {
      const projected = projectPublishedRows([], spec, () => observed.rows, publishedNumber).sample;
      if (!projected || containsCredential(projected)) return [];
      const rows = projected.map((row) =>
        Object.fromEntries(
          hints.map((hint, i) => {
            const n = row['n' + String(i)];
            if (n !== null && typeof n !== 'number') throw Error('Expected a numeric projection.');
            return [hint.pointer, n];
          }),
        ),
      );
      return [
        {
          example_index,
          rows,
          bounds_seen: observed.bounds.filter((bound) => allowedBounds.has(bound)),
        },
      ];
    } catch {
      // Optional evidence: a missing leaf in these rows must not produce an invented value.
      return [];
    }
  });
}

// Offer only pointer paths present in every example. This is a hint for
// authoring. Saving still checks the full selection on every captured row.
export function publishedRowCandidates(
  urls: readonly string[],
  docs: readonly InterceptedRequest[],
  includeExamples = true,
): PublishedRowCandidate[] {
  let common: PublishedRowCandidate[] | undefined;
  const samples: Array<Map<string, NumericSample>> = [];
  for (const url of urls) {
    const blocks = capturedBlocks(url, docs);
    if (!blocks) return [];
    const found: PublishedRowCandidate[] = [];
    const pageSamples = new Map<string, NumericSample>();
    samples.push(pageSamples);
    let budget = 2500;
    function entries(value: unknown): Array<[string, unknown]> {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
      return Object.entries(value)
        .slice(0, 100)
        .filter(
          ([k]) =>
            /^[a-zA-Z_]\w{0,63}$/.test(k) &&
            !['__proto__', 'prototype', 'constructor'].includes(k) &&
            !isSecretLeafKey(k),
        );
    }
    function fieldPaths(value: unknown, path: string, depth: number): string[] {
      if (--budget < 0 || depth > 6) return [];
      if (['string', 'number', 'boolean'].includes(typeof value)) return path ? [path] : [];
      if (Array.isArray(value))
        return value.length ? fieldPaths(value[0], path + '/0', depth + 1) : [];
      return entries(value)
        .flatMap(([k, v]) => fieldPaths(v, path + '/' + k, depth + 1))
        .slice(0, 32);
    }
    function visit(
      value: unknown,
      path: string,
      source: Source,
      depth: number,
      group?: GroupSelector,
    ): void {
      if (--budget < 0 || depth > 6 || found.length >= 16) return;
      if (Array.isArray(value)) {
        if (value.length && value.length <= 256) {
          const fields = fieldPaths(value[0], '', 0);
          if (fields.length) {
            const numeric = numericFieldHints(value, fields);
            const candidate = {
              source,
              ...(group ? { group } : {}),
              items: path,
              fields,
              ...(numeric.length ? { numeric_fields: numeric } : {}),
            };
            found.push(candidate);
            if (includeExamples && numeric.length)
              pageSamples.set(listIdentity(candidate), {
                rows: value.slice(0, 2),
                bounds: [...new Set(numeric.flatMap((h) => h.null_if_present ?? []))],
              });
          }
          if (!group && value.length <= 64) {
            for (const entry of value) {
              if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
              for (const key of ['queryKey', 'key', 'kind', 'type']) {
                const readKey = (row: unknown): unknown => {
                  if (!row || typeof row !== 'object' || !Object.hasOwn(row, key)) return;
                  const id = (row as Record<string, unknown>)[key];
                  return Array.isArray(id) ? id[0] : id;
                };
                const id = readKey(entry);
                if (
                  !publicGroupKey(id) ||
                  value.filter((other) => readKey(other) === id).length !== 1
                )
                  continue;
                const selector = {
                  groups: path,
                  key:
                    '/' +
                    key +
                    (Array.isArray((entry as Record<string, unknown>)[key]) ? '/0' : ''),
                  equals: id,
                };
                visit(entry, '', source, 0, selector);
                break;
              }
              if (budget <= 0 || found.length >= 16) break;
            }
          }
        }
        return;
      }
      for (const [k, v] of entries(value)) visit(v, path + '/' + k, source, depth + 1, group);
    }
    for (const block of blocks.slice(0, 128)) {
      const match = /^\s*([a-zA-Z_]\w{0,95})\s*=/.exec(block.text);
      let source: Source | undefined;
      if (
        block.type.trim().toLowerCase() === 'application/json' &&
        /^[a-zA-Z_][\w-]{0,95}$/.test(block.id)
      ) {
        source = { kind: 'json_script', name: block.id };
      } else if (match?.[1]) {
        source = { kind: 'json_string_assignment', name: match[1] };
      }
      if (source && budget > 0 && found.length < 16) {
        try {
          visit(publishedState(blocks, source), '', source, 0);
        } catch {
          /* Non-JSON or ambiguous script. */
        }
      }
    }
    common =
      common === undefined
        ? found
        : common.flatMap((row) => {
            const other = found.find(
              (c) =>
                c.items === row.items &&
                isDeepStrictEqual(c.group, row.group) &&
                c.source.kind === row.source.kind &&
                c.source.name === row.source.name,
            );
            const fields = row.fields.filter((f) => other?.fields.includes(f));
            if (!fields.length || !other) return [];
            const { numeric_fields: previous, ...base } = row;
            const numeric = (previous ?? []).flatMap((h) => {
              const match = other.numeric_fields?.find(
                (n) => n.pointer === h.pointer && n.format === h.format,
              );
              if (!match) return [];
              const units = [...new Set([...h.units, ...match.units])].sort((a, b) =>
                a.localeCompare(b, 'en'),
              );
              const guards = [
                ...new Set([...(h.null_if_present ?? []), ...(match.null_if_present ?? [])]),
              ].sort((a, b) => a.localeCompare(b, 'en'));
              return units.length <= 4
                ? [{ ...h, units, ...(guards.length ? { null_if_present: guards } : {}) }]
                : [];
            });
            return [{ ...base, fields, ...(numeric.length ? { numeric_fields: numeric } : {}) }];
          });
    if (!common.length) return [];
  }
  if (!includeExamples) return common ?? [];
  // Keep the model reply small even on dashboards with many numeric series.
  let remainingPreviews = 2;
  return (common ?? []).map((candidate) => {
    if (!remainingPreviews || !candidate.numeric_fields) return candidate;
    const examples = numericExamples(candidate, samples);
    if (!examples?.length) return candidate;
    remainingPreviews--;
    return { ...candidate, numeric_examples: examples };
  });
}

export interface PublishedRowObservation {
  example_index: number;
  selection: Selection;
  data: Rows;
}

function validProjectedRows(data: unknown, spec: Selection): data is Rows {
  if (
    !data ||
    typeof data !== 'object' ||
    Object.keys(data).length !== 1 ||
    !Object.hasOwn(data, spec.collection)
  )
    return false;
  const rows: unknown = (data as Record<string, unknown>)[spec.collection];
  if (!Array.isArray(rows) || rows.length > 256) return false;
  if (
    !rows.every(
      (row: unknown) =>
        row !== null &&
        typeof row === 'object' &&
        !Array.isArray(row) &&
        Object.keys(row).length === spec.fields.length &&
        spec.fields.every((f) => {
          if (!Object.hasOwn(row, f.name)) return false;
          const value = (row as Record<string, unknown>)[f.name];
          if (f.format === 'decimal_comma' || f.format === 'decimal_point')
            return value === null || (typeof value === 'number' && Number.isFinite(value));
          return (
            (typeof value === 'string' && value.trim().length > 0 && value.length <= 2048) ||
            (typeof value === 'number' && Number.isFinite(value)) ||
            typeof value === 'boolean'
          );
        }),
    )
  )
    return false;
  const serialized = JSON.stringify(data);
  return (
    Buffer.byteLength(serialized) <= 64000 &&
    !containsCredential(data) &&
    !serialized.includes(REDACTED_CREDENTIAL_VALUE)
  );
}

export interface ToolRowSelection {
  group?: GroupSelector;
  source: Source;
  collection: string;
  items: string;
  fields: Record<
    string,
    string | { pointer: string; format: Format; units?: string[]; null_if_present?: string[] }
  >;
}

export function savedPublishedRowSelection(
  urls: readonly string[],
  docs: readonly InterceptedRequest[],
): ToolRowSelection | undefined {
  const samples = urls.map((url, index) => {
    const doc = docs.filter((row) => row.isNavigation && row.url === url).at(-1);
    const saved = doc?.observed_public_json_rows;
    return publicDocument(doc) &&
      doc?.documentCredentialHeaders === 'absent' &&
      saved?.example_index === index
      ? saved
      : undefined;
  });
  const first = samples[0]?.selection;
  if (!first || !samples.every((sample) => sample && isDeepStrictEqual(sample.selection, first)))
    return;
  return selectionForTool(first);
}

function selectionForTool(spec: Selection): ToolRowSelection {
  const pointer = (keys: string[]): string =>
    keys.map((k) => '/' + k.replace(/~/g, '~0').replace(/\//g, '~1')).join('');
  return {
    source: { kind: spec.kind, name: spec.name },
    ...(spec.group
      ? {
          group: {
            groups: pointer(spec.group.groups),
            key: pointer(spec.group.key),
            equals: spec.group.equals,
          },
        }
      : {}),
    collection: spec.collection,
    items: pointer(spec.items),
    fields: Object.fromEntries(
      spec.fields.map((f) => [
        f.name,
        f.format === 'scalar'
          ? pointer(f.path)
          : {
              pointer: pointer(f.path),
              format: f.format,
              ...(f.units ? { units: f.units } : {}),
              ...(f.nullIfPresent ? { null_if_present: f.nullIfPresent.map(pointer) } : {}),
            },
      ]),
    ),
  };
}

/** Bounded resume metadata. Keep the actual rows in the private capture. */
export function publishedRowCheckpoints(
  docs: readonly InterceptedRequest[],
): Array<{ url: string; example_index: number; row_count: number; selection: ToolRowSelection }> {
  const latest = new Map(docs.filter((doc) => doc.isNavigation).map((doc) => [doc.url, doc]));
  return [...latest.values()]
    .flatMap((doc) => {
      const sample = doc.observed_public_json_rows;
      if (
        !sample ||
        !publicDocument(doc) ||
        doc.documentCredentialHeaders !== 'absent' ||
        !validProjectedRows(sample.data, sample.selection)
      )
        return [];
      return [
        {
          url: doc.url,
          example_index: sample.example_index,
          row_count: sample.data[sample.selection.collection]?.length ?? 0,
          selection: selectionForTool(sample.selection),
        },
      ];
    })
    .slice(-5);
}

function projectionExpression(spec: Selection): string {
  return (
    '(' +
    projectPublishedRows.toString() +
    ")(Array.from(document.querySelectorAll('script:not([src])'), el => ({id:el.id,type:el.type,text:el.textContent})), " +
    JSON.stringify(spec) +
    ', (' +
    publishedState.toString() +
    '), (' +
    publishedNumber.toString() +
    '))'
  );
}

function observationAllowed(session: Session, doc: InterceptedRequest): boolean {
  return (
    session.graph === 'discover' &&
    Boolean(session.publicReadOrderKey) &&
    Boolean(session.publicReadOrderOrigin) &&
    URL.canParse(doc.url) &&
    new URL(doc.url).origin === session.publicReadOrderOrigin &&
    (!session.identity || session.identity === 'default') &&
    !session.originBlockedObservations?.length &&
    publicDocument(doc) &&
    doc.documentCredentialHeaders === 'absent' &&
    Number.isFinite(doc.timestamp)
  );
}

export function publishedRowsForCapture(
  session: Session,
  doc: InterceptedRequest,
): PublishedRowObservation | undefined {
  if (!session.publicRowProjections?.length || !observationAllowed(session, doc)) return;
  const sample = session.publicRowProjections.find(
    (s) =>
      s.orderKey === session.publicReadOrderKey &&
      s.requestTime === doc.timestamp &&
      s.url === doc.url,
  );
  return sample?.observation;
}

/** Checkpoint just the requested fields while their document is still open.
 * These are discovery examples. The installed read must match them separately. */
export async function observePublishedRows(
  session: Session,
  driver: BrowserDriver,
  order: PublicReadOrder,
  value: unknown,
): Promise<PublishedRowObservation> {
  const args = parseExactRecord(value, 'public_read_json_rows', [
    'url',
    'example_index',
    'selection',
  ]);
  const index = args.example_index;
  if (
    session.platform !== order.platform ||
    session.publicReadOrderKey !== order.key ||
    session.publicReadOrderOrigin !== order.origin ||
    typeof index !== 'number' ||
    !Number.isInteger(index) ||
    index < 0 ||
    index >= Math.min(5, order.examples[order.capability]?.length ?? 0)
  )
    throw Error('Expected a named example from the active public read order.');
  if (typeof args.url !== 'string' || !URL.canParse(args.url))
    throw Error('Expected the current public document URL.');
  const url = new URL(args.url);
  if (
    url.protocol !== 'https:' ||
    url.origin !== order.origin ||
    url.href !== args.url ||
    url.hash ||
    url.username ||
    url.password ||
    [...url.searchParams.keys()].some(isSecretLeafKey)
  )
    throw Error('Expected the exact HTTPS document on the ordered origin.');
  const current = async (): Promise<InterceptedRequest> => {
    const doc = (await driver.getInterceptedRequests(session))
      .filter((r) => r.isNavigation && r.url === url.href)
      .at(-1);
    if (
      !doc ||
      !observationAllowed(session, doc) ||
      session.domNavigations?.at(-1)?.url !== url.href ||
      (await driver.getUrl(session)) !== url.href
    )
      throw Error('The current page needs a confirmed anonymous document GET.');
    return doc;
  };
  const spec = parseJsonRows(args.selection);
  const before = await current();
  const requestTime = before.timestamp;
  if (typeof requestTime !== 'number') throw Error('Missing document request timestamp.');
  const prior = publishedRowsForCapture(session, before);
  if (prior?.example_index === index && isDeepStrictEqual(prior.selection, spec)) return prior;
  const expression = '({url:location.href,data:' + projectionExpression(spec) + '})';
  const read = (await driver.evaluateExpression(session, expression, { timeoutMs: 5000 })) as {
    url?: unknown;
    data?: Rows;
  } | null;
  if (read?.url !== url.href || !validProjectedRows(read.data, spec))
    throw Error('Expected bounded public result fields from this document.');
  if ((await current()).timestamp !== before.timestamp)
    throw Error('The document changed while reading the selected rows.');
  const observation = { example_index: index, selection: spec, data: read.data };
  session.publicRowProjections = [
    ...(session.publicRowProjections ?? []).filter(
      (r) => r.observation.example_index !== index && r.url !== url.href,
    ),
    { orderKey: order.key, url: url.href, requestTime, observation },
  ];
  return observation;
}

// The model chooses the decimal convention. When it omits units, reuse only
// an unambiguous rule observed for that exact field and list on every page.
function completeObservedUnits(
  spec: Selection,
  urls: string[],
  docs: readonly InterceptedRequest[],
): void {
  if (
    new Set(urls).size < 2 ||
    !spec.fields.some(
      (f) =>
        f.units === undefined && (f.format === 'decimal_comma' || f.format === 'decimal_point'),
    )
  )
    return;
  const selection = selectionForTool(spec);
  const matching = publishedRowCandidates(urls, docs, false).find(
    (c) =>
      c.items === selection.items &&
      isDeepStrictEqual(c.group, selection.group) &&
      isDeepStrictEqual(c.source, selection.source),
  );
  if (!matching?.numeric_fields) return;
  for (const field of spec.fields) {
    const requested = selection.fields[field.name];
    if (field.units !== undefined || !requested || typeof requested === 'string') continue;
    const hint = matching.numeric_fields.find(
      (h) => h.pointer === requested.pointer && h.format === field.format,
    );
    if (hint?.units.length) field.units = hint.units;
  }
}

export function jsonRowsReader(
  selection: unknown,
  pages: Array<{ input: JsonValueV1; url: string }>,
  docs: readonly InterceptedRequest[],
): {
  examples: Array<{ input: JsonValueV1; data: Rows }>;
  expression: string;
  fields: Record<string, boolean>;
} {
  const spec = parseJsonRows(selection);
  completeObservedUnits(
    spec,
    pages.map((p) => p.url),
    docs,
  );
  const examples = pages.map(({ url, input }, i) => {
    const latest = docs.filter((d) => d.isNavigation && d.url === url).at(-1);
    const sample = latest?.observed_public_json_rows;
    if (
      latest?.documentCredentialHeaders === 'absent' &&
      publicDocument(latest) &&
      sample?.example_index === i &&
      isDeepStrictEqual(sample.selection, spec) &&
      validProjectedRows(sample.data, spec)
    )
      return { input, data: sample.data };
    const blocks = capturedBlocks(url, docs);
    if (!blocks)
      return invalid('needs a complete anonymous HTML document for example ' + String(i) + '.');
    const data = projectPublishedRows(blocks, spec, publishedState, publishedNumber);
    if (containsCredential(data) || JSON.stringify(data).includes(REDACTED_CREDENTIAL_VALUE))
      return invalid('selected fields contain protected values.');
    return { input, data };
  });
  if (!examples.some((ex) => ex.data[spec.collection]?.length))
    return invalid('needs an example containing a row.');
  const expression = projectionExpression(spec);
  return { examples, expression, fields: { [spec.collection]: true } };
}

export const jsonRowsSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['source', 'items', 'collection', 'fields'],
  properties: {
    source: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'name'],
      properties: {
        kind: { type: 'string', enum: ['json_script', 'json_string_assignment'] },
        name: {
          type: 'string',
          description:
            'Exact id of an application/json script or name of a variable assigned a JSON-encoded string.',
        },
      },
    },
    group: {
      type: 'object',
      required: ['groups', 'key', 'equals'],
      additionalProperties: false,
      description:
        'Select the unique published group by its stable key, even when the order of groups changes.',
      properties: {
        groups: { type: 'string' },
        key: { type: 'string' },
        equals: { type: 'string' },
      },
    },
    items: {
      type: 'string',
      description:
        'JSON Pointer to the result array, relative to the selected group or script root.',
    },
    collection: { type: 'string', description: 'Output list name.' },
    fields: {
      type: 'object',
      minProperties: 1,
      maxProperties: 12,
      additionalProperties: {
        oneOf: [
          { type: 'string' },
          {
            type: 'object',
            additionalProperties: false,
            required: ['pointer', 'format'],
            properties: {
              pointer: { type: 'string' },
              format: { type: 'string', enum: [...formats] },
              null_if_present: {
                type: 'array',
                minItems: 1,
                maxItems: 4,
                uniqueItems: true,
                items: { type: 'string' },
                description:
                  'For decimal fields, return null when a named row-relative range bound is present.',
              },
              units: {
                type: 'array',
                maxItems: 4,
                uniqueItems: true,
                items: { type: 'string' },
                description: 'Optional accepted unit labels for a decimal field.',
              },
            },
          },
        ],
      },
      description:
        'Output names mapped to pointers inside each row. For Unix timestamps provide pointer and format.',
    },
  },
};
