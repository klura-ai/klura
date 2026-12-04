// Exports a saved local `fetch` strategy as the public http_request strategy
// source. The package format already carries PublicHttpStrategyV1 and the
// compiler already parses it; this is the projection from the local tier onto
// it, so the fastest tier has a route into a package rather than stopping at
// review.
//
// The local tier is broader than the public one. Everything it can express and
// the public profile cannot is rejected by name here rather than silently
// dropped — a strategy that exports minus its dynamic parts is not the strategy
// that was verified.
import { parseHtmlProjection } from '../../public/contracts/html-projection';
import {
  parseBoundedRecord,
  parseExactRecord,
  parseJsonPointer,
  parseStableContractId,
  PublicContractError,
  type JsonPointerV1,
} from '../../public/contracts/common';
import { parseJsonSchema, type JsonSchemaV1 } from '../../public/contracts/json-schema';
import type { PublicHttpStrategyV1 } from '../../public/contracts/package';
import type { HttpQueryValueExpressionV1 } from '../../public/contracts/http-query-expression';
import type { ValueExpressionV1 } from '../../public/contracts/value-expression';
import { literalPathDefaults, prepareQueryDefaults } from '../../execution/query-defaults';

/**
 * Public source for one http_request strategy.
 *
 * Identical to the compiled shape: unlike the page-script source, an http
 * strategy carries no digest that the compiler fills in later, so there is
 * nothing for a separate source type to vary.
 */
export type PublicHttpStrategySourceV1 = PublicHttpStrategyV1;

// eslint-disable-next-line sonarjs/slow-regex
const PLACEHOLDER_RE = /\{\{([^}]*)\}\}/g;

/**
 * Compiles one local `{{name}}` template string into a value expression.
 *
 * Every placeholder must name a top-level property of the reviewed input
 * schema. That is what makes the export honest: the public strategy takes its
 * inputs from the declared contract, so a placeholder the schema does not
 * declare has no value to read at call time and is rejected rather than
 * exported as a literal.
 */
