import { listingGroups } from './public-read-rows';
// Per-session accumulator for lookup-shaped candidates detected by
// `lookup-classifier.ts`. Populated PASSIVELY as the agent navigates — every
// captured HTTP request is classified, and if it shape-matches a lookup, a
// LookupCandidate is appended here keyed by session id.
//
// Why passive: agents don't always exercise the search affordance in a
// discovery flow (contacts are often pinned / cached in the sidebar, so the
// normal UX skips search). But during the same navigation, dozens of OTHER
// lookup-shaped calls fire anyway — the initial inbox-load GraphQL query, the
// slug→id HTML navigation, suggestions endpoints, etc. Those all pass through
// here even when the agent never consciously "does" a search. The
// opaque-param validator consults this accumulator at save time to ground-
// truth whether a declared `notes.params[X].example` was actually produced by
// the server.
//
// Module-level state follows the existing pattern used by starter-cache
// (response/starter-cache.ts) and _tryGeneratorStats (Pool). Dropped with
// the session by the session-scope disposer registered on first write
// (runtime/src/pool/session-scope.ts).

import { onSessionDispose, removeSessionDisposeHook } from '../pool/session-scope';
import type { LookupCandidate } from './lookup-classifier';
import type { InterceptedRequest } from '../drivers/types/network';
import type { PerformActionRecord } from '../drivers/types/session';
import { correlateUiAction, type UiSource } from './action-correlator';
import { load } from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import { captureBodyWasClipped } from './captured-body';
import type { PublicReadOrder } from '../working-dir/public-read-order';
import { isSecretLeafKey, redactEmbeddedKeys } from '../gate/credential-secrets';
import type { JsonValueV1 } from '../public/contracts/json';
import { enumerateStringParams } from './param-enumeration';

const PER_SESSION_CAP = 500;
const _observations = new Map<string, LookupCandidate[]>();

// Session-scope hook name — one hook covers all three per-session maps in
// this module (they share `clearForSession`). Registered on the first write
// for a session id, whichever map it lands in.
const SESSION_OBSERVATIONS_HOOK = 'session-observations';

function ensureDisposeHook(sessionId: string): void {
  onSessionDispose(sessionId, SESSION_OBSERVATIONS_HOOK, () => {
    _observations.delete(sessionId);
    _rawCaptures.delete(sessionId);
    _paramObservations.delete(sessionId);
  });
}

// Parallel to `_observations`: a per-session index of raw captured-response
// bodies (and their URLs + postData) for exact-substring search. Used as a
// fallback when JSON parsing fails on the response (XSSI-prefixed, HTML-
// wrapped, binary-framed, etc.) so the opaque-param validator still has a
// ground-truth match source.
//
// Bodies are capped at 200 KB each so a very large response doesn't inflate
// memory; the cap covers typical JSON/HTML responses in full. A runaway
// response (e.g. a CDN serving a huge asset) gets truncated silently; the guard
// falls back to the first 200 KB, which is usually enough.
const RAW_BODY_CAP = 200 * 1024;

interface RawCaptureRecord {
  request_i: number;
  method: string;
  url: string;
  body_snippet: string;
  post_snippet: string;
}

const _rawCaptures = new Map<string, RawCaptureRecord[]>();

// Per-session index of `{param_name, value, label}` tuples observed in
// captured traffic. Populated at capture time by the correlation pipeline:
// for each short-string query/body param on a captured request, runtime
// looks backwards in action history for a preceding click/select and
// records the element text as the label. API-sourced enums also land here
// via the lookup-classifier path (id+label pairs in a JSON response).
//
// Consumed by the pre-save audit's enum-param consistency check: when the
// agent declares `notes.params.X.kind === "enum"` with `observed_values`,
// each declared entry must be present in this index — runtime cannot
// invent observations, but it can verify the agent did not either.
const PARAM_OBS_PER_PARAM_CAP = 500;

export interface ParamObservationSource {
  /** How the observation was derived.
   *   - `ui_click` — click on an a11y-named element preceded the request;
   *     the click's accessible name became the label. Dominant case.
   *   - `api_response` — value surfaced in a JSON response (lookup-
   *     classifier path); the response field value became the label.
   *   - `url_variance` — the same URL path was hit with multiple distinct
   *     values for the same query/path slot during this session. Each
   *     distinct value is one observation; the label is the value
   *     verbatim (no human-friendly name available). Closes the gap
   *     where the agent navigated multiple categories without explicit
   *     clicks (typed URL, followed link, browser back/forward).
   *   - `page_link` — the value appeared as a `?param=value` query in a
   *     LINK TARGET visible on the page (a `<a href>` tile/option), with
   *     the link's accessible name as the label. The value comes from the
   *     URL query (stable, structural); the page literally offered it as a
   *     selectable destination. Closes the gap where category values are
   *     presented only as landing-page link tiles the agent reads but
   *     never clicks (goes straight to the API). Anti-fabrication holds: a
   *     value the page doesn't link to is never recorded.
   */
  kind: 'ui_click' | 'api_response' | 'url_variance' | 'page_link';
  /** Human-visible label — element text for `ui_click`, response-field
   *  value for `api_response`, value-verbatim for `url_variance`. This
   *  is what the agent's warm-execute fuzzy-match compares against
   *  user intent. */
  label: string;
  /** For ui_click: the captured request index whose preceding action
   *  yielded the label. For api_response: the captured request whose
   *  response body carried the `{value, label}` pair. For url_variance:
   *  the captured request whose URL contributed this distinct value.
   *  Either way it's a pointer into the session's intercepted-requests
   *  array. */
  request_i?: number;
}

