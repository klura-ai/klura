// Build the first package review from the request the strategy actually
// declares and the result fields the author wants its caller to receive.
import { buildPublicHttpRequest } from '../../consumer/execution/node-http';
import { projectHtml } from '../../consumer/execution/html-projection';
import { readConsumerRuntimeVersion } from '../../consumer/runtime-version';
import type { InterceptedRequest } from '../../drivers/types/network';
import { matchAnonymousGetCapture } from '../../response/captured-body';
import { isSecretLeafKey } from '../../gate/credential-secrets';
import {
  parseBoundedRecord,
  parseCapabilityId,
  parseExactRecord,
  parseJsonPointer,
  parseString,
} from '../../public/contracts/common';
import {
  assertJsonValue,
  canonicalJson,
  parseStrictJson,
  type JsonValueV1,
} from '../../public/contracts/json';
import { parseJsonSchema, validateJsonSchema } from '../../public/contracts/json-schema';
import { projectOutcome } from '../../public/contracts/outcome-projection';
import type { OutcomeJsonObjectEntryV1, OutcomeProjectionV1 } from '../../public/contracts/outcome';
import type { Strategy } from '../../strategies/skills';
import { exportReviewedLocalFetchStrategySource } from './http-export';
import { inferPublishedOutcomeSchema, isHollowRecord, MAX_OUTCOME_BYTES_V1 } from './outcome-shape';
import { inputSchemaFromParams, savedReadExample } from './package-readiness';
import type { ReadDraftInput } from './saved-read-review';
import { requestedDetailIdentifiers } from './fixture-identifiers';

/** Public test inputs supplied by the session owner before discovery starts. */
export function parsePublicReadExamples(value: unknown): Record<string, JsonValueV1[]> {
  const field = 'public_read_examples';
  assertJsonValue(value, field, 12);
  const record = parseBoundedRecord(value, field, 32);
  const entries = Object.entries(record).map(([name, examples]) => {
    parseCapabilityId(name, field);
    if (!Array.isArray(examples) || !examples.length || examples.length > 5)
      throw Error(field + '.' + name + ' needs one to five public inputs.');
    if (examples.some(Array.isArray))
      throw Error(field + '.' + name + ' needs named inputs or scalar values.');
    const copy = parseStrictJson(JSON.stringify(examples), field, 16_384, 12);
    return [name, copy as JsonValueV1[]] as const;
  });
  return Object.fromEntries(entries);
}

export function namedPublicReadExamples(
  examples: readonly JsonValueV1[],
  paramNames: string[],
): Array<Record<string, JsonValueV1>> {
  return examples.map((value) => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value;
    const [name] = paramNames;
    if (paramNames.length !== 1 || name === undefined || Array.isArray(value))
      throw Error(
        'invalid_strategy: public_read needs named inputs for a requested example with multiple or unknown parameters.',
      );
    return { [name]: value };
  });
}

