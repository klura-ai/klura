// CDP-based network capture.
//
// Attaches Network domain listeners on a CDPSession and pushes captured
// requests onto a sink array. Driver-agnostic: the caller owns the CDP session
// and the sink. Used by PlaywrightDriver in-process and — eventually — by the
// docker driver-server so both modes share one capture path.
//
// Why CDP and not page.on('request'|'response'): Network.requestWillBeSent
// fires for every request the browser process makes, including those from
// iframes, service workers (when not blocked), Turbo/Relay submissions, and
// prefetch requests. Playwright's higher-level page.on('request') hooks only
// see frame-bound main-thread requests and miss the SPA edge cases that matter
// for strategy discovery.
//
// The same filter rules apply as in the page.on path: - drop static assets by
// extension - drop GET requests that don't look like API calls The filter
// exists because the captured stream feeds directly into the LLM's network log
// view, and seeing 200 CSS/font/image requests per page swamps the interesting
// traffic.

import { load } from '../html/document-query';
import { documentRequestHeaders, type DocumentRedirect } from './document-request-headers';
import { isAppendedQueryRedirect } from '../public/contracts/appended-query';
import type { InterceptedRequest, LoadedScript } from './types/network';
import type { Session } from './types/session';
import {
  redactCredentialHeaders,
  redactCredentialPayload,
  redactCredentialUrl,
  redactCredentialValue,
} from '../gate/credential-secrets';

// CDPSession is Playwright's type — we import it structurally to stay
// driver-agnostic. The fields we touch are on() for event subscription and
// send() for issuing commands. Detaching is the caller's responsibility.
interface CDPLike {
  on(event: string, handler: (params: unknown) => void): void;
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

/**
 * Per-entry response-body size cap. Bodies larger than this are stored as a
 * clipped-with-marker string to bound memory on long-lived sessions that hit
 * pages with large HTML / JSON responses. 256 KB is generous enough that
 * realistic graphql / REST responses land verbatim; the cap mainly exists to
 * stop a rogue full-page HTML dump or a streaming endpoint from eating
 * gigabytes of RAM in a single session. An ordered anonymous document can use
 * the installed reader's larger limit within a separate capture budget.
 */
const RESPONSE_BODY_CAP_CHARS = 256 * 1024;
// The generated document reader permits responses of up to one million bytes.
const ORDERED_DOCUMENT_MAX_BYTES = 1_000_000;

const STATIC_EXTENSIONS = new Set([
  '.css',
  '.js',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.svg',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.map',
]);

export function isStaticAsset(url: string): boolean {
  try {
    const pathname = new URL(url).pathname;
    return STATIC_EXTENSIONS.has(pathname.slice(pathname.lastIndexOf('.')).toLowerCase());
  } catch {
    return false;
  }
}

// CDP resource types we keep in the network log. Source of truth for the
// type-based filter in the Network.requestWillBeSent handler. Per CDP's
// `Network.ResourceType` enum, the full set is: Document, Stylesheet,
// Image, Media, Font, Script, TextTrack, XHR, Fetch, EventSource,
// WebSocket, Manifest, SignedExchange, Ping, CSPViolationReport,
// Preflight, Other. We keep the agent-relevant subset; the rest are
// either static assets (already filtered by isStaticAsset's extension
// check) or instrumentation noise (Ping, CSPViolationReport).
export const KEEP_RESOURCE_TYPES: ReadonlySet<string> = new Set([
  'XHR',
  'Fetch',
  'EventSource',
  'Document',
  'Preflight',
  'Other',
]);

interface CdpRequest {
  url: string;
  method: string;
  headers?: Record<string, string>;
  postData?: string;
}

interface CdpResponseHeaders {
  [k: string]: string | undefined;
}

interface RequestWillBeSentParams {
  requestId: string;
  request: CdpRequest;
  initiator?: { stack?: { callFrames?: Array<{ url?: string }> } };
  type?: string;
  /** Seconds since Unix epoch. */
  wallTime?: number;
  redirectResponse?: {
    status: number;
    headers?: CdpResponseHeaders;
  };
}

interface ResponseReceivedParams {
  hasExtraInfo?: boolean;
  requestId: string;
  response: {
    status: number;
    mimeType?: string;
    charset?: string;
    fromDiskCache?: boolean;
    fromServiceWorker?: boolean;
    fromPrefetchCache?: boolean;
    headers?: CdpResponseHeaders;
  };
}

interface LoadingFinishedParams {
  requestId: string;
  encodedDataLength?: number;
}

interface LoadingFailedParams {
  requestId: string;
}

interface ResponseReceivedExtraInfoParams {
  requestId: string;
  /** All response headers including Set-Cookie / Cookie that
   *  Network.Response.headers omits for security policy. */
  headers?: CdpResponseHeaders;
  statusCode?: number;
}

interface GetResponseBodyResult {
  body?: string;
  base64Encoded?: boolean;
}

interface RawIntercepted extends InterceptedRequest {
  headers: Record<string, string>;
  documentCharset?: string;
}

// Chrome can base64-wrap an ordinary HTML navigation. Convert only bounded,
// anonymous UTF-8 documents before applying the existing redaction and caps.
function decodedPublicHtml(entry: RawIntercepted, body: string): string | undefined {
  if (
    !entry.isNavigation ||
    entry.method !== 'GET' ||
    entry.status !== 200 ||
    entry.postData !== null ||
    entry.documentCredentialHeaders !== 'absent' ||
    entry.responseMimeType !== 'text/html' ||
    body.length > 4 * Math.ceil(ORDERED_DOCUMENT_MAX_BYTES / 3)
  )
    return;
  const bytes = Buffer.from(body, 'base64');
  if (bytes.length > ORDERED_DOCUMENT_MAX_BYTES || bytes.toString('base64') !== body) return;
  let charset = entry.documentCharset;
  if (!charset && bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) charset = 'utf-8';
  if (!charset) {
    const head = load(bytes.toString('latin1', 0, 1024));
    charset = head('head meta[charset], head meta[http-equiv="content-type" i]')
      .first()
      .attr('charset');
  }
  if (!charset || !/^utf-?8$/i.test(charset.trim())) return;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return;
  }
}

