# Discovery

Discovery is not an execution strategy — it's the process of _creating_ one. The agent drives the browser; the runtime captures everything that happens underneath; together they produce a saved strategy at the highest viable tier on the first save. Recorded-path is the floor, not the default.

For the strategy shapes themselves, see [strategies.md](strategies.md). For the reverse-engineering toolkit that handles cases where captures don't explain the bytes (binary frames, signed bodies), see [reverse-engineering.md](reverse-engineering.md).

## Discovery flow

Discovery is **LLM-orchestrated** — the LLM drives exploration via multiple tool calls. There is no single `discover()` command. The runtime provides the browser; the LLM provides the reasoning. The **mandatory last step** before `save_strategy` is a tier-classification pass: after a recorded-path interaction completes, the LLM must call `get_network_log` and pick the highest viable tier based on what the intercepted traffic looks like. Defaulting to recorded-path when fetch was possible makes the LIFT metric shallow, so the discovery prompt in `runtime/SKILL.md` is explicit about this.

```
LLM: start_session("https://facebook.com")
  → runtime opens browser, intercepts network, returns a11y tree
LLM reasons: "I see a login form with username and password"
LLM: perform_action(sessionId, "type", "input[name=username]", "alice")
LLM: perform_action(sessionId, "type", "input[name=password]", "alice123")
LLM: perform_action(sessionId, "click", "button[type=submit]")
  → runtime records each step with multi-locator capture
LLM reasons: "Logged in. I see a chat sidebar with users."
LLM: perform_action(sessionId, "click", "text=Bob")
LLM: perform_action(sessionId, "type", "#message-input", "test")
LLM: perform_action(sessionId, "click", "#send-btn")
LLM: get_network_log(sessionId)
  → [{method: "POST", url: "/api/conversations/bob/messages", body: {text: "test"}, status: 201}]
LLM analyzes: "Clean REST API, session cookie auth, no CSRF"
LLM: save_strategy("chat-app", "send_message", {
  strategy: "fetch",
  endpoint: "POST /api/conversations/:userId/messages",
  ...
})
LLM: end_drive(sessionId)
```

The strategy type emerges from the LLM's analysis of intercepted traffic — not from trying strategies in order. The LLM always does the full browser interaction and examines what happened underneath.

### Verifying a public read at save time

When an anonymous discovery session has one ordered public read, pass `session_id` and `public_read_urls` to `get_network_log` to check the proposed GET addresses in input order. The tool looks only at existing captures and returns an observation status per input. Saving checks the strategy’s exact request, output and installed behavior. A dated address and an undated landing page are separate observations even when their visible content agrees.

### Saving an ordered public read

In an ordered public read the author collects evidence and Klura decides what that evidence can be saved as. Call `save_strategy` with only `platform`, `capability` and `session_id`. No strategy body and no path-selecting argument is needed.

Klura builds one evidence report from the session's captures and saves when one reader covers every ordered example. The readers, in the order Klura prefers them, and the tool that retains each:

| Reader | Evidence | Retained by |
| --- | --- | --- |
| `json_rows` | Rows from a JSON script published in the document | `get_network_log` with `public_read_urls` and `public_read_json_rows` |
| `fields` | JSON-LD fields of one record | `get_network_log(public_read_fields)` on each example document |
| `rows` | Links or cards in the document's HTML | `get_network_log` with `public_read_urls` and `public_read_rows` |
| `expression` | A `js_eval` reader returning one record or one list of records | `js_eval` with `keep_read_draft: true`, once per example |

A public GET response read from Node is the remaining case: save a `fetch` strategy with `public_read.fields` as described in [validation.md](validation.md).

Klura infers the page address from the captured example pages: each caller input must appear as a whole path segment or query value, or be the full document URL. When the inputs appear in no address and one page was previewed with every example as `args`, that fixed page is the address and the `expression` reader selects the rows.

Two optional arguments override the inference:

- `address`: the page address with `{{name}}` slots, `{{page_url}}` for a full document URL input, or a fixed URL. `observed_page_url` is the earlier name and still accepted.
- `reader`: one of the four names above, when several readers are retained and you want a specific one. `observed_rows`, `observed_json_rows` and `read_draft_id` still override the retained selection for their reader.

When the evidence does not yet cover every example, the save is rejected with `evidence_incomplete` and the report:

```json
{
  "address": { "template": "https://books.example/shelf/{{shelf}}" },
  "examples": [
    {
      "input": { "shelf": "poetry" },
      "address": "https://books.example/shelf/poetry",
      "capture": "captured"
    },
    { "input": { "shelf": "drama" }, "capture": "missing" }
  ],
  "readers": { "json_rows": "no rows from a published JSON script are retained" },
  "next_step": "Open example 2 once with perform_action navigate: https://books.example/shelf/drama"
}
```

