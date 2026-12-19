// Credential-secret leaf-key detection for the literal_provenance audit.
//
// A literal value under a credential-secret field name — `body.api_key`,
// `prerequisites[0].args.password`, a baked bearer token — must never be frozen
// onto a saved strategy: warm execute would replay the secret on every call and
// it persists to disk (including in any `.broken.json` archive). The audit
// forces such fields to be parameterized (caller_input / prereq_output).
//
// Identifiers (username / email) are intentionally NOT secrets here — a
// deliberately single-account strategy can legitimately freeze those via
// single_entity + notes.params.example. It's the secret half of a credential
// pair that can never be static.

import { isSignedDownloadUrl } from '../utils/signed-download-url';
import type { LiteralItem, LiteralClassification } from './save-audit';

// Canonical secret key names, compared after lowercasing the leaf segment and
// stripping `_`/`-` (so `api_key`, `api-key`, `apiKey` all normalize to
// `apikey`). A Set keeps this crisp and side-steps the regex-complexity lint.
const SECRET_LEAF_KEYS: ReadonlySet<string> = new Set([
  'password',
  'passwd',
  'pwd',
  'pass',
  'secret',
  'clientsecret',
  'apisecret',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'sessiontoken',
  'apikey',
  'privatekey',
  'authorization',
  'proxyauthorization',
  'cookie',
  'setcookie',
  'csrf',
  'csrftoken',
  'xsrftoken',
  'signature',
]);

export const REDACTED_CREDENTIAL_VALUE = '[REDACTED]';

// Values this runtime resolved from a secret resolver. Field names cannot
// cover every site (a password may travel as `kennwort`, `user_pass` or an
// opaque key), but the runtime knows the exact value it substituted, so that
// value is masked wherever captured text carries it, whatever the field.
const resolvedSecrets = new Set<string>();
const MIN_MASKED_SECRET_LENGTH = 4;

/** Record a resolved secret so capture masks it by value. Values shorter than
 *  four characters are not recorded: masking them would shred ordinary text. */
export function rememberResolvedSecret(value: string): void {
  if (value.length >= MIN_MASKED_SECRET_LENGTH) resolvedSecrets.add(value);
}

/** Test seam: drop every recorded secret. */
export function forgetResolvedSecrets(): void {
  resolvedSecrets.clear();
}

function secretEncodings(secret: string): string[] {
  return [
    ...new Set([
      secret,
      encodeURIComponent(secret),
      new URLSearchParams({ v: secret }).toString().slice(2),
      JSON.stringify(secret).slice(1, -1),
    ]),
  ];
}

/** Mask every recorded secret in a string, in its raw, URL-encoded,
 *  form-encoded and JSON-escaped spellings. */
export function redactResolvedSecrets(text: string): string {
  if (resolvedSecrets.size === 0) return text;
  let masked = text;
  for (const secret of resolvedSecrets) {
    for (const spelling of secretEncodings(secret)) {
      if (masked.includes(spelling))
        masked = masked.split(spelling).join(REDACTED_CREDENTIAL_VALUE);
    }
  }
  return masked;
}

function normalizedLeafKey(path: string): string {
  const seg = path.split('.').pop() ?? path;
  return seg
    .replace(/\[\d+\]$/, '')
    .toLowerCase()
    .replace(/[_-]/g, '');
}

/** True when the field's leaf key names an authentication secret. */
export function isSecretLeafKey(path: string): boolean {
  const key = normalizedLeafKey(path);
  return (
    SECRET_LEAF_KEYS.has(key) ||
    key.endsWith('apikey') ||
    key.endsWith('subscriptionkey') ||
    key.includes('password') ||
    key.includes('passwd') ||
    key === 'pwd' ||
    (key.includes('token') && !key.endsWith('count') && !/tokeni[sz]/.test(key)) ||
    key.includes('secret')
  );
}

