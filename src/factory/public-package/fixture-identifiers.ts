/** Match a requested detail record only against identifier fields exposed by the sample. */
export function identifierFields(request: {
  capability: string;
  input?: unknown;
  expected?: { data?: unknown };
}): Array<[string, string]> {
  if (!isRecord(request.expected?.data)) return [];
  const sample = request.expected.data;
  const fields = requestedDetailIdentifiers(request.capability, request.input);
  return fields.flatMap(([key, value]) => {
    const id = String(value);
    // The field that carries the requested id is found by its value: a site
    // may name the caller's slug `story_id` and keep its internal id under the
    // same key, or publish the id only inside a canonical URL.
    if (Object.hasOwn(sample, key) && identifierValueMatches(sample[key], id)) return [[key, id]];
    const carrier = Object.keys(sample).find((name) => identifierValueMatches(sample[name], id));
    if (carrier !== undefined) return [[carrier, id]];
    if (Object.hasOwn(sample, key)) return [[key, id]];
    if (fields.length === 1 && Object.hasOwn(sample, 'id')) return [['id', id]];
    return [];
  });
}

/** True when a result value is the requested id: the same string or safe
 *  integer, or an HTTPS address whose last path segment is that id. */
function identifierValueMatches(value: unknown, id: string): boolean {
  if (typeof value === 'string' || Number.isSafeInteger(value)) {
    if (String(value) === id) return true;
  }
  if (typeof value !== 'string' || !/^https?:\/\//.test(value) || !id) return false;
  try {
    const segments = new URL(value).pathname.split('/').filter(Boolean);
    return segments.at(-1) === id;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function matchesIdentifierFields(fields: Array<[string, string]>, data: unknown): boolean {
  return fields.every(([key, id]) => {
    if (!isRecord(data)) return false;
    return identifierValueMatches(data[key], id);
  });
}

// An explicit input_output_equal assertion on the successful case also covers
// results whose ID is nested, or deliberately projected under a different key.
export function requestedDetailIdentifiers(
  capability: string,
  input: unknown,
): Array<[string, unknown]> {
  if (!/(?:^get_)|(?:_details?(?:_|$))/.test(capability) || !isRecord(input)) return [];
  return Object.entries(input).filter(
    ([key, value]) => isIdKey(key) && (typeof value === 'string' || Number.isSafeInteger(value)),
  );
}

/** A key named as an identifier: `id`, `*_id`, or camelCase `*Id` / `*ID`. */
export function isIdKey(key: string): boolean {
  return /^(?:id|.*_id)$/i.test(key) || /[a-z](?:Id|ID)$/.test(key);
}

/** A result key that names the record rather than describes it: an id, or the
 *  canonical address of the record (`url`, `*_url`, `link`, `href`, `slug`). */
export function isIdentityKey(key: string): boolean {
  return (
    isIdKey(key) ||
    /^(?:url|link|href|slug)$/i.test(key) ||
    /_url$/i.test(key) ||
    /[a-z](?:Url|URL)$/.test(key)
  );
}