export interface ParamObservation {
  param_name: string;
  value: string;
  source: ParamObservationSource;
  observed_at: number;
}

const _paramObservations = new Map<string, Map<string, ParamObservation[]>>();

/**
 * Record a `{param_name → value, label, source}` observation for this
 * session. Dedupes on (param_name, value, label) — repeat observations of
 * the same tuple are noise. Caps at PARAM_OBS_PER_PARAM_CAP per param to
 * prevent memory bloat on sessions that iterate the same enum many times.
 */
export function recordParamObservation(sessionId: string, obs: ParamObservation): void {
  if (!sessionId || typeof obs.param_name !== 'string' || obs.param_name.length === 0) {
    if (process.env.KLURA_DEBUG_PARAM_OBS)
      console.error(`[param-obs] reject: empty sessionId/name for obs=${JSON.stringify(obs)}`);
    return;
  }
  if (typeof obs.value !== 'string' || obs.value.length === 0) {
    if (process.env.KLURA_DEBUG_PARAM_OBS)
      console.error(`[param-obs] reject: empty value for obs=${JSON.stringify(obs)}`);
    return;
  }
  if (typeof obs.source.label !== 'string' || obs.source.label.length === 0) {
    if (process.env.KLURA_DEBUG_PARAM_OBS)
      console.error(`[param-obs] reject: empty label for obs=${JSON.stringify(obs)}`);
    return;
  }
  if (process.env.KLURA_DEBUG_PARAM_OBS)
    console.error(
      `[param-obs] record sess=${sessionId} ${obs.param_name}=${obs.value} label=${JSON.stringify(obs.source.label)}`,
    );

  let perSession = _paramObservations.get(sessionId);
  if (!perSession) {
    perSession = new Map();
    _paramObservations.set(sessionId, perSession);
    ensureDisposeHook(sessionId);
  }
  let list = perSession.get(obs.param_name);
  if (!list) {
    list = [];
    perSession.set(obs.param_name, list);
  }

  // Dedupe on (value, label, source.kind) — same tuple observed twice is
  // noise. Different labels for the same value are meaningful (a category
  // with two UI names — plain "Italian" + themed "Taste the pride of
  // Napoli") and ARE kept as separate entries.
  const isDup = list.some(
    (e) =>
      e.value === obs.value &&
      e.source.kind === obs.source.kind &&
      e.source.label === obs.source.label,
  );
  if (isDup) return;

  if (list.length >= PARAM_OBS_PER_PARAM_CAP) list.shift();
  list.push(obs);
}

/** Read all observations for a given param name in a session. Returns a
 *  defensive copy so callers can sort / filter without mutating state. */
export function findParamObservations(sessionId: string, paramName: string): ParamObservation[] {
  const perSession = _paramObservations.get(sessionId);
  if (!perSession) return [];
  const list = perSession.get(paramName);
  if (!list) return [];
  return list.slice();
}

/** Read the full per-session param-observation map. Used by the save
 *  wrapper to plumb every param's observations into the audit context in
 *  one pass (no O(N) dance in the save path). */
export function getAllParamObservations(sessionId: string): Record<string, ParamObservation[]> {
  const perSession = _paramObservations.get(sessionId);
  if (!perSession) {
    if (process.env.KLURA_DEBUG_PARAM_OBS)
      console.error(`[param-obs] getAll sess=${sessionId} → NONE`);
    return {};
  }
  const out: Record<string, ParamObservation[]> = {};
  for (const [k, v] of perSession) out[k] = v.slice();
  if (process.env.KLURA_DEBUG_PARAM_OBS)
    console.error(
      `[param-obs] getAll sess=${sessionId} → ${JSON.stringify(Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.map((o) => ({ v: o.value, l: o.source.label }))])))}`,
    );
  return out;
}

