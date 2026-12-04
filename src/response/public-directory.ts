// The same bounded DOM selection runs on the open discovery page and in the
// installed reader. Caller input is only compared as text, never used as CSS.
export type DirectorySelection = {
  row: string;
  input: string;
  match_field: string;
  match: 'equals' | 'ends_with_words';
  fields: Record<string, string>;
};

export function directoryTerm(value: string): string {
  return (
    value
      .normalize('NFC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu)
      ?.join(' ') ?? ''
  );
}

export function directoryMatch(
  text: string,
  value: string,
  mode: DirectorySelection['match'],
): boolean {
  const field = directoryTerm(text),
    term = directoryTerm(value);
  return !!term && (field === term || (mode === 'ends_with_words' && field.endsWith(' ' + term)));
}

export function directoryInput(input: unknown, key: string): string {
  const value =
    input && typeof input === 'object' && Object.hasOwn(input, key)
      ? (input as Record<string, unknown>)[key]
      : undefined;
  if (typeof value !== 'string' || value.length > 160 || !directoryTerm(value))
    throw Error('The shared directory needs a nonempty named text input.');
  return value;
}

type DirectoryAnchor = { label: string; url: string; fields: Record<string, string> };
export function directoryExpression(
  region: string,
  links: string,
  config: DirectorySelection,
  inputs: string,
): string {
  // The caller supplies either serialized validated discovery inputs or a
  // generated reference to the installed program's bound arguments.
  return `(() => {
    const config=${JSON.stringify(config)}, inputs=${inputs};
    const directoryTerm=${directoryTerm.toString()}, matches=${directoryMatch.toString()};
    const region=document.querySelectorAll(${JSON.stringify(region)});
    if(region.length!==1 || !Array.isArray(inputs) || inputs.some(v=>typeof v!=='string'||v.length>160||!directoryTerm(v))) return null;
    const rows=region[0].querySelectorAll(config.row), anchors=[];
    if (rows.length>1024) return null;
    const hidden='form,template,noscript,[inert],[hidden],[aria-hidden="true"]';
    function text(row,selector) {
      const values=Array.from(row.querySelectorAll(selector))
        .filter(el=>!el.closest(hidden)).map(el=>el.textContent.replace(/\\s+/g,' ').trim()).filter(Boolean);
      return values.length===1 && values[0].length<=512 ? values[0] : null;
    }
    for(const row of rows) {
      if(row.closest(hidden)) continue;
      if(row.parentElement?.closest(config.row) && region[0].contains(row.parentElement.closest(config.row))) return null;
      const value=text(row,config.fields[config.match_field]);
      if(!value) return null;
      if(!inputs.some(v=>matches(value,v,config.match))) continue;
      const candidates=Array.from(row.querySelectorAll(${JSON.stringify(links)})).filter(el=>!el.closest(hidden));
      if(candidates.length!==1) return null;
      const a=candidates[0];
      if(a.tagName!=='A' || !a.getAttribute('href')) return null;
      const label=(a.getAttribute('aria-label')||a.textContent||'').replace(/\\s+/g,' ').trim();
      if(!label || label.length>512 || a.href.length>2048) return null;
      const fields={};
      for(const [name,selector] of Object.entries(config.fields)) {
        fields[name]=name===config.match_field?value:text(row,selector);
        if(!fields[name]) return null;
      }
      anchors.push({label,url:a.href,fields});
      if(anchors.length>256) return null;
    }
    return {url:location.href,anchors};
  })()`;
}

export function selectedDirectoryAnchors<T extends { fields?: DirectoryAnchor['fields'] }>(
  anchors: T[],
  directory: DirectorySelection,
  value: string,
): T[] {
  return anchors.filter((anchor) => {
    const field = anchor.fields?.[directory.match_field];
    if (typeof field !== 'string')
      throw Error('The observed directory row is missing its filter field.');
    return directoryMatch(field, value, directory.match);
  });
}
