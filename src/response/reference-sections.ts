// Keep the Markdown parser available to callers with their own documents.
// Installed help topics resolve directly from runtime contracts.
import { GENERATED_TOPICS } from './reference-topics';
import { refUrl, type RefLink } from '../vocab';
import { MAX_TOOL_OUTPUT_CHARS } from './response-size';

export interface ReferenceSection {
  /** Slug used in fragment addressing, derived from the level-2 heading. */
  slug: string;
  /** Original heading text, e.g. "Strategy schemas" or "Transport". */
  heading: string;
  /** Heading level (2 for ##, 3 for ### — only level 2 is addressable). */
  level: number;
  /** Zero-based source line, or -1 for a generated topic. */
  startLine: number;
  /** Exclusive line number of the next same-or-higher-level heading (or
   *  EOF), or -1 for a generated topic. */
  endLine: number;
  /** Full markdown of this section, including its heading. */
  markdown: string;
}

/**
 * GitHub-ish slugify: lowercase, keep alphanumerics, turn everything else into
 * hyphens, collapse consecutive hyphens, trim. Parentheticals are stripped from
 * the input before slugification so headings like "fetch (fastest — pure HTTP,
 * no browser)" become "fetch", not a wall of hyphens.
 */
export function slugifyHeading(heading: string): string {
  let out = '';
  let inParens = 0;
  let pendingHyphen = false;
  for (const char of heading.trim().toLowerCase()) {
    if (char === '(') {
      inParens += 1;
      continue;
    }
    if (char === ')' && inParens > 0) {
      inParens -= 1;
      continue;
    }
    if (inParens > 0) continue;
    if ((char >= 'a' && char <= 'z') || (char >= '0' && char <= '9')) {
      if (pendingHyphen && out.length > 0) out += '-';
      out += char;
      pendingHyphen = false;
      continue;
    }
    pendingHyphen = out.length > 0;
  }
  return out;
}

/**
 * Parse a markdown document into an ordered list of level-2 (and optionally
 * level-3) sections. Only `## ` (two hashes) headings are considered
 * addressable top-level sections; a section "ends" at the next `## ` line or at
 * EOF. Level-3 subsections are included inside their parent's markdown blob —
 * they aren't separately addressable.
 */
export function parseReferenceSections(markdown: string): ReferenceSection[] {
  const lines = markdown.split('\n');
  // First pass: collect every heading at level 2 or higher with its line index,
  // so we can determine where each section ends.
  const headings: Array<{ level: number; text: string; startLine: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    let level = 0;
    while (level < line.length && line[level] === '#') level += 1;
    if (level < 1 || level > 6 || line[level] !== ' ') continue;
    const text = line.slice(level + 1).trim();
    if (text.length > 0) headings.push({ level, text, startLine: i });
  }

  // Second pass: build sections for every level-2 heading. The endLine is the
  // startLine of the next heading whose level is <= 2 (so level-3 subsections
  // stay inside the parent).
  const sections: ReferenceSection[] = [];
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i];
    if (!h || h.level !== 2) continue;
    let endLine = lines.length;
    for (let j = i + 1; j < headings.length; j++) {
      const next = headings[j];
      if (next && next.level <= 2) {
        endLine = next.startLine;
        break;
      }
    }
    const markdownSlice = lines.slice(h.startLine, endLine).join('\n').trimEnd();
    sections.push({
      slug: slugifyHeading(h.text),
      heading: h.text,
      level: h.level,
      startLine: h.startLine,
      endLine,
      markdown: markdownSlice,
    });
  }
  return sections;
}

/**
 * Resolve a `klura://reference#<slug>` fragment to the corresponding section
 * markdown. Returns null if no section matches (caller should surface a helpful
 * error with the list of available slugs).
 *
 * Matching is case-insensitive on the slug and tries exact match first, then
 * prefix match, then substring match. Deterministic: returns the first section
 * in document order for each match class.
 */