/**
 * Harvest enum-shaped param observations from URL variance across the
 * captured request log. Same param name, same URL path-template, multiple
 * distinct values across the session = a structurally-observed enum.
 * Records one ParamObservation per distinct value (deduped by the existing
 * recordParamObservation logic).
 *
 * Catches the case where the agent navigated the platform via direct URL
 * (typed, browser history, link follow) without clicking a category tile —
 * the click→XHR correlation never fires, so `ui_click` observations stay
 * empty, but the URLs themselves prove the param accepts multiple values.
 *
 * Conservative: requires ≥ 2 distinct values for the SAME (path-template,
 * param-name) pair. A single visit doesn't establish enum-ness.
 *
 * Pure: reads `interceptedRequests`, calls `recordParamObservation` for
 * each new tuple. Idempotent — re-running on the same log is a no-op
 * (recordParamObservation dedupes on (value, label, source.kind)).
 */
export function harvestUrlVarianceObservations(
  sessionId: string,
  interceptedRequests: ReadonlyArray<{ url?: unknown }>,
): void {
  if (!sessionId) return;
  // Group: { pathTemplate → { paramName → Set<value> } }.
  // Path template is `<origin><pathname>` (no query, no fragment) so
  // `?cuisine=italian` and `?cuisine=mexican` share a template.
  const byTemplate = new Map<string, Map<string, Set<string>>>();
  // Track first-seen request index per (template, name, value) for
  // request_i provenance.
  const firstIdx = new Map<string, number>();
  for (let i = 0; i < interceptedRequests.length; i += 1) {
    const raw = interceptedRequests[i];
    const url = raw && typeof raw === 'object' ? (raw as { url?: unknown }).url : undefined;
    if (typeof url !== 'string' || url.length === 0) continue;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    const template = `${parsed.origin}${parsed.pathname}`;
    let perTemplate = byTemplate.get(template);
    if (!perTemplate) {
      perTemplate = new Map();
      byTemplate.set(template, perTemplate);
    }
    for (const [name, value] of parsed.searchParams) {
      if (!name || !value) continue;
      let valuesForName = perTemplate.get(name);
      if (!valuesForName) {
        valuesForName = new Set();
        perTemplate.set(name, valuesForName);
      }
      if (!valuesForName.has(value)) {
        valuesForName.add(value);
        firstIdx.set(`${template}${name}${value}`, i);
      }
    }
  }
  // Emit observations only when a (template, name) pair carries ≥ 2 distinct
  // values — a single observation isn't enum evidence.
  for (const [template, perTemplate] of byTemplate) {
    for (const [name, values] of perTemplate) {
      if (values.size < 2) continue;
      for (const value of values) {
        const idx = firstIdx.get(`${template}${name}${value}`);
        recordParamObservation(sessionId, {
          param_name: name,
          value,
          source: {
            kind: 'url_variance',
            label: value,
            ...(idx !== undefined ? { request_i: idx } : {}),
          },
          observed_at: Date.now(),
        });
      }
    }
  }
}

/**
 * Pure function: harvest `page_link` observations from a captured a11y tree.
 * Links render as `- link "<name>":` with an indented child `- /url: <href>`
 * (Playwright `ariaSnapshot()` live path + the `htmlToAriaLikeTree` fallback,
 * `drivers/playwright.ts`). For each link with a `?param=value` query in its
 * target, emit an observation: `value` from the URL query (stable, structural),
 * `label` from the link's accessible name. The page literally offers the value
 * as a selectable destination — so it's legitimate enum ground-truth even when
 * the agent never clicked the tile. Anti-fabrication holds: a value the page
 * doesn't link to is never produced here.
 *
 * No ≥2-distinct gate (unlike url_variance): each rendered link is per-value
 * evidence; the "is this really an enum" ≥2 requirement is enforced separately
 * on the agent's DECLARED observed_values in validateEnumParam. No caller-input
 * suppression: a page-rendered `<a href>` is not typed input.
 *
 * Matching is on the structural `- /url:` token the runtime itself emits, not
 * page prose (respects `runtime/docs/principles.md` §"Crisp vs fuzzy").
 */
function* pageLinks(
  rawTree: string,
  baseUrl: string,
): Generator<{ label: string; url: URL }, void, undefined> {
  if (typeof rawTree !== 'string' || rawTree.length === 0) return;
  const linkRe = /^(\s*)-\s+link\s+"((?:[^"\\]|\\.)*)"/;
  const urlRe = /^(\s*)-\s+\/url:\s+(\S.*)$/;
  let lastLink: { indent: number; name: string } | null = null;
  for (const line of rawTree.split('\n')) {
    const lm = linkRe.exec(line);
    if (lm) {
      lastLink = { indent: (lm[1] ?? '').length, name: lm[2] ?? '' };
      continue;
    }
    const um = urlRe.exec(line);
    // Pair a `/url:` with its enclosing link (the most recent link at lesser
    // indent — ariaSnapshot emits /url: as a direct child of the link).
    if (!lastLink) continue;
    if (line.trim() && line.search(/\S/) <= lastLink.indent) lastLink = null;
    if (!um || !lastLink) continue;
    const href = (um[2] ?? '').trim();
    let parsed: URL;
    try {
      parsed = new URL(href, baseUrl || undefined);
    } catch {
      continue; // relative href with no base, javascript:/mailto:/fragment, etc.
    }
    yield { label: lastLink.name, url: parsed };
  }
}

