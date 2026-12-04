// Agent-facing prose for post-save verification outcomes: cold-run notices,
// oversize remedies, and collection integrity / emptiness rejections.
// Split out of verify-saved-strategy.ts, which re-exports `coldRunNotice`.
import {
  describeCollectionIntegrityFinding,
  describeDeclaredCollectionEmptiness,
  SEMANTIC_REVIEW_REASONS,
  type CollectionIntegrityFinding,
  type DeclaredCollectionEmptiness,
} from '../execution/collection-emptiness';
import { refUrl, REF_LINKS } from '../vocab';

/**
 * How to make an oversized result small enough, for the format the strategy
 * actually declares.
 *
 * `response.extract` is a CSS-selector extractor: it reads an HTML document and
 * has nothing to say about a JSON body. Telling an agent holding 30 KB of JSON
 * to "add structural extraction" names an affordance that does not apply to it,
 * and the agent has no way to discover that from the message — it can only try
 * `extract` and fail. For JSON the shaping belongs where the value is produced:
 * the prereq expression is arbitrary JS, so it returns the fields the capability
 * needs instead of the whole payload.
 */
export function narrowResultRemedy(strategy: unknown): string {
  const response = (strategy as { response?: { format?: unknown } } | undefined)?.response;
  if (response?.format === 'html') {
    // `format: "html"` cannot be saved without a non-empty `extract`, so one is
    // already here and telling the agent to add it would describe work it did.
    // Oversize means the extract it wrote is too broad.
    return (
      'This declares `response.extract`, so the fix is to narrow it rather than add one: tighten the ' +
      'row selector so it matches only the rows the capability returns, and drop fields a caller does ' +
      'not need.'
    );
  }
  return (
    'This returns JSON, which `response.extract` cannot narrow — it is a CSS extractor and reads only ' +
    'HTML. Shape the value where it is produced: have the prereq return just the fields the capability ' +
    'needs (map the collection down to its rows) instead of the whole payload, or narrow the request itself.'
  );
}

/**
 * The one structural fact about a verification run the agent cannot see from
 * its own session: everything discovery established was excluded.
 *
 * The browser tiers get a fresh context; a `fetch` fired from Node gets an empty
 * cookie jar. Without this, an authenticated or challenge-gated capability reads
 * as a broken strategy — the agent watches the same URL work in its session and
 * concludes the request is wrong, when the difference is state the run withheld
 * on purpose. A 401/403 is the signature of exactly that, so it gets named.
 *
 * Every branch that reports a failed verification carries this. Attaching it to
 * one classification only means the agent's diagnosis depends on which way the
 * site happened to reject the call.
 */
export function coldRunNotice(tier: string | undefined, status: number): string {
  const sessionShaped = status === 401 || status === 403;
  return (
    ` This ran with everything your authoring session established stripped away: a fresh browser ` +
    `context for the page tiers, and an empty cookie jar for a fetch fired from Node. Nothing you ` +
    `clicked, logged into, or were handed on first visit was in place. If the mechanism depends on ` +
    `that state — an in-page module the app only registers on some routes, a logged-in variant, a ` +
    `consent or anti-abuse cookie minted when a real browser first loaded the site — a prereq has ` +
    `to establish it; prereqs execute inside this same run and their side effects persist for the ` +
    `rest of it.` +
    remedyForColdFailure(tier, status, sessionShaped)
  );
}

/** The half of the cold-run notice that depends on how this particular run
 *  failed: which tier is holding the strategy, and whether the status is the
 *  shape a withheld session produces. */
