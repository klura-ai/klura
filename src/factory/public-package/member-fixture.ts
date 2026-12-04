import {
  PublicContractError,
  parseJsonPointer,
  type CapabilityIdV1,
  type PackageVersionV1,
} from '../../public/contracts/common';
import {
  PACKAGE_FIXTURE_SCHEMA_VERSION,
  type PublicPackageCallFixtureV1,
  type PublicPackageRunFixtureV1,
  parsePublicPackageFixtureBytes,
} from '../../public/contracts/fixture';
import { canonicalJson, type JsonValueV1 } from '../../public/contracts/json';
import { validateJsonSchema, type JsonSchemaV1 } from '../../public/contracts/json-schema';
import {
  evaluateOutcomeContracts,
  type OutcomeJsonArrayMapProjectionV1,
  type StructuralMatcherV1,
} from '../../public/contracts/outcome';
import type { PublicReadCapabilityV1 } from '../../public/contracts/package';
import { installedCollection } from './installed-read';
import { compilePublicPackageSource, type PublicPackageSourceV1 } from './compiler';
import { PublicCallerV1 } from '../../consumer/call';
import { planScrapeRun } from '../../consumer/scrape/planner';
import { resolveJsonPointer } from '../../public/contracts/value-expression';

function unsupported(): never {
  throw new PublicContractError(
    'member_fixture',
    'Cannot construct a replayable synthetic example from the reviewed input, fields and success conditions.',
  );
}

// All example values come from public contract constraints or constants. Never
// walk a live response: even its keys, array lengths and headers may be private.
/** @returns an example value of whichever JSON type `schema` declares. */
function sample(schema: JsonSchemaV1, budget: { nodes: number; variant?: number }): JsonValueV1 {
  if (--budget.nodes < 0) return unsupported();
  if (schema.enum?.length)
    return structuredClone(
      schema.enum[(budget.variant ?? 0) % schema.enum.length] ?? unsupported(),
    );
  switch (schema.type) {
    case 'null':
      return null;
    case 'boolean':
      return (budget.variant ?? 0) % 2 === 0;
    case 'number':
    case 'integer':
      return Math.min(
        schema.maximum ?? Infinity,
        Math.max(schema.minimum ?? -Infinity, 1) + (budget.variant ?? 0),
      );
    case 'string': {
      const length = Math.max(schema.minLength ?? 0, Math.min(7, schema.maxLength ?? 7));
      if (length > 4096) return unsupported();
      const text = budget.variant ? String(budget.variant) + 'Example' : 'Example';
      return text.padEnd(length, 'x').slice(0, length);
    }
    case 'array': {
      const length = Math.max(schema.minItems ?? 0, Math.min(1, schema.maxItems ?? 1));
      if (length > budget.nodes) return unsupported();
      return Array.from({ length }, () => sample(schema.items, budget));
    }
    case 'object': {
      const keys = Object.keys(schema.properties);
      const required = new Set(schema.required);
      for (const key of keys) {
        if (required.size >= (schema.maxProperties ?? keys.length)) break;
        required.add(key);
      }
      return Object.fromEntries(
        [...required].map((key) => [key, sample(schema.properties[key] ?? unsupported(), budget)]),
      );
    }
  }
}

function object(value: JsonValueV1): Record<string, JsonValueV1> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return unsupported();
  return value;
}

// Reconstruct only named JSON object branches. Numeric array paths and
// conflicting projections are refused unless the finished fixture proves them.
function put(root: JsonValueV1, pointer: string, value: JsonValueV1): JsonValueV1 {
  if (pointer === '') return value;
  const parts = pointer
    .slice(1)
    .split('/')
    .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));
  let parent = object(root);
  for (const [i, key] of parts.entries()) {
    if (i === parts.length - 1) {
      Object.defineProperty(parent, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    } else {
      if (!Object.hasOwn(parent, key))
        Object.defineProperty(parent, key, {
          value: {},
          enumerable: true,
          configurable: true,
          writable: true,
        });
      parent = object(parent[key] ?? unsupported());
    }
  }
  return root;
}

function arrayRows(rule: OutcomeJsonArrayMapProjectionV1, rows: JsonValueV1): JsonValueV1 {
  if (!Array.isArray(rows) || rule.projection.op !== 'object' || rule.include_when) unsupported();
  const fields = Object.entries(rule.projection.entries);
  return rows.map((row) => {
    let result: JsonValueV1 = {};
    for (const [key, expr] of fields) {
      if (expr.op !== 'get' || expr.from !== 'raw_item' || !Object.hasOwn(object(row), key))
        unsupported();
      result = put(result, expr.pointer, object(row)[key] ?? unsupported());
    }
    return result;
  });
}