type LinkMarkup = 'in_source' | 'hidden_in_source';
interface OrderLinkCandidate {
  label: string;
  url: URL;
  markup?: LinkMarkup;
  nearby?: () => string | undefined;
  rowSelector?: () => string | undefined;
}
export interface OrderLink {
  example_index: number;
  label: string;
  url: string;
  markup?: LinkMarkup;
  nearby_text?: string;
  row_selector_hint?: string;
}
export interface DatedListingHint {
  distinct_links: number;
  selector: string;
  next_step: string;
}

/** Cheerio node types are string enum members; compare their text value. */
const isTagNode = (node: AnyNode | undefined): node is Element =>
  (node?.type as string | undefined) === 'tag';

export function matchingPublicOrderLinks(
  rawTree: string,
  pageUrl: string,
  origin: string,
  examples: JsonValueV1[],
): OrderLink[] {
  if (!URL.canParse(pageUrl) || new URL(pageUrl).origin !== origin) return [];
  return selectOrderLinks(pageLinks(rawTree, pageUrl), origin, examples);
}

// A clipped document may still contain complete anchors. These are hints for
// navigation only. Never use parser-inferred closing tags as captured evidence.
export function savedOrderLinkHints(order: PublicReadOrder, archivedUrl?: string): OrderLink[] {
  const page = order.captures().find((row) => row.url === (archivedUrl ?? order.startUrl));
  if (archivedUrl !== undefined && !page)
    throw Error('No recorded public document has this exact address in the current order.');
  return page
    ? matchingArchivedOrderLinks(page, order.origin, order.examples[order.capability] ?? [])
    : [];
}

type ResumeLink = OrderLink & {
  document_url: string;
  detail_capture?: 'recorded' | 'clipped';
};

// Each order has an immutable archive snapshot. Parse its listings once, even
// when the worker asks for the same links through different tools.
const resumeLinksByOrder = new WeakMap<PublicReadOrder, ResumeLink[]>();
export function savedOrderResumeLinks(order: PublicReadOrder): ResumeLink[] {
  const cached = resumeLinksByOrder.get(order);
  if (cached) return cached;
  const examples = order.examples[order.capability] ?? [];
  const documents = order.captures();
  const byUrl = new Map(documents.map((doc) => [doc.url, doc]));
  const groups = examples.map(() => new Map<string, ResumeLink>());
  // A listing may precede many detail visits. Bound the result size without
  // discarding that earlier listing or reopening it on the live site.
  for (const doc of [...documents].reverse()) {
    if (groups.every((group) => group.size >= 3)) break;
    const listing = doc.observed_public_listing;
    const selected =
      listing &&
      Number.isInteger(listing.example_index) &&
      examples[listing.example_index] !== undefined
        ? listingGroups(listing).flatMap((group) =>
            group.anchors
              .slice(0, 3)
              .map(({ label, url }) => ({ label, url, example_index: group.example_index })),
          )
        : [];
    const candidates = selected.length
      ? selected
      : matchingArchivedOrderLinks(doc, order.origin, examples);
    for (const link of candidates) {
      const group = groups[link.example_index];
      if (!group || group.size >= 3 || group.has(link.url)) continue;
      const detail = byUrl.get(link.url);
      group.set(link.url, {
        ...link,
        document_url: doc.url,
        ...(detail
          ? { detail_capture: captureBodyWasClipped(detail) ? 'clipped' : 'recorded' }
          : {}),
      });
    }
  }
  // Offer every represented input before extra alternatives for the same input.
  const lists = groups.map((group) => [...group.values()]);
  const links = [0, 1, 2]
    .flatMap((index) => lists.flatMap((list) => list[index] ?? []))
    .slice(0, 6);
  resumeLinksByOrder.set(order, links);
  return links;
}

/** Structural hint for dated listings. Only use the current anonymous
 * document and expose selectors, never the links or text as verified data. */
