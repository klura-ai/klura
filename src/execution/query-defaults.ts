type LocalQueryStrategy = {
  strategy?: unknown;
  method?: unknown;
  protocol?: unknown;
  endpoint?: unknown;
  notes?: unknown;
  params?: unknown;
};

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Seed the endpoint with the exact on-wire defaults. Both executors can then
 * replace each key once when its caller input is present. */
export function prepareQueryDefaults(strategy: LocalQueryStrategy): {
  endpoint: string;
  inputs: string[];
} {
  const endpoint = typeof strategy.endpoint === 'string' ? strategy.endpoint : '';
  const docs = record(strategy.notes) && strategy.notes.params;
  const defaults = record(docs)
    ? Object.entries(docs).filter(
        (pair): pair is [string, Record<string, unknown>] =>
          record(pair[1]) && Object.hasOwn(pair[1], 'query_default'),
      )
    : [];
  if (defaults.length === 0) return { endpoint, inputs: [] };

  const hash = endpoint.indexOf('#');
  const beforeHash = hash < 0 ? endpoint : endpoint.slice(0, hash);
  const question = beforeHash.indexOf('?');
  const query = question < 0 ? '' : beforeHash.slice(question + 1);
  const segments = query.split('&');
  const keys = new URLSearchParams(query);
  for (const [name, doc] of defaults) {
    const field = `invalid_strategy: notes.params.${name}.query_default`;
    const value = doc.query_default;
    if (
      strategy.strategy !== 'fetch' ||
      strategy.method !== 'GET' ||
      strategy.protocol === 'websocket' ||
      doc.optional !== true
    ) {
      throw new Error(`${field} requires an optional parameter in a GET fetch strategy`);
    }
    if (typeof value !== 'string' && typeof value !== 'boolean' && !Number.isFinite(value)) {
      throw new Error(`${field} must be a string, finite number or boolean`);
    }
    const index = segments.indexOf(`${name}={{${name}}}`);
    if (
      !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name) ||
      Object.hasOwn(Object.prototype, name) ||
      index < 0 ||
      keys.getAll(name).length !== 1
    ) {
      throw new Error(`${field} needs exactly one endpoint query slot ${name}={{${name}}}`);
    }
    if (record(strategy.params) && Object.hasOwn(strategy.params, name)) {
      throw new Error(`${field} collides with params.${name}; remove the override`);
    }
    segments[index] = `${name}=${encodeURIComponent(String(value))}`;
  }
  return {
    endpoint:
      beforeHash.slice(0, question + 1) +
      segments.join('&') +
      (hash < 0 ? '' : endpoint.slice(hash)),
    inputs: defaults.map(([name]) => name),
  };
}

/** A literal parameter in an optional URL path slot supplies its example
 * default. Unlike a computed alias it must yield to an explicit caller value. */
export function literalPathDefaults(strategy: LocalQueryStrategy): Map<string, string> {
  const result = new Map<string, string>();
  if (
    strategy.strategy !== 'fetch' ||
    strategy.method !== 'GET' ||
    strategy.protocol === 'websocket' ||
    !record(strategy.params) ||
    !record(strategy.notes) ||
    !record(strategy.notes.params) ||
    typeof strategy.endpoint !== 'string'
  )
    return result;
  const boundary = strategy.endpoint.search(/[?#]/);
  const path = boundary < 0 ? strategy.endpoint : strategy.endpoint.slice(0, boundary);
  const rest = boundary < 0 ? '' : strategy.endpoint.slice(boundary);
  for (const [name, value] of Object.entries(strategy.params)) {
    const doc = strategy.notes.params[name];
    if (
      !record(doc) ||
      doc.optional !== true ||
      !/^[A-Za-z_]\w*$/.test(name) ||
      typeof value !== 'string' ||
      !value ||
      value.includes('{{') ||
      value.includes('${') ||
      !path.includes(`{{${name}}}`) ||
      rest.includes(`{{${name}}}`)
    )
      continue;
    result.set(name, value);
  }
  return result;
}
