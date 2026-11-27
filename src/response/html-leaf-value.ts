import type { Cheerio } from 'cheerio';
import type { Element } from 'domhandler';

/** Read an attribute when present, or use element text for common text aliases. */
export function readHtmlLeafValue(element: Cheerio<Element>, attr?: string | null): string {
  if (!attr) return element.text().trim();
  const attribute = element.attr(attr);
  if (attribute !== undefined) return attribute;

  // Tool callers often use DOM-style names in place of omitting attr.
  if (attr === 'text' || attr === 'textContent') return element.text().trim();
  return '';
}