export function datedListingHint(
  records: readonly InterceptedRequest[],
  url: string,
  origin: string,
): DatedListingHint | undefined {
  if (!URL.canParse(url) || new URL(url).origin !== origin) return;
  const doc = records.filter((record) => record.isNavigation && record.url === url).at(-1);
  if (
    !doc ||
    doc.method !== 'GET' ||
    doc.status !== 200 ||
    doc.documentCredentialHeaders !== 'absent' ||
    doc.responseBodyFormat !== 'text' ||
    !/^text\/html(?:\s*;|$)/i.test(doc.responseMimeType ?? '') ||
    typeof doc.responseBody !== 'string' ||
    !/<time\b/i.test(doc.responseBody)
  )
    return;
  const clipped = captureBodyWasClipped(doc);
  const $ = load(doc.responseBody, { sourceCodeLocationInfo: clipped });
  const links = new Set<string>();
  const baseHref = $('base[href]').first().attr('href') ?? url;
  if (!URL.canParse(baseHref, url)) return;
  const baseUrl = new URL(baseHref, url);
  for (const el of $('a[href]:has(time[datetime]):has(h2,h3,h4)').toArray()) {
    const a = $(el);
    if (
      a.closest('template,noscript,[hidden],[aria-hidden="true"],[inert],form').length ||
      (clipped && !el.sourceCodeLocation?.endTag)
    )
      continue;
    const href = a.attr('href')?.trim();
    if (!href || href.startsWith('#') || !URL.canParse(href, baseUrl)) continue;
    const target = new URL(href, baseUrl);
    if (target.origin === origin && !target.username && !target.password) links.add(target.href);
  }
  if (links.size >= 3)
    return {
      distinct_links: links.size,
      selector: 'a[href]:has(time[datetime]):has(h2,h3,h4)',
      next_step:
        'These links in the captured HTML contain headings and dates. Inspect whether this group matches the requested listing and filter before exploring embedded application data.',
    };
}

export function matchingArchivedOrderLinks(
  document: InterceptedRequest,
  origin: string,
  examples: JsonValueV1[],
): OrderLink[] {
  if (
    !URL.canParse(document.url) ||
    new URL(document.url).origin !== origin ||
    !/^text\/html(?:\s*;|$)/i.test(document.responseMimeType ?? '') ||
    document.responseBodyFormat !== 'text' ||
    typeof document.responseBody !== 'string'
  )
    return [];
  const clipped = captureBodyWasClipped(document);
  const $ = load(document.responseBody, { sourceCodeLocationInfo: true });
  let base: URL;
  try {
    base = new URL($('base[href]').first().attr('href') ?? document.url, document.url);
  } catch {
    return [];
  }
  $('script,style,template,noscript,[inert]').remove();
  function* links(): Generator<OrderLinkCandidate, void, undefined> {
    for (const element of $('a[href]').toArray()) {
      if (clipped && !element.sourceCodeLocation?.endTag) continue;
      const anchor = $(element);
      const href = anchor.attr('href')?.trim();
      if (!href || href.startsWith('#')) continue;
      let url: URL;
      try {
        url = new URL(href, base);
      } catch {
        continue;
      }
      const label = (anchor.attr('aria-label') || anchor.text()).replace(/\s+/g, ' ').trim();
      const markup = anchor.closest('[hidden],[aria-hidden="true"]').length
        ? ('hidden_in_source' as const)
        : ('in_source' as const);
      // A short list item or table row often holds the facts adjacent to a
      // result link. Read plain text only, and only from complete elements.
      const nearby = (): string | undefined => {
        const row = anchor.closest('li,tr');
        const location = row[0]?.sourceCodeLocation;
        if (
          !row.length ||
          (clipped && !(location && 'endTag' in location && location.endTag)) ||
          row.find('a').length > 5 ||
          row.find('form').length
        )
          return undefined;
        const text = row
          .find('*')
          .addBack()
          .contents()
          .toArray()
          .filter((node) => (node.type as string) === 'text')
          .map((node) => $(node).text())
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();
        return text && text !== label && text.length <= 320 ? redactEmbeddedKeys(text) : undefined;
      };
      // Expose a repeated DOM shape from the actual record. Never include
      // attribute values, and do not use the selector as completeness proof.
      const rowSelector = (): string | undefined => {
        const row = anchor.closest('li,tr');
        const element = row[0];
        if (!isTagNode(element) || row.closest('form').length || row.find('form').length) return;
        const location = element.sourceCodeLocation;
        if (clipped && !(location && 'endTag' in location && location.endTag)) return;
        for (const name of Object.keys(element.attribs)) {
          if (!/^data-[a-z][a-z-]{0,40}$/.test(name) || isSecretLeafKey(name.slice(5))) continue;
          const selector = element.name + '[' + name + ']';
          // Distinct attribute values distinguish a repeated record from
          // layout flags that every sibling shares unchanged.
          if (
            row
              .siblings(selector)
              .toArray()
              .some(
                (sibling) =>
                  isTagNode(sibling) &&
                  sibling.attribs[name] &&
                  sibling.attribs[name] !== element.attribs[name],
              )
          )
            return selector;
        }
      };
      yield { label, url, markup, nearby, rowSelector };
    }
  }
  return selectOrderLinks(links(), origin, examples);
}