export function syntheticMemberFixture(
  capability: PublicReadCapabilityV1,
  name: CapabilityIdV1,
  version: PackageVersionV1,
  observedOutcome: string,
  observedCase: string | undefined,
): PublicPackageCallFixtureV1 {
  return syntheticCall(
    capability,
    name,
    version,
    observedOutcome,
    observedCase,
    sample(capability.input_schema, { nodes: 512 }),
    (data) => data,
  );
}

function syntheticCall(
  capability: PublicReadCapabilityV1,
  name: CapabilityIdV1,
  version: PackageVersionV1,
  observedOutcome: string,
  observedCase: string | undefined,
  input: JsonValueV1,
  page: (data: JsonValueV1) => JsonValueV1,
): PublicPackageCallFixtureV1 {
  const outcome = capability.outcomes.find(
    (o) => o.outcome_id === observedOutcome && o.class === 'success',
  );
  const rule = outcome?.cases.find((c) => c.case_id === observedCase);
  if (!rule || !outcome?.output_schema) return unsupported();
  const strategyId = rule.strategy_ids[0] ?? unsupported();
  const budget = { nodes: 512 };
  validateJsonSchema(input, capability.input_schema);
  let data = page(sample(outcome.output_schema, budget));
  for (const assertion of rule.assertions) {
    if (assertion.kind !== 'input_output_equal') return unsupported();
    data = put(
      data,
      assertion.output_pointer,
      resolveJsonPointer(input, assertion.input_pointer, 'synthetic input'),
    );
  }
  let body: JsonValueV1 = {};
  const projection = rule.projection;
  switch (projection.kind) {
    case 'body':
      body = structuredClone(data);
      break;
    case 'json_pointer':
      body = put(body, projection.pointer, structuredClone(data));
      break;
    case 'json_array_map':
      body = put(body, projection.items_pointer, arrayRows(projection, data));
      break;
    case 'json_object':
      for (const [key, entry] of Object.entries(projection.entries)) {
        const field = object(data)[key];
        if (field === undefined) return unsupported();
        body =
          entry.kind === 'json_pointer'
            ? put(body, entry.pointer, structuredClone(field))
            : put(body, entry.items_pointer, arrayRows(entry, field));
      }
      break;
    default:
      return unsupported();
  }
  let status = 200;
  function apply(matcher: StructuralMatcherV1): void {
    if (matcher.op === 'all') matcher.items.forEach(apply);
    else if (matcher.op === 'status_in') status = matcher.values[0] ?? unsupported();
    else if (matcher.op === 'json_pointer' && matcher.test === 'equals')
      body = put(body, matcher.pointer, matcher.value);
  }
  apply(rule.matcher);
  if (body === null || typeof body !== 'object') return unsupported();
  const response = {
    status,
    headers: {},
    media_type: 'application/json',
    body_kind: Array.isArray(body) ? ('json_array' as const) : ('json_object' as const),
    body,
    target_requests: 1,
  };
  const evaluated = evaluateOutcomeContracts(capability.outcomes, strategyId, response, {
    input,
    maximum_output_bytes: capability.max_encoded_outcome_bytes,
  });
  if (
    evaluated.kind !== 'outcome' ||
    evaluated.outcome_id !== outcome.outcome_id ||
    evaluated.case_id !== rule.case_id ||
    canonicalJson(evaluated.data) !== canonicalJson(data)
  )
    return unsupported();
  return {
    fixture_schema_version: PACKAGE_FIXTURE_SCHEMA_VERSION,
    kind: 'call',
    version,
    capability: name,
    input,
    responses: [{ strategy_id: strategyId, response }],
    expected: { result: { ...evaluated, attempts: 1 } },
    caller_bounds: null,
    input_mode_id: null,
  };
}

/** Build two entirely synthetic pages from a reviewed cursor contract, then
 * replay through the installed collection. No live row, input or cursor is accepted. */
