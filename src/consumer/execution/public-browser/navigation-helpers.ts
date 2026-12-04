import type { Page } from 'playwright';
import type { JsonValueV1 } from '../../../public/contracts/json';
import type {
  BrowserWaitV1,
  PublicBrowserNavigationStrategyV1,
} from '../../../public/contracts/package';
import {
  evaluateValueExpression,
  type ValueExpressionContextV1,
} from '../../../public/contracts/value-expression';
import { PublicHttpExecutionError } from '../node-http';

interface BrowserQuietBoundaryV1 {
  waitForQuiet(
    wait: Extract<BrowserWaitV1, { kind: 'network_quiet' }>,
    signal: AbortSignal,
  ): Promise<void>;
}

export function resolveNavigationUrl(
  strategy: Pick<PublicBrowserNavigationStrategyV1, 'url'> & {
    canonical_document_url?: true;
    query_segments?: import('../../../public/contracts/browser-page-script').PageQuerySegmentV1[];
  },
  input: JsonValueV1,
  bindings: Readonly<Record<string, JsonValueV1>>,
  navigationOrigins: readonly string[],
  options: { allowSpaRoute?: boolean } = {},
): string {
  const context: ValueExpressionContextV1 = { input, bindings };
  const value = evaluateValueExpression(strategy.url, context);
  if (typeof value !== 'string') {
    throw new PublicHttpExecutionError('invalid_request', 'browser URL must evaluate to a string');
  }
  let address = value;
  if (strategy.query_segments) {
    if (/[?#]/.test(value))
      throw new PublicHttpExecutionError(
        'invalid_request',
        'ordered query segments require a URL without a query or fragment',
      );
    const query: string[] = [];
    for (const segment of strategy.query_segments) {
      if ('value' in segment) {
        const part = evaluateValueExpression(segment.value, context);
        if (typeof part !== 'string' || /[&#]/.test(part))
          throw new PublicHttpExecutionError('invalid_request', 'invalid browser query segment');
        query.push(part);
      } else {
        if (
          !input ||
          typeof input !== 'object' ||
          Array.isArray(input) ||
          !Object.hasOwn(input, segment.optional_input)
        )
          continue;
        const part = input[segment.optional_input];
        if (part === null || part === '') continue;
        if (typeof part !== 'string' && typeof part !== 'number' && typeof part !== 'boolean')
          throw new PublicHttpExecutionError(
            'invalid_request',
            'browser query input must be scalar',
          );
        query.push(segment.key + '=' + encodeURIComponent(String(part)));
      }
    }
    if (query.length) address += '?' + query.join('&');
  }
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new PublicHttpExecutionError('invalid_request', 'browser URL is invalid');
  }
  // The signed page-script target can route within a document. HTTP requests
  // triggered by that route still pass through the same browser egress policy.
  if (
    strategy.canonical_document_url &&
    (address !== url.href ||
      !address.startsWith(url.origin + '/') ||
      address.includes('#') ||
      address.endsWith('?'))
  ) {
    throw new PublicHttpExecutionError(
      'request_blocked',
      'expected a canonical document URL without a fragment',
    );
  }
  const unsupportedFragment =
    url.hash !== '' &&
    !(options.allowSpaRoute && url.hash.startsWith('#/') && !/^#\/[/\\]/.test(url.hash));
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    unsupportedFragment ||
    !navigationOrigins.includes(url.origin)
  ) {
    throw new PublicHttpExecutionError(
      'request_blocked',
      'browser URL is outside its signed navigation origins',
    );
  }
  return url.toString();
}

export async function waitForBrowserStrategy(
  page: Page,
  boundary: BrowserQuietBoundaryV1,
  wait: BrowserWaitV1,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<void> {
  if (wait.kind === 'dom_content_loaded') return;
  if (wait.kind === 'network_quiet') {
    await boundary.waitForQuiet(wait, signal);
    return;
  }
  await page
    .locator(wait.selector)
    .nth(wait.minimum_count - 1)
    .waitFor({
      state: wait.state,
      timeout: timeoutMs,
    });
}
