import { isSecretLeafKey } from '../gate/credential-secrets';
import type { InterceptedRequest } from '../drivers/types/network';
import { appendedQueryRedirectProblem } from '../public/contracts/appended-query';

/** Inspect the original capture before the network-log tool slices it for display. */
/** The response set a cookie. By itself this is no sign of a personalised
 *  document: whether the request carried credentials decides that. */
export function responseSetCookie(doc: {
  setCookieNames?: readonly string[];
  responseSetCookie?: boolean;
}): boolean {
  return Boolean(doc.setCookieNames?.length || doc.responseSetCookie);
}

export function captureBodyWasClipped(entry: InterceptedRequest): boolean {
  if (entry.responseBody_truncated !== undefined) return entry.responseBody_truncated;
  // Older captures signalled clipping only in the stored text.
  return (
    typeof entry.responseBody === 'string' &&
    /\n…\[responseBody clipped at \d+ bytes; original was \d+\]$/.test(entry.responseBody)
  );
}

export type AnonymousGetCaptureMatch =
  | { readonly capture: InterceptedRequest; readonly reason: 'captured' }
  | { readonly reason: 'missing'; readonly detail: 'credentialed' }
  | {
      readonly reason: 'missing';
      readonly detail: 'not_ok';
      readonly status: number | null;
      readonly redirect: string | undefined;
    }
  | { readonly reason: 'missing' }
  | { readonly reason: 'clipped' }
  | { readonly reason: 'encoded' };

// The same address written two ways: a space in a query value is "%20" in a
// rendered template and "+" in a submitted form, and both decode to the same
// pairs. Everything else — origin, path, fragment, the order and the decoded
// value of every query pair — must still be equal.
function sameRequestedAddress(captured: string, url: URL): boolean {
  if (captured === url.href) return true;
  let observed: URL;
  try {
    observed = new URL(captured);
  } catch {
    return false;
  }
  if (
    observed.origin !== url.origin ||
    observed.pathname !== url.pathname ||
    observed.hash !== url.hash
  )
    return false;
  const left = [...observed.searchParams];
  const right = [...url.searchParams];
  return (
    left.length === right.length &&
    left.every(([key, value], index) => {
      const pair = right[index];
      return pair !== undefined && pair[0] === key && pair[1] === value;
    })
  );
}

export function matchAnonymousGetCapture(
  captures: readonly InterceptedRequest[],
  url: URL,
  headers: Record<string, string> = {},
): AnonymousGetCaptureMatch {
  // A new observation of the same request supersedes the old one, including
  // when the new response is denied, incomplete, or no longer anonymous.
  for (let index = captures.length - 1; index >= 0; index--) {
    const c = captures[index];
    if (!c) continue;
    if (c.method !== 'GET' || !sameRequestedAddress(c.url, url)) continue;
    const observed = Object.entries(c.headers);
    if (
      !Object.entries(headers).every(([name, value]) =>
        observed.some(
          ([key, actual]) => key.toLowerCase() === name.toLowerCase() && actual === value,
        ),
      )
    )
      continue;
    // Name why the newest observation does not count, so the author knows what to capture again.
    // A redirect is never usable, and its remedy (use the address it leads to)
    // holds whatever its cookie state: say that first, or the author reopens
    // the same redirecting address to clear cookies that do not matter.
    if (c.status !== 200 || c.redirectUrl) {
      return {
        reason: 'missing',
        detail: 'not_ok',
        status: c.status,
        redirect: c.redirectUrl,
      } as const;
    }
    if (
      c.documentCredentialHeaders === 'present' ||
      c.documentCredentialHeaders === 'unconfirmed' ||
      observed.some(([key]) => isSecretLeafKey(key))
    )
      return { reason: 'missing', detail: 'credentialed' } as const;
    if (captureBodyWasClipped(c)) return { reason: 'clipped' } as const;
    if (c.responseBodyFormat === 'base64') return { reason: 'encoded' } as const;
    if (c.responseBody !== null && c.responseBody !== undefined)
      return { capture: c, reason: 'captured' } as const;
    break;
  }
  return { reason: 'missing' } as const;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Where a captured GET redirected, resolved against its own address. */
function redirectTarget(capture: InterceptedRequest): string | undefined {
  if (
    capture.method !== 'GET' ||
    !REDIRECT_STATUSES.has(capture.status ?? 0) ||
    typeof capture.redirectUrl !== 'string'
  )
    return undefined;
  try {
    return new URL(capture.redirectUrl, capture.url).href;
  } catch {
    return undefined;
  }
}

/**
 * The captures with every requested address that the site answered by one
 * redirect appending query pairs (`/search?q=x` → `/search?q=x&edgeauth=…`)
 * replaced by the document it led to, re-addressed to the requested URL and
 * marked `redirectedTo`. The target document keeps its own anonymity, status
 * and clipping, and the target's own entry leaves the view, so a template and
 * every reader see the requested address only. A target that is itself a
 * redirect is not followed: the requested address then stays a redirect, and
 * so does a redirect of any other shape. Applying it twice changes nothing.
 */
export function followAppendedQueryRedirects(
  captures: readonly InterceptedRequest[],
): InterceptedRequest[] {
  const aliases = new Map<number, InterceptedRequest>();
  const dropped = new Set<number>();
  captures.forEach((capture, index) => {
    const target = redirectTarget(capture);
    if (!target || capture.redirectedTo || appendedQueryRedirectProblem(capture.url, target))
      return;
    const at = captures.findIndex(
      (doc, later) =>
        later > index && !aliases.has(later) && doc.method === 'GET' && doc.url === target,
    );
    const doc = captures[at];
    // An entry already standing for another address is a followed hop: never chain it.
    if (!doc?.isNavigation || doc.status !== 200 || doc.redirectUrl || doc.redirectedTo) return;
    aliases.set(at, { ...doc, url: capture.url, redirectedTo: doc.url });
    dropped.add(index);
  });
  if (!aliases.size) return [...captures];
  return captures.flatMap((capture, index) => {
    if (dropped.has(index)) return [];
    return [aliases.get(index) ?? capture];
  });
}

/** Why the newest redirect captured for `url` cannot stand for it, naming the
 *  redirect's shape; undefined when the newest capture of `url` is no redirect. */
export function redirectShapeProblem(
  captures: readonly InterceptedRequest[],
  url: string,
): string | undefined {
  const newest = captures
    .filter((capture) => capture.method === 'GET' && capture.url === url)
    .at(-1);
  if (!newest) return undefined;
  const target = redirectTarget(newest);
  if (!target) return undefined;
  const shape = appendedQueryRedirectProblem(url, target);
  if (shape)
    return `${url} redirects to ${target}, and Klura follows only a redirect to the same address with query pairs appended: ${shape}`;
  const next = captures.find(
    (doc, index) => index > captures.indexOf(newest) && doc.method === 'GET' && doc.url === target,
  );
  if (!next) return `${url} redirects to ${target}, whose document was not captured`;
  if (redirectTarget(next))
    return `${url} redirects to ${target}, which redirects again; Klura follows one redirect only`;
  if (next.status !== 200)
    return `${url} redirects to ${target}, which answered HTTP ${String(next.status)}`;
  return undefined;
}