export function discoverPublicRead(
  platform: string,
  capability: string,
  strategy: Strategy,
  intent: unknown,
  fallbackArgs: Record<string, unknown>,
  captures: readonly InterceptedRequest[],
  requestedExamples: readonly JsonValueV1[] = [],
): ReturnType<typeof discoveredReadReview> {
  const invalid = (reason: string): never => {
    throw Error('invalid_strategy: public_read ' + reason);
  };
  const spec = parseExactRecord(
    intent,
    'public_read',
    intent && typeof intent === 'object' && Object.hasOwn(intent, 'examples')
      ? ['description', 'fields', 'examples']
      : ['description', 'fields'],
  );
  const description = parseString(spec.description, 'public_read.description', 2000);
  function publicFields(value: unknown, path: string): Array<[string, unknown]> {
    const entries = Object.entries(parseBoundedRecord(value, path, 32));
    if (!entries.length) return invalid('needs at least one public result field at ' + path);
    for (const [name] of entries) {
      if (
        !/^[a-zA-Z]\w{0,63}$/.test(name) ||
        ['constructor', 'prototype'].includes(name) ||
        isSecretLeafKey(name)
      ) {
        return invalid('requires public result field names at ' + path);
      }
    }
    return entries;
  }
  const entries = publicFields(spec.fields, 'public_read.fields').map(([name, value]) => {
    const path = 'public_read.fields.' + name;
    let entry: OutcomeJsonObjectEntryV1;
    if (typeof value === 'string') {
      entry = { kind: 'json_pointer', pointer: parseJsonPointer(value, path) };
    } else {
      const rows = parseExactRecord(value, path, ['items', 'fields']);
      entry = {
        kind: 'json_array_map',
        items_pointer: parseJsonPointer(rows.items, path + '.items'),
        include_when: null,
        limit: null,
        projection: {
          op: 'object',
          entries: Object.fromEntries(
            publicFields(rows.fields, path + '.fields').map(([field, pointer]) => [
              field,
              {
                op: 'get',
                from: 'raw_item',
                pointer: parseJsonPointer(pointer, path + '.fields.' + field),
              },
            ]),
          ),
        },
      };
    }
    return [name, entry] as const;
  });
  const projection: OutcomeProjectionV1 = {
    kind: 'json_object',
    entries: Object.fromEntries(entries),
  };
  if (
    strategy.strategy !== 'fetch' ||
    strategy.method !== 'GET' ||
    (strategy.transport && strategy.transport !== 'node')
  ) {
    return invalid(
      'discovery from captured responses needs a public GET fetch (strategy "fetch", method "GET", Node transport). ' +
        'For a browser page read, drop public_read and `strategy` and call save_strategy with only platform, capability and session_id.',
    );
  }
  const inputSchema = inputSchemaFromParams(strategy);
  const http = {
    tier: 'fetch',
    strategy_id: 'read_request',
    context: 'node',
    replay: 'safe_read',
    response_body_limit_bytes: 1_000_000,
  };
  const compiled = exportReviewedLocalFetchStrategySource({
    ...Object.fromEntries(Object.entries(http).filter(([key]) => key !== 'tier')),
    local_strategy: strategy,
    input_schema: inputSchema,
  });
  if (compiled.projection.kind === 'html') {
    const fields = compiled.projection.extract;
    const missing: string[] = [];
    for (const [name, entry] of entries) {
      const pointer = entry.kind === 'json_pointer' ? entry.pointer : entry.items_pointer;
      const root = pointer.split('/')[1];
      if (root !== undefined && !Object.hasOwn(fields, root)) {
        const hint = Object.hasOwn(fields, name) ? ' (the extractor declares /' + name + ')' : '';
        missing.push(name + ' uses ' + pointer + hint);
      }
    }
    if (missing.length)
      return invalid(
        'fields must point into response.extract output. ' +
          missing.join(', ') +
          '. Available top-level pointers: ' +
          Object.keys(fields)
            .map((key) => '/' + key)
            .join(', ') +
          '.',
      );
  }
  const extraValue: unknown = spec.examples ?? [];
  if (!Array.isArray(extraValue) || extraValue.length > 4)
    return invalid('accepts up to four additional captured example inputs.');
  const extra = extraValue as unknown[];
  const acceptedInput = parseJsonSchema(inputSchema);
  const requested = namedPublicReadExamples(
    requestedExamples,
    Object.keys(strategy.notes?.params ?? {}),
  );
  const args = [savedReadExample(strategy) ?? fallbackArgs, ...requested, ...extra];
  const inputs = new Map<string, JsonValueV1>();
  for (const candidate of args) {
    const value = parseStrictJson(JSON.stringify(candidate), 'public_read.example', 16_384, 12);
    validateJsonSchema(value, acceptedInput, 'public_read.example');
    inputs.set(canonicalJson(value), value);
  }
  if (inputs.size > 5)
    return invalid(
      'accepts up to five distinct public example inputs including the primary input.',
    );
  // Compare every distinct ordered input before interpreting any response.
  // This read-only step lets an author keep already captured examples.
  const observations: Array<{ input: JsonValueV1; capture: InterceptedRequest }> = [];
  const missing: string[] = [];
  const capturedLabels: string[] = [];
  for (const [index, input] of [...inputs.values()].entries()) {
    const label = index === 0 ? 'the primary strategy example' : `additional example ${index}`;
    const request = buildPublicHttpRequest(compiled, { input, bindings: {} });
    if (
      [...request.url.searchParams.keys(), ...Object.keys(request.headers)].some(isSecretLeafKey)
    ) {
      return invalid('cannot derive a public contract from credential-bearing requests.');
    }
    const match = matchAnonymousGetCapture(captures, request.url, request.headers);
    if (match.reason === 'captured') {
      capturedLabels.push(label);
      observations.push({ input, capture: match.capture });
    } else {
      missing.push(label + ' (' + captureMismatchHint(match, captures, request.url) + ')');
    }
  }
  if (missing.length) {
    const retained = capturedLabels.length
      ? ' Already captured: ' + capturedLabels.join(', ') + '. Reuse these observations.'
      : '';
    return invalid(
      'needs a complete matching anonymous GET response for ' +
        missing.join(', ') +
        '.' +
        retained +
        ' Compare the strategy and existing log first. Inputs are numbered after deduplication, starting with the strategy example, then ordered inputs and additional examples.',
    );
  }
  const examples: Array<{ input: JsonValueV1; data: JsonValueV1 }> = [];
  let bodyKind: string | undefined;
  for (const { input, capture: observed } of observations) {
    const media = (observed.responseMimeType || '').split(';')[0]?.trim().toLowerCase() ?? '';
    let body: JsonValueV1;
    if (compiled.projection.kind === 'html') {
      if (
        !/[/+]x?html(?:\+xml)?$/.test(media) ||
        observed.responseBodyFormat === 'json' ||
        typeof observed.responseBody !== 'string'
      )
        return invalid('needs a captured HTML document.');
      body = projectHtml(observed.responseBody, compiled.projection);
    } else {
      // A capture without a recorded media type (a response read by the page's
      // own fetch) counts when its body was captured as parsed JSON. A recorded
      // type that is not JSON still disqualifies it, and is named.
      const parsedJson = media === '' && observed.responseBodyFormat === 'json';
      if (media !== 'application/json' && !media.endsWith('+json') && !parsedJson)
        return invalid(
          'needs a captured JSON response; ' +
            observed.url +
            ' was recorded as ' +
            (media || 'an unnamed media type without a parsed JSON body') +
            '.',
        );
      const raw = observed.responseBody;
      body = parseStrictJson(
        typeof raw === 'string' && observed.responseBodyFormat !== 'json'
          ? raw
          : JSON.stringify(raw),
        'public_read.response',
        1_000_000,
        12,
      );
    }
    const kind = Array.isArray(body) ? 'json_array' : 'json_object';
    if (!body || typeof body !== 'object' || (bodyKind && bodyKind !== kind))
      return invalid('needs a consistent object or array response.');
    bodyKind = kind;
    const data = projectOutcome(projection, {
      status: 200,
      headers: {},
      media_type: media,
      body_kind: kind,
      body,
    });
    if (!data || typeof data !== 'object' || Array.isArray(data))
      return invalid('requires a result object.');
    if (
      isHollowRecord(data, input) ||
      Buffer.byteLength(JSON.stringify(data)) > MAX_OUTCOME_BYTES_V1
    )
      return invalid('needs a populated, bounded example of the requested result.');
    examples.push({ input, data });
  }
  if (!bodyKind) return invalid('needs at least one observed result.');
  return discoveredReadReview({
    platform,
    capability,
    origin: compiled.request.base_url,
    description,
    inputSchema,
    examples,
    fields: projection.entries,
    projection,
    bodyKind,
    strategyBlock: http,
  });
}

