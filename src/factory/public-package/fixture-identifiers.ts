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
    if (Object.hasOwn(sample, key)) return [[key, String(value)]];
    if (fields.length === 1 && Object.hasOwn(sample, 'id')) return [['id', String(value)]];
    return [];
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function matchesIdentifierFields(fields: Array<[string, string]>, data: unknown): boolean {
  return fields.every(([key, id]) => {
    if (!isRecord(data)) return false;
    const value = data[key];
    return (typeof value === 'string' || Number.isSafeInteger(value)) && String(value) === id;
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
    ([key, value]) =>
      (/^(?:id|.*_id)$/i.test(key) || /[a-z](?:Id|ID)$/.test(key)) &&
      (typeof value === 'string' || Number.isSafeInteger(value)),
  );
}