// Chrome also base64-wraps a JSON answer served under an unusual content type
// (application/octet-stream, a vendor type). Keep it as JSON when the bytes are
// bounded, strict UTF-8 and parse as JSON; anything else stays base64.
function decodedJson(body: string): unknown {
  if (body.length > 4 * Math.ceil(ORDERED_DOCUMENT_MAX_BYTES / 3)) return undefined;
  const bytes = Buffer.from(body, 'base64');
  if (bytes.toString('base64') !== body) return undefined;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Wire Network domain listeners on the given CDP session. The capture array is
 * filled in place. Returns a disposer that removes listeners (best-effort — CDP
 * doesn't expose off(), so we rely on detach() from the caller for true
 * cleanup).
 *
 * The caller must have already called `Network.enable` on the session (or will
 * immediately after, which is the same — Network events fire from the enable
 * point forward).
 */
export async function attachCdpNetworkCapture(
  cdp: CDPLike,
  sink: RawIntercepted[],
  loadedScripts?: LoadedScript[],
  isOrderedPage?: (url: string) => boolean,
): Promise<void> {
  // Count the entire extended document, including when several finish together.
  let remainingDocumentBytes = 4 * ORDERED_DOCUMENT_MAX_BYTES;
  await cdp.send('Network.enable');

  // CDP's Network.responseReceived doesn't carry the URL in a form convenient
  // for matching against entries by URL substring (redirect chains reuse the
  // same requestId). Keep a requestId → entry map so we can correlate without
  // walking the sink on every event.
  const byReqId = new Map<string, RawIntercepted>();
  // Per-requestId chain of all entries for that request (initial + each
  // redirect hop's destination). Lets `responseReceivedExtraInfo` attribute
  // its Set-Cookie names to the correct hop in the chain (matched by
  // statusCode) — without this, the cookie set by a POST→302 lands on the
  // GET-the-redirect-resolves-to entry instead of the original POST.
  const chainByReqId = new Map<string, RawIntercepted[]>();
  // Script resources are deliberately absent from `sink`: the agent-facing
  // request log stays focused on documents and data traffic. Keep a parallel
  // event ledger so source-discovery tools still see every external bundle,
  // including extensionless module URLs and resources loaded after navigation.
  const scriptByReqId = new Map<string, LoadedScript>();

  const documentHeaders = documentRequestHeaders();
  cdp.on('Network.requestWillBeSentExtraInfo', (raw) => {
    const { requestId, headers, associatedCookies } = raw as {
      requestId: string;
      headers?: Record<string, string>;
      associatedCookies?: unknown;
    };
    documentHeaders.request(requestId, headers, associatedCookies);
  });

  cdp.on('Network.requestWillBeSent', (raw) => {
    const params = raw as RequestWillBeSentParams;
    const request = params.request;
    if (params.type === 'Script' && loadedScripts) {
      const existing = scriptByReqId.get(params.requestId);
      if (existing) {
        // Redirect chains reuse requestId. The browser executes the final
        // resource, so keep the ledger entry bound to its final URL.
        existing.url = request.url;
      } else {
        const script: LoadedScript = {
          url: request.url,
          loaded_at:
            typeof params.wallTime === 'number' ? Math.floor(params.wallTime * 1000) : Date.now(),
        };
        loadedScripts.push(script);
        scriptByReqId.set(params.requestId, script);
      }
    }

    // A redirectResponse means the previous hop of this requestId just finished
    // with a 3xx. Finalize the old entry before overwriting it with the new
    // one.
    let redirect: DocumentRedirect = params.redirectResponse ? 'other' : 'none';
    if (params.redirectResponse) {
      const prev = byReqId.get(params.requestId);
      if (
        prev?.isNavigation &&
        prev.method === 'GET' &&
        request.method === 'GET' &&
        params.type === 'Document' &&
        isAppendedQueryRedirect(prev.url, request.url)
      )
        redirect = 'appended_query';
      if (prev && prev.status === null) {
        prev.status = params.redirectResponse.status;
        const loc =
          params.redirectResponse.headers?.['location'] ??
          params.redirectResponse.headers?.['Location'];
        if (loc) prev.redirectUrl = redactCredentialUrl(loc);
        // Set-Cookie on a 3xx redirect arrives via Network.responseReceivedExtraInfo
        // (CDP omits it from regular response.headers for security policy).
        // The extraInfo handler below populates setCookieNames against this
        // same requestId before this point.
      }
    }

    if (isStaticAsset(request.url)) return;
    // Filter by CDP resource type — structural signal of what the browser
    // thinks this request is, not a pathname-substring heuristic. The
    // prior shape skipped every GET whose pathname lacked `/api/`, which
    // ate real signal on sites using `/ajax/`, `/storelocator/`,
    // `/inventory/`, `/search/`, etc. (a retail discovery session
    // saw 3 fetches dropped this way). Keep agent-relevant types:
    // XHR/Fetch (the load-bearing data calls), EventSource (SSE),
    // Document (navigation; tagged isNavigation below), Preflight (CORS
    // pre-flight; useful for credentials inspection), Other (catch-all).
    // Static / passive types (Stylesheet, Image, Media, Font, Script,
    // TextTrack, Manifest, SignedExchange, Ping, CSPViolationReport,
    // WebSocket — the latter is captured via webSocketFrame events, not
    // requestWillBeSent) drop here as a backstop on top of isStaticAsset.
    if (params.type && !KEEP_RESOURCE_TYPES.has(params.type)) return;

    const requestHeaders = request.headers ?? {};
    const contentType = Object.entries(requestHeaders).find(
      ([key]) => key.toLowerCase() === 'content-type',
    )?.[1];
    const entry: RawIntercepted = {
      method: request.method,
      url: redactCredentialUrl(request.url),
      headers: redactCredentialHeaders(requestHeaders),
      postData: null,
      status: null,
      responseBody: null,
      timestamp: Date.now(),
    };
    // CDP resource type 'Document' = top-level navigation. Flag so T1 form-POST
    // recognition can treat this as an HTML form submission, not a JSON API
    // call.
    if (params.type === 'Document') {
      entry.isNavigation = true;
      documentHeaders.start(params.requestId, entry, redirect);
    }
    if ((params.type === 'XHR' || params.type === 'Fetch') && !params.redirectResponse) {
      const label = params.initiator?.stack?.callFrames?.find((frame) =>
        /^klura-verify-[a-f0-9-]{36}\.js$/.test(frame.url ?? ''),
      )?.url;
      if (label) entry.diagnosticScriptLabel = label;
    }
    if (request.postData) {
      try {
        entry.postData = redactCredentialPayload(
          JSON.parse(request.postData) as unknown,
          contentType,
        );
      } catch {
        entry.postData = redactCredentialPayload(request.postData, contentType);
      }
    }
    sink.push(entry);
    byReqId.set(params.requestId, entry);
    const chain = chainByReqId.get(params.requestId) ?? [];
    chain.push(entry);
    chainByReqId.set(params.requestId, chain);
  });

  cdp.on('Network.responseReceived', (raw) => {
    const params = raw as ResponseReceivedParams;
    const entry = byReqId.get(params.requestId);
    if (!entry) return;
    entry.status = params.response.status;
    if (entry.isNavigation) {
      const response = params.response;
      documentHeaders.response(
        params.requestId,
        entry.method === 'GET' &&
          params.hasExtraInfo === true &&
          response.status === 200 &&
          !response.fromDiskCache &&
          !response.fromServiceWorker &&
          !response.fromPrefetchCache,
      );
    }
    const mimeType = params.response.mimeType?.split(';', 1)[0]?.trim().toLowerCase();
    if (mimeType) entry.responseMimeType = mimeType;
    if (entry.isNavigation && mimeType === 'text/html') {
      const contentType = Object.entries(params.response.headers ?? {}).find(
        ([name]) => name.toLowerCase() === 'content-type',
      )?.[1];
      entry.documentCharset =
        params.response.charset?.trim() ||
        /(?:^|;)\s*charset\s*=\s*["']?([^;\s"']+)/i.exec(
          contentType ?? params.response.mimeType ?? '',
        )?.[1];
    }
    if (params.response.status >= 300 && params.response.status < 400) {
      const loc = params.response.headers?.['location'] ?? params.response.headers?.['Location'];
      if (loc) entry.redirectUrl = redactCredentialUrl(loc);
    }
    // Set-Cookie isn't on params.response.headers — CDP delivers it via
    // Network.responseReceivedExtraInfo (security carve-out). See the
    // extraInfo handler below.
  });

  // Network.responseReceivedExtraInfo carries the auth-relevant headers
  // (Set-Cookie, Cookie) that the regular response.headers omits for
  // security policy. Fires alongside responseReceived AND on each redirect
  // hop, all keyed by the same requestId. Extract Set-Cookie NAMES (not
  // values — those are typically session secrets) and attribute to the
  // correct entry in the redirect chain via statusCode. Powers the
  // auth-gated-without-login-prereq save-time detector.
  //
  // Why chain matching: a POST→302 with Set-Cookie sets the cookie on the
  // 302 response, but `byReqId` already points at the post-redirect (GET
  // /landing) entry by the time extraInfo fires. Without statusCode-based
  // matching, the cookie gets attributed to the landing page instead of
  // the actual session-establishing request. The detector's self-skip then
  // fails when the agent tries to save the login capability itself.
  cdp.on('Network.responseReceivedExtraInfo', (raw) => {
    const params = raw as ResponseReceivedExtraInfoParams;
    documentHeaders.wireResponse(params.requestId, params.statusCode, params.headers);
    const setCookie = params.headers?.['set-cookie'] ?? params.headers?.['Set-Cookie'];
    if (typeof setCookie !== 'string' || setCookie.length === 0) return;
    const names: string[] = [];
    for (const line of setCookie.split('\n')) {
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const name = line.slice(0, eq).trim();
      if (name.length > 0) names.push(name);
    }
    if (names.length === 0) return;

    // Pick the chain entry whose status matches this extraInfo's statusCode
    // AND has no setCookieNames yet. Falls back to the latest entry when
    // status hasn't been set or there's only one hop.
    const chain = chainByReqId.get(params.requestId) ?? [];
    let target: RawIntercepted | undefined;
    const statusCode = params.statusCode;
    if (typeof statusCode === 'number') {
      target = chain.find((e) => e.status === statusCode && !e.setCookieNames);
    }
    if (!target) target = byReqId.get(params.requestId);
    if (!target) return;
    const merged = new Set([...(target.setCookieNames ?? []), ...names]);
    target.setCookieNames = Array.from(merged);
  });

  cdp.on('Network.loadingFinished', (raw) => {
    const params = raw as LoadingFinishedParams;
    const script = scriptByReqId.get(params.requestId);
    if (script) {
      if (
        typeof params.encodedDataLength === 'number' &&
        Number.isFinite(params.encodedDataLength) &&
        params.encodedDataLength >= 0
      ) {
        script.bytes = Math.floor(params.encodedDataLength);
      }
      scriptByReqId.delete(params.requestId);
    }
    const entry = byReqId.get(params.requestId);
    if (!entry || entry.responseBody !== null) return;
    // Network.getResponseBody can fail with "No resource with given identifier"
    // if the request is still in flight, was a redirect, or the frame detached.
    // Swallow both — a missing body is fine.
    cdp
      .send('Network.getResponseBody', { requestId: params.requestId })
      .then((result) => {
        const wire = result as GetResponseBodyResult;
        if (!wire.body) return;
        const decodedHtml = wire.base64Encoded ? decodedPublicHtml(entry, wire.body) : undefined;
        const body = decodedHtml ?? wire.body;
        // Store the parsed JSON when possible (structured access for downstream
        // consumers that classify by shape), fall back to the raw string
        // otherwise (HTML, form responses, plaintext) so diagnostic dumps and
        // text_contains searches can still grep it.
        let stored: unknown;
        const json =
          wire.base64Encoded && decodedHtml === undefined ? decodedJson(wire.body) : undefined;
        if (decodedHtml !== undefined) {
          stored = decodedHtml;
          entry.responseBodyFormat = 'text';
        } else if (json !== undefined) {
          stored = json;
          entry.responseBodyFormat = 'json';
        } else if (wire.base64Encoded) {
          stored = body;
          entry.responseBodyFormat = 'base64';
        } else {
          try {
            stored = JSON.parse(body);
            entry.responseBodyFormat = 'json';
          } catch {
            stored = body;
            entry.responseBodyFormat = 'text';
          }
        }
        stored = redactCredentialValue(stored);
        entry.responseBody_truncated = false;
        if (typeof stored === 'string' && stored.length > RESPONSE_BODY_CAP_CHARS) {
          const orderedHtml =
            entry.isNavigation &&
            entry.method === 'GET' &&
            entry.postData === null &&
            entry.documentCredentialHeaders === 'absent' &&
            entry.status === 200 &&
            entry.responseMimeType === 'text/html' &&
            entry.responseBodyFormat === 'text' &&
            body.length <= ORDERED_DOCUMENT_MAX_BYTES &&
            isOrderedPage?.(entry.url);
          const bytes = orderedHtml
            ? Math.max(Buffer.byteLength(body), Buffer.byteLength(stored))
            : 0;
          if (
            orderedHtml &&
            bytes <= ORDERED_DOCUMENT_MAX_BYTES &&
            bytes <= remainingDocumentBytes
          ) {
            remainingDocumentBytes -= bytes;
          } else {
            entry.responseBody_truncated = true;
            stored =
              stored.slice(0, RESPONSE_BODY_CAP_CHARS) +
              `\n…[responseBody clipped at ${RESPONSE_BODY_CAP_CHARS} bytes; original was ${body.length}]`;
          }
        }
        entry.responseBody = stored;
      })
      .catch(() => {
        /* resource gone */
      });
  });

  cdp.on('Network.loadingFailed', (raw) => {
    const params = raw as LoadingFailedParams;
    const script = scriptByReqId.get(params.requestId);
    if (script && loadedScripts) {
      const index = loadedScripts.indexOf(script);
      if (index >= 0) loadedScripts.splice(index, 1);
    }
    scriptByReqId.delete(params.requestId);
  });
}

export function getInterceptedFromSink(session: Session): InterceptedRequest[] {
  return session.intercepted.map((e) => {
    const raw = e as RawIntercepted;
    return {
      method: raw.method,
      url: raw.url,
      headers: raw.headers,
      postData: raw.postData,
      status: raw.status,
      responseBody: raw.responseBody,
      ...(raw.responseMimeType ? { responseMimeType: raw.responseMimeType } : {}),
      ...(raw.responseBodyFormat ? { responseBodyFormat: raw.responseBodyFormat } : {}),
      ...(typeof raw.responseBody_truncated === 'boolean'
        ? { responseBody_truncated: raw.responseBody_truncated }
        : {}),
      ...(typeof raw.timestamp === 'number' ? { timestamp: raw.timestamp } : {}),
      ...(raw.isNavigation ? { isNavigation: true } : {}),
      ...(raw.documentCredentialHeaders
        ? { documentCredentialHeaders: raw.documentCredentialHeaders }
        : {}),
      ...(raw.responseSetCookie ? { responseSetCookie: true } : {}),
      ...(raw.diagnosticScriptLabel ? { diagnosticScriptLabel: raw.diagnosticScriptLabel } : {}),
      ...(raw.redirectUrl ? { redirectUrl: raw.redirectUrl } : {}),
      ...(raw.setCookieNames && raw.setCookieNames.length > 0
        ? { setCookieNames: raw.setCookieNames }
        : {}),
    };
  });
}