export async function syntheticMemberRunFixture(
  source: PublicPackageSourceV1,
  name: CapabilityIdV1,
  mode: PublicPackageRunFixtureV1['input_mode_id'],
  outcome: string,
  caseId: string,
): Promise<PublicPackageRunFixtureV1> {
  const pkg = compilePublicPackageSource(source).package;
  const cap = pkg.capabilities[name];
  const collection = cap?.collection;
  const task = collection?.task_kinds[0];
  const emit = task?.emit;
  const cursor = task?.pagination?.contract;
  if (
    !cap ||
    cap.authentication.mode !== 'required' ||
    cap.input_schema.type !== 'object' ||
    !collection ||
    collection.task_kinds.length !== 1 ||
    !task ||
    task.capability !== name ||
    task.fanout.length ||
    !emit ||
    emit.cardinality !== 'array' ||
    emit.projection.op !== 'get' ||
    emit.projection.from !== 'raw_item' ||
    emit.projection.pointer !== '' ||
    cursor?.kind !== 'cursor' ||
    !task.page_outcome_ids.some((id) => id === outcome)
  )
    return unsupported();
  const input = sample(cap.input_schema, { nodes: 512 });
  const plan = planScrapeRun(cap, pkg.capabilities, input, {}, mode ?? undefined);
  if (plan.roots.length !== 1) return unsupported();
  const firstInput = object(plan.roots[0]?.input ?? unsupported());
  const cursorSchema = cap.input_schema.properties[cursor.bind_input];
  if (!cursorSchema) return unsupported();
  const next = sample(cursorSchema, { nodes: 512, variant: 1 });
  const continuation = { ...firstInput, [cursor.bind_input]: next };
  if (canonicalJson(firstInput) === canonicalJson(continuation)) return unsupported();
  const expected: JsonValueV1[] = [];
  const pages = [firstInput, continuation].map((args, index) =>
    syntheticCall(cap, name, pkg.version, outcome, caseId, args, (data) => {
      const placeholders = resolveJsonPointer(data, emit.items_pointer, 'synthetic list');
      if (!Array.isArray(placeholders) || !placeholders.length) unsupported();
      const rows = placeholders.map(() => {
        const row = sample(collection.item_schema, { nodes: 512, variant: expected.length });
        expected.push(row);
        return row;
      });
      data = put(data, emit.items_pointer, rows);
      if (index === 0) return put(data, cursor.value_pointer, next);
      const parts = cursor.value_pointer.split('/');
      const leaf = parts.pop();
      if (!leaf || !parts.length) unsupported();
      const parent = object(
        resolveJsonPointer(
          data,
          parseJsonPointer(parts.join('/'), 'synthetic cursor'),
          'synthetic cursor',
        ),
      );
      Reflect.deleteProperty(parent, leaf.replace(/~1/g, '/').replace(/~0/g, '~'));
      return data;
    }),
  );
  const responses = pages.flatMap((page) => page.responses);
  let step = 0;
  // Settles like an async function: a mismatch rejects rather than throws.
  const serve = (
    _cap: PublicReadCapabilityV1,
    strategy: PublicReadCapabilityV1['strategies'][number],
    options: { input: JsonValueV1 },
  ): Promise<(typeof responses)[number]['response']> => {
    const record = responses[step];
    const page = pages[step];
    if (
      !record ||
      !page ||
      record.strategy_id !==
        (strategy.kind === 'http_request' ? strategy.request.strategy_id : strategy.strategy_id) ||
      canonicalJson(page.input) !== canonicalJson(options.input)
    )
      return Promise.reject(Error('Unexpected synthetic collection request.'));
    step++;
    return Promise.resolve(record.response);
  };
  const replay = new PublicCallerV1(serve, Math.random, serve, serve, serve);
  const run = await installedCollection(source, name, input, {}, mode, replay, {
    contractId: cap.authentication.authentication_contract_id,
    state: { cookies: [], origins: [] },
  });
  if (
    run.result.kind !== 'scrape_outcome' ||
    run.result.stop.kind !== 'source_exhausted' ||
    step !== 2 ||
    canonicalJson(run.items) !== canonicalJson(expected)
  )
    return unsupported();
  // The local run id is not part of the replayable fixture.
  const result = Object.fromEntries(Object.entries(run.result).filter(([key]) => key !== 'run_id'));
  const fixture = parsePublicPackageFixtureBytes(
    Buffer.from(
      JSON.stringify({
        fixture_schema_version: PACKAGE_FIXTURE_SCHEMA_VERSION,
        kind: 'run',
        version: pkg.version,
        capability: name,
        input,
        responses,
        input_mode_id: mode,
        caller_bounds: {},
        expected: { result, items: expected },
      }),
    ),
    'synthetic member collection',
  );
  if (fixture.kind !== 'run') return unsupported();
  return fixture;
}