export function compileTemplateExpression(
  template: string,
  inputProperties: ReadonlySet<string>,
  field: string,
  encodeEndpointQueryInputs = false,
  pathDefaults?: ReadonlyMap<string, string>,
): ValueExpressionV1 {
  const parts: ValueExpressionV1[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  const queryStart = encodeEndpointQueryInputs ? template.indexOf('?') : -1;
  const fragmentStart = template.indexOf('#');
  const firstDelimiter = template.search(/[?#]/);
  PLACEHOLDER_RE.lastIndex = 0;

  while ((match = PLACEHOLDER_RE.exec(template)) !== null) {
    const name = (match[1] ?? '').trim();
    if (match.index > lastIndex) {
      parts.push({ op: 'literal', value: template.slice(lastIndex, match.index) });
    }
    if (name.length === 0) {
      throw new PublicContractError(field, 'contains an empty {{}} placeholder');
    }
    if (name.startsWith('__gen')) {
      throw new PublicContractError(
        field,
        `references the generated value "${name}", which is arbitrary local JavaScript with no ` +
          `public equivalent. A package strategy declares its inputs; it cannot run code to ` +
          `invent them. Replace the generated value with a caller argument, or export this ` +
          `capability at the page-script tier where the program runs in the page.`,
      );
    }
    if (!inputProperties.has(name)) {
      throw new PublicContractError(
        field,
        `references "${name}", which is not a top-level property of the reviewed input_schema. ` +
          `Every placeholder must read from a declared caller input: ` +
          `[${[...inputProperties].join(', ') || 'none declared'}]`,
      );
    }
    const inPath = pathDefaults && (firstDelimiter < 0 || match.index < firstDelimiter);
    const fallback = inPath ? pathDefaults.get(name) : undefined;
    const input = {
      op: 'input',
      pointer: inputPointer(name, field),
      ...(fallback === undefined ? {} : { default_string: fallback }),
    } as const;
    // A sibling query value must stay data, including when it contains the
    // name of one of the seeded defaults (for example, q="a&page_size=1").
    if (inPath) {
      parts.push({ op: 'encode_path', value: { op: 'to_string', value: input } });
    } else if (
      queryStart >= 0 &&
      match.index > queryStart &&
      (fragmentStart < 0 || match.index < fragmentStart)
    ) {
      parts.push({ op: 'url_encode', value: { op: 'to_string', value: input } });
    } else {
      parts.push(input);
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < template.length) {
    parts.push({ op: 'literal', value: template.slice(lastIndex) });
  }
  const [only] = parts;
  if (only === undefined) return { op: 'literal', value: '' };
  // A placeholder that is the whole value keeps the caller's type. One joined
  // to other text becomes text, as it did when the local runtime interpolated
  // it: a numeric id in a URL path is declared a number and sent as its digits.
  if (parts.length === 1) return only;
  return {
    op: 'concat',
    values: parts.map((part) => (part.op === 'input' ? { op: 'to_string', value: part } : part)),
  };
}

/** HTTP field names are case-insensitive on the wire; the public request
 *  declares them in their canonical lowercase form, so a saved header keeps
 *  its verified value under the name the parser accepts. */
function lowercaseFieldNames(value: unknown): unknown {
  if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([name, entry]) => [
      name.toLowerCase(),
      entry,
    ]),
  );
}

function compileMap(
  value: unknown,
  inputProperties: ReadonlySet<string>,
  field: string,
): Record<string, ValueExpressionV1> {
  if (value === undefined || value === null) return {};
  const record = parseBoundedRecord(value, field, 64);
  const out: Record<string, ValueExpressionV1> = {};
  for (const [key, entry] of Object.entries(record)) {
    // A query or header slot only ever carries text. Local execution serializes
    // a number, boolean, or null param through URLSearchParams, so the public
    // literal is that same text (`24`, `true`, `null`), never a JSON scalar the
    // string slot would refuse at call time. Only a string can hold a {{name}}
    // template and needs compiling.
    if (typeof entry === 'number' || typeof entry === 'boolean' || entry === null) {
      out[key] = { op: 'literal', value: String(entry) };
      continue;
    }
    if (typeof entry !== 'string') {
      throw new PublicContractError(
        `${field}.${key}`,
        'must be a string, number, boolean or null in the public http profile',
      );
    }
    out[key] = compileTemplateExpression(entry, inputProperties, `${field}.${key}`);
  }
  return out;
}

function compileQueryMap(
  value: unknown,
  inputProperties: ReadonlySet<string>,
  optionalInputs: ReadonlySet<string>,
  field: string,
): Record<string, HttpQueryValueExpressionV1> {
  if (value === undefined || value === null) return {};
  const record = parseBoundedRecord(value, field, 64);
  const out: Record<string, HttpQueryValueExpressionV1> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry === 'number' || typeof entry === 'boolean' || entry === null) {
      out[key] = { op: 'literal', value: String(entry) };
      continue;
    }
    if (typeof entry !== 'string') {
      throw new PublicContractError(
        `${field}.${key}`,
        'must be a string, number, boolean or null in the public http profile',
      );
    }
    const name = exactPlaceholderName(entry);
    if (name && optionalInputs.has(name)) {
      if (!inputProperties.has(name)) {
        throw new PublicContractError(`${field}.${key}`, `references undeclared input "${name}"`);
      }
      out[key] = { op: 'optional_input', pointer: inputPointer(name, `${field}.${key}`) };
      continue;
    }
    out[key] = compileTemplateExpression(entry, inputProperties, `${field}.${key}`);
  }
  return out;
}

