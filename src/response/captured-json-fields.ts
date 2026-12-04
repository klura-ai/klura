// Discovery-only field names for a long JSON response. Describe one observed
// record so inspecting its shape never requires repeating the HTTP request.
import type { InterceptedRequest, NetworkLogResponse } from '../drivers/types/network';
import { isSecretLeafKey } from '../gate/credential-secrets';
import { captureBodyWasClipped } from './captured-body';
import { MAX_TOOL_OUTPUT_CHARS } from './response-size';

function objectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sampledKeys(record: Record<string, unknown>, limit: number): string[] {
  const names: string[] = [];
  let inspected = 0;
  for (const key in record) {
    if (++inspected > 100 || names.length === limit) break;
    if (
      Object.hasOwn(record, key) &&
      /^[A-Za-z_][A-Za-z0-9_-]{0,39}$/.test(key) &&
      !isSecretLeafKey(key) &&
      !['__proto__', 'prototype', 'constructor'].includes(key)
    )
      names.push(key);
  }
  return names;
}

export function addCapturedJsonFields(
  reply: NetworkLogResponse,
  entry: InterceptedRequest | undefined,
): void {
  const detail = reply.requests;
  if (
    !entry ||
    entry.method !== 'GET' ||
    entry.status !== 200 ||
    entry.responseBodyFormat !== 'json' ||
    captureBodyWasClipped(entry) ||
    reply.mode !== 'detail' ||
    Array.isArray(detail) ||
    detail.responseBody_slice_start !== 0 ||
    !reply.next_body_override ||
    (detail.responseBody_slice_end ?? 0) < 512
  )
    return;

  const body: unknown = entry.responseBody;
  const record: unknown = Array.isArray(body) ? (body as unknown[])[0] : body;
  if (!objectRecord(record)) return;
  const fields = sampledKeys(record, 40);
  if (!fields.length) return;
  const children: Record<string, string[]> = {};
  const sample = { at: Array.isArray(body) ? '/0' : '', keys: fields, child_keys: children };
  // Show root names first. Limit nested output and leave room for the existing
  // detail and continuation cursor in the normal MCP response.
  for (const field of fields) {
    const value = record[field];
    const child: unknown = Array.isArray(value) ? (value as unknown[])[0] : value;
    if (!objectRecord(child)) continue;
    const keys = sampledKeys(child, 24);
    if (!keys.length) continue;
    const path = field + (Array.isArray(value) ? '/0' : '');
    const candidate = { ...sample, child_keys: { ...children, [path]: keys } };
    if (JSON.stringify(candidate).length <= 2000) children[path] = keys;
  }
  if (JSON.stringify(reply).length + JSON.stringify(sample).length + 50 <= MAX_TOOL_OUTPUT_CHARS)
    reply.response_body_sampled_fields = sample;
}
