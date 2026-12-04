import { directoryExpression } from '../../response/public-directory';
import type { InterceptedRequest } from '../../drivers/types/network';
import type { JsonValueV1 } from '../../public/contracts/json';
import {
  recordDescribesPage,
  returnedExternalLink,
  listingExpression,
  observedListingRows,
  parseObservedRows,
} from '../../response/public-read-rows';
import {
  matchBrowserEgressRule,
  parseBrowserResourcePolicy,
} from '../../consumer/execution/public-browser/resource-policy';
import { parseExportReview } from './export-review';
import type { ReadDraftInput } from './saved-read-review';
import type { PublicReadOrder } from '../../working-dir/public-read-order';

export function observedListReader(
  order: PublicReadOrder,
  selection: unknown,
  pages: Array<{ input: JsonValueV1; url: string }>,
  documents: readonly InterceptedRequest[],
  reviewed?: ReadDraftInput,
): {
  expression: string;
  examples: Array<{ input: JsonValueV1; data: Record<string, Record<string, JsonValueV1>[]> }>;
  fields: Record<string, true>;
} {
  const spec = parseObservedRows(selection);
  const fields = Object.entries(spec.detail);
  const approved = reviewed && parseExportReview(reviewed.review).capabilities[order.capability];
  if (
    (fields.length || reviewed) &&
    (!approved?.page_script ||
      approved.page_script.interaction !== null ||
      approved.contract.authentication.mode !== 'none' ||
      approved.contract.effect !== 'read' ||
      approved.contract.description !== order.purpose ||
      reviewed?.memberScope)
  )
    throw Error(
      'invalid_strategy: reading linked detail documents needs a reviewed anonymous browser route for those GETs.',
    );
  const policy =
    approved &&
    parseBrowserResourcePolicy(
      approved.contract.browser_resources,
      'observed_rows.browser_resources',
      false,
      true,
    );
  const indices = new Set<number>(),
    allowedQueryKeys = new Set<string>();
  // Set from a callback, so keep the declared type wide.
  let requireSelf = false as boolean;
  const problems: string[] = [];
  const examples = pages.flatMap(({ input, url }, index) => {
    try {
      const data = observedListingRows(
        spec,
        order.origin,
        documents,
        url,
        (i, self) => {
          indices.add(i);
          requireSelf ||= self;
        },
        input,
      );
      const rows = data[spec.collection] ?? [];
      const requests = fields.length ? rows.length + 1 : 1;
      if (
        approved &&
        policy &&
        (requests > approved.contract.max_target_requests_per_call ||
          requests > policy.max_requests_per_browser_task)
      )
        throw Error('the complete list would exceed the reviewed request budget.');
      const counts = new Map<string, number>();
      if (policy) {
        const navigation = matchBrowserEgressRule(policy, {
          phase: 'navigation',
          url,
          method: 'GET',
          resource_type: 'document',
        });
        if (!navigation) throw Error('the listing GET is outside the reviewed navigation route.');
        counts.set(navigation.rule_id, 1);
      }
      for (const row of rows) {
        const target = new URL(row[spec.urlField] as string);
        for (const key of target.searchParams.keys()) allowedQueryKeys.add(key);
        if (!fields.length) continue;
        const rule =
          policy &&
          matchBrowserEgressRule(policy, {
            phase: 'page_script',
            url: target.href,
            method: 'GET',
            resource_type: 'fetch',
          });
        if (!rule) throw Error('a linked GET is outside the reviewed detail routes.');
        const count = (counts.get(rule.rule_id) ?? 0) + 1;
        if (count > rule.max_requests)
          throw Error('the complete list would exceed its reviewed detail route budget.');
        counts.set(rule.rule_id, count);
      }
      return [{ input, data }];
    } catch (error) {
      problems.push(
        `Example ${index}: ${error instanceof Error ? error.message : 'unavailable fields'}`,
      );
      return [];
    }
  });
  if (problems.length)
    throw Error('invalid_strategy: incomplete row evidence. ' + problems.join('\n'));
  if (/^search(?:_|$)/.test(order.capability) && examples.length > 1) {
    const resultLinks = examples.map(({ data }) =>
      (data[spec.collection] ?? []).map((row) => row[spec.urlField]),
    );
    if (new Set(resultLinks.map((links) => JSON.stringify(links))).size === 1) {
      throw Error(
        'invalid_strategy: every ordered search returned the same detail links in the same order. ' +
          'The captures do not show that changing the query changes the listing. Check the submitted search route and existing examples before another visit.',
      );
    }
  }
  const [index] = indices;
  if (
    fields.length &&
    (indices.size !== 1 ||
      index === undefined ||
      !Number.isInteger(index) ||
      index < 0 ||
      index > 31)
  )
    throw Error(
      'invalid_strategy: a generated detail reader needs one consistent observed JSON-LD script index.',
    );
  const paths = fields.map(([key, pointer]) => [
    key,
    pointer
      .slice(1)
      .split('/')
      .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~')),
  ]);
  // Emit no fetch at all for a one-document list. In a linked read the
  // installed consumer independently enforces the reviewed network budget.
  const selfCheck = requireSelf
    ? 'if (!(' +
      recordDescribesPage.toString() +
      ")(record,href.href)) throw Error('Published record belongs to a different detail page');"
    : '';
  const details = fields.length
    ? `
      const response=await fetch(href.href,{method:'GET',credentials:'omit',mode:'same-origin',redirect:'error',referrerPolicy:'no-referrer'});
      if (!response.ok || !/^text\\/html(?:\\s*;|$)/i.test(response.headers.get('content-type') || '')) throw Error('Missing detail HTML');
      const doc=new DOMParser().parseFromString(await response.text(),'text/html');
      const script=doc.querySelectorAll('script[type="application/ld+json"]')[${index}];
      if (!script || script.textContent.length>65536) throw Error('Missing published detail data');
      const record=JSON.parse(script.textContent);
      ${selfCheck}
      for (const [name,parts] of ${JSON.stringify(paths)}) {
        row[name]=parts.reduce((v,k)=>{if(!v || typeof v!=='object' || !Object.hasOwn(v,k)) throw Error('Missing detail field');return v[k];},record);
      }`
    : '';
  const list = spec.directory
    ? directoryExpression(
        spec.container,
        spec.links,
        spec.directory,
        '[args[' + JSON.stringify(spec.directory.input) + ']]',
      )
    : listingExpression(spec);
  const targetLimit =
    fields.length && approved && policy
      ? Math.min(
          approved.contract.max_target_requests_per_call,
          policy.max_requests_per_browser_task,
        )
      : undefined;
  const uniqueKey = spec.returnExternalLinks ? 'JSON.stringify([url,label])' : 'url';
  const outsideRoute = spec.returnExternalLinks
    ? '(href.origin!==location.origin && !(' + returnedExternalLink.toString() + ')(href))'
    : 'href.origin!==location.origin';
  const expression = `(async () => {
    const listing=${list};
    if (!listing) throw Error('Missing or oversized results region');
    ${targetLimit !== undefined ? `if (listing.anchors.length + 1 > ${targetLimit}) throw Error("Complete list exceeds the reviewed request budget");` : ''}
    const seen=new Set();
    const rows=listing.anchors.map(({label,url,fields,card_fields}) => {
      const href=new URL(url);
      if (!label || ${outsideRoute} || href.username || href.password || href.hash || url===location.href || seen.has(${uniqueKey}) ||
          Array.from(href.searchParams.keys()).some(k=>!${JSON.stringify([...allowedQueryKeys].sort((a, b) => Number(a > b) - Number(a < b)))}.includes(k))) throw Error('Unexpected detail link');
      seen.add(${uniqueKey});
      const row={[${JSON.stringify(spec.labelField)}]:label,[${JSON.stringify(spec.urlField)}]:url};
      ${spec.directory ? 'Object.assign(row,fields);' : ''}
      ${spec.cards ? 'Object.assign(row,card_fields);' : ''}
      return row;
    });
    ${fields.length ? 'for (const row of rows) { const href=new URL(row[' + JSON.stringify(spec.urlField) + ']);' + details + '}' : ''}
    return {[${JSON.stringify(spec.collection)}]:rows};
  })()`;
  return { expression, examples, fields: { [spec.collection]: true } };
}
