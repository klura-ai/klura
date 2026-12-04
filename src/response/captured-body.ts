import { isSecretLeafKey } from '../gate/credential-secrets';
import type { InterceptedRequest } from '../drivers/types/network';

/** Inspect the original capture before the network-log tool slices it for display. */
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
    if (c.url !== url.href || c.method !== 'GET') continue;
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
    if (
      c.documentCredentialHeaders === 'present' ||
      c.documentCredentialHeaders === 'unconfirmed' ||
      observed.some(([key]) => isSecretLeafKey(key))
    )
      return { reason: 'missing', detail: 'credentialed' } as const;
    if (c.status !== 200 || c.redirectUrl) {
      return {
        reason: 'missing',
        detail: 'not_ok',
        status: c.status,
        redirect: c.redirectUrl,
      } as const;
    }
    if (captureBodyWasClipped(c)) return { reason: 'clipped' } as const;
    if (c.responseBodyFormat === 'base64') return { reason: 'encoded' } as const;
    if (c.responseBody !== null && c.responseBody !== undefined)
      return { capture: c, reason: 'captured' } as const;
    break;
  }
  return { reason: 'missing' } as const;
}