function selectOrderLinks(
  candidates: Iterable<OrderLinkCandidate>,
  origin: string,
  examples: JsonValueV1[],
): OrderLink[] {
  const links: OrderLink[] = [];
  const words = (text: string): string =>
    text
      .normalize('NFC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu)
      ?.join(' ') ?? '';
  const terms = examples.map((example) => {
    const entries =
      example && typeof example === 'object' && !Array.isArray(example)
        ? Object.entries(example)
            .filter(([key]) => !isSecretLeafKey(key))
            .map(([, value]) => value)
        : [example];
    return entries
      .filter((value): value is string => typeof value === 'string' && value.length <= 80)
      .map(words)
      .filter((value) => value.length >= 3);
  });
  for (const { label, url, markup, nearby, rowSelector } of candidates) {
    const fragment = url.hash.slice(1);
    const fragmentParams = new URLSearchParams(fragment.slice(fragment.indexOf('?') + 1));
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      [...fragmentParams.keys()].some(isSecretLeafKey) ||
      url.origin !== origin ||
      url.username ||
      url.password ||
      url.href.length > 400 ||
      label.length > 140 ||
      [...url.searchParams.keys()].some(isSecretLeafKey)
    )
      continue;
    const name = ' ' + words(label) + ' ';
    for (const [index, values] of terms.entries()) {
      if (!values.some((term) => name.includes(' ' + term + ' '))) continue;
      const group = links.filter((link) => link.example_index === index);
      if (group.length >= 3 || group.some((link) => link.url === url.href)) continue;
      const nearbyText = nearby?.();
      const selector = rowSelector?.();
      links.push({
        example_index: index,
        label,
        url: url.href,
        ...(selector ? { row_selector_hint: selector } : {}),
        ...(markup ? { markup } : {}),
        ...(nearbyText ? { nearby_text: nearbyText } : {}),
      });
      if (links.length === 6) return links;
    }
  }
  return links;
}

export function deriveLinkUrlObservations(rawTree: string, baseUrl: string): ParamObservation[] {
  const out: ParamObservation[] = [];
  for (const { label, url: parsed } of pageLinks(rawTree, baseUrl)) {
    for (const [name, value] of parsed.searchParams) {
      if (!name || !value) continue;
      out.push({
        param_name: name,
        value,
        source: { kind: 'page_link', label },
        observed_at: Date.now(),
      });
    }
  }
  return out;
}

/**
 * Pure function: harvest enum observations for PATH-SEGMENT templated params.
 *
 * `deriveLinkUrlObservations` only grounds `?param=value` query slots. A param
 * that lives in a path segment (`/users/{{recipient}}/reply`) never gets
 * observed_values that way, forcing the agent into the `kind:"text"` escape
 * hatch even when the page clearly enumerates the values (e.g. sidebar links
 * `/users/alice/inbox`, `/users/bob/inbox`, `/users/charlie/inbox`).
 *
 * Given the strategy's endpoint template and the session's captured URLs
 * (navigations + intercepted requests + link hrefs), for each `{{param}}` at a
 * FIXED path position whose preceding segments are all static, group captured
 * paths by their shape (the param position blanked out) and emit an observation
 * per distinct value — but only for groups with ≥2 distinct values, the same
 * "is this really an enum" structural signal `url_variance` already uses. The
 * static-prefix + same-shape + ≥2-distinct guards keep stray routes
 * (`/users/settings`) from being harvested as phantom enum values.
 */
export function derivePathSegmentObservations(
  endpoint: string,
  capturedUrls: ReadonlyArray<string>,
  baseUrl: string,
): ParamObservation[] {
  const tmplPath = endpoint.split('?')[0] ?? endpoint;
  const tmplSegs = tmplPath.split('/').filter((s) => s.length > 0);
  const isPlaceholder = (s: string): boolean => /^\{\{\s*[\w.]+\s*\}\}$/.test(s);
  const paramAt: Array<{ pos: number; name: string }> = [];
  for (let i = 0; i < tmplSegs.length; i += 1) {
    const seg = tmplSegs[i] ?? '';
    const m = /^\{\{\s*([\w.]+)\s*\}\}$/.exec(seg);
    if (m?.[1]) paramAt.push({ pos: i, name: m[1] });
  }
  if (paramAt.length === 0) return [];

  const capturedSegs: string[][] = [];
  for (const u of capturedUrls) {
    if (typeof u !== 'string') continue;
    try {
      const p = new URL(u, baseUrl || undefined).pathname;
      capturedSegs.push(p.split('/').filter((s) => s.length > 0));
    } catch {
      /* relative href with no base / non-URL — skip */
    }
  }

  const out: ParamObservation[] = [];
  for (const { pos, name } of paramAt) {
    const prefix = tmplSegs.slice(0, pos);
    // Only handle params whose preceding segments are all static — a templated
    // earlier segment makes positional matching ambiguous.
    if (prefix.some(isPlaceholder)) continue;
    const groups = new Map<string, Set<string>>();
    for (const segs of capturedSegs) {
      if (segs.length <= pos) continue;
      if (prefix.some((s, k) => segs[k] !== s)) continue;
      const value = segs[pos];
      if (!value || isPlaceholder(value)) continue;
      const shape = segs.map((s, k) => (k === pos ? '*' : s)).join('/');
      let bucket = groups.get(shape);
      if (!bucket) {
        bucket = new Set();
        groups.set(shape, bucket);
      }
      bucket.add(value);
    }
    for (const values of groups.values()) {
      if (values.size < 2) continue;
      for (const value of values) {
        out.push({
          param_name: name,
          value,
          source: { kind: 'url_variance', label: value },
          observed_at: Date.now(),
        });
      }
    }
  }
  return out;
}

