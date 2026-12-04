# Proposal: one evidence-driven save for ordered public reads

Status: accepted and implemented 2026-12-01. Not yet exercised against live sites; the measurement in "Measuring it" is still to run. The reference description of the result is [discovery.md](../discovery.md) §"Saving an ordered public read".

Implemented: the evidence report (`ordered-read-evidence.ts`), the save without a body and its `address` / `reader` overrides, the report as the rejection and on `public_read_urls`, the audit skip for derived readers, the drive-phase save, and the row-returning expression reader on a fixed page. Not implemented: the `response` reader is still saved as a `fetch` strategy with `public_read.fields`; the early `not_packageable` verdict for unboundable routes (section 7); removal of the old argument names (migration step 7). Product of the event-targets.csv campaign (122B local model, 13 flows).

## Summary

Today an author saves an ordered public read by picking one of about six argument combinations of `save_strategy`. Each combination has its own preconditions and its own rejection messages. The author has to guess which one fits the site, and a wrong guess is answered with a message about that path, not about the site.

This proposal replaces the choice with one rule: **the author collects evidence, the runtime decides what that evidence can be saved as.** `save_strategy` for an ordered read needs no path-selecting arguments. When it cannot save, it returns one fixed-shape evidence report that names what is missing and the single next step.

## What the campaign showed

| Flow | Outcome | Save calls | What happened |
| --- | --- | --- | --- |
| goteborg-co/list_congresses | time limit (60 min) | ~75 | Cycled through every path: 48 `observed_page_url`, 29 `observed_rows`, 12 `read_draft_id`. The site needs a path that does not exist (see "Missing shape"). |
| visit-stockholm/list_events | stopped at 18 min | 16 | Followed the `directory` remedy, which cannot express a date range. A public JSON API existed behind the date filter. |
| dev-events/find_conferences | failed at 51 min | 20+ | Ended on the right path (`fetch` + `public_read`) with no time left. |
| meetup/search_meetups | failed three times | 13 in the last run | Alternated between `observed_page_url` and `public_read` rejections. |
| meetup/get_meetup_details | verified | few | One precise remedy fixed the route in one round. |

Observations:

1. **Rejections are about the path, not the site.** "observed_page_url needs named public caller inputs in the address" is true and useless when the site has no such inputs. The author's next move is to try another path, and each path starts its own chain of rejections.
2. **The paths overlap and exclude each other in ways that must be memorised.** `observed_json_rows` requires `observed_page_url` and forbids `observed_rows`; `read_draft_id` means two different things depending on whether `observed_page_url` is present; `observed_page_url` forbids `strategy` and `public_read`.
3. **The runtime already knows the answer in several cases.** `inspectOrderedReadUrls`, `retainedDocumentReview` and `inferObservedPageUrl` already compute `suggested_save_arguments`, an `observed_page_url` template and coverage per example. The author still has to copy them into the right argument combination.
4. **Local models read long messages poorly.** Each remedy added during the campaign helped one flow and made the message longer for all the others.
5. **Audit rounds stack on top.** A save that picks the right path still passes through `pending`, `answers_inconsistent`, `unacked_warnings` and `payload_changed` rounds, even when the runtime generated the whole strategy.

Per `docs/principles.md`: when the LLM repeats a mistake, the runtime is wrong. Seventy-five save calls is the runtime being wrong.

## Current paths

| # | Arguments | Reader the runtime builds | Evidence it needs |
| --- | --- | --- | --- |
| 1 | `strategy` (fetch GET) + `public_read.fields` | JSON pointer or HTML extract over a Node GET | Anonymous GET capture per example |
| 2 | `observed_page_url` | JSON-LD fields from the document | `get_network_log(public_read_fields)` per example |
| 3 | `observed_page_url` + `observed_rows` (optional `directory`) | DOM link list or cards | `get_network_log(public_read_rows)` |
| 4 | `observed_page_url` + `observed_json_rows` | Rows from a published JSON script | `get_network_log(public_read_json_rows)` |
| 5 | `observed_page_url` + `read_draft_id` | Retained `js_eval` expression, one scalar record | `js_eval keep_read_draft` per example |
| 6 | `strategy` (page-script) + `read_draft_id` or a reviewed draft | Hand-written body, verified against a saved review | Reviewed contract with fixtures |

Two independent things are tangled in this table:

- **Address:** how caller inputs become the request (templated path or query, whole document URL, fixed page with a filter).
- **Reader:** how the result is taken from the response (JSON-LD fields, DOM rows, JSON rows, expression, response pointers).

Any address should work with any reader. Today only some pairs exist, and each pair is a separate argument combination.

## Proposed design

### 1. Evidence ledger

The session keeps one ledger per ordered read. The existing observation tools write to it; nothing new for the author to learn there.

```ts
interface ExampleEvidence {
  input: JsonValue; // the ordered example
  address?: string; // resolved URL, when an address is known
  capture: 'captured' | 'missing' | 'credentialed' | 'not_ok' | 'clipped' | 'encoded';
  status?: number;
  readers: {
    // what was retained on this exact capture
    fields?: true; // public_read_fields
    rows?: true; // public_read_rows
    json_rows?: true; // public_read_json_rows
    expression?: string; // read_draft_id kept by js_eval
    response?: true; // anonymous GET body present (fetch path)
  };
}
interface PublicReadEvidence {
  address: { template?: string; kind?: 'template' | 'document_url' | 'fixed'; problem?: string };
  examples: ExampleEvidence[];
  ready?: { reader: ReaderKind; address: string }; // set when one reader covers every example
  next_step: string; // one sentence, one action
}
```

`publicReadEvidence(order, session)` is a pure function over the captures the session already holds. Most of it exists: `matchAnonymousGetCapture`, `retainedCaptureProblem`, `fieldsForCapture`, `listingForCapture`, `publishedRowsForCapture`, `retainedDocumentForCapture`, `inferObservedPageUrl`.

### 2. One save call

For a session bound to an ordered public read:

```json
{ "platform": "goteborg-co", "capability": "list_congresses", "session_id": "sess_…" }
```

The runtime computes the evidence and:

- **`ready` is set:** builds the strategy from that reader and address (the code in `discoverObservedPage` and `discovered-read.ts`), verifies the installed result, saves.
- **`ready` is not set:** rejects with the evidence report. Always the same shape.

Two optional arguments remain, for when the evidence is ambiguous or the author wants to override an inference:

| Argument | Meaning | Replaces |
| --- | --- | --- |
| `address` | The page or request address with `{{name}}` slots, `{{page_url}}`, or a fixed URL | `observed_page_url`, `strategy.endpoint` |
| `reader` | `"fields" \| "rows" \| "json_rows" \| "expression" \| "response"` plus that reader's selection when it was not retained | `observed_rows`, `observed_json_rows`, `read_draft_id`, `public_read.fields` |

The old arguments stay as aliases during migration and map onto these two.

### 3. One rejection shape

Every "cannot save yet" answer for an ordered read is the evidence report. Example for goteborg-co as it actually ran:

```json
{
  "error": "evidence_incomplete",
  "address": {
    "problem": "no caller input appears in any captured address; both examples resolve to the same document"
  },
  "examples": [
    { "input": { "month": "2027-04" }, "capture": "captured", "readers": {} },
    { "input": { "month": "2027-02" }, "capture": "captured", "readers": {} }
  ],
  "next_step": "This is a fixed page that lists every record. Preview a reader that takes the input as args and returns the matching rows: js_eval with keep_read_draft on this page, once per example."
}
```

`next_step` is chosen by the runtime from the evidence, in a fixed order:

1. An example has no capture: open it (name the address, or say that none can be formed).
2. A capture is credentialed, clipped or not 200: say which and how to recapture.
3. Captures exist and no reader is retained: name the cheapest reader the captures support (JSON-LD present, published JSON script present, anonymous JSON GET observed, otherwise expression).
4. Readers are retained on some examples only: name the examples left.
5. Two readers cover everything: ask for `reader`.

The same report is what `get_network_log(public_read_urls)` returns, so checking and saving never disagree.

### 4. No audit dialogue for derived strategies

When the runtime generated the strategy from evidence, every literal in it is runtime-derived or a caller input. The audit classifiers have nothing to ask. Skip the token round entirely for these saves (this extends the `fullyDerived` work already in progress). Hand-written bodies keep the audit.

### 5. Save from drive

`save_strategy` called in the drive phase of an ordered read is answered today with `tool_not_admissible`; it happened in at least five sessions and costs one round each time. For an ordered read the order already defines the surface, so the runtime can run `end_drive` and an automatic triage itself and continue into the save. If that is too implicit, the minimum is that the rejection carries the evidence report, so the round is not wasted.