export function findReferenceSection(
  sections: ReferenceSection[],
  fragment: string,
): ReferenceSection | null {
  const needle = fragment.toLowerCase().trim();
  if (!needle) return null;
  const exact = sections.find((s) => s.slug === needle);
  if (exact) return exact;
  const prefix = sections.find((s) => s.slug.startsWith(needle));
  if (prefix) return prefix;
  const substr = sections.find((s) => s.slug.includes(needle));
  if (substr) return substr;
  return null;
}

/**
 * Build a compact table of contents listing every addressable section. The
 * heuristic for the "one-line hint" per section is the first non-blank,
 * non-code-fence line of prose after the heading, trimmed to 120 chars. If the
 * first non-blank content is a code fence or a heading-less list, we fall back
 * to the heading text itself.
 *
 * This helper is retained for callers rendering their own Markdown documents.
 */
export function generateReferenceToc(markdown: string, sections: ReferenceSection[]): string {
  const lines = markdown.split('\n');
  const hints = new Map<string, string>();
  for (const section of sections) {
    // Scan the lines between the heading and the next heading / code block for
    // the first prose paragraph.
    let hint = '';
    for (let i = section.startLine + 1; i < section.endLine; i++) {
      const raw = (lines[i] ?? '').trim();
      if (!raw) continue;
      // Skip code fences, HTML comments, tables, list markers, blockquotes.
      if (raw.startsWith('```')) {
        // Skip to the closing fence.
        i++;
        while (i < section.endLine && !(lines[i] ?? '').trim().startsWith('```')) i++;
        continue;
      }
      if (raw.startsWith('<!--') || raw.startsWith('|') || raw.startsWith('>')) continue;
      if (raw.startsWith('- ') || raw.startsWith('* ') || /^\d+\. /.test(raw)) continue;
      if (raw.startsWith('#')) continue;
      hint = raw;
      break;
    }
    if (hint.length > 140) hint = hint.slice(0, 137) + '…';
    if (!hint) hint = section.heading;
    hints.set(section.slug, hint);
  }

  const tocLines: string[] = [
    '# Klura Reference — Table of Contents',
    '',
    'Use `klura://reference#<slug>` to read one topic.',
    '',
    '## Sections',
    '',
  ];
  for (const section of sections) {
    const hint = hints.get(section.slug) ?? section.heading;
    tocLines.push(`- \`${section.slug}\` — ${hint}`);
  }
  return tocLines.join('\n');
}

/** Installed help topics. Rendering is lazy so listing topics does not render
 *  input schemas or traverse the state machine. */
export function listReferenceSections(): ReferenceSection[] {
  return (Object.keys(GENERATED_TOPICS) as RefLink[]).map((slug) => {
    const heading = slug.replace(/-/g, ' ');
    return {
      slug,
      heading,
      level: 2,
      startLine: -1,
      endLine: -1,
      get markdown(): string {
        return GENERATED_TOPICS[slug](heading);
      },
    };
  });
}

export function resolveReferenceResource(uri: string): { text: string; slug: string | null } {
  const hash = uri.indexOf('#');
  if ((hash === -1 ? uri : uri.slice(0, hash)) !== 'klura://reference') {
    throw new Error(`Unknown resource: ${uri}`);
  }
  const fragment = hash === -1 ? '' : uri.slice(hash + 1);
  const sections = listReferenceSections();
  if (!fragment) {
    const links = sections.map(({ slug }) => `- ${refUrl(slug as RefLink)}`);
    return { text: ['# Klura Reference — Table of Contents', '', ...links].join('\n'), slug: null };
  }
  const section = findReferenceSection(sections, fragment);
  if (!section) {
    throw new Error(
      `Unknown reference section: #${fragment}. Available: ${sections.map((s) => '#' + s.slug).join(', ')}.`,
    );
  }
  return { text: section.markdown, slug: section.slug };
}

export { MAX_TOOL_OUTPUT_CHARS };
