import {
  type BrowserRouteMatcherV1,
  browserRouteMatches,
  parseBrowserRouteMatcher,
} from '../consumer/execution/public-browser/resource-policy';
import { isSecretLeafKey } from '../gate/credential-secrets';
import { PublicContractError } from '../public/contracts/common';

const REQUIREMENT =
  'requires a canonical HTTPS document on the declared route with its exact query keys';
function invalid(detail?: string): never {
  throw new PublicContractError(
    'document_url_input',
    detail ? `${REQUIREMENT} — ${detail}` : REQUIREMENT,
  );
}

// The literal path may contain signed :slug or :digits segments. The query
// lists required public keys only. Its values come from the caller's document.
export function documentScope(pattern: string): { origin: string; route: BrowserRouteMatcherV1 } {
  if (pattern.includes('{{')) {
    // A caller document URL is opened as given; the route only says which
    // documents it may be. A placeholder there is the usual first guess.
    const shaped = pattern.replace(/\{\{[\w.]{0,64}\}\}/g, ':slug');
    const suggestion =
      URL.canParse(shaped) && new URL(shaped).href === shaped && /^https:\/\/[^/]+\//.test(shaped)
        ? ` Write ${JSON.stringify(shaped)}`
        : ' Write the site origin and path with :slug or :digits where it varies';
    return invalid(
      `route ${JSON.stringify(pattern)} holds a placeholder. With document_url_input the url is the ` +
        "route the caller's document must match, not a template: Klura opens the caller's full URL itself." +
        suggestion +
        ', and set document_url_input to the caller argument name.',
    );
  }
  // A named slot (":section", ":articleId") is the usual second guess: the
  // name reads as a description of the segment. Offer the route with each
  // named slot written as :slug, which the author can copy as is.
  const named = /\/:(?!slug(?:\/|$)|digits(?:\/|$))[A-Za-z_]\w{0,40}(?=\/|$)/g;
  if (named.test(pattern)) {
    const shaped = pattern.replace(named, '/:slug');
    return invalid(
      `route ${JSON.stringify(pattern)} names its slots. A slot is :slug (letters, digits and hyphens), ` +
        ':digits, or a label before digits such as item-:digits; the name of the segment is not part of it. ' +
        `Write ${JSON.stringify(shaped)}, or :digits where the segment is only digits.`,
    );
  }
  const url = URL.canParse(pattern) ? new URL(pattern) : null;
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.href !== pattern ||
    !pattern.startsWith(url.origin + '/') ||
    /[#\\\s]/.test(pattern) ||
    !/^\/[A-Za-z0-9_:./~-]*$/.test(url.pathname)
  ) {
    return invalid(
      `route ${JSON.stringify(pattern)} must be a canonical https URL whose path holds literal ` +
        'segments and :slug or :digits slots, with no fragment, for example https://example.com/events/:slug',
    );
  }
  const keys = url.search ? url.search.slice(1).split('&') : [];
  if (keys.some((key) => !/^[\w-]+$/.test(key) || isSecretLeafKey(key))) {
    return invalid(
      'the route query lists public key names only, joined by &, for example ?id&lang',
    );
  }
  try {
    const route = parseBrowserRouteMatcher(
      {
        path: { kind: url.pathname.includes(':') ? 'template' : 'exact', value: url.pathname },
        query: keys.length ? { kind: 'keys', required: keys, allowed: keys } : { kind: 'none' },
      },
      'document_url_input.route',
      { rootSlots: true },
    );
    return { origin: url.origin, route };
  } catch (error) {
    if (!(error instanceof PublicContractError)) throw error;
    throw new PublicContractError(error.field, error.message.slice(error.field.length + 2));
  }
}

// Name the first difference so the author can correct the route in one step.
function routeMismatch(pattern: URL, value: URL): string {
  const want = pattern.pathname.split('/'),
    got = value.pathname.split('/');
  if (want.length !== got.length && !(want.length === 2 && want[1] === '')) {
    return (
      `the route has ${want.length - 1} path segments and the document has ${got.length - 1}; ` +
      'the route must name every segment of the document path, including a trailing slash'
    );
  }
  for (let i = 1; i < Math.max(want.length, got.length); i++) {
    const w = want[i] ?? '',
      g = got[i] ?? '';
    if (
      w === g ||
      (w.includes(':') && !w.includes(':digits')) ||
      (w.includes(':digits') &&
        new RegExp(
          '^' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(':digits', '\\d{1,20}') + '$',
        ).test(g))
    )
      continue;
    return (
      `path segment ${i} is ${JSON.stringify(w)} in the route but ${JSON.stringify(g)} in the document; ` +
      'use :slug or :digits for a segment that differs between documents'
    );
  }
  const wantKeys = [...pattern.searchParams.keys()].sort((a, b) => a.localeCompare(b)).join('&'),
    gotKeys = [...value.searchParams.keys()].sort((a, b) => a.localeCompare(b)).join('&');
  return `the route query keys are ${JSON.stringify(wantKeys)} and the document has ${JSON.stringify(gotKeys)}`;
}

export function resolveDocumentUrl(pattern: string, value: unknown): string {
  const { origin, route } = documentScope(pattern);
  const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : null;
  if (!url || url.href !== value) {
    return invalid('the value must be a canonical absolute https URL');
  }
  // Name the document by origin and path only: a caller's query values stay out of errors.
  const shown = JSON.stringify(url.origin + url.pathname);
  if (!value.startsWith(origin + '/') || url.origin !== origin) {
    return invalid(`${shown} is not on the route origin ${origin}`);
  }
  if (value.includes('#') || value.endsWith('?'))
    return invalid('the document URL must not carry a fragment or an empty query');
  if (!browserRouteMatches(route, url)) {
    return invalid(
      `${shown} does not match route ${JSON.stringify(pattern)}: ${routeMismatch(new URL(pattern), url)}`,
    );
  }
  return url.href;
}