function remedyForColdFailure(
  tier: string | undefined,
  status: number,
  sessionShaped: boolean,
): string {
  if (sessionShaped) {
    return (
      ` HTTP ${status} against a URL that works in your session is that dependency showing, not a ` +
      `wrong request — re-sending the same call will keep failing. On \`fetch\` the browser-bound ` +
      `prereq kinds are rejected outright, so a capability that needs a live page to establish its ` +
      `session belongs on \`page-script\`, which fires in-page and carries that state.`
    );
  }
  if (tier === 'page-script') {
    return (
      ` On \`page-script\` the concrete shape is a \`browser\` prereq ordered before the one that ` +
      `reads: its steps navigate to the page a real visitor would land on, which is what lets the ` +
      `site hand this context whatever it hands a first-time visitor. A prereq that fetches an API ` +
      `path without a preceding page load starts from nothing, so a site that gates on that state ` +
      `answers with its interstitial — an in-page fetch parsing JSON then fails on the HTML it got ` +
      `back rather than on anything the expression does wrong.`
    );
  }
  if (tier === 'fetch') {
    return ` Re-sending the same call will keep failing; the fix is a prereq that establishes the state.`;
  }
  return ` A cold page that looks unfamiliar is that dependency showing, not a timing race.`;
}

/**
 * Agent-facing evidence block for integrity findings over a collection that DID
 * carry rows. One line per finding, each naming what is wrong and the evidence
 * behind it, so the agent can fix the extractor or ack a finding with a reason.
 */
export function integrityEvidence(findings: CollectionIntegrityFinding[]): string {
  return findings
    .map((finding) => `\n  - [${finding.reason}] ${describeCollectionIntegrityFinding(finding)}`)
    .join('');
}

/**
 * Rejection prose for a 2xx whose declared collection carried rows but failed a
 * structural integrity check. Distinct from the empty-collection wording:
 * rows came back and every value in them may be correct — what is unproven is
 * that the collection is complete, reproducible, or actually paginated.
 */
export function integrityMessage(
  capability: string,
  status: number,
  findings: CollectionIntegrityFinding[],
  bodyPreview: string,
  strategy?: unknown,
): string {
  const plural = findings.length > 1 ? 's' : '';
  // The size finding is the one whose remedy is not "fix the extraction" in the
  // general sense — it names where the shaping has to happen for this format.
  const oversize = findings.some(
    (f) => f.reason === SEMANTIC_REVIEW_REASONS.collectionExceedsDeliveryBudget,
  );
  return (
    `post_save_validation_collection_integrity: the saved \`${capability}\` strategy returned HTTP ${status} ` +
    `and rows, but ${findings.length} structural check${plural} over those rows did not hold. The strategy is ` +
    `stamped \`transport_passed\`, not verified.` +
    integrityEvidence(findings) +
    (oversize ? `\n  ${narrowResultRemedy(strategy)}` : '') +
    `\n  Response: ${bodyPreview}` +
    `\n  Fix the extraction and re-save this session, or — when a finding is correct for this site (a field ` +
    `genuinely absent for these args, a field that legitimately changes second to second) — say so explicitly ` +
    `in the changelog and leave it at transport_passed. See ${refUrl(REF_LINKS.selfVerifyingStrategies)}.`
  );
}

/**
 * Rejection prose for an active save whose 2xx returned an empty declared
 * collection. Distinct from the bare-transport wording: this body DID carry an
 * explicit `ok:true`, so "no explicit boolean body.ok" would be false here.
 */
export function emptyCollectionMessage(
  capability: string,
  status: number,
  emptiness: DeclaredCollectionEmptiness,
  bodyPreview: string,
): string {
  return (
    `post_save_validation_empty_collection: the saved \`${capability}\` strategy returned HTTP ${status} ` +
    `and an explicit body.ok, but ${describeDeclaredCollectionEmptiness(emptiness)}. Transport is proven; ` +
    `reading rows is not — the strategy is stamped \`transport_passed\`, not verified.` +
    `\n  Response: ${bodyPreview}` +
    `\n  Decide which this is: the target genuinely holds zero rows for these args (re-run with args that ` +
    `have rows, or leave it at transport_passed), or the selector / query / prereq chain silently missed ` +
    `(fix and re-save this session). See ${refUrl(REF_LINKS.selfVerifyingStrategies)}.`
  );
}