/** Shared release contract for a first anonymous read with installed call fixtures. */
export function discoveredReadReview(options: {
  platform: string;
  capability: string;
  origin: string;
  description: string;
  inputSchema: unknown;
  examples: Array<{ input: JsonValueV1; data: JsonValueV1 }>;
  fields: Record<string, unknown>;
  projection: OutcomeProjectionV1;
  bodyKind: string;
  strategyBlock: { strategy_id: string } & Record<string, unknown>;
  browserResources?: import('../../consumer/execution/public-browser/resource-policy').BrowserResourcePolicyV1;
}): ReadDraftInput & {
  review: ReadDraftInput['review'] & Record<string, unknown>;
  examples: Array<{ input: JsonValueV1; data: JsonValueV1 }>;
} {
  const {
    platform,
    capability,
    origin,
    description,
    inputSchema,
    examples,
    fields,
    projection,
    bodyKind,
    strategyBlock,
    browserResources,
  } = options;
  const invalid = (reason: string): never => {
    throw Error('invalid_strategy: public_read ' + reason);
  };
  const ids = requestedDetailIdentifiers(capability, examples[0]?.input);
  // A catalogue number or station code may be published as plain 'id'.
  // Require two different observed values and an unambiguous correspondence.
  if (!ids.length && /(?:^get_|_details?(?:_|$))/.test(capability) && Object.hasOwn(fields, 'id')) {
    const firstInput = examples[0]?.input;
    if (firstInput && typeof firstInput === 'object' && !Array.isArray(firstInput)) {
      const matching = Object.entries(firstInput).filter(([key]) => {
        if (!/^(?:code|sku|number)$|_(?:code|sku|number)$/i.test(key)) return false;
        const values = new Set<string | number>();
        let equalCount = 0;
        for (const { input, data } of examples) {
          if (
            !input ||
            typeof input !== 'object' ||
            Array.isArray(input) ||
            !data ||
            typeof data !== 'object' ||
            Array.isArray(data)
          )
            return false;
          const value = input[key];
          if (typeof value !== 'string' && typeof value !== 'number') return false;
          if (data.id === value) equalCount++;
          values.add(value);
        }
        if (equalCount && equalCount !== examples.length) {
          return invalid(
            'observed conflicting result IDs for ' +
              key +
              '. Review the record identity before saving.',
          );
        }
        return equalCount === examples.length && values.size >= 2;
      });
      if (matching.length === 1 && matching[0]) ids.push(matching[0]);
    }
  }
  const assertions = ids.map(([key]) => {
    let output: string | undefined;
    if (Object.hasOwn(fields, key)) output = key;
    else if (ids.length === 1 && Object.hasOwn(fields, 'id')) output = 'id';
    if (!output) return invalid('needs a result field for the requested identifier ' + key + '.');
    return {
      assertion_id: 'check_' + key,
      kind: 'input_output_equal',
      input_pointer: '/' + key,
      output_pointer: '/' + output,
    };
  });
  // Descriptive values may be absent or null on a later call; the fields the
  // assertions read stay required.
  const shape = inferPublishedOutcomeSchema(
    examples,
    assertions.map((assertion) => assertion.output_pointer),
  );
  const version = readConsumerRuntimeVersion();
  const [major, minor] = version.split('.');
  // Only a read whose evidence needed the appended-query redirect follows one hop.
  const redirectHops = browserResources?.egress_rules.some((rule) => rule.redirect_appended_query)
    ? 1
    : 0;
  const contract = {
    description,
    visibility: 'public',
    effect: 'read',
    authentication: { mode: 'none' },
    request_origins: browserResources ? [] : [origin],
    navigation_origins: browserResources ? [origin] : [],
    origin_traffic_policies: [
      {
        origin,
        max_concurrency: 1,
        requests_per_second: 1,
        burst: 1,
        min_delay_ms: 1000,
        max_redirect_hops: redirectHops,
        circuit_breaker: {
          transient_failure_threshold: 2,
          transient_window_ms: 30000,
          cooldown_ms: 60000,
        },
      },
    ],
    browser_resources: browserResources ?? null,
    max_target_requests_per_call: 1 + redirectHops,
    max_encoded_outcome_bytes: MAX_OUTCOME_BYTES_V1,
    call_timeouts: { per_request_timeout_ms: 15000, total_timeout_ms: 30000 },
    call_retry_policy: {
      max_retries: 0,
      on: [],
      base_delay_ms: 100,
      max_delay_ms: 100,
      jitter_ratio: 0,
      honor_structural_retry_after: false,
    },
    input_schema: inputSchema,
    control: null,
    collection: null,
    outcomes: [
      {
        outcome_id: 'found',
        class: 'success',
        output_schema: shape,
        cases: [
          {
            case_id: 'matched',
            strategy_ids: [strategyBlock.strategy_id],
            matcher: {
              op: 'all',
              items: [
                { op: 'status_in', values: [200] },
                { op: 'body_kind', value: bodyKind },
              ],
            },
            projection,
            assertions,
            retry_after: null,
          },
        ],
      },
    ],
  };
  return {
    platform,
    examples,
    review: {
      package_id: platform,
      version: '0.1.0',
      authentication_contracts: {},
      catalog: {
        display_name: platform,
        description: 'Read public data from ' + platform + '.',
        domains: [new URL(origin).hostname],
        tags: [],
        state: 'installable',
        runtime_range: {
          minimum_inclusive: version,
          maximum_exclusive: `${major}.${Number(minor) + 1}.0`,
        },
      },
      capabilities: {
        [capability]: {
          [browserResources ? 'page_script' : 'http']: strategyBlock,
          contract,
          fixtures: examples.map(({ input }, i) => ({
            kind: 'call',
            fixture_id: `${capability}_${i + 1}`,
            input,
          })),
        },
      },
    },
  };
}

