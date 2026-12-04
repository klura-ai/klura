// CDP can deliver request/response extra info before the ordinary events.
// A positive result is possible only for a direct network response to one
// document GET. No extra-info header or cookie value is retained.
import type { InterceptedRequest } from './types/network';
import {
  containsCredential,
  isSecretLeafKey,
  redactCredentialUrl,
} from '../gate/credential-secrets';

type CredentialState = NonNullable<InterceptedRequest['documentCredentialHeaders']>;
type Headers = Record<string, string | undefined>;
interface Observation {
  entry?: InterceptedRequest;
  request?: CredentialState;
  status?: number;
  setsCookie?: boolean;
  network?: boolean;
  uncertain?: boolean;
}

// Unknown site-defined headers cannot establish a credential-free navigation.
const ordinaryHeaders = new Set([
  ':authority',
  ':method',
  ':path',
  ':scheme',
  'host',
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'connection',
  'dnt',
  'pragma',
  'priority',
  'referer',
  'sec-gpc',
  'sec-fetch-dest',
  'sec-fetch-mode',
  'sec-fetch-site',
  'sec-fetch-user',
  'upgrade-insecure-requests',
  'user-agent',
]);

function classify(headers: Headers | undefined, associatedCookies: unknown): CredentialState {
  // Chrome lists even cookies it blocked. An empty reason list means it
  // actually sent that cookie, independently of the header map.
  const cookies: unknown[] | undefined = Array.isArray(associatedCookies)
    ? associatedCookies
    : undefined;
  const reasons = cookies?.map((cookie) =>
    cookie && typeof cookie === 'object' && 'blockedReasons' in cookie
      ? cookie.blockedReasons
      : undefined,
  );
  if (reasons?.some((list) => Array.isArray(list) && list.length === 0)) return 'present';
  if (!headers || typeof headers !== 'object') return 'unconfirmed';
  const names = Object.keys(headers).map((key) => key.toLowerCase());
  if (names.some((name) => isSecretLeafKey(name) || name === 'proxy-authorization'))
    return 'present';
  if (
    !reasons ||
    !reasons.every(
      (list) =>
        Array.isArray(list) &&
        list.every((reason) => typeof reason === 'string' && reason.length > 0),
    )
  )
    return 'unconfirmed';
  if (!names.includes('host') && !names.includes(':authority')) return 'unconfirmed';
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase();
    if (
      (!ordinaryHeaders.has(name) && name !== 'sec-ch-ua' && !name.startsWith('sec-ch-ua-')) ||
      typeof value !== 'string' ||
      containsCredential(value) ||
      (name === 'referer' && redactCredentialUrl(value) !== value)
    )
      return 'unconfirmed';
  }
  return 'absent';
}

export interface DocumentRequestHeaders {
  start(id: string, entry: InterceptedRequest, redirected: boolean): void;
  request(id: string, headers: Headers | undefined, associatedCookies: unknown): void;
  response(id: string, network: boolean): void;
  wireResponse(id: string, status?: number, headers?: Headers): void;
}

function credentialHeaders(observation: Observation): CredentialState {
  const { request, uncertain, status, network } = observation;
  if (!uncertain && request === 'present') return 'present';
  if (!uncertain && network && status === 200 && request === 'absent') return 'absent';
  return 'unconfirmed';
}

export function documentRequestHeaders(): DocumentRequestHeaders {
  const pending = new Map<string, Observation>();
  function update(id: string, apply: (observation: Observation) => void): void {
    let observation = pending.get(id);
    if (!observation) {
      // Loss of correlation leaves an unconfirmed capture. Bound the number
      // of early events for subresources that will never become documents.
      if (pending.size >= 512) {
        const oldest = pending.keys().next();
        if (!oldest.done) pending.delete(oldest.value);
      }
      observation = {};
      pending.set(id, observation);
    }
    apply(observation);
    const { entry, setsCookie } = observation;
    if (!entry) return;
    if (setsCookie) entry.responseSetCookie = true;
    entry.documentCredentialHeaders = credentialHeaders(observation);
  }
  return {
    start(id: string, entry: InterceptedRequest, redirected: boolean) {
      update(id, (observation) => {
        if (observation.entry) observation.entry.documentCredentialHeaders = 'unconfirmed';
        if (redirected || observation.entry) observation.uncertain = true;
        observation.entry = entry;
      });
    },
    request(id: string, headers: Headers | undefined, associatedCookies: unknown) {
      update(id, (observation) => {
        if (observation.request !== undefined) observation.uncertain = true;
        observation.request = classify(headers, associatedCookies);
      });
    },
    response(id: string, network: boolean) {
      update(id, (observation) => {
        observation.network = network;
      });
    },
    wireResponse(id: string, status?: number, headers?: Headers) {
      update(id, (observation) => {
        if (observation.status !== undefined || !headers || typeof status !== 'number')
          observation.uncertain = true;
        observation.status = status;
        observation.setsCookie = Boolean(
          headers && Object.keys(headers).some((k) => k.toLowerCase() === 'set-cookie'),
        );
      });
    },
  };
}
