/** Some observed public document routes fold ASCII case in path arguments. */
export function encodeLowercasePathSegment(value: string): string {
  if (value === '.' || value === '..') {
    throw Error('A navigation path argument must identify one document segment.');
  }
  return encodeURIComponent(value.replace(/[A-Z]/g, (ch) => ch.toLowerCase()));
}

/** Encode a value destined for a URL PATH: encode each `/`-delimited segment
 *  with encodeURIComponent but keep the `/` separators, so a value that is
 *  itself a path (e.g. `/items` minted by a page-extract prereq) keeps its
 *  structure instead of collapsing to `%2Fitems`. Query-position values still
 *  use full encodeURIComponent (a `/` there is data, and `&`/`=` must escape). */
export function encodePathSegments(s: string): string {
  return s.split('/').map(encodeURIComponent).join('/');
}