/**
 * Record every `page_link` observation derived from a captured a11y tree.
 * Idempotent across repeated harvests — `recordParamObservation` dedupes on
 * (value, label, source.kind) and caps per param.
 */
export function harvestLinkUrlObservations(
  sessionId: string,
  rawTree: string,
  baseUrl: string,
): void {
  if (!sessionId || typeof rawTree !== 'string') return;
  for (const obs of deriveLinkUrlObservations(rawTree, baseUrl)) {
    recordParamObservation(sessionId, obs);
  }
}

/**
 * Pure function: given a captured request, the session's action history, and a
 * pre-computed UI correlation (the click/select that fired this request),
 * return the list of `ParamObservation`s that should be recorded for this
 * one entry. No I/O; no module state mutation. Callable from `getNetworkLog`
 * (which wraps each derived observation in `recordParamObservation`) and
 * directly from tests with synthetic session shapes.
 *
 * Caller-input suppression: when a param's value was typed into a field
 * before the click that fired this XHR, it's free-form caller input — the
 * agent supplied the literal, the click is just a submit affordance. The
 * structural signal "value appears in a preceding type/fill_editor action's
 * value" is crisp enough to filter without prose matching, per
 * `runtime/docs/principles.md` §"Crisp vs fuzzy".
 *
 * Lookback window is decoupled from `CORRELATION_WINDOW_MS` (3s — tuned for
 * "did this XHR fire because of this click"): slower agents routinely take
 * 5–30s per LLM turn, so a 3s typed-lookback misses the common
 * type→other-reads→submit-click sequence. The value-match itself is the
 * crisp signal; the time bound just hedges against ancient typed values
 * that coincidentally match a much-later XHR param.
 */
const TYPED_LOOKBACK_MS = 5 * 60 * 1000;

export function deriveUiClickObservations(
  entry: InterceptedRequest,
  history: ReadonlyArray<PerformActionRecord>,
  ui: UiSource,
  requestIndex: number,
): ParamObservation[] {
  if (ui.kind === 'form') return [];
  const recentTypedValues = new Set<string>();
  for (const rec of history) {
    if (rec.action !== 'type' && rec.action !== 'fill_editor') continue;
    if (typeof rec.value !== 'string' || rec.value.length === 0) continue;
    if (rec.at >= ui.request_at) continue;
    if (ui.request_at - rec.at > TYPED_LOOKBACK_MS) continue;
    recentTypedValues.add(rec.value);
  }
  const out: ParamObservation[] = [];
  for (const [paramName, paramValue] of enumerateStringParams(entry)) {
    if (recentTypedValues.has(paramValue)) continue;
    out.push({
      param_name: paramName,
      value: paramValue,
      source: { kind: 'ui_click', label: ui.element_text, request_i: requestIndex },
      observed_at: ui.request_at,
    });
  }
  return out;
}

/** Convenience wrapper that re-runs `correlateUiAction` and falls through to
 *  `deriveUiClickObservations` when a UI source is found. Returns an empty
 *  array when no preceding action correlates. */
export function harvestUiClickObservationsForEntry(
  entry: InterceptedRequest,
  history: ReadonlyArray<PerformActionRecord>,
  requestIndex: number,
): ParamObservation[] {
  const ui = correlateUiAction(entry, history);
  if (!ui) return [];
  return deriveUiClickObservations(entry, history, ui, requestIndex);
}

export function recordLookupCandidate(sessionId: string, candidate: LookupCandidate | null): void {
  if (!sessionId || !candidate) return;
  // Only accumulate entries whose shape suggests a lookup OR whose response
  // contains id-shaped fields that could be matched later. Both gates are
  // loose on ingest — the match path tightens the filter by checking literal
  // equality against `sample_value`.
  if (!candidate.looks_like_lookup && candidate.output_shape.id_fields.length === 0) {
    return;
  }
  let buf = _observations.get(sessionId);
  if (!buf) {
    buf = [];
    _observations.set(sessionId, buf);
    ensureDisposeHook(sessionId);
  }
  // Replace any prior entry for the same request_i (reclassification on re-read
  // — the network log is populated at capture time but reclassified when the
  // agent calls get_network_log). First occurrence wins for request_i ordering.
  const existingIdx = buf.findIndex((c) => c.request_i === candidate.request_i);
  if (existingIdx >= 0) buf[existingIdx] = candidate;
  else buf.push(candidate);
  if (buf.length > PER_SESSION_CAP) {
    buf.splice(0, buf.length - PER_SESSION_CAP);
  }
}

/**
 * Find every accumulated candidate whose response body contained the given
 * literal value. Matches exact equality on `sample_value` (no prefix /
 * substring).
 *
 * Returns candidates sorted by `lookup_confidence` descending.
 */
