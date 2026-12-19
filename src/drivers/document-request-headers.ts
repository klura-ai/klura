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
  /** Every request header classification seen for this network id, one per hop. */
  requests: CredentialState[];
  /** Every wire status seen for this network id, one per hop. */
  statuses: number[];
  /** Redirect hops started after the first request. */
  hops: number;
  setsCookie?: boolean;
  network?: boolean;
  uncertain?: boolean;
}

/** How a document request was reached: directly, by one same-origin redirect
 *  that only appended query pairs to the requested address, or otherwise. */
export type DocumentRedirect = 'none' | 'appended_query' | 'other';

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
  start(id: string, entry: InterceptedRequest, redirect: DocumentRedirect): void;
  request(id: string, headers: Headers | undefined, associatedCookies: unknown): void;
  response(id: string, network: boolean): void;
  wireResponse(id: string, status?: number, headers?: Headers): void;
}

// Chrome reports every hop of a redirect chain under one network id, and the
// extra-info events of a hop may arrive before or after the hop itself, so a
// header record cannot be bound to one hop. A chain of exactly one
// appended-query redirect is judged as a whole instead: the target request was
// sent without credentials when every request of the chain was, one record per
// hop, and its final answer is a direct 200 after one redirect status.
function credentialHeaders(observation: Observation): CredentialState {
  const { requests, statuses, hops, uncertain, network } = observation;
  if (uncertain || requests.length !== hops + 1) return 'unconfirmed';
  if (hops === 0 && requests[0] === 'present') return 'present';
  if (statuses.length !== hops + 1) return 'unconfirmed';
  if (hops === 0)
    return network && statuses[0] === 200 && requests[0] === 'absent' ? 'absent' : 'unconfirmed';
  const [first, second] = [...statuses].sort((a, b) => a - b);
  return hops === 1 &&
    network &&
    first === 200 &&
    second !== undefined &&
    second >= 300 &&
    second < 400 &&
    requests.every((request) => request === 'absent')
    ? 'absent'
    : 'unconfirmed';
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
      observation = { requests: [], statuses: [], hops: 0 };
      pending.set(id, observation);
    }
    apply(observation);
    const { entry, setsCookie } = observation;
    if (!entry) return;
    if (setsCookie) entry.responseSetCookie = true;
    entry.documentCredentialHeaders = credentialHeaders(observation);
  }
  return {
    start(id: string, entry: InterceptedRequest, redirect: DocumentRedirect) {
      update(id, (observation) => {
        if (observation.entry) {
          // The earlier hop is a redirect: its own headers cannot be told apart.
          observation.entry.documentCredentialHeaders = 'unconfirmed';
          observation.hops += 1;
          if (redirect !== 'appended_query' || observation.hops > 1) observation.uncertain = true;
        } else if (redirect !== 'none') {
          observation.uncertain = true;
        }
        observation.entry = entry;
      });
    },
    request(id: string, headers: Headers | undefined, associatedCookies: unknown) {
      update(id, (observation) => {
        observation.requests.push(classify(headers, associatedCookies));
      });
    },
    response(id: string, network: boolean) {
      update(id, (observation) => {
        observation.network = network;
      });
    },
    wireResponse(id: string, status?: number, headers?: Headers) {
      update(id, (observation) => {
        if (!headers || typeof status !== 'number') observation.uncertain = true;
        else observation.statuses.push(status);
        // A cookie any hop set may shape the document: count it against the target.
        observation.setsCookie ||= Boolean(
          headers && Object.keys(headers).some((k) => k.toLowerCase() === 'set-cookie'),
        );
      });
    },
  };
}