function separateOptionalEndpointQuery(
  endpoint: string,
  optionalInputs: ReadonlySet<string>,
  localQuery: Readonly<Record<string, HttpQueryValueExpressionV1>>,
): { endpoint: string; query: Record<string, HttpQueryValueExpressionV1> } {
  const fragmentIndex = endpoint.indexOf('#');
  const beforeFragment = fragmentIndex < 0 ? endpoint : endpoint.slice(0, fragmentIndex);
  const fragment = fragmentIndex < 0 ? '' : endpoint.slice(fragmentIndex);
  const queryIndex = beforeFragment.indexOf('?');
  if (queryIndex < 0) return { endpoint, query: {} };

  const path = beforeFragment.slice(0, queryIndex);
  const segments = beforeFragment.slice(queryIndex + 1).split('&');
  const retained: string[] = [];
  const query: Record<string, HttpQueryValueExpressionV1> = {};
  for (const segment of segments) {
    const equals = segment.indexOf('=');
    if (equals < 0) {
      retained.push(segment);
      continue;
    }
    const rawValue = segment.slice(equals + 1);
    const name = exactPlaceholderName(rawValue);
    if (!name || !optionalInputs.has(name)) {
      retained.push(segment);
      continue;
    }

    let key: string;
    try {
      key = decodeURIComponent(segment.slice(0, equals).replace(/\+/g, ' '));
    } catch {
      throw new PublicContractError(
        'http_export.local_strategy.endpoint',
        'contains an invalid encoded query key',
      );
    }
    if (Object.hasOwn(localQuery, key) && name === key && localQuery[key]?.op === 'literal') {
      throw new PublicContractError(
        `http_export.local_strategy.endpoint query.${key}`,
        `local params.${key} overrides the caller's optional input in the saved request. ` +
          'Remove the override from the strategy and verify the request with a different input before exporting.',
      );
    }
    if (Object.hasOwn(localQuery, key) || Object.hasOwn(query, key)) {
      throw new PublicContractError(
        `http_export.local_strategy.endpoint query.${key}`,
        'collides with another query parameter; the optional parameter cannot be moved safely',
      );
    }
    query[key] = {
      op: 'optional_input',
      pointer: inputPointer(name, 'http_export.local_strategy.endpoint'),
    };
  }

  const remaining = retained.length > 0 ? `?${retained.join('&')}` : '';
  return { endpoint: `${path}${remaining}${fragment}`, query };
}

function inputRequiredProperties(inputSchema: unknown): ReadonlySet<string> {
  const record = inputSchema as { required?: unknown } | null;
  if (!record || !Array.isArray(record.required)) return new Set<string>();
  return new Set(record.required.filter((name): name is string => typeof name === 'string'));
}

function exactPlaceholderName(value: string): string | null {
  if (!value.startsWith('{{') || !value.endsWith('}}')) return null;
  const name = value.slice(2, -2).trim();
  return name.length > 0 && !name.includes('{') && !name.includes('}') ? name : null;
}

function inputPointer(name: string, field: string): JsonPointerV1 {
  const escaped = name.replace(/~/g, '~0').replace(/\//g, '~1');
  return parseJsonPointer(`/${escaped}`, field);
}

/** Top-level property names of the reviewed input schema. */
function inputPropertyNames(inputSchema: unknown): ReadonlySet<string> {
  const record = inputSchema as { properties?: Record<string, unknown> } | null;
  const properties = record && typeof record === 'object' ? record.properties : undefined;
  if (!properties || typeof properties !== 'object') return new Set<string>();
  return new Set(Object.keys(properties));
}

/** A fixed GraphQL query whose variable map is exactly the closed caller
 * object can reuse that object. JSON serialization then preserves both types
 * and absent optional keys. Never forward extra caller input as variables. */
function wholeInputGraphqlBody(body: unknown, schema: JsonSchemaV1): ValueExpressionV1 | null {
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    schema.type !== 'object' ||
    schema.nullable ||
    schema.additionalProperties !== false
  )
    return null;
  const record = body as Record<string, unknown>;
  const variables = record.variables;
  if (
    Object.keys(record).length !== 2 ||
    typeof record.query !== 'string' ||
    !/^\s*query\b/.test(record.query) ||
    record.query.includes('{{') ||
    !variables ||
    typeof variables !== 'object' ||
    Array.isArray(variables)
  )
    return null;
  const entries = Object.entries(variables);
  if (
    entries.length === 0 ||
    entries.length !== Object.keys(schema.properties).length ||
    !entries.every(
      ([key, value]) => Object.hasOwn(schema.properties, key) && value === `{{${key}}}`,
    )
  )
    return null;
  // The local fetch tier prunes empty strings, nulls and empty collections
  // from optional variables. A whole-object read is equivalent for the
  // optional scalar types below, where those values cannot occur.
  for (const [key, property] of Object.entries(schema.properties)) {
    if (
      !schema.required.includes(key) &&
      ((property.type !== 'number' && property.type !== 'integer' && property.type !== 'boolean') ||
        property.nullable)
    )
      return null;
  }
  return {
    op: 'object',
    fields: {
      query: { op: 'literal', value: record.query },
      variables: {
        op: 'input',
        pointer: parseJsonPointer('', 'http_export.local_strategy.body.variables'),
      },
    },
  };
}