// HTML and script responses may contain inline configuration as named
// assignments. Keep the document and its labels usable without exposing keys.
const EMBEDDED_KEY_PREFIX = String.raw`(?:api|subscription)[_-]?key["']?\s*[:=]\s*`;
const DOUBLE_QUOTED_LITERAL = String.raw`"(?:\\[\s\S]|[^"\\])*"`;
const SINGLE_QUOTED_LITERAL = String.raw`'(?:\\[\s\S]|[^'\\])*'`;
const TEMPLATE_LITERAL = '`(?:\\\\[\\s\\S]|[^`\\\\])*`';
const EMBEDDED_KEY_SOURCE = `(${EMBEDDED_KEY_PREFIX})(${DOUBLE_QUOTED_LITERAL}|${SINGLE_QUOTED_LITERAL}|${TEMPLATE_LITERAL})`;

export function redactEmbeddedKeys(text: string, removed?: Set<string>): string {
  if (!/(?:api|subscription)[_-]?key/i.test(text)) return text;
  return text.replace(
    new RegExp(EMBEDDED_KEY_SOURCE, 'gi'),
    (match, prefix: string, literal: string) => {
      const value = literal.slice(1, -1);
      if (!value || value === REDACTED_CREDENTIAL_VALUE) return match;
      removed?.add(value);
      const quote = literal.charAt(0);
      return `${prefix}${quote}${REDACTED_CREDENTIAL_VALUE}${quote}`;
    },
  );
}

/** Redact values attached to structurally named credential fields. This is
 *  intentionally key based: ordinary prose and unrelated user data remain
 *  untouched, while encrypted password strings under a password field are
 *  treated the same as plaintext. */
export function redactCredentialValue(value: unknown, depth = 0): unknown {
  if (depth > 24) return value;
  if (Array.isArray(value)) return value.map((item) => redactCredentialValue(item, depth + 1));
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      result[key] = isSecretLeafKey(key)
        ? REDACTED_CREDENTIAL_VALUE
        : redactCredentialValue(child, depth + 1);
    }
    return result;
  }
  if (typeof value === 'string') return redactResolvedSecrets(redactStringByField(value, depth));
  return value;
}

function redactStringByField(value: string, depth: number): string {
  const trimmed = value.trim();
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return redactEmbeddedKeys(value);
  try {
    const parsed: unknown = JSON.parse(value);
    const redacted = redactCredentialValue(parsed, depth + 1);
    return JSON.stringify(redacted);
  } catch {
    return redactEmbeddedKeys(value);
  }
}

/** Sanitize credential-bearing headers without losing header names or the
 *  non-empty signal used by the page-script tier inference. */
export function redactCredentialHeaders(headers: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (isSecretLeafKey(key) || lower === 'proxy-authorization') {
      result[key] = REDACTED_CREDENTIAL_VALUE;
      continue;
    }
    if (lower === 'referer' || lower === 'referrer') {
      result[key] = redactCredentialUrl(value);
      continue;
    }
    result[key] = value;
  }
  return result;
}

/** Remove credential values carried in URL query parameters and userinfo. */
export function redactCredentialUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.username) url.username = REDACTED_CREDENTIAL_VALUE;
    if (url.password) url.password = REDACTED_CREDENTIAL_VALUE;
    for (const key of [...url.searchParams.keys()]) {
      if (isSecretLeafKey(key)) url.searchParams.set(key, REDACTED_CREDENTIAL_VALUE);
    }
    return redactResolvedSecrets(url.toString());
  } catch {
    return redactResolvedSecrets(value);
  }
}

/** Redact JSON, URL-encoded, and multipart request payloads using their
 *  structural field names. Unknown or opaque formats are returned unchanged
 *  so the runtime does not corrupt a site's non-credential request data. */
export function redactCredentialPayload(value: unknown, contentType = ''): unknown {
  const byField = redactPayloadByField(value, contentType);
  return typeof byField === 'string' ? redactResolvedSecrets(byField) : byField;
}

