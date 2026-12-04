import fs from 'fs';
import path from 'path';
import {
  asPlatformSlug,
  asNonEmptyBoundedString,
  asObject,
  asIdentifierSlug,
  assertNoReservedKeys,
  ValidationError,
} from '../validators';
import { KLURA_DIR } from '../paths';
import { withOwnerFileLock, writeTextAtomically } from '../utils/owner-file-lock';

const IDENTITIES_PATH = path.join(KLURA_DIR, 'identities.json');
const OWNER_ONLY_FILE_MODE = 0o600;

type IdentityStore = Record<string, Record<string, string>>;

// Default-identity sentinel — same constant as `storage-state.ts`. Mirrored
// here to avoid an upward import (storage-state would otherwise pull in
// validators via skills.ts → cycle through identity).
const DEFAULT_IDENTITY = 'default';

function isDefaultIdentity(identity?: string): boolean {
  return !identity || identity === DEFAULT_IDENTITY;
}

/**
 * Compose the per-(platform, identity) profile key. Default identity reads
 * the bare `<platform>` slot — the historical key — so single-account
 * profiles aren't disturbed. Named identities read `<platform>--<identity>`,
 * sharing the slug separator with the storage-state path scheme. See
 * klura://reference#identities.
 */
function profileKey(platform: string, identity?: string): string {
  rethrow('identity', () => {
    asPlatformSlug(platform, 'platform');
    if (!isDefaultIdentity(identity)) asIdentifierSlug(identity, 'identity');
  });
  return isDefaultIdentity(identity) ? platform : `${platform}--${identity}`;
}

// Identity keys we explicitly REJECT — these would either expose secrets
// (passwords, tokens) or be useless (very long blobs). Keep this list short and
// explicit; the LLM can only set genuinely non-secret profile fields like email
// and username.
const FORBIDDEN_IDENTITY_KEYS = new Set([
  'password',
  'pass',
  'pwd',
  'secret',
  'token',
  'apikey',
  'api_key',
  'access_token',
  'refresh_token',
  'session',
  'cookie',
  'auth',
  'authorization',
  'bearer',
  'private_key',
  'privatekey',
]);

const IDENTITY_KEY_RE = /^\w+$/;

function rethrow(prefix: string, fn: () => void): void {
  try {
    fn();
  } catch (e) {
    if (e instanceof ValidationError) {
      throw new Error(`invalid_${prefix}: ${e.message}`, { cause: e });
    }
    throw e;
  }
}

function validateIdentityKey(key: string, field: string): void {
  if (!IDENTITY_KEY_RE.test(key)) {
    throw new ValidationError(
      field,
      `= ${JSON.stringify(key)} must match /^[a-zA-Z0-9_]+$/ (alphanumeric + underscore only)`,
    );
  }
  if (FORBIDDEN_IDENTITY_KEYS.has(key.toLowerCase())) {
    throw new ValidationError(
      field,
      `= ${JSON.stringify(key)} is forbidden — identities are for non-secret profile fields only ` +
        `(email, username, phone). Use the secret resolver (\`klura secret add\`) for credentials, ` +
        `or rely on browser cookies persisted via end_drive for sessions.`,
    );
  }
}

function load(): IdentityStore {
  try {
    return JSON.parse(fs.readFileSync(IDENTITIES_PATH, 'utf-8')) as IdentityStore;
  } catch {
    return {};
  }
}

function save(data: IdentityStore): void {
  writeTextAtomically(IDENTITIES_PATH, JSON.stringify(data, null, 2), {
    mode: OWNER_ONLY_FILE_MODE,
  });
}

/** Serialize a load→mutate→save cycle against concurrent identity writers. */
function withIdentitiesLock<Value>(operation: () => Value): Value {
  return withOwnerFileLock(`${IDENTITIES_PATH}.lock`, operation);
}

/** Read only the selected profile's fields. A missing profile has no autofill values. */
export function getIdentity(platform: string, identity?: string): Record<string, string> {
  const slot = profileKey(platform, identity);
  const data = load();
  return Object.hasOwn(data, slot) ? (data[slot] ?? {}) : {};
}

/** Set one non-secret field in the selected profile. */
export function setIdentity(platform: string, key: string, value: string, identity?: string): void {
  setIdentityFields(platform, { [key]: value }, identity);
}

/** Merge non-secret fields into the selected profile. */
export function setIdentityFields(
  platform: string,
  fields: Record<string, string>,
  identity?: string,
): void {
  const slot = profileKey(platform, identity);
  rethrow('identity', () => {
    const obj = asObject(fields, 'fields');
    assertNoReservedKeys(obj, 'fields');
    for (const [k, v] of Object.entries(obj)) {
      validateIdentityKey(k, `fields.${k}`);
      asNonEmptyBoundedString(v, `fields.${k}`, 1000);
    }
  });
  withIdentitiesLock(() => {
    const data = load();
    data[slot] = { ...data[slot], ...fields };
    save(data);
  });
}

/** List all identities. */
export function listIdentities(): IdentityStore {
  return load();
}

/** Clear the selected profile, preserving all sibling identities. */
export function clearIdentity(platform: string, identity?: string): void {
  const slot = profileKey(platform, identity);
  withIdentitiesLock(() => {
    const data = load();
    save(Object.fromEntries(Object.entries(data).filter(([key]) => key !== slot)));
  });
}