### 6. Missing shape: fixed page, input-filtering reader

Two of thirteen flows need it (goteborg-co by month, visit-stockholm by date range when no API is used). The site lists everything on one page; the caller input only selects rows.

`observed_rows.directory` covers this for exact text only (`equals`, `ends_with_words`). Adding comparison modes (date in month, date in range, numeric range) would put site-specific parsing into the runtime, which the principles rule out.

Proposal: let the `expression` reader return rows and receive the inputs as `args`.

- The author writes the filter in the expression (the LLM is the intelligence).
- The runtime verifies (the runtime is plumbing):
  - Each example is previewed with its own input on the same captured document. Evidence is keyed by `(url, input)`, not by `url`.
  - Every scalar in every returned row occurs in the captured raw HTML, as `observeRetainedDocument` requires today for one record.
  - The examples return different row sets, and no example returns an empty set.
  - Installed verification reruns both examples.
- Bounds as today: 16 fields per row, 512 characters per value, plus a row cap (256).

This is a generalisation of path 5, not a seventh path: one record becomes "one record or a bounded list", and the evidence key gains the input.

### 7. Fail fast on shapes that cannot be packaged

Routes whose path is all caller inputs (`luma.com/:slug`, `dev.events/:region/:country/:topic`) were refused for a page reader. Since 2026-12-04 they are admitted for anonymous GET reads (see consumer.md); the fail-fast below still applies to shapes that cannot be packaged. What changes is when the author hears about it: the evidence report sets `address.problem` as soon as two example addresses are known, with the remaining option (`response` reader over an anonymous GET) or `not_packageable`. A campaign can then hold the flow after minutes instead of an hour.

## What stays the same

- Route bounds, anonymity checks, body-hash checks and installed verification are unchanged. The proposal moves decisions, it does not relax a check.
- Hand-written strategies outside an ordered read are unchanged.
- The observation tools keep their names and arguments.

## Migration

| Step | Change | Risk |
| --- | --- | --- |
| 1 | Add `publicReadEvidence()` and return it from `public_read_urls`. No behaviour change. | Low |
| 2 | Use the report as the rejection for every ordered-read save failure. Old messages become the `problem` strings inside it. | Low; tests that match message text change |
| 3 | Accept the bare save call: derive `address` and `reader` from the evidence. Old arguments become aliases. | Medium |
| 4 | Skip the audit dialogue for derived strategies. | Medium; needs agreement on the audit's purpose |
| 5 | Row-returning `expression` reader with `(url, input)` evidence. | Medium; new reader capability in packages |
| 6 | Drive-phase save, fail-fast `address.problem`. | Low |
| 7 | Remove the aliases and the per-path messages. | Low once 3 has soaked |

Steps 1 and 2 are worth doing alone: they stop the path-hopping without changing what can be saved.

## Measuring it

Rerun the six flows that failed, same model, same limits:

- Save calls per flow: target at most 3 (today 13 to 75).
- Minutes from last needed capture to accepted save: target under 5.
- Flows that end `not_packageable` do so within 10 minutes.

## Decisions (2026-12-01)

1. **Audit:** skipped for strategies the runtime derived from evidence. The dialogue is provenance classification, and the runtime already holds the provenance.
2. **Expression readers may return rows.** The author writes the filter; the runtime verifies the result against the captured HTML.
3. **Phase:** in an ordered read the runtime advances from drive to lift itself when `save_strategy` is called.
4. **Ambiguity:** the runtime picks by fixed preference, most stable first: `response`, `json_rows`, `fields`, `rows`, `expression`. An explicit `reader` argument overrides it.

## Related fixes already made during the campaign

These are in the working tree and are assumed by this proposal:

- A 404 or 410 is not recorded as an origin refusal (`origin-blocked-observations.ts`).
- Site cookies are cleared before each `navigate` in an ordered read, so every example capture is anonymous (`perform-action.ts`).
- A retained reader may be paired with a templated address (`discovered-page.ts`).
- Author-chosen examples stay replaceable until a save proves them (bench `public-search-example.js`).

One loose end the ledger would also fix: `originBlockedObservations` serves both abort provenance and "can this session's captures be trusted". The ledger's per-capture `capture` state answers the second question directly, so the session-wide flag can go back to meaning only the first.