function redactPayloadByField(value: unknown, contentType: string): unknown {
  if (typeof value !== 'string') return redactCredentialValue(value);
  const mediaType = contentType.toLowerCase();
  const trimmed = value.trimStart();
  if (
    mediaType.includes('application/json') ||
    trimmed.startsWith('{') ||
    trimmed.startsWith('[')
  ) {
    return redactCredentialValue(value);
  }
  if (
    mediaType.includes('application/x-www-form-urlencoded') ||
    /^[^=&\s]+=[^&]*(?:&[^=&\s]+=[^&]*)*$/.test(value)
  ) {
    try {
      const params = new URLSearchParams(value);
      let changed = false;
      for (const key of [...params.keys()]) {
        if (isSecretLeafKey(key)) {
          params.set(key, REDACTED_CREDENTIAL_VALUE);
          changed = true;
          continue;
        }
        const original = params.get(key);
        if (original !== null) {
          const nested = redactCredentialValue(original);
          if (nested !== original) {
            params.set(key, String(nested));
            changed = true;
          }
        }
      }
      return changed ? params.toString() : value;
    } catch {
      return value;
    }
  }
  const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const marker = boundary?.[1] ?? boundary?.[2];
  if (!marker || !mediaType.includes('multipart/form-data')) return value;
  const separator = `--${marker}`;
  return value
    .split(separator)
    .map((part) => {
      const splitAt = part.indexOf('\r\n\r\n');
      if (splitAt < 0) return part;
      const headers = part.slice(0, splitAt);
      const name = /content-disposition:[^\r\n]*\bname="([^"]+)"/i.exec(headers)?.[1];
      if (!name) return part;
      const tail = part.slice(splitAt + 4);
      const lineEnd = tail.endsWith('\r\n') ? '\r\n' : '';
      if (isSecretLeafKey(name)) {
        return `${headers}\r\n\r\n${REDACTED_CREDENTIAL_VALUE}${lineEnd}`;
      }
      const content = lineEnd ? tail.slice(0, -2) : tail;
      const nested = redactCredentialValue(content);
      return nested === content ? part : `${headers}\r\n\r\n${String(nested)}${lineEnd}`;
    })
    .join(separator);
}

function valueIsTemplated(value: string): boolean {
  return value.includes('{{') && value.includes('}}');
}

/**
 * Returns a rejection string when a `static` / `single_entity` classification
 * freezes a literal secret onto the strategy, else `null`. A `{{placeholder}}`
 * value is already parameterized and passes (the existing static-on-templated
 * check handles the placeholder-classified-static case separately).
 */
export function secretLiteralProvenanceIssue(
  item: LiteralItem,
  answer: LiteralClassification | undefined,
): string | null {
  if (answer !== 'static' && answer !== 'single_entity') return null;
  if (valueIsTemplated(item.value)) return null;
  if (!isSecretLeafKey(item.path)) return null;
  const leaf = (item.path.split('.').pop() ?? item.path).replace(/\[\d+\]$/, '');
  const classname = typeof answer === 'string' ? `"${answer}"` : JSON.stringify(answer);
  return (
    `literal_provenance["${item.path}"] = ${classname} but the field name "${leaf}" ` +
    `is a credential secret (password / token / api_key / secret). A literal secret must NEVER be ` +
    `frozen onto a saved strategy — warm execute would replay it on every call and it persists to disk. ` +
    `Template it: replace the literal with a {{placeholder}} and classify as {caller_input: "<param>"} ` +
    `(the caller supplies the secret each run) or {prereq_output: "<binds>"} (a prereq re-derives it per ` +
    `call), then declare the matching notes.params entry. If this is an auth prereq, the credentials ` +
    `belong in caller-supplied args, not baked into prerequisites[N].args.`
  );
}

export function containsCredential(value: unknown): boolean {
  if (typeof value === 'string') {
    if (redactEmbeddedKeys(value) !== value) return true;
    if (/^https?:\/\//i.test(value)) {
      try {
        const url = new URL(value);
        if (
          url.username ||
          url.password ||
          isSignedDownloadUrl(url) ||
          [...url.searchParams.keys()].some(isSecretLeafKey)
        )
          return true;
      } catch {
        /* Ordinary text may start with a URL. */
      }
    }
    if (/^\s*[[{]/.test(value)) {
      try {
        return containsCredential(JSON.parse(value));
      } catch {
        /* A text projection can start with a bracket. */
      }
    }
    return false;
  }
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(
    ([key, child]) =>
      ((isSecretLeafKey(key) || key.toLowerCase() === 'proxy-authorization') &&
        child !== null &&
        child !== undefined &&
        child !== '') ||
      containsCredential(child),
  );
}