/** Preserve JSON types and escaping before serializing a structured fetch body.
 * A whole optional object member can disappear. An array position cannot. */
function compileJsonBody(
  value: unknown,
  properties: ReadonlySet<string>,
  omittedInputs: ReadonlySet<string>,
  field: string,
): ValueExpressionV1 {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return { op: 'literal', value };
  }
  if (typeof value === 'string') {
    return compileTemplateExpression(value, properties, field);
  }
  if (Array.isArray(value)) {
    return {
      op: 'array',
      items: value.map((item, index) =>
        compileJsonBody(item, properties, omittedInputs, `${field}[${index}]`),
      ),
    };
  }
  const members = parseBoundedRecord(value, field, 64);
  const omit: string[] = [];
  const fields = Object.fromEntries(
    Object.entries(members).map(([key, item]) => {
      const name = typeof item === 'string' ? exactPlaceholderName(item) : null;
      if (name && item === `{{${name}}}` && omittedInputs.has(name)) omit.push(key);
      return [key, compileJsonBody(item, properties, omittedInputs, `${field}.${key}`)];
    }),
  );
  return { op: 'object', fields, ...(omit.length ? { omit_missing: omit } : {}) };
}

/**
 * Exports the strict local read-only subset of the `fetch` tier: a static
 * request whose only dynamic parts are caller arguments declared in the
 * reviewed input schema. Public network and outcome policy remain explicit
 * package-source fields reviewed by the maintainer.
 */
