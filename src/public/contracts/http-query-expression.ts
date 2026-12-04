import {
  parseBoundedRecord,
  parseExactRecord,
  parseJsonPointer,
  parseString,
  PublicContractError,
  type JsonPointerV1,
} from './common';
import { parseValueExpression, type ValueExpressionV1 } from './value-expression';

/** An optional caller input can omit one whole query parameter. */
export type OptionalInputExpressionV1 = {
  op: 'optional_input';
  pointer: JsonPointerV1;
};

export type HttpQueryValueExpressionV1 = ValueExpressionV1 | OptionalInputExpressionV1;

export function parseHttpQueryExpressionMap(
  value: unknown,
  field: string,
): Record<string, HttpQueryValueExpressionV1> {
  const record = parseBoundedRecord(value, field, 64);
  const parsed: Record<string, HttpQueryValueExpressionV1> = {};
  for (const [name, candidate] of Object.entries(record)) {
    const key = parseQueryKey(name, `${field} key`);
    parsed[key] = parseHttpQueryValueExpression(candidate, `${field}.${key}`);
  }
  return parsed;
}

function parseHttpQueryValueExpression(value: unknown, field: string): HttpQueryValueExpressionV1 {
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).op === 'optional_input'
  ) {
    const record = parseExactRecord(value, field, ['op', 'pointer']);
    return {
      op: 'optional_input',
      pointer: parseJsonPointer(record.pointer, `${field}.pointer`),
    };
  }
  return parseValueExpression(value, field);
}

function parseQueryKey(value: unknown, field: string): string {
  const key = parseString(value, field, 128);
  if (key.length === 0 || key.includes('\0')) {
    throw new PublicContractError(field, 'must be a non-empty query key without NUL');
  }
  return key;
}
