# Remote viewer and credential resolution

The remote viewer is one of several possible resolution targets for the interruption framework (see [interruptions.md](interruptions.md)). It opens a tunneled, live view of the daemon's browser so the user can complete whatever the runtime can't — CAPTCHAs, logins, 2FA, QR scans, ToS click-throughs — without the site ever seeing an IP that differs from the daemon's.

## When the viewer fires

When the agent sees a login form, CAPTCHA, or 2FA prompt, it can list the registered interruption handlers and choose one by name. A handler may request a viewer handover. When the runtime detects a failed recorded step or an expired session, it dispatches the typed checkpoint directly. The default checkpoint handler opens the viewer and returns its URL. See [interruptions](interruptions.md) and [checkpoints](checkpoints.md).

The agent can also open the viewer directly with `start_remote_session(sessionId, prompt)`. `wait_for_remote(sessionId, timeout?)` waits for the operator to click Done, and `stop_remote_session(sessionId)` closes the viewer. These tools subscribe to the viewer's lifecycle events.

## Credential resolution

The built-in `credential-autofill` interruption handler opens the viewer for the current session. The operator signs in to the selected account and clicks Done. For automated sign-in, run a saved login with a secret reference to the account’s vault entry.

Credentials themselves are handled through two mechanisms:

**Identities** (`~/.klura/identities.json`): Non-secret per-platform PII (email, username). Set once, auto-filled into `{{email}}`, `{{username}}` placeholders during execution. The LLM never needs to re-ask. See [identities-and-device.md](identities-and-device.md).

**Secret resolvers** (`~/.klura/config.json` `secrets` section): Shell-command templates that resolve `{{secret:scheme:ref}}` placeholders at execution time. The password never enters the LLM's context. Users configure resolvers for their password manager CLI (`op`, `bw`, `pass`, `security`, etc.).

**Resolution order** for each `{{placeholder}}` in a strategy:

1. Explicit `args` from `execute()` call
2. Fields from the selected platform identity. A missing named identity supplies no fields.
3. `{{secret:scheme:ref}}` shell-command resolver
4. Unresolved — left as `{{placeholder}}`

When `execute` returns `needs_reauth`, renew the selected account session and retry the original operation. The user can sign in through the viewer. For automated reauthentication, run the platform’s saved `login` capability with its configured secret resolver. See [authentication flow](credentials.md#authentication-flow).

## Remote session lifecycle

A remote session is the tunneled, interactive view of the daemon's browser. Lifecycle:

1. **Open.** A handler that opens the viewer returns a `viewer_url`, or the agent opens it directly with `start_remote_session(sessionId, prompt)`.
2. **Operator connects.** The user opens the URL on any device. The daemon's browser is already driving the target site — the operator sees real cursor, real pixels, and the prompt overlaid at the top of the viewer.
3. **Operator signals done.** Clicking Done fires a lifecycle event the runtime is subscribed to; `wait_for_remote` returns.
4. **Runtime resumes.** The LLM continues automating via the daemon's API while the viewer-side session lingers until `stop_remote_session` is called or the session closes.

The target site sees the daemon's browser throughout — no IP mismatch, no fingerprint rotation. Both paths (LLM via daemon API, human via viewer) can be active simultaneously; they're independent mutations of the same underlying browser.

The viewer is `runtime/src/remote/viewer.ts` — a CDP screencast piped to mobile-friendly JPEG-over-WebSocket clients. It works with or without `pool.headful`; the flag only decides whether a local Chromium window also appears on the host. Cloudflared tunnels the viewer to the internet when `tunnel.mode: 'cloudflared'`.

### Multi-tab / popups

When a session has tracked sub-pages (popups, `target=_blank` tabs, OAuth consent windows — see [popups.md](popups.md)), the viewer renders a tab strip across the top of the canvas with one button per page (`main` plus each `popup-N`). Clicking a tab sends a `switch_page` control message; the server changes which page the screencast streams from and rebinds the focus listener so the mobile-keyboard shadow input follows. Closed popups stay in the strip with strikethrough styling so the operator can see the popup id never reuses. Single-page sessions don't show the strip at all — the layout is identical to the historical viewer.

Touch dispatch (mobile-emulated sessions) currently routes through a session-scoped CDP client that targets the main page only; when the active tab is a popup the viewer falls back to mouse events so the click still lands.

## Autonomous runs without a human

An integration can register a named interruption handler for the agent to select. For runtime-detected checkpoints, the most recently registered handler claiming the checkpoint kind handles the event. Tests can supply fixture handlers through either registry. See [interruptions](interruptions.md) and [checkpoints](checkpoints.md).
