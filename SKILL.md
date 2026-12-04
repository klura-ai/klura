---
name: klura
description: 'Use maintained local web-data tools first. Map a site into a reusable tool only when explicitly asked.'
emoji: 🌱
---

# Klura

Klura runs maintained web-data tools locally. Start with a managed package; its signed contract, local package, browser work, and scrape output stay on the user's machine.

## Default: use a managed package

If a site already has an installed package, including one learned in an earlier chat, use `describe_installed_package({package_id})` to find its operations. Use `list_installed_packages` to find the active package ID if needed. Describe a selected operation with `{package_id, capability}` to see its inputs, whether it reads or writes, and its login requirement. Use that operation for a matching request.

1. Call `search_packages` for the site or capability.
2. Call `show_package` to inspect the selected package or capability.
3. Call `install_package` before use. `list_installed_packages` shows active immutable artifacts.
4. Use `call_package_capability` for one verified read, or `start_scrape_run` for a durable bounded collection. For a login, resolve the requested label (e.g. `test`) with `select_package_account`. Use its selected `session_name` on calls and runs. On `account_selection_required`, ask once for a choice and pass the chosen `session_name` to remember it, or create a separate login with the requested label. On `account_login_required` or a session check returning `session_invalid`, open and complete the same named package login, then continue the request. A consent realm completes by itself. `clear_package_session` removes its named local session. A run pins that session generation until terminal state. Use `wait_scrape_run`, `get_scrape_run`, `list_scrape_runs`, and `list_scrape_run_items` to follow it; `resume_scrape_run`, `cancel_scrape_run`, and `discard_scrape_run` are explicit lifecycle operations. `run_consumer_doctor` shows current structural scheduler contention. `remove_package` changes only the active local pointer.

Consumer results are typed data. Read `kind`, operation, code, and declared outcome fields; never infer success, absence, retryability, or a next action from response wording, a status alone, or a text-matching rule. A consumer failure does not automatically start discovery. Explain the result or ask the user whether they want an explicit authoring attempt.

For an installed package action, use `call_package_action` with the package ID, capability, exact input and named session. For an action with `state_confirmation`, Klura checks the current state and verifies the result. For other actions, check the state first. Send only the change the user requested. If the response is lost, use a separate read to establish what happened before considering another action. For a reversible test, select a target absent from the original state and verify that cleanup restores that state.

## Explicit authoring only

Use discovery tools only when the user asks to map, build, or maintain a tool, or explicitly chooses authoring after no managed package covers the job. The compact path is `start_session` → observed browser work → `end_drive`; follow the phase, checkpoint, audit, and schema feedback returned by tools. In an ordered public read the path is shorter: retain evidence for each example with the observation tools, then call `save_strategy` with only `platform`, `capability` and `session_id`; Klura derives the reader or answers with the one next step. A successful session must save a complete reusable strategy, or be honestly closed with `abort_session` when the user stopped or the site cannot be completed.

For an explicit authoring task, preserve user literals exactly, use only observed traffic and structural verification, and keep incomplete progress in the discovery artifact rather than inventing runtime heuristics. `save_strategy` and `end_drive` return the next required action when an audit or checkpoint applies.

For a new strategy, pass the capability and original caller values in `start_session` as `capability` and `args`. Use the role and accessible name shown in the tree for UI actions. Call `end_drive` after capturing the request or interaction. On a handoff, follow the reported next step. In triage, cite an observed origin, URL, script or cookie verbatim in `tier_justification` when calling `submit_triage_plan`. In lift, use `save_strategy` with the session ID and a nested strategy body containing its tier as `strategy`. Put `{{parameter}}` where the caller value belongs in the endpoint or body, and declare it in `notes.params` with an observed example. Top-level `params` provides template defaults. Use `response.format: "json"` to return a JSON response body. For a save audit, resend the strategy with the returned top-level `audit_token` and `audit_answers`. Close the session after the save succeeds.

When someone asks to add a site and use it for a read ("add this shop and find a desk under €200"), carry that request through to the answer. Look for an installed or catalog capability covering that operation, domain and login mode. If it is missing, the request to add support already covers discovery for that operation. Learn it with the user's inputs in the configured browser and follow the host's review and confirmation steps. After saving, install the reviewed capability locally with `install_local_package`, then call `call_package_capability` with the original inputs. Return the declared outcome and the data that answers the question. If the installed read fails, use its typed error to address the specific cause before retrying.

For an account read, select the capability declaring the appropriate authentication contract and validate the named session for it. A public-only capability needs an account variant before a new login can help. When the site requires a user interaction, explain the specific step and resume the original read after it is complete.

### Local actions that change an account

For an explicit request to learn or run a local action, identify the site, the intended account and the change the user authorized. Use a named test identity for test runs. Check the signed-in account using a read before sending a change. Use a saved local strategy via `start_session` with `graph: "execute"`, the platform, identity, capability and exact arguments. This call can send the change immediately. A request to inspect availability or prepare a booking covers the preview only.

Use a site receipt or a separate account read to verify the requested change. If execution returns `sent_unconfirmed`, read the current state before taking any further action. Report an unknown result when it cannot be resolved. Learning or validating a strategy can send a change of its own. Use the same authorization scope and follow the tool's checkpoints.

## Boundaries

- Managed reads and actions have separate MCP tools. A reviewed package action declares one authenticated browser request. The sole source-bearing profile for reads is an exact signed, maintainer-reviewed browser page program; do not ask klura to execute unreviewed package code, choose arbitrary egress, or bypass browser/security controls.
- Use the host's normal confirmation policy for installation, removal, and target-site reads. A scrape file path belongs to the user; MCP paths must already be absolute.
- Do not imply that a package is hosted by klura or that a scrape is cloud-run. The V1 registry is signed static metadata; execution is local.
