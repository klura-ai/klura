/** Recognize expiring download grants in a parsed URL without reading the clock. */
export function isSignedDownloadUrl(url: URL): boolean {
  const params = url.searchParams;
  const signature = params.get('sig') || params.get('signature') || params.get('Signature');
  const expiration = params.get('expire') || params.get('expires') || params.get('Expires');
  if (signature && expiration && /^\d{9,12}$/.test(expiration)) return true;
  return Boolean(params.get('X-Amz-Signature')) && /^\d+$/.test(params.get('X-Amz-Expires') || '');
}