function captureMismatchHint(
  match: ReturnType<typeof matchAnonymousGetCapture>,
  captures: readonly InterceptedRequest[],
  url: URL,
): string {
  if (match.reason === 'clipped')
    return 'clipped during capture; reading more log slices cannot recover the missing part';
  if (match.reason === 'encoded')
    return 'recorded as base64; a decoded JSON or HTML observation is required';
  const detail = 'detail' in match ? match.detail : undefined;
  switch (detail) {
    case 'credentialed':
      return (
        'the captured request to ' +
        url.href +
        ' carried cookies or credentials, so it is not an anonymous ' +
        'observation; open it again with perform_action navigate (in the ordered read session Klura clears the ' +
        "site's cookies before each navigation to its origin), then retry the same save"
      );
    case 'not_ok':
      return (
        'the captured request to ' +
        url.href +
        ' returned status ' +
        String('status' in match ? match.status : '') +
        ('redirect' in match && match.redirect
          ? ' and redirected to ' + match.redirect + '; request the final address'
          : '')
      );
    default:
      return (
        'no exact match for its URL, method, required headers and successful anonymous response' +
        nearestCaptureHint(captures, url)
      );
  }
}

// Show the address the strategy renders next to the closest captured GET, so a
// path or encoding difference is visible in one step.
function nearestCaptureHint(captures: readonly InterceptedRequest[], url: URL): string {
  const rendered = url.href;
  let best: string | undefined;
  let bestLength = -1;
  for (const capture of captures) {
    if (
      capture.method !== 'GET' ||
      typeof capture.url !== 'string' ||
      !capture.url.startsWith(url.origin + '/')
    )
      continue;
    let length = 0;
    while (length < rendered.length && rendered[length] === capture.url[length]) length++;
    if (length > bestLength) {
      best = capture.url;
      bestLength = length;
    }
  }
  return (
    '; the strategy requests ' +
    rendered +
    (best ? ', closest captured GET ' + best : ', and no GET on that origin was captured')
  );
}