`capture` is `captured`, `missing`, `credentialed`, `not_ok`, `clipped` or `encoded`. `next_step` names one action, chosen in a fixed order: open a missing example, recapture an unusable one, supply `address` when the addresses share no template, complete a reader that is retained on only some examples, and otherwise retain the cheapest reader the captures support. `get_network_log(public_read_urls)` returns the same report under `evidence`, so a check and a save agree. A save that names an older argument and fails carries the report after its own message.

Three things follow from the reader being derived by Klura:

- **Phase.** `save_strategy` called while driving ends the drive itself, once the evidence is complete. A save that still needs a page opened answers with that step and leaves the session driving, where the step can be taken; the drive-close questions about unpersisted reverse engineering and other captured endpoints are not asked for this save. Only when `end_drive` needs the author for another reason does that answer come back instead.
- **Triage.** A derived reader needs no triage plan; its tier is fixed and it is verified anonymously on install. A `fetch` strategy with `public_read.fields` is hand-written and still needs `submit_triage_plan`.
- **Audit.** The provenance classifiers (`literal_provenance`, `observed_siblings`, `observed_property_keys`, `observed_literal_values`, `parameterization_disclosure`, `capability_name_justification`) do not run, because Klura chose every literal. `user_confirmation` still does.

In an ordered session Klura clears the site's cookies before each `perform_action navigate` to the ordered origin, so every example page is captured the way the anonymous package will fetch it. Clicks keep the session's cookies. A 404 or 410 on a guessed address is not recorded as a refusal by the site.

When a browser read builds a URL with optional query parameters, export sets the minimum runtime to `0.7.8-rc.9` or the higher minimum specified in the review. This also applies when the verified example omits every optional parameter. The package still needs a reader that understands its URL rules. Compiling a registry entry separately checks the same minimum before installation.

An embedding can supply `publicReadVerifier` to its factory MCP server when the installed package will run in another environment. For one reviewed anonymous read, Klura stages the candidate and sends its strategy, contract and observed examples to that verifier. Activation requires a matching installed-call receipt and a successful local replay. Selecting a browser mode at export also requires a receipt from that execution profile. An offline export with no selected environment may reuse a unique matching installed receipt across hosts.

When a scoped anonymous order opens a successful page on its starting origin, `start_session` compares the requested examples with link labels in the full accessibility tree. `links_matching_requested_inputs` reports a bounded set of observed same-origin links, even if the returned tree was clipped. Each entry identifies the zero-based example index. These links are navigation candidates. The installed read still has to return the reviewed fields for the caller's input.

On resumption, the first unfiltered `get_network_log({session_id:"saved_order"})` also matches the ordered inputs against complete anchors across the archived documents. Each candidate carries its source in `document_url`. A `detail_capture` of `recorded` or `clipped` means the linked page already has an archived response to inspect. The summary returns up to six candidate links. The live `perform_action` response can also surface links matching the ordered inputs from the returned accessibility tree, including after form submission. The field `markup` distinguishes `in_source` from `hidden_in_source`. Neither records what the original browser displayed after running the site's scripts. Use the candidates to inspect missing details through the public site. A clipped capture remains ineligible for proving the read.

The suite opts into `resume_from_directory` when an interrupted anonymous order has matching directory links and no saved strategy. In this mode, starting that exact order on either its directory URL or `about:blank` returns a fresh blank browser context together with the recorded links. The response names the first candidate’s source document in `resumed_from` and reports the actual browser URL. A detail URL supplied directly still opens normally. `find_in_page` on `saved_order` searches the labels and short list or table rows around the matched links. An explicit navigation in the live context can inspect missing fields or use controls in the live directory.

For a newly verified anonymous read, the receipt records the originating full build. With an installed npm dependency lock, a later build can reuse that receipt when its hashed runtime artifacts and dependency lock match apart from author help and TypeScript declarations. The capability, fixture inputs, execution profile and offline replay must still match. A changed executable, including the browser launcher or verifier, requires separate evidence. Older receipts retain their original build scope.

## Discovery flavors — `discover` vs `map` graph

Discovery comes in two flavors, selected by the `graph` parameter at `start_session`:

