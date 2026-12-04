import { isDeepStrictEqual } from 'node:util';
import { resolveDocumentUrl } from '../../execution/document-url';

// The default `sort()` order: UTF-16 code units, not locale collation.
function byCodeUnit(a: string, b: string): number {
  return Number(a > b) - Number(a < b);
}

// Infer a bounded route only from distinct canonical public document URLs.
export function documentPattern(origin: string, values: readonly unknown[]): string | undefined {
  if (values.length < 2 || new Set(values).size !== values.length) return;
  const urls: URL[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || !URL.canParse(value)) return;
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      url.href !== value ||
      !value.startsWith(origin + '/') ||
      url.origin !== origin ||
      value.includes('#')
    )
      return;
    urls.push(url);
  }
  const paths = urls.map((url) => url.pathname.split('/'));
  const [firstUrl] = urls;
  const first = paths[0];
  if (!firstUrl || !first) return;
  if (paths.some((parts) => parts.length !== first.length)) return;
  const path = first
    .map((part, i) => {
      const values = paths.map((parts) => parts[i] ?? '');
      if (values.every((value) => value === part)) return part;
      if (values.every((value) => /^\d{1,20}$/.test(value))) return ':digits';
      const label = /^([A-Za-z][A-Za-z0-9]{0,31}-)\d{1,20}$/.exec(part)?.[1];
      if (
        label &&
        values.every(
          (value) => value.startsWith(label) && /^\d{1,20}$/.test(value.slice(label.length)),
        )
      ) {
        return label + ':digits';
      }
      return ':slug';
    })
    .join('/');
  if (first.some((part) => part.includes(':'))) return;
  const keys = [...firstUrl.searchParams.keys()].sort(byCodeUnit);
  if (
    urls.some((url) => !isDeepStrictEqual([...url.searchParams.keys()].sort(byCodeUnit), keys)) ||
    keys.some((key) => new Set(urls.map((url) => url.searchParams.get(key))).size === 1)
  )
    return;
  const pattern = origin + path + (keys.length ? '?' + keys.join('&') : '');
  try {
    for (const url of urls) resolveDocumentUrl(pattern, url.href);
    return pattern;
  } catch {
    return;
  }
}