export function exportReviewedLocalFetchStrategySource(
  value: unknown,
  effect: 'read' | 'write' = 'read',
): PublicHttpStrategySourceV1 {
  const input = parseExactRecord(value, 'http_export', [
    'local_strategy',
    'input_schema',
    'strategy_id',
    'context',
    'replay',
    'response_body_limit_bytes',
  ]);
  const inputSchema = parseJsonSchema(input.input_schema, 'http_export.input_schema');
  const properties = inputPropertyNames(inputSchema);
  const requiredProperties = inputRequiredProperties(inputSchema);
  const optionalInputs = new Set([...properties].filter((name) => !requiredProperties.has(name)));
  const local = parseBoundedRecord(input.local_strategy, 'http_export.local_strategy', 40);

  if (local.strategy !== 'fetch') {
    throw new PublicContractError('http_export.local_strategy.strategy', 'must be fetch');
  }
  if (
    local.method !== 'GET' &&
    local.method !== 'POST' &&
    !(
      effect === 'write' &&
      (local.method === 'PUT' || local.method === 'PATCH' || local.method === 'DELETE')
    )
  ) {
    throw new PublicContractError(
      'http_export.local_strategy.method',
      effect === 'read'
        ? 'must be GET or POST in the read HTTP profile'
        : 'unsupported action method',
    );
  }
  if (typeof local.baseUrl !== 'string' || local.baseUrl.length === 0) {
    throw new PublicContractError('http_export.local_strategy.baseUrl', 'must be a string');
  }
  // Generated values are arbitrary local JavaScript evaluated per call. The
  // public profile has no expression that can run them, and exporting the
  // strategy without them would ship a request that was never verified.
  if (local.generated !== undefined && local.generated !== null) {
    const names = Object.keys(
      parseBoundedRecord(local.generated, 'http_export.local_strategy.generated', 32),
    );
    throw new PublicContractError(
      'http_export.local_strategy.generated',
      `must be absent: generated values (${names.join(', ')}) are local JavaScript with no ` +
        `public equivalent. Export this capability at the page-script tier, where the program ` +
        `runs inside the page and can compute them.`,
    );
  }
  if (Array.isArray(local.prerequisites) && local.prerequisites.length > 0) {
    throw new PublicContractError(
      'http_export.local_strategy.prerequisites',
      'must be empty in the public http profile: a prerequisite needs a live page or a prior ' +
        'request, neither of which a packaged http strategy performs',
    );
  }
  if (input.context !== 'node' && input.context !== 'browser') {
    throw new PublicContractError('http_export.context', 'must be node or browser');
  }
  if (input.replay !== 'safe_read' && input.replay !== 'indeterminate') {
    throw new PublicContractError('http_export.replay', 'must be safe_read or indeterminate');
  }
  if (
    typeof input.response_body_limit_bytes !== 'number' ||
    !Number.isInteger(input.response_body_limit_bytes) ||
    input.response_body_limit_bytes < 1
  ) {
    throw new PublicContractError(
      'http_export.response_body_limit_bytes',
      'must be a positive integer',
    );
  }

  const defaults = prepareQueryDefaults(local);
  const localQuery = compileQueryMap(
    local.params,
    properties,
    optionalInputs,
    'http_export.local_strategy.params',
  );
  const pathDefaults = literalPathDefaults(local);
  for (const name of pathDefaults.keys()) {
    if (
      inputSchema.type !== 'object' ||
      inputSchema.properties[name]?.type !== 'string' ||
      !optionalInputs.has(name)
    ) {
      throw new PublicContractError(
        `http_export.local_strategy.params.${name}`,
        'a literal path default needs an optional string input',
      );
    }
    Reflect.deleteProperty(localQuery, name);
  }
  const endpointParts = separateOptionalEndpointQuery(
    defaults.endpoint,
    optionalInputs,
    localQuery,
  );
  const query = { ...localQuery, ...endpointParts.query };
  for (const name of defaults.inputs) {
    if (!optionalInputs.has(name)) {
      throw new PublicContractError(
        `http_export.local_strategy.notes.params.${name}.query_default`,
        'must name an optional input in the reviewed schema',
      );
    }
    query[name] = {
      op: 'optional_input',
      pointer: inputPointer(name, 'http_export.local_strategy.endpoint'),
    };
  }
  let bodyTemplate: string | null = null;
  if (local.body !== undefined && local.body !== null) {
    bodyTemplate = typeof local.body === 'string' ? local.body : JSON.stringify(local.body);
  }
  const field = 'http_export.local_strategy.body';
  let body: ValueExpressionV1 | null = null;
  if (bodyTemplate !== null) {
    const structured =
      effect === 'read' &&
      local.method === 'POST' &&
      !!local.body &&
      typeof local.body === 'object' &&
      (!local.contentType || local.contentType === 'json') &&
      !Object.entries((local.headers ?? {}) as object).some(
        ([key, value]) =>
          key.toLowerCase() === 'content-type' &&
          !/^(?:application\/(?:json|[\w.+-]+\+json))(?:\s*;|$)/i.test(String(value)),
      );
    if (structured && bodyTemplate.includes('{{')) {
      const notes = local.notes as { params?: Record<string, { optional?: boolean }> } | undefined;
      const omitted = new Set(
        [...optionalInputs].filter((name) => notes?.params?.[name]?.optional === true),
      );
      body =
        wholeInputGraphqlBody(local.body, inputSchema) ??
        compileJsonBody(local.body, properties, omitted, field);
    } else {
      body = compileTemplateExpression(bodyTemplate, properties, field);
    }
  }
  if (local.method === 'GET' && body !== null) {
    throw new PublicContractError(
      'http_export.local_strategy.body',
      'must be absent for a GET request',
    );
  }

  return {
    kind: 'http_request',
    context: input.context,
    request: {
      strategy_id: parseStableContractId(input.strategy_id, 'http_export.strategy_id'),
      method: local.method,
      base_url: local.baseUrl,
      endpoint: compileTemplateExpression(
        endpointParts.endpoint,
        properties,
        'http_export.local_strategy.endpoint',
        defaults.inputs.length > 0 || pathDefaults.size > 0,
        pathDefaults.size ? pathDefaults : undefined,
      ),
      headers: compileMap(
        lowercaseFieldNames(local.headers),
        properties,
        'http_export.local_strategy.headers',
      ),
      query,
      body,
      response_body_limit_bytes: input.response_body_limit_bytes,
    },
    projection:
      effect === 'write' && (local.response === undefined || local.response === null)
        ? { kind: 'status' }
        : compileResponseProjection(local.response),
    prerequisites: [],
    replay: input.replay,
  };
}

