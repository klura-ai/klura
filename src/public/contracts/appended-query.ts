// One redirect shape a public read may follow: the site answers the requested
// document with a redirect to the same address plus query pairs of its own (an
// edge token, a tracking id), leaving every requested pair as it was. Evidence,
// capture classification, the exported contract and replay egress all decide
// with this one function, so they cannot disagree on what the shape is.

/** Query pairs the redirect target may append to the requested address. */
export const MAX_APPENDED_QUERY_PAIRS = 4;

function pairs(url: URL): Array<[string, string]> {
  return [...url.searchParams];
}

/**
 * Why `target` is not the requested address with query pairs appended, or
 * undefined when it is: same origin, path and fragment, no credentials, every
 * requested pair unchanged and in order as a prefix, then one to
 * MAX_APPENDED_QUERY_PAIRS pairs whose keys the request did not carry. A
 * relative `target` resolves against `requested`.
 */
export function appendedQueryRedirectProblem(
  requested: string,
  target: string,
): string | undefined {
  let from: URL;
  let to: URL;
  try {
    from = new URL(requested);
    to = new URL(target, from);
  } catch {
    return 'it is not a valid address';
  }
  if (to.origin !== from.origin) return `it leads to another origin (${to.origin})`;
  if (to.username || to.password || from.username || from.password)
    return 'it carries credentials in the address';
  if (to.pathname !== from.pathname)
    return `it changes the path from ${from.pathname} to ${to.pathname}`;
  if (to.hash !== from.hash) return 'it changes the fragment';
  const kept = pairs(from);
  const next = pairs(to);
  for (const [index, [key, value]] of kept.entries()) {
    const pair = next[index];
    if (!pair || pair[0] !== key) return `it removes or reorders the requested query pair "${key}"`;
    if (pair[1] !== value) return `it changes the requested query value of "${key}"`;
  }
  const added = next.slice(kept.length);
  if (!added.length) return 'it appends no query pair';
  if (added.length > MAX_APPENDED_QUERY_PAIRS)
    return `it appends ${added.length} query pairs; at most ${MAX_APPENDED_QUERY_PAIRS} are followed`;
  const requestedKeys = new Set(kept.map(([key]) => key));
  const seen = new Set<string>();
  for (const [key] of added) {
    if (!key) return 'it appends a query pair without a name';
    if (requestedKeys.has(key) || seen.has(key))
      return `it repeats the query key "${key}" instead of appending a new one`;
    seen.add(key);
  }
  return undefined;
}

export function isAppendedQueryRedirect(requested: string, target: string): boolean {
  return appendedQueryRedirectProblem(requested, target) === undefined;
}