export function findCandidatesForLiteral(sessionId: string, literal: string): LookupCandidate[] {
  if (!sessionId || typeof literal !== 'string' || literal.length === 0) return [];
  const buf = _observations.get(sessionId);
  if (!buf) return [];
  const matches: LookupCandidate[] = [];
  for (const candidate of buf) {
    if (candidate.output_shape.id_fields.some((f) => f.sample_value === literal)) {
      matches.push(candidate);
    }
  }
  matches.sort((a, b) => b.lookup_confidence - a.lookup_confidence);
  return matches;
}

/** Return every accumulated candidate for a session (oldest first).
 * Used by diagnostic tools / tests; not typically consumed by the
 *  save-path directly. */
export function getAllCandidates(sessionId: string): LookupCandidate[] {
  const buf = _observations.get(sessionId);
  if (!buf) return [];
  return buf.slice();
}

/** Count of accumulated candidates (all shapes, not just lookup-like). */
export function getCandidateCount(sessionId: string): number {
  const buf = _observations.get(sessionId);
  return buf ? buf.length : 0;
}

/** Record the raw captured bytes for a request so match paths can do
 * exact substring matching against caller-declared literals. The index is
 * shared lineage with `_observations` — same session key, same
 *  PER_SESSION_CAP, cleared together by the session-scope disposer. */
export function recordRawCapture(
  sessionId: string,
  record: {
    request_i: number;
    method: string;
    url: string;
    response_body: unknown;
    post_data: unknown;
  },
): void {
  if (!sessionId) return;
  let buf = _rawCaptures.get(sessionId);
  if (!buf) {
    buf = [];
    _rawCaptures.set(sessionId, buf);
    ensureDisposeHook(sessionId);
  }
  const bodyStr = stringifyCapped(record.response_body, RAW_BODY_CAP);
  const postStr = stringifyCapped(record.post_data, RAW_BODY_CAP);
  const existingIdx = buf.findIndex((r) => r.request_i === record.request_i);
  const entry: RawCaptureRecord = {
    request_i: record.request_i,
    method: record.method,
    url: record.url,
    body_snippet: bodyStr,
    post_snippet: postStr,
  };
  if (existingIdx >= 0) buf[existingIdx] = entry;
  else buf.push(entry);
  if (buf.length > PER_SESSION_CAP) {
    buf.splice(0, buf.length - PER_SESSION_CAP);
  }
}

function stringifyCapped(v: unknown, cap: number): string {
  if (v === null || v === undefined) return '';
  let s: string;
  if (typeof v === 'string') s = v;
  else {
    try {
      s = JSON.stringify(v);
    } catch {
      return '';
    }
  }
  return s.length > cap ? s.slice(0, cap) : s;
}

/**
 * Return every captured request whose response body, post data, or URL contains
 * the literal as a substring. Exact match — no pattern, no shape filter. Used
 * by the opaque-param validator as a ground-truth fallback when JSON parsing
 * fails on the response (XSSI-prefixed, HTML-wrapped, binary-framed, etc.) so
 * the classifier's `_observations` path has no candidate.
 */
export function findRawCaptureMatches(
  sessionId: string,
  literal: string,
): Array<{
  request_i: number;
  method: string;
  url: string;
  match_location: 'response' | 'post_data' | 'url';
}> {
  if (!sessionId || typeof literal !== 'string' || literal.length === 0) return [];
  const buf = _rawCaptures.get(sessionId);
  if (!buf) return [];
  const out: Array<{
    request_i: number;
    method: string;
    url: string;
    match_location: 'response' | 'post_data' | 'url';
  }> = [];
  for (const r of buf) {
    if (r.body_snippet.includes(literal)) {
      out.push({
        request_i: r.request_i,
        method: r.method,
        url: r.url,
        match_location: 'response',
      });
      continue;
    }
    if (r.post_snippet.includes(literal)) {
      out.push({
        request_i: r.request_i,
        method: r.method,
        url: r.url,
        match_location: 'post_data',
      });
      continue;
    }
    if (r.url.includes(literal)) {
      out.push({ request_i: r.request_i, method: r.method, url: r.url, match_location: 'url' });
    }
  }
  return out;
}

/** Clear all accumulated candidates for a session eagerly. Session close
 *  paths don't need to call this — the session-scope disposer registered on
 *  first write covers every close path via `pool.endDrive`. */
export function clearForSession(sessionId: string): void {
  _observations.delete(sessionId);
  _rawCaptures.delete(sessionId);
  _paramObservations.delete(sessionId);
  removeSessionDisposeHook(sessionId, SESSION_OBSERVATIONS_HOOK);
}

/** Test-only reset. Clears ALL sessions. Exported so vm-sandbox tests
 *  don't leak state between cases. */
export function _resetForTests(): void {
  _observations.clear();
  _rawCaptures.clear();
  _paramObservations.clear();
}
