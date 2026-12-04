/** Parse a single published amount using its declared punctuation and units.
 * This pure function is also embedded in browser readers. */
export function publishedNumber(
  value: unknown,
  format: 'decimal_comma' | 'decimal_point',
  units: readonly string[],
): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.length > 100) return null;
  let text = value.trim();
  for (const unit of units) {
    if (text.startsWith(unit)) {
      text = text.slice(unit.length).trim();
      break;
    }
    if (text.endsWith(unit)) {
      text = text.slice(0, -unit.length).trim();
      break;
    }
  }
  const comma = format === 'decimal_comma';
  const form = comma
    ? /^-?(?:\d+|\d{1,3}(?:\.\d{3})+)(?:,\d+)?$/
    : /^-?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/;
  if (!form.test(text)) return null;
  const amount = Number(comma ? text.replace(/\./g, '').replace(',', '.') : text.replace(/,/g, ''));
  return Number.isFinite(amount) && Math.abs(amount) <= Number.MAX_SAFE_INTEGER ? amount : null;
}
