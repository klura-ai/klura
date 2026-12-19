import {
  parseBoundedRecord,
  parseExactRecord,
  parseJsonPointer,
  parseStableContractId,
  parseString,
  PublicContractError,
  type JsonPointerV1,
  type StableContractIdV1,
} from './common';
import { parseCssSelector } from './css-selector';

export type DomProjectionFieldV1 =
  | { kind: 'text'; selector: string | null; required: boolean }
  | { kind: 'attribute'; selector: string | null; attribute: string; required: boolean }
  | {
      kind: 'resolved_url';
      selector: string | null;
      attribute: 'href' | 'src';
      required: boolean;
    }
  | { kind: 'json_ld'; selector: string; pointer: JsonPointerV1; required: boolean };

export interface DomProjectionV1 {
  item_selector: string;
  cardinality: 'one' | 'array';
  fields: Record<StableContractIdV1, DomProjectionFieldV1>;
}

export function parseDomProjection(value: unknown, field: string): DomProjectionV1 {
  const record = parseExactRecord(value, field, ['item_selector', 'cardinality', 'fields']);
  if (record.cardinality !== 'one' && record.cardinality !== 'array') {
    throw new PublicContractError(`${field}.cardinality`, 'must be one or array');
  }
  const fieldsRecord = parseBoundedRecord(record.fields, `${field}.fields`, 64);
  if (Object.keys(fieldsRecord).length === 0) {
    throw new PublicContractError(`${field}.fields`, 'must contain at least one projected field');
  }
  const fields = {} as DomProjectionV1['fields'];
  for (const [name, candidate] of Object.entries(fieldsRecord)) {
    const fieldId = parseStableContractId(name, `${field}.fields key`);
    fields[fieldId] = parseDomField(candidate, `${field}.fields.${fieldId}`);
  }
  return {
    item_selector: parseCssSelector(record.item_selector, `${field}.item_selector`),
    cardinality: record.cardinality,
    fields,
  };
}

function parseDomField(value: unknown, field: string): DomProjectionFieldV1 {
  const record = parseBoundedRecord(value, field, 5);
  const kind = record.kind;
  if (kind === 'text') {
    const text = parseExactRecord(record, field, ['kind', 'selector', 'required']);
    return {
      kind: 'text',
      selector: parseNullableCssSelector(text.selector, `${field}.selector`),
      required: parseBoolean(text.required, `${field}.required`),
    };
  }
  if (kind === 'attribute') {
    const attribute = parseExactRecord(record, field, [
      'kind',
      'selector',
      'attribute',
      'required',
    ]);
    return {
      kind: 'attribute',
      selector: parseNullableCssSelector(attribute.selector, `${field}.selector`),
      attribute: parseDomAttribute(attribute.attribute, `${field}.attribute`),
      required: parseBoolean(attribute.required, `${field}.required`),
    };
  }
  if (kind === 'resolved_url') {
    const resolved = parseExactRecord(record, field, ['kind', 'selector', 'attribute', 'required']);
    if (resolved.attribute !== 'href' && resolved.attribute !== 'src') {
      throw new PublicContractError(`${field}.attribute`, 'must be href or src');
    }
    return {
      kind: 'resolved_url',
      selector: parseNullableCssSelector(resolved.selector, `${field}.selector`),
      attribute: resolved.attribute,
      required: parseBoolean(resolved.required, `${field}.required`),
    };
  }
  if (kind === 'json_ld') {
    const jsonLd = parseExactRecord(record, field, ['kind', 'selector', 'pointer', 'required']);
    return {
      kind: 'json_ld',
      selector: parseCssSelector(jsonLd.selector, `${field}.selector`),
      pointer: parseJsonPointer(jsonLd.pointer, `${field}.pointer`),
      required: parseBoolean(jsonLd.required, `${field}.required`),
    };
  }
  throw new PublicContractError(`${field}.kind`, 'must be a DOM projection field kind');
}

function parseNullableCssSelector(value: unknown, field: string): string | null {
  return value === null ? null : parseCssSelector(value, field);
}

function parseDomAttribute(value: unknown, field: string): string {
  const attribute = parseString(value, field, 128);
  if (attribute.length === 0 || attribute.includes('\0')) {
    throw new PublicContractError(field, 'must be a non-empty DOM attribute name without NUL');
  }
  return attribute;
}

function parseBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new PublicContractError(field, 'must be a boolean');
  return value;
}