/** The public projection a local `response` declares. A JSON response projects
 *  as-is; an HTML response carries its extraction spec over unchanged, because
 *  the strategy exported must be the strategy that was verified. Two local
 *  constructs have no public equivalent and are refused by name: a `from`
 *  binding (the result comes from a prerequisite, not the request) and a
 *  `json` leaf (a dot-path read of script text). */
export function compileResponseProjection(value: unknown): PublicHttpStrategyV1['projection'] {
  const field = 'http_export.local_strategy.response';
  if (value === undefined || value === null) return { kind: 'json' };
  const response = parseBoundedRecord(value, field, 8);
  if (response.from !== undefined && response.from !== null) {
    throw new PublicContractError(
      `${field}.from`,
      'must be absent in the public http profile: the result is bound from a prerequisite, ' +
        'not read from the request. Export this capability at the page-script tier.',
    );
  }
  const format = response.format ?? 'json';
  if (format === 'json') {
    if (response.extract !== undefined && response.extract !== null) {
      throw new PublicContractError(
        `${field}.extract`,
        'must be absent for a JSON response: declare what to read as the outcome projection ' +
          '(a json_pointer or json_object over the response body) instead.',
      );
    }
    return { kind: 'json' };
  }
  if (format !== 'html') throw new PublicContractError(`${field}.format`, 'must be json or html');
  const entries = parseBoundedRecord(response.extract, `${field}.extract`, 32);
  const extract: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(entries)) {
    const spec = parseBoundedRecord(entry, `${field}.extract.${name}`, 8);
    refuseJsonLeaf(spec, `${field}.extract.${name}`);
    const fields =
      spec.fields === undefined || spec.fields === null
        ? null
        : Object.fromEntries(
            Object.entries(
              parseBoundedRecord(spec.fields, `${field}.extract.${name}.fields`, 32),
            ).map(([leafName, leaf]) => {
              const leafSpec = parseBoundedRecord(
                leaf,
                `${field}.extract.${name}.fields.${leafName}`,
                8,
              );
              refuseJsonLeaf(leafSpec, `${field}.extract.${name}.fields.${leafName}`);
              return [
                leafName,
                {
                  selector: leafSpec.selector === '' ? null : leafSpec.selector,
                  attr: leafSpec.attr ?? null,
                  multiple: leafSpec.multiple === true,
                },
              ];
            }),
          );
    extract[name] = {
      selector: spec.selector,
      attr: spec.attr ?? null,
      multiple: spec.multiple === true,
      fields,
    };
  }
  return parseHtmlProjection({ kind: 'html', extract }, `${field}.extract`);
}

function refuseJsonLeaf(spec: Record<string, unknown>, field: string): void {
  if (spec.json !== undefined && spec.json !== null) {
    throw new PublicContractError(
      `${field}.json`,
      'must be absent in the public http profile: a dot-path read of script text has no ' +
        'public equivalent. Declare the JSON leaf the outcome projection should read, or ' +
        'export at the page-script tier.',
    );
  }
}
