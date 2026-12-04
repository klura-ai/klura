import { observedListingRows, parseObservedRows } from '../../response/public-read-rows';
import { isDeepStrictEqual } from 'node:util';
import { resolveNavigationUrl } from '../../consumer/execution/public-browser/navigation-helpers';
import type { InterceptedRequest } from '../../drivers/types/network';
import { parseJsonSchema, validateJsonSchema } from '../../public/contracts/json-schema';
import type { JsonValueV1 } from '../../public/contracts/json';
import type { Strategy } from '../../strategies/skills';
import { buildCapabilitySource, type ParsedCapabilityReviewV1 } from './capability-review';

/** Use only fields observed on the exact document the installed browser
 * program will open for that input. The caller still runs the normal
 * installed verifier and compares its output to these independent values. */
export function observedBrowserExamples(
  review: ParsedCapabilityReviewV1,
  strategy: Strategy,
  documents: readonly InterceptedRequest[],
  inputs: readonly JsonValueV1[],
  rows?: { selection: unknown; origin: string },
): Array<{ input: JsonValueV1; data: JsonValueV1 }> | undefined {
  if (!review.page_script) return undefined;
  if (!rows && !documents.some((doc) => doc.observed_public_fields?.length)) return undefined;
  const compiled = buildCapabilitySource(strategy, review).strategies[0];
  if (compiled.kind !== 'browser_page_script') return undefined;
  const outputSchemas = review.contract.outcomes
    .filter((outcome) => outcome.class === 'success')
    .map((outcome) => parseJsonSchema(outcome.output_schema));
  const addresses = new Set<string>();
  const selection = rows && parseObservedRows(rows.selection);
  const issues: string[] = [];
  const results = review.fixtures.flatMap((fixture) => {
    const index = inputs.findIndex((input) => isDeepStrictEqual(input, fixture.input));
    const url = resolveNavigationUrl(
      compiled,
      fixture.input,
      {},
      review.contract.navigation_origins,
    );
    if (fixture.kind !== 'call' || index < 0 || (!selection?.directory && addresses.has(url))) {
      throw Error(
        'invalid_strategy: observed page fields require a distinct reviewed document for each ordered input.',
      );
    }
    addresses.add(url);
    const latest = documents.filter((doc) => doc.isNavigation && doc.url === url).at(-1);
    const matches =
      latest?.observed_public_fields?.filter((sample) => sample.example_index === index) ?? [];
    const [match] = matches;
    const missing = `invalid_strategy: missing observed public fields on the reviewed document for example ${index}.`;
    if (!selection && matches.length !== 1) throw Error(missing);
    let data: JsonValueV1;
    try {
      if (selection)
        data = observedListingRows(
          selection,
          rows.origin,
          documents,
          url,
          undefined,
          fixture.input,
        );
      else if (match) data = match.values;
      else throw Error(missing);
    } catch (error) {
      if (!selection || !(error instanceof Error)) throw error;
      issues.push(`Example ${index}: ${error.message}`);
      return [];
    }
    const fits = outputSchemas.some((schema) => {
      try {
        validateJsonSchema(data, schema);
        return true;
      } catch {
        return false;
      }
    });
    if (!fits)
      throw Error(
        `invalid_strategy: the observed fields do not match the reviewed result shape for example ${index}.`,
      );
    return [{ input: fixture.input, data }];
  });
  if (issues.length) throw Error('invalid_strategy: incomplete row evidence. ' + issues.join('\n'));
  return results;
}