- **Goal-directed discovery** (default, `graph: "discover"`). The user has a specific goal. The agent completes the task end-to-end in the browser; the runtime captures traffic; `end_drive` auto-synthesizes a strategy at the highest viable tier. Everything above this section describes the discover graph.
- **Surface mapping** (`graph: "map"`). No specific task. The agent explores a platform — landing pages, menus, forms, search, the orders / settings / account surfaces — and calls `record_observed_capability` for each capability it spots. `end_drive` skips auto-synth (map clicks aren't replay material), but the platform logbook accretes `observed_capabilities`, the URL graph, and the form inventory across sessions.

The payoff is on the next visit: `start_session` inlines a `platform_map` summary whenever the platform's logbook carries any observed capabilities, URL graph nodes, or forms. The first real task on an already-mapped platform short-circuits the cold-start "what does this site do?" phase — the agent already has the surface map.

The map graph tightens the side-effect consent gate: any `perform_action({action: "click"})` whose selector or value matches a destructive-text pattern (`/buy|order|pay|delete|submit|place\s*order|confirm/i`) raises an `action_consent_required` checkpoint. Navigation, typing, scrolling, and key presses are not gated.

See [the map graph](logbook.md#the-map-graph) for the stored map and [session phases](session-phases.md#the-three-graphs) for the transitions in each graph.

## Tracing opaque body values back to the DOM

A captured request body routinely contains values the user didn't provide — CSRF nonces, session IDs, internal resource IDs, GraphQL node IDs. To classify correctly, the LLM has to turn each of those into a prereq that reproduces the value at execute time. Two runtime primitives make this tractable:

- **`get_attribute(sessionId, selector, attr?)`** — verify a candidate selector resolves to a non-empty value on the live page before committing it to a `page-extract` prereq. Meta tags, hidden inputs, and `data-*` attributes aren't in the a11y tree, so this is the only way to pre-validate them without a save-and-reject cycle.
- **`find_in_page(sessionId, needle, limit?)`** — scan every element in the current page for attributes or text content containing `needle`, return up to `limit` matches with a usable CSS selector (prefers `tag[name="…"]` / `#id` / `data-*` in that order). The LLM calls it with each opaque value from the captured request body; if the raw value isn't found, it retries with progressively narrower needles (numeric substrings, alphanumeric fragments, base64-decoded forms). When a match lands in a meta/hidden-input/data-attr, the selector goes straight into a `page-extract` prereq. When a _related_ shorter value matches (e.g. a numeric id embedded in a longer opaque body field), the LLM writes a generator that re-applies the deterministic transform — `generated.<name>.code` runs after prereqs and sees extracted tokens via `args.<varName>`, so extract-then-transform flows chain naturally.

This workflow is what lets discovery land at fetch on sites that don't expose their opaque IDs through any public REST endpoint. The value is always on the page — the site's own JS read it from there — it just isn't in the accessibility tree.

With the Playwright driver, each `find_in_page` match includes its current `disabled` state. A match can identify a control even while the page prevents interaction. Inspect the available controls before trying the same click again.

When a captured HTTP log has another page, `get_network_log` returns `next_page_override`. Merge it into the arguments of the previous call to keep the same session, filters and page size. Inspect an individual entry with its absolute `i` index and `full: true`. If its response body has more text, merge `next_body_override` into that call. The offset counts UTF-16 code units. Reading another slice uses the same saved capture.

## Passive lookup accumulator + provenance contract

Klura records possible name-to-ID lookups when a captured request contains a search input and its response contains an ID. A save warning points to the capture when the strategy embeds a value that appeared in a lookup. Check that the selected row matches the caller’s input. A reusable lookup can return its JSON result directly. In the calling strategy, a named `capability` prerequisite passes the search terms through `args` and binds the observed ID path through `vars`.

## Read-only capabilities are `fetch` strategies too

Klura's strategy taxonomy is not write-biased — `fetch` handles reads and writes symmetrically. A capability like `get_videos({username: "alice"})` discovered against `GET /api/videos?u=alice` saves as `GET /api/videos?u={{username}}` and warm-executes in ~200 ms, same as any write. The `synth_fetch` synthesizer at end_drive scans BOTH the request URL AND the request body for declared-arg literals, templating wherever a match lands.

When a capability is declared _without_ typed-literal args (pure reads like "get popular videos" or "list latest posts" where the user provides no input), `synth_fetch` does **not** auto-save. The runtime cannot reliably pick among multiple list-shaped JSON responses without mimicking the LLM's semantic judgment (which one contains the data I reported to the user?). Tuning a scorer around that turns into endless heuristic whack-a-mole. Instead, `end_drive` returns a candidate **review**:

```json
{ok: false, review_required: "data_load_candidates",
 capability: "get_user_videos",
 candidates: [
   {i: 20, method: "GET", url: "/api/post/item_list/?...",
    body_bytes: 413977, body_preview: "{\"itemList\":[{\"desc\":\"a reminder to romanticize...\"}...}",
    signals: ["list_shaped_body","body_gte_500_bytes","method_get"],
    needs_browser_session: false, score: 5},
   ...
 ]}
```

The LLM reviews the shortlist and identifies the request whose `body_preview` contains the data it just showed the user. For a JSON endpoint, it saves a `fetch` strategy with `response: {format: "json"}`. The caller selects fields from the parsed body. When a browser session is needed, a `page-script` can select the fields in a `js-eval` prerequisite and return that result. For example, a prerequisite with `binds: "stories"` supplies `response: {from: "stories", format: "json"}`. A second `end_drive` closes the session.

The classifier stays as a bounded structural heuristic under the "delegate to the LLM" exception list (see [principles.md](principles.md)): its role is candidate enumeration, not winner-picking.

## Runtime-led scaffolding

Most of the discovery loop is automatic. The agent declares intent and drives the browser; the runtime handles the join between typed literals and captured traffic.

- **Intent up front.** `start_session(url, {platform, capability, args})`, `declare_capability`, or map-mode `lift_observed_capability` names the capability slug and preserves the caller's input values before authoring. Values may be strings, numbers, booleans, arrays, objects, or null. Scalar strings remain eligible for capture-literal templating; structured values remain available to authored strategies through own-property placeholders such as `{{queries.0}}`. Without a declaration, auto-save has no slug to key under and no param names to template — the fallback is a recorded-path-only save.
- **Auto-execute at start_session.** If a complete strategy already exists for `{platform, capability}`, `start_session` runs it in-session and returns `executed: true` with the result. A boolean `execute_result.body.ok` is an explicit local result; HTTP 2xx without it is transport-only, so the agent inspects the typed body before reporting success. `executionState:"not_run"` means no target request was sent, while `"sent_unconfirmed"` means a write may already have reached the target; neither state is retried or treated as strategy health evidence.
- **Safe-read candidate review.** A new structurally safe read executes from an inactive hash-addressed candidate. `body.ok:true` promotes immediately. A normal 2xx payload remains inactive until the LLM reads the exact digest-bound evidence through `review_strategy_candidate` and submits `verified_success`; failure or uncertainty stays inactive. The runtime verifies the binding and never interprets response or rationale text.
- **Exact verification proof.** The runtime stamps successful verification with platform, capability, exact tier, canonical strategy digest, build provenance, and a stable verifier-contract version. Commit plus proof capture, success stamping, and failure archival each compare and mutate under the capability lock. A concurrent save therefore makes an older result stale instead of attaching it to or archiving the newer bytes. Save, candidate promotion, public export, and actor grading use one shared assessor. A changed strategy or sibling tier cannot reuse the proof, while an unrelated runtime rebuild alone does not expire it. A later explicit-success execution refreshes the proof for the exact executed bytes without another model round trip.
- **The `execute` graph.** `start_session({graph: "execute", platform, capability, args})` makes the saved-strategy invocation the whole session. An explicit success or transport-complete response terminates `closed`, but transport completion is not a semantic outcome claim. A local strategy's explicit `body.ok:false` is structurally repairable: unless a stronger typed diagnosis says authentication has expired, the live session enters triage on the first failure so the LLM can inspect the typed body and page, submit a surface-bound plan, and update the strategy. The runtime never interprets an application-defined `code` or error prose. Typed stale-shape diagnoses and a rolling success rate below `pool.rediscoverThreshold` also enter triage; arg, auth, `not_run`, `sent_unconfirmed`, and other non-repairable structural results terminate without automatic rediscovery. A caller reconciles an unconfirmed write through a separate read capability when possible. Warm benchmarks and CI checks use this graph to measure saved-strategy quality without silently treating HTTP 2xx as semantic success.
- **Auto-save at end_drive.** The runtime inspects `perform_action` history for the typed literals + the intercepted network log, derives the highest viable strategy (`fetch` or `page-script`) from the request that carried the literal, and writes it. If the literal rode a binary WebSocket frame (capture didn't explain it literally), the runtime falls back to a `recorded-path` auto-synth from the action history. The response's `_diagnostics.synth` reports every pass's attempt + reason.
- **Close-session nag + user-consent rethink.** First end_drive attempt is rejected with a structured `recorded_path_only_lift_possible` nag when the session's captured traffic trips any of the eleven envelope-complexity detectors (binary WS, signed HTTP, persisted GraphQL, escaped JSON, binary body, multipart binary, high-entropy body, body-hash field, rotating field, JWT, double-submit CSRF, session cookie rotated) AND the agent didn't touch the RE toolkit. The nag carries a one-sentence `suggested_user_prompt` the agent relays verbatim and `advice` with two branches: user consents → RE lift on the same session; user declines → `set_capability_policy({max_strategy_tier: "recorded-path"})` persists the decision so future runs don't re-ask. Klura assumes a user is reachable through the host agent — `on_complexity_signal: "skip"` at start_session is the per-call opt-out. Per-capability cap so one capability's decline doesn't block sibling capabilities on the same platform.
- **Pre-action consent.** When `save_strategy` is about to fire a post-save validation call against a mutating capability, the runtime emits a `post_save_validation_consent` checkpoint. The next tool response carries `_checkpoint: {kind: "post_save_validation_consent", prompt, checkpoint_token, ...}` with Tier 1 / Tier 2 classification guidance in `prompt`. The agent classifies — Tier 1 (low-stakes — bot recipient, sandbox, idempotent) gets a one-line "About to: ..." explanation in chat; Tier 2 (destructive / irreversible / monetary / real-human recipient) requires the explanation AND a stop-and-wait confirmation from the user before the validation call fires. Three reply shapes: yes → ack via `ack_checkpoint({user_response: "yes"})`; alternative ("post in /r/abc instead") → re-plan with new args; decline → `ack_checkpoint({cancelled: true, reason})`. The runtime detects mutating args; the LLM classifies stakes (test bot vs real human is context the runtime can't see); the user decides on Tier 2. See [checkpoint handling](checkpoints.md).
- **Decline path.** When the user declines a Tier-2 confirmation, call `add_discovery_note({session_id, capability, kind: "user_declined_send", body: reason})` to record the user's reason on the discovery artifact. The captured `perform_action` history (typing, navigation, everything before submit), `verified_expressions`, and `notes` the agent saved survive in the discovery_artifact; end_drive's auto-synth drops a recorded-path fallback from the perform_action history. The next session inlines the artifact on its LIFT handoff and picks up further along instead of from zero.
- **Cross-run memory — the discovery artifact.** Every session contributes a `discovery_artifact` per capability: resume pointers (js_source url+line, frame index), observations (what the agent saw about the site), iteration state (convergence %, last diff offset), tool-call trace, prose notes from `add_discovery_note`, and verified expressions from `save_verified_expression` (cap 8192 chars to fit full binary-protocol encoders). `list_platform_skills` and `start_session` inline the artifact; the next session's agent reads it and picks up where the last left off.
- **Cross-session resume.** When a prior session left partial RE progress (verified expressions or notes+pointers) but no higher-tier strategy landed, the next `list_platform_skills` / `start_session` response carries `discovery_artifact.re_continuation_available: true`, a one-line `re_progress_summary`, and a `suggested_user_prompt` the agent relays. User says continue → agent reads `verified_expressions` + `notes` and picks up. User says use replay → `set_capability_policy` persists the decline.
- **User-arbitration at save time.** Every `save_strategy` runs through the `user_confirmation` classifier in the save-strategy audit (`runtime/src/audit/lift/save-strategy.ts`). The classifier composes a 2–4 sentence summary of the proposed save (tier + endpoint + prereq count + page-script anchor type / recorded-path step count) and asks the user yes/no. The agent supplies `audit_answers.user_confirmation: {user_decision: "approve" | "reject", user_quote}`; on reject the save fails and the session **stays in the current phase** (DRIVE / TRIAGE / LIFT) — phase transitions are governed by their own surfaces (`submit_triage_plan`, `end_drive`, `end_drive`), never as a side effect of a save rejection. Test harnesses register a `SaveConfirmationDecider` that auto-resolves the prompt for autonomous runs; see `runtime/src/audit/lift/save-confirmation-decider.ts`.

## Surface fidelity

**Clarification:** this rule is about **where the agent navigates the browser**, not about **which URLs appear in captured traffic**. It is always fine — and often the goal — for a saved strategy's endpoint, `prerequisites[].url`, or any other captured URL to target an `api.*`, `svc.*`, or CDN host the canonical page's JS itself called. Those XHRs are part of the canonical surface the moment the canonical page fires them.

The URL the user passed to `start_session` is the canonical surface. Alternate UI subdomains (`old.*`, `classic.*`, `m.*`, `touch.*`) are **different products**, not cosmetic variants. Treat navigating to one of those mid-discovery the same as navigating to a completely different site.

**Why:**

- Different anti-bot rulesets on alternate subdomains; sessions passing the canonical login wall often get a hard 403 on alternates.
- Different auth flows; CSRF shape / token issuance endpoint / header conventions differ between canonical API and legacy form-POST surface.
- Strategies whose `baseUrl` points at legacy/mobile subdomains post to a surface the user's real browser has never touched.
- Benchmark integrity: silent substitution of an easier surface inflates numbers.

**The rule.** Do not run `start_session` or `perform_action({action: "navigate"})` against a different UI hostname of the same platform during discovery. If the canonical surface is blocked, escalate via `start_remote_session` or abandon discovery and report why.

**What the rule does NOT forbid:**

- Capturing and saving API-host endpoints (`api.example.com/v1/posts`) that the canonical page's JS fires.
- Following redirects the site itself issues (302 from `www.example.com` → `www2.example.com`).
- Fetching subresources the canonical page embeds (scripts, fonts, iframe docs, XHRs).
- Same-host, different-path navigation (`/x/submit` → `/svc/graphql`).

**When IS switching navigation legitimate?** Exactly two cases:

1. The user's natural-language prompt explicitly named the alternate.
2. The canonical surface issues an HTTP redirect chain (server redirect, not client-side link).

Training-data knowledge that "the alternate is easier" is NOT a legitimate reason. The runtime's observation check catches most invented-endpoint cases via `verifyStrategyUrlsObserved`, but it cannot catch "agent legitimately navigated to an alternate subdomain, captured requests there, and saved them" — at that point everything is technically observed. The only defense is this rule.

### Keeping the examples from a public read order

When opening an anonymous discovery or map session, a caller can include `public_read_examples`, for example `{"get_book":["north","south"]}`. Each entry names one capability and up to five inputs intended for its package. For reads with several parameters, pass objects such as `{"query":"maps","page":2}`. The author can then save the GET with its usual `public_read` description and fields. Klura checks the requested inputs against the recorded responses and includes each distinct input in package verification. A missing observation identifies which example still needs discovery. An export can reuse the resulting verified draft. Supply only public test data suitable for a fixture.

For resumable anonymous orders, an embedding supplies `start_url` and `purpose` together with the platform and ordered examples in `publicReadOrder` on its MCP server. Klura starts a fresh browser context for that target. If the session is interrupted, its private recovery record identifies the original captured documents for this order. The site, capability, start URL, purpose and ordered inputs must match on resumption. Earlier archives without this scope require separate review.

Call `get_network_log` with `session_id: "saved_order"` before opening a page. Normal log filters read the saved documents. Passing `public_read_urls` checks coverage in input order. Start the next discovery session on a missing example, or use `about:blank` if all the necessary documents were recorded. In the new session the URL coverage check and the reviewed GET save include both sets of observations. An archived directory link can include `row_selector_hint` when a repeated list item or table row has an identifying data attribute. The hint gives the selector for inspecting similar entries and carries no row count. A current response takes precedence at the same URL. The private recovery record supplies discovery data. The installed read still runs at save time to establish package evidence.

A public list can also live in a JSON script on each results page. Pass the exact document addresses in input order to `get_network_log(public_read_urls)`. For complete anonymous HTML responses, `published_row_candidates` shows array and field pointers shared by the examples. Check which fields answer the request and retain them with `public_read_json_rows` on each ordered document. The save then needs no further arguments. To override the retained selection, supply the address and a selection like this:

```json
{
  "address": "https://books.example/shelf/{{shelf}}",
  "observed_json_rows": {
    "source": { "kind": "json_script", "name": "catalog" },
    "items": "/titles",
    "collection": "books",
    "fields": { "title": "/heading", "year": "/edition/year" }
  }
}
```

`json_script` names an inline application/json script by ID. `json_string_assignment` names a variable assigned a JSON-encoded string. A timestamp field can use `{"pointer":"/startTime","format":"unix_ms"}` or `unix_seconds` to return an ISO date and time. Klura reads the selected fields from every captured row, generates a reader restricted to one document GET and checks the installed result before saving. Export reuses its verified examples offline.

Published amounts can declare a decimal convention and literal units. For example `{"pointer":"/price","format":"decimal_comma","units":["€"]}` reads `€ 275.000,50` as `275000.5`. Use `decimal_point` for a value such as `1,250.5`. A range or descriptive phrase returns `null`. Discovery and the installed reader use the same conversion.

When the script contains several cached lists in an array, a candidate can include `group: {groups: "/queries", key: "/queryKey/0", equals: "offers"}`. Carry that group into `observed_json_rows`. The `items` pointer then starts at the matching group. Each example must have exactly one such group. Different positions in the array are supported.

If you checked the example URLs before opening the last page, a same-session navigation or click can return `ordered_public_read` with the available selections. Reuse that result directly. This reads the session’s existing captures without fetching the pages.

When Chrome delivers a confirmed anonymous HTML navigation as base64, capture decodes valid, explicitly identified UTF-8 before applying redaction and the document size limit. A capture truncated in a previous run still carries its original limit.

For an ordered anonymous read, Chrome can retain a complete HTML response up to 1,000,000 bytes when its request headers confirm an anonymous GET and its address matches the current page on the ordered HTTPS origin. The capture reserves up to 4,000,000 bytes for documents above the usual 262,144-character limit. A recovered session can read fields near the end of these documents from the archive. The usual limits on tool output and the installed package check still apply. Earlier clipped captures keep their original coverage.

The optional `numeric_fields` on a candidate supplies field descriptions you can copy under your requested output names. Klura offers the convention when the spelling in each example distinguishes it. A sole `275.000` leaves the choice open. For a displayed lower or upper price bound, `null_if_present` lists row-relative pointers such as `/price/min`. A non-null bound makes the projected amount null. If you supply a decimal format but omit its units, saving can reuse the units observed for this exact list, field and format across at least two distinct documents. An explicit units list, including an empty list, is preserved. Where available, `numeric_examples` shows up to two rows per input using those same conversions, plus the bound fields observed on that input. This lets you review the numbers from captured pages together. Saving and the installed reader use the same group and format choices.

For a single named input in a document path, the factory also compares the actual path spelling across the ordered examples. If the observed addresses consistently use lowercase ASCII letters for that input, the local strategy and its package encode the path that way. Query arguments retain their original spelling.

If the stored HTML is clipped, call `get_network_log` while the anonymous document is open with `public_read_json_rows: {url, example_index, selection}`. Use the same selection shown under `observed_json_rows` above. Klura reads the selected fields from the open page, ties them to that document request and saves the rows under the ordered input. It returns the row count after writing the checkpoint. After an interruption, `get_network_log` with `session_id: "saved_order"` and the two `public_read_urls` returns the common selection. The installed reader still has to match every example before activation.

A reviewed public browser search can verify a list whose fields come from different pages. Pass `public_read_urls` in the order of the requested inputs and `public_read_rows` to `get_network_log`. The selection names the output collection, one results container, its anchor selector, the URL and label fields, and the JSON-LD pointers expected on each detail. For example, `{"collection":"articles","container":"#results","links":"a.story","url_field":"url","label_field":"headline","detail_fields":{"published":"/datePublished"}}` uses the order of the anchors on the listing. Run the first coverage check with the listing open. During the same discovery session, navigation to another selected listing or a revisit captures its current anchors when the HTML is clipped. If the navigation reports an incomplete observation, check coverage while the page is open. It reads the open page and the capture journal without navigating. Klura first checks whether a captured JSON-LD record identifies the exact linked page and has the selected pointers. If you already identified the script, set `detail_script_index` to its zero-based index to read a complete captured script offline. Record fields with `public_read_fields` when the existing capture cannot supply them. After an interruption the same coverage check accepts `session_id: "saved_order"`.

A `clipped` address in `ordered_read_captures` describes the stored body length. For listing rows, `ordered_row_evidence` checks the original request and response. Whether a document is anonymous is decided by its request alone. Many sites set a cookie on the very first response to a request that carried none, and Klura clears the site's cookies before each ordered navigation, so a cookie the response sets does not make it personal: a document Chrome confirmed as an ordinary GET without credential headers supplies rows, rendered-page observations, a retained `js_eval` reader and JSON-LD field observations (`public_read_fields`) whether or not its response set a cookie. A request that sent a cookie or another credential, redirects, cache responses and older cookie-setting captures without the browser confirmation cannot supply that evidence. The package must still pass its installed read check.

When using a saved platform map, take the path spelling from the most recent observed URL. New graph nodes retain `observed_url` when the visited path had a trailing slash that the grouping key omits. Session-start samples use that spelling. For older records, consult the archived navigation before building an exact path rule. Session query parameters are filtered from both map addresses.

For an ordered anonymous lookup, Chrome may redirect the input URL to another document on the same origin. Klura checkpoints the observed successful landing before returning from `start_session`. After an interruption, `get_network_log` with `session_id: "saved_order"` can show that document. Check which record it describes. Redirects supply no result-field evidence; a cookie the response sets does not by itself refuse it.

One redirect shape is followed. When a site answers the requested document with a single redirect to the same origin, path and query with new query pairs appended (an edge token such as `/search?q=x` → `/search?q=x&edgeauth=…`), the document it reached stands for the requested address: the read's address template is built on the requested address, and the readers and anonymity and clipping checks apply to the document it reached. Capture confirms that document's request headers only when every request of the two-hop chain was credential-free. The exported contract then allows exactly that hop: `max_redirect_hops: 1`, two target requests, and a navigation rule marked `redirect_appended_query`, which replay egress uses to admit only a same-origin, same-path target that keeps every requested pair and appends at most four new keys. Reads whose evidence needed no redirect keep `max_redirect_hops: 0`. A redirect of any other shape (another path or origin, a changed or removed pair, a second hop) is refused, and the evidence names it.

When each search result displays all the requested fields, select them inside its card. For example, use `{"collection":"items","container":"#results","links":"a.title","url_field":"url","label_field":"title","detail_fields":{},"cards":{"row":"li.item","fields":{"price":{"selector":".price"},"authors":{"selector":".author","multiple":true,"optional":true}}}}`. Klura reads the link and fields from the same row and visits only the listing. A required field needs a value on every card. An optional missing field yields an empty string or, for a list, an empty array. Check the same selection against both ordered search inputs before saving it with the observed URL template.

When several inputs use the same public directory, repeat its URL in `public_read_urls` and request `public_read_rows` while the directory is open. For example, set `directory: {row: "li.store", input: "town", match_field: "address", match: "ends_with_words", fields: {address: ".address"}}` when each address ends with its town. Use `equals` for a dedicated town field. Each selected row must contain one matching link and one visible value per named field. Request linked detail fields only when the reviewed GET routes and request limits cover the selected rows.

The checked selection is retained with the session, and a save without a strategy body generates the reader from it. Passing the selection as `observed_rows` overrides the retained one. A first list of labels and links grants one document GET. Adding detail fields requires an existing reviewed anonymous browser contract covering those detail GETs and their request budget. The generator uses the JSON-LD index and field paths observed on the linked documents. An already authored page-script can also be saved with `observed_rows` under its reviewed contract. Every selected row must have matching observations on its own linked URL. An observed detail shared by two results pages can serve both within the same order. The installed read must match the complete rows, including their order. On a mismatch the first differing position appears in the diagnostic and Klura skips the remaining live examples for that capability. Export can reuse the successful verification offline.

For citations printed on a document, set `return_external_links: true` and `detail_fields: {}` in the row selection. Klura can then return the title, publisher text and HTTPS destination from each source row using one GET to the requested document. Public external destinations can include one literal `?post=<UUID>` to identify an entry in a live article. Other queries, fragments, credentials and nondefault ports are rejected. The generated reader accepts the post parameter only if it occurred in the checked examples. The compiled package only needs the document site's navigation permission. For example, a card can use `div[data-testid="citation"]:not([class*="_sponsored"])` to exclude marked promotional rows and `a + span` to select the publisher immediately following its link. Check the selection while each ordered document is open when its captured HTML is clipped.

On an anonymous detail order whose input is a full document link, `start_session.public_document_fields` can list field paths on the open page. For example, use `fields: {id: "/identifier", hours: "/openingHours"}` when those paths describe the requested output. Record the selection with `get_network_log(public_read_fields)` before leaving the page. If you omit the script index, Klura can select the one JSON-LD record containing all requested pointers. If several match, specify the intended index. Only the selected values enter the observation. Repeat the selection on the second ordered document.

When a selected JSON-LD block lacks a requested field, the field tool can identify other blocks on the same page that contain those paths. Use the reported index after checking which record describes the result. This diagnostic saves no field values.

On a public listing, `start_session` and navigation can return `dated_listing_hint` when the captured HTML has several same-origin links wrapping a heading and a date. Inspect the suggested selector on the open page and check that its records match the requested filters. The hint counts distinct observed links and makes no additional site request.

After selecting linked rows, recording a detail with the same fields also returns coverage for the full list of ordered inputs. When every row is observed and the named inputs map unambiguously to the observed addresses, Klura checks whether it can generate the reader locally and returns `suggested_save_arguments`, which shows what a save will derive. Call `save_strategy` with the platform, capability and live session ID. An incomplete review produces a diagnostic while preserving the captured rows.

### Retaining a public read preview

When testing the final public expression with `js_eval`, set `keep_read_draft: true`. To preview only part of a long list, set `result_length` to the number of characters to display. Klura retains the complete expression. If a delayed navigation moves discovery into triage, the reply identifies the new phase. In an anonymous discovery session with one declared capability, a successful record or list preview can return a `read_draft.id`. Klura writes the expression and HTTPS origin to the private working directory before returning. A `verified_expression` discovery note can also retain the latest record-list preview on the same page as a candidate. The private store keeps the five most recent distinct drafts for the capability. For an ordered public read, a page-script plan on the same document identifies the explicitly retained draft. Compare its output with the requested fields and use it for save verification if they match. When both ordered URLs have successful anonymous document captures, the reply can include a document navigation restricted to their shared route. Two document names with a common label and decimal suffix can yield a route such as `/notice-:digits/`. The browser checks the literal label, the digits, the origin, the query keys and the trailing slash before opening the requested URL. The inferred transport tier remains available in the save contract.

When multiple inputs use the same document, pass the input as `js_eval.args`. For example, a calendar reader can use `args.month` and receive `{"month":"2027-02"}`. On the first call, set `keep_read_draft: true`. On the next call, pass the returned `read_draft_id` and a different month in `args`. Both previews use the same source on the open page. In an ordered read, each preview whose `args` equal an ordered example is retained as evidence for that example, and once every example is previewed the page is saved as a fixed address whose reader receives the caller inputs as `args`. The reader returns one list of records with up to 256 rows and 16 fields per row. Every value must occur in the page's captured HTML: in its visible text, in a link, image, time or label attribute (`href` and `src` also count resolved against the page), or in a JSON-LD or JSON data script. Values are non-empty text or integers, so leave a field out of a row where it has no value. The examples must return different rows, and no example may return an empty list. Saving the strategy still runs its package verification.

For a public document reader that returns named text or integer fields, run the expression with `keep_read_draft: true` on the first ordered document. When you run that exact expression again on another ordered URL in the same anonymous session, Klura retains its preview automatically. An explicit `false` skips retention for that call. Klura checks that each field occurs in the complete anonymous HTML and ties the observation to those bytes and that reader. The same holds for an address that carries the input, such as `/calendar/?month=2027-02` for `{"month":"2027-02"}`. The final preview can return `document_example.save_arguments` and a `next_step`. Call `save_strategy` with the platform, capability and session ID; the `save_arguments` show the retained reader ID and the address Klura will derive, such as `{{url}}`. Klura supplies the strategy body, limits navigation to one matching document and verifies the installed package before activation. A complete preview includes a review with the ordered inputs, their observed output fields and the purpose. When resuming the same order, `get_network_log(session_id:"saved_order")` can return both `retained_document_review` and the save arguments from the private archive. Supply the current discovery session ID when saving.

After a restart, call `get_discovery_artifact_field` with the same platform and capability and `field: "read_drafts"`. For an ordered read with an existing reviewed browser contract, give `save_strategy` its `read_draft_id` and the strategy with a single same-origin `js-eval` prerequisite. Omit the prerequisite's `expression`. Klura fills in the original source before running the ordinary checks. The draft records no returned page values. A release still needs examples and successful installed verification.
