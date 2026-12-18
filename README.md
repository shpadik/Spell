# Viktor Router

A private **Chat** and **Jobs** for one Viktor workspace. Sign in at `/`, pick a project, check its workspace’s credit pools and start a job above the chat. ☰ opens chats, recent jobs and the Context Bus. ⚙ opens Settings. There are no separate dashboard or settings pages: `/chat` redirects to `/`, while `/dashboard` and a browser visit to `/settings` redirect to `/#settings`. The look is the pearl “viktor-router-look” preview, copied 1:1 (tokens, background image, sheets, aura slider). Plain Cloudflare Worker + D1; no framework or install step. Main auto-deploys: review the pull request and its checks before merging.

## Shared GitHub coding access

See [plain-English setup, credential comparison, owner gates and safe test-running
steps](SHARED_GITHUB_CODING.md). This extends the merged read-only foundation:
one optional fine-grained `ROUTER_GITHUB_TOKEN` Worker secret enables bounded
working-branch coding for every ordinary owner chat, with all/selected repo
policy, exact destination/model consent, and one-use owner approval for merges
and isolated test runs. No token field, automatic deployment or live access.
The historical App-only instructions below remain for the **read-only option**;
they do not describe the new PAT coding path.

## GitHub files: one owner connection for ordinary chats

Settings → Connections connects Router directly to an official private GitHub
App. Approve **selected repositories and exact saved trusted Viktor endpoints
together**, including explicit consent to share requested repository data with
the models behind those endpoints. Existing and new ordinary owner chats inherit
that connection; there is no per-chat grant, private file viewer or manual
integration/counterpart installation. The existing GitHub/Cloudflare metadata
bridge is separate and unchanged.

**This change does not perform a live App installation, configure secrets,
deploy or merge.** Offline fixtures are not proof of live access.

### Separate operator preparation (requires separate live approval)

An authorized operator must provision the following outside Router:

1. Create an official **private GitHub App** for the intended owner/account.
   Disable webhooks. Give it only **Repository Contents: read-only** and
   **Metadata: read-only**, with no other repository, organization or account
   permissions. Router rejects suspended installations and extra/write scopes.
2. Set the App's **Setup URL** to `https://ROUTER/api/github/setup`, replacing
   `ROUTER` with this Router's public host. This is an installation setup return,
   not an OAuth user-authorization callback or webhook receiver.
3. Obtain the App ID and slug. Generate its private key in GitHub and keep it in
   the operator's approved secret workflow. Convert the downloaded RSA PEM to
   **unencrypted PKCS#8** locally if necessary:
   `openssl pkcs8 -topk8 -nocrypt -in app-private-key.pem -out app-private-key.pkcs8.pem`.
   Secure/delete temporary files under the operator's key policy.
4. With separate permission to configure the live Worker, provision server-side
   **`ROUTER_GITHUB_APP_ID`** (decimal string),
   **`ROUTER_GITHUB_PRIVATE_KEY`** (PKCS#8 PEM) and
   **`ROUTER_GITHUB_APP_SLUG`**. Optionally set
   **`ROUTER_GITHUB_INSTALLATION_ID`** (decimal string) to pin an already prepared
   installation; Router rejects any other installation when pinned. Keep values
   out of `wrangler.jsonc`, source, logs and chat. Never paste GitHub tokens or
   credentials into Router.
5. Install using **Only select repositories**, never All repositories. Router
   supports **1–100** repositories in the installation. Installation can happen
   through the owner's browser flow below or be prepared separately for the
   pinned-installation flow. Organization approval remains with its administrator.

Router has no App-registration/admin API. The existing
`ROUTER_INTEGRATION_SOURCES` registry and metadata-action approvals are unchanged;
they are not the authorization mechanism for this direct App file connection.

### Owner flow after approved provisioning/deployment

1. Sign in with Router's private owner account. Legacy shared sessions and
   integration owner keys cannot approve this connection.
2. In Settings → Connections, start GitHub setup. Router returns a browser
   installation link with **one-use state bound to the owner session, Router
   origin and App configuration**, expiring after ten minutes. Return through
   `/api/github/setup` to review the discovered installation. An optional
   operator-pinned preinstallation can instead be prepared for review.
3. Review the selected repositories and choose the exact saved trusted
   destinations. Eligible destinations are enabled/confirmed saved primary or
   pool endpoints on `https://api.viktor.com/api/triggers/in/webhook/...?token=...`.
   Approval binds each endpoint's saved URL, including its token, by hash. A
   saved endpoint alone is not consent. Explicitly approve sharing requested
   repository data with its models before connecting.
4. Ask a repository question in any ordinary owner chat routed to an approved
   endpoint. The backend adds the selected-repository instructions. When context
   is unnecessary the model answers normally. When it needs repository data,
   it returns **only one fenced `router_github` JSON block** through the ordinary
   answer callback, for example:

   ````text
   ```router_github
   {"requests":[{"action":"list_directory","repository":"OWNER/REPO","path":"","ref":""}]}
   ```
   ````

   `read_file` uses an exact file path; `list_directory` discovers paths without
   reading contents. Empty `ref` uses the selected repository's default branch.
   Router validates the request, fetches from GitHub server-side, and continues
   the same ordinary `chat.message` flow with untrusted context and a rotated
   answer callback. Models receive no GitHub credentials or provider-read URL.
5. **Jobs, role runs and failover do not receive these provider reads.**
   GitHub-derived saved replies are filtered from those outbound contexts and
   from destinations or connection generations that are not approved.

### Read limits, saved answers and revocation

- Requests are limited to **3 per round, 3 rounds and 128 KiB of serialized
  fetched context per turn**. Directory results expose at most **80** regular
  file/directory entries and report truncation. Only regular UTF-8 files up to
  **64 KiB** are read; symlinks (including intermediate paths), submodules and
  binary files are rejected. Paths have at most 20 segments. Oversized GitHub
  JSON/tree responses (>256 KiB) fail closed.
- Every resource read resolves its ref to an immutable commit and verifies the
  repository identity and Git tree modes. Router uses only fixed
  `api.github.com` endpoints, refuses redirects, and issues short-lived
  installation tokens restricted to Contents/Metadata read and the requested
  repository. Tokens stay server-side; no writes or arbitrary API proxy.
- Fetched file contexts are **ephemeral**, not stored as conversation messages.
  They are nevertheless disclosed to the approved endpoint/model. **Final
  derived answers are saved in chat history and tagged with the connection
  generation** for later filtering. Do not treat this as a private local viewer
  or a guarantee that source text cannot appear in an answer.
- Disconnect invalidates the connection and pending setup. Reconnection creates
  a new generation. Endpoint replacement/token rotation, App configuration or
  owner-policy changes require renewed approval for the affected scope.
  Changing GitHub repository selections requires explicit review/reconnection;
  added repositories do not silently enter the saved selection.
- Active owner session, active chat turn, destination binding and connection
  generation are rechecked during reads and before delivery. Disconnect,
  logout/session expiry or changed authority stops delayed continuation.
  Provider permissions/suspension are verified on reads.
- **Revocation cannot undo disclosures already sent or erase saved derived
  answers.** Filtering future replay does not retract what a model or endpoint
  already received. Disconnect does not uninstall the App; manage/revoke its
  installation separately in GitHub. Already issued short-lived tokens expire
  there. No installation, deployment or merge is performed by a chat read.

### Offline verification

Use Node 22 and the commands in `.github/workflows/ci.yml`; do not infer a fixed
test count. Current CI includes these GitHub checks:

```sh
node --check github-chat.mjs
node --check github-connection.mjs
node --check test/github-fixture.mjs
node --check test/workerd-github.cjs
node --check test/ui-github-connection.cjs
node --test test/github-connection.test.mjs
npm install --prefix "$RUNNER_TEMP/router-workerd" miniflare@5.20261208.1 esbuild@0.28.2
WORKERD_TEST_MODULES="$RUNNER_TEMP/router-workerd/node_modules" node test/workerd-github.cjs
npm install --prefix "$RUNNER_TEMP/router-browser" playwright@1.58.2
"$RUNNER_TEMP/router-browser/node_modules/.bin/playwright" install --with-deps chromium
PLAYWRIGHT_MODULE="$RUNNER_TEMP/router-browser/node_modules/playwright" node test/ui-github-connection.cjs
```

CI runs the unit test alongside the wider Worker/chat suite. These offline fixture commands do not prove a live installation,
private repository read or deployed owner walkthrough. `PREVIEW_GITHUB=1 PREVIEW_WORKSPACE=1` is dev-server-only,
invented App/repository data, never a production bypass.

## One private owner: email and password

There is **one private owner account**, with email + password and an optional editable display name. No public signup, additional accounts, OTP service, mail sending, Cloudflare Access or other identity-provider dependency. Email is the local sign-in identifier, **not** proof of mailbox ownership and not a provider grant. Change the display name in **Settings → Account**; it is rendered as text. Changing the email is deliberately not a public profile action.

### Private setup / migration (operator preparation required)

1. An authorized operator creates a random **256-bit setup key** in a password manager and privately gives it to the sole intended owner. Do not put it in source, shell arguments/history, a URL, logs or chat. No actual key is generated or configured by this change.
2. Compute its SHA-256 locally using hidden input (prints only the hash):

   ```sh
   python3 -c 'import getpass,hashlib; key=getpass.getpass("Private setup key: "); assert 32 <= len(key) <= 256; print(hashlib.sha256(key.encode()).hexdigest())'
   ```

3. With separate approval for live configuration, install only that lowercase 64-hex digest as the **server secret `ROUTER_OWNER_SETUP_KEY_SHA256`** using the approved Cloudflare secret workflow. Never add the actual key or a personal email to `wrangler.jsonc`. Before enabling setup, ensure only the intended owner has the key; it is the provisioning authority.
4. Visit `/`. For a fresh database, supply the private setup key, email, optional name and confirmed new password. On an existing password/PIN installation, **also prove the existing credential** on the private migration form. A remembered/shared cookie alone cannot claim ownership. Existing Chat, links, jobs, files, credits and settings are not cleared.
5. A successful claim atomically pins the one email, rotates the credential/cookie and revokes every old shared session. A second claim cannot replace the owner, even with the same setup key. Remove the setup-hash secret after success as housekeeping; the database owner record already prevents reuse. There is no public reset or first-visitor claim.

Until the operator enables private setup, new installations fail closed instead of letting the first visitor claim them. On legacy installations, existing credentials/cookies remain legacy, never silently elevated; the updated UI asks for private migration. Legacy API compatibility does not grant the new owner role. The old `/auth/migrate` alias additionally requires the setup key and old credential, and keeps its unexpired-session/CAS guard. Normal owner login needs only email + password, never the setup key again.

### Secure handoff for the owner (no command line)

- **Operator:** first verify the intended recipient through your existing trusted channel. Put the random setup key in a password-manager item shared only with that person, with a short expiry/revoke plan. Give them the ordinary Router home address separately. Do not embed the key in a link/QR code, email it in plaintext, or paste it into this conversation. Installing its digest is a separate approved server configuration task, not something the owner must do.
- **Owner:** open the ordinary site address. The one-time screen says **Set up your owner account** (or **Make your account private** for an existing workspace). Copy the private setup key from that password-manager item, enter your email, optional display name and a new unique password. On an existing workspace also enter the current workspace password/code. Select **Create owner account** / **Save private owner account**. You should land in Chat; approved tools use that same login. No email code will arrive.
- **After success:** check Settings → Account shows the intended email, save the new login in your password manager, and tell the operator setup succeeded without sending any key/password. The operator removes the setup-hash secret and revokes/deletes the shared setup item. Future visits need only email and password. If the page says **Private setup required**, do not try to claim it or send a password in chat; the operator has not enabled the private handoff yet.

### Sessions, passwords and recovery

Owner login automatically unlocks the already-approved **Connected tools** in Chat and Settings: no second Owner Tools key prompt. Provider identity/source/resource/action allowlists, deterministic counterpart, callback capabilities and separate activation remain mandatory. Signing in does not connect a provider or activate a webhook. Legacy API clients may still use their separately configured integration key before private migration; that key cannot bypass a configured private owner account.

Passwords remain NFC/whitespace-normalized, salted PBKDF2-SHA-256 (10,000 iterations, existing version 1) hashes. Use a unique randomly generated password of at least eight characters in a password manager. **This inherited work factor is low by modern standards** and retained for the documented Workers Free CPU constraint; raising it requires a versioned migration and measured plan/CPU checks. No plaintext password, setup key or bearer token is stored in JavaScript storage or returned by the API.

A random HttpOnly, SameSite=Lax cookie (Secure on public HTTP/HTTPS; omitted only for loopback HTTP fixtures) remembers up to five browsers for up to 400 days. The sixth evicts the oldest. **Sign out** ends this browser; **Settings → Account → Sign out everywhere** revokes all; changing the password requires the current password and revokes other browsers. Email and password failures share the five-attempt/minute credential lockout. Existing password/PIN data is never anonymously reset. Operator recovery is explicitly authorized and must account for both auth/session tables; removing an owner record does **not** make setup public without a private setup key.

Settings remains the ⚙ sheet, also reachable from ☰, `/#settings`, `/dashboard` and browser visits to `/settings`. Password-manager fields use the email as `autocomplete=username`, with current/new-password fields and a successful same-origin navigation. Browser-specific password-manager behavior still needs a signed-in-device check. Callback routes continue to authenticate independently with their existing expiring capabilities, not browser credentials.

## Connect Chat inside the site

1. Sign in (you land in Chat), then **Connect Viktor**, or use **⚙ Settings → Connections → Viktor connection → Chat webhook link** (the same connection sheet).
2. Paste the full tokenized link from the webhook setup page in **your own Viktor workspace**: `https://api.viktor.com/api/triggers/in/webhook/<slug>?token=<token>`.
3. Save. The input clears immediately. The singleton connection is stored server-side in D1 `router_chat_connection`, never shown back in full. No Cloudflare Secret is needed for the new Chat tab. Replace it by pasting a new link, or disconnect it.

The browser necessarily handles the link while you paste/submit it; HTTPS and the signed-in session protect that transfer. It is **not** recoverable through the UI or browser API afterward. It remains readable to the Cloudflare/D1 operator and backups; this is not application-level encryption at rest. Never commit the link, put it in an issue, or send it to chat. Saving validates its exact HTTPS Viktor inbound-webhook host/path/token shape but deliberately makes **no network call or paid run**. A saved connection is not a successful live delivery test.

Only one chat webhook slot exists for Chat: no workspace pooling across accounts, provider fallback, OpenRouter keys or model-provider requests. **Jobs** (below) may fail over to add-on endpoints the owner has explicitly confirmed are in this same Viktor workspace; credits are never pooled across accounts. Add-on and standby-backup URLs still block `viktor.com` and all its subdomains; the dedicated chat connection is a separate slot that intentionally accepts Viktor's inbound URL.

Without a connection, Chat explains what is missing and disables sending. Credits and Settings continue working. All browser chat routes require the same active session and same-origin protection as Settings.

## Chat behavior and truthful limits

- Completed replies show **Worked for …** above the answer when measured timing is available. This is Router-observed wall time from accepting the message to its final callback, including delivery/waiting, not model CPU time. It is saved with each reply and survives reload; older replies without timing show no invented duration.
- Hold a chat for a moment, use its **⋯** button, press **Delete** or **Shift+F10** to open the same confirmation. Cancel/Escape keeps it. Only **Delete chat** sends the authenticated delete; job files stay and a remote task may continue. Scrolling/cancelling a touch does not delete or switch chats.


- Past chats are in the ☰ slide-in menu at every width, alongside New chat, Projects & Context Bus, Recent jobs, Credits & settings, Viktor connection and Lock. The URL fragment remembers the opened chat across reload; messages, passwords, links and attachments are not saved in localStorage.
- `chat-models.json` mirrors the actual Viktor webhook-handler configuration: **14 models / 67 exact model-effort pairs**. This is a checked-in handler catalog, not a live provider catalog. Update the handlers and this file together. Unsupported pairs are rejected rather than silently substituted.
- The picker follows the pearl preview: glass message box with plus, model chip and iridescent send; a Model sheet with the preview's WebGL aura slider (Helix) for Balanced / Smart / Ultra, Custom model and a pearl effort track (the preview's still slider on a native range). Four-stop models have no Max. Only documented recommendations are marked; the recommended setting gets a subtle halo. Other levels grow in animation intensity; reduced motion disables animations. Balanced / Smart / Ultra presets select exact supported model/effort pairs. The grouped, searchable model list uses bundled provider logos, relative price marks and fast flags from the references (not live pricing/speed guarantees). Search never changes the chosen model until a row is selected. Unsupported “Not recommended” models are omitted rather than offered as broken choices. The microphone now supports browser speech-to-text (Chrome on Android): tap to dictate, tap again to stop, review the words in your draft, then send. No audio goes to Viktor or the chat webhook. The browser may send audio to its speech-service provider; a visible note explains this before recording. HTTPS, microphone permission, a supported device language and a reachable browser speech service are required. Unsupported browsers retain typing and show a clear explanation. Recognition is single-utterance, not a background/continuous recorder; silence may end it automatically.
- The native phone picker supplies Photos/Google Photos/Files where the device offers them. There is no Google Photos API. Normal multi-MB phone photos are prepared **on the device**: a smaller JPEG copy (at most 1,280 pixels on the longest edge, quality/dimensions reduced further as needed) is attached automatically with a preview. The original is unchanged and never uploaded. JPEG/PNG/WebP/AVIF and browser-decodable HEIC/HEIF are accepted; unsupported decoding gets a plain JPEG/PNG suggestion. Up to **three photos or plain-text/code files, 100 KB total after preparation** are sent conservatively while the real webhook body limit is unverified. A single photo targets at most 80 KB, reserving space for text/other files; simultaneous photos share the remaining allowance. This keeps base64 overhead around 134 KB plus JSON, within the conservative attachment transport allowance. Very large originals (>40 MB or >60 megapixels) are refused for device-memory safety. PDFs are not supported. There is no Router character/byte cap on ordinary text messages; actual platform and webhook transport limits still apply. These are attachment/request-safety bounds, not generation or usage allowances.
- Every send saves a user message and job, returns **202**, and dispatches one webhook through `waitUntil`. The full conversation is replayed oldest first, with attachments on the newest message only. Prior plans and reasoning summaries are not replayed. A reload resumes polling without resending. One in-flight message per conversation preserves ordering; distinct chats are unrestricted.
- Runs use **Viktor credits and Viktor's limits**. There are **no site rate/day/spending caps, output-token budgets, answer-length caps or conversation-message-count limits**. The site does not truncate answers. Answer content is chunked in D1 to avoid a single-value size ceiling. Chats load in pages of 50 with **Load older chats**, so older conversations remain reachable with no creation or navigation count cap. Data is retained until deleted.
- This is asynchronous, **not token streaming**. Runs can take minutes, especially with high effort. The answer and optional **Reasoning summary** arrive together when the agent finishes. The summary is a short agent-written account, not raw or live model thinking. Answers are rendered safely as text; Markdown syntax is preserved but not interpreted.
- Chat messages have no automatic resends/retries: uncertain webhook delivery remains waiting because another send could charge twice. (Jobs with Persistent Mode on are the one exception: one idempotent retry with the same `job_id` and capability, see below.) Explicit non-2xx refusal becomes an error. The **15-second deadline is only webhook delivery**, not generation. Stop waiting cannot cancel/refund Viktor; it ignores late replies. Deleting a chat also ignores late replies.
- Each message gets a random, one-message callback capability; only its SHA-256 hash is stored. Duplicate/concurrent callbacks acknowledge without rewriting. The token expires after **24 hours for security**, not as a model output budget. Completed-job metadata is pruned after its retention window on API access.
- D1 chat tables retain titles, messages, plans, attachment data and summaries until deletion; operator backups may retain deleted data. Viktor retains webhook event payloads for **at least 14 days**. Deleting here cannot delete those Viktor files.
- The Chat composer uses `mode:"viktor"`, `planning:false` for every model. **Plan first** is a Jobs setting, not a Chat switch. The workspace handler, not the browser, enforces tool permissions.
- A returned **Plan** and **Reasoning summary** appear as collapsed disclosure rows above the answer (tap to expand) and survive reload/history. It arrives with the completed reply, not as a live progress feed. Plans and reasoning are displayed as safe plain text, preserving Markdown syntax without interpreting HTML, and are not replayed as instructions in later messages. Plans are chunked in D1 like answers, without a new app length limit.
- Saved advanced routing/memory/retry/timeout settings do **not** affect Chat.

**No app caps does not mean an unlimited platform.** Workers Free CPU/request quotas, webhook payload limits, D1 storage/query/batch limits, browser memory and Viktor credits/model availability still apply. Very large threads or answers can hit those platform limits; high-volume/large-output load testing has not been done. A password holder can spend your Viktor credits without an added site spending cap.

## Webhook and callback contract

The single webhook receives:

```json
{
  "kind": "chat.message",
  "job_id": "<message UUID>",
  "model": "<exact catalog id>",
  "effort": "high",
  "mode": "basic",
  "planning": false,
  "messages": [{"role": "user", "content": "Hello"}],
  "attachments": [{"name": "notes.txt", "type": "text/plain", "data_base64": "..."}],
  "callback_url": "https://viktor-router.<account>.workers.dev/api/chat/callback/<UUID>?token=<one-message capability>"
}
```

`mode` is `basic` or `viktor` (omitted means `basic`); `planning` is a boolean (omitted means `false`). Unknown modes and non-boolean planning values are rejected. Both choices apply per message, independently of model/effort. `attachments` is optional and newest-only. The tokenized **inbound webhook URL itself is never included in the event**, nor is any reusable callback secret. Handlers POST once, with safe duplicate retries, to the supplied callback:

```json
{"job_id":"<UUID>","status":"done","answer":"<Markdown text>","reasoning":"<short written summary>"}
```

The callback may also include an optional `"plan": "<Markdown string>"`; the handler returns it when planning was requested. It is validated, stored separately from the answer, and returned in history. Older callbacks without `plan` continue to work. `status` may be `error`. The new callback route is cookie-free, capability-authenticated and message-scoped. Callback origin must match `https://([a-z0-9]+-)?viktor-router.<account>.workers.dev`; optional version prefixes work for previews. Custom domains need coordinated handler/Worker changes before Chat works there. The localhost exception exists only under the explicit test-server fixture flag.

## Settings

**Persistent Mode** sits above three mobile tabs. Changes to job defaults stay in a draft across tabs. Dots mark unsaved changes; **Save changes** writes only the changed fields to `/api/settings`. **Discard** restores the saved values. Closing the sheet with a draft asks before discarding it.

- **Credits**: connect or refresh workspace credits, inspect Pool status & runway, protect top-up, and set credit floors and the default job limit.
- **Jobs**: Persistent Mode, plan first, scope lock, context attachment, memory tier, default objective and a shortcut to Jobs & Context Bus.
- **Connections**: primary Chat connection, same-workspace endpoints, failover, delivery timeout and tool integrations. Batch-pasted links start unconfirmed.\n- **Account**: password change, remembered browsers, Lock and Sign out everywhere. Expand Diagnostics for source/freshness, eligible endpoints and job status.

Account, endpoint and connection actions take effect independently of the draft. Legacy routing preferences for the parked pipeline stay out of the UI.

## Dashboard and paused legacy pipeline

Credits live in Settings. Manual credit bookkeeping is retired. Saved webhook links contain no editable credit amount. The server detects Viktor only from a parsed HTTPS `api.viktor.com/api/triggers/in/webhook/<id>` URL shape (not a substring or network probe); other links show “Unknown provider”. Provider detection is not billing authentication. Without a verified bridge or authorized server billing source, credit balances and usage show **Unavailable**, never an invented zero. Historical manual D1 amounts remain safely stored for rollback but are not returned, summed, or used. `POST /webhooks` rejects any `credits` field; the old credit-edit `PATCH` returns 410 without mutation.

`GET /credits` returns separate `balance` and `usage` objects with `status`, nullable `value`, `scope`, `source`, `updated_at`, and `reason`. With no authorized billing source these fields are unavailable/null; deprecated numeric `total`, `remaining`, `used`, and `per_job` are null. Historical `completed_jobs` is a count only, not a spend estimate. The UI requires a sourced, timestamped metric before displaying a value, labels failed refreshes stale, and hides the old invented grant meter.

### Optional billing adapter — no live credential connected

Viktor’s [public API](https://viktor.com/docs/public-api) supports `GET https://api.viktor.com/api/public/v1/credits` (`total_credits` = remaining workspace balance), and `/usage/summary` or `/usage/daily` (`total_credits` = workspace consumption for the selected reporting window). These require a separate server-side API credential with `usage:read`: a team key, or a personal key owned by a current workspace admin. The incoming webhook token does **not** grant this access. No API key is installed and no background polling routine is added here. The optional adapter reads `VIKTOR_BILLING_API_KEY` from server-only environment secret storage. On authenticated dashboard reads it fetches only these two fixed API endpoints, with GET, no redirects, a 4-second deadline, a 64 KiB response limit, and a 60-second per-isolate cache (at least 30 seconds before retry after failure; longer provider Retry-After is honored). Cache is ephemeral; cold starts can refetch. Last successful values become explicitly stale on failure, never zero. Key rotation/removal clears prior-account data. This shared-password app exposes the connected workspace balance to every signed-in password holder: authorizing that viewer scope is required before installing a key. The key is a separate workspace connection, not derived from or automatically matched to any saved webhook; the operator must verify the intended workspace.

Before an authorized deployment, verify the key identity/scopes and the shared-password viewer scope. The optional adapter already bounds requests and returns source/update time with explicit stale/error states; it does not retry provider failures immediately. Production authentication and billing responses remain untested without an authorized key. Workspace usage must not be presented as this webhook’s or message’s cost; the public run schema does not establish a per-webhook cost field. Latest reported balance is not a guarantee of fully settled real-time billing. The working Chat token/callback contract is unchanged.

Only masked `host/…` labels are returned; private-provider hosts show `Private link`. The existing HEAD-only reachability check remains separate from pure provider detection. Add/remove has no app-level link-count cap.

The add-on and backup checker still do one manual-redirect **HEAD** with a 900 ms deadline; no POST, GET, job, retry or redirect-follow. Timely statuses below 500 are reachability answers, not proof of ownership. URL credentials and IP/local hostnames are refused, and a redirect response is never followed. Network/D1 scheduling can add elapsed time. Saved add-on/backup links are never used for Chat. Add-on links become Job pool endpoints only after the owner confirms them as same-workspace endpoints (`/api/pool/endpoints`); standby backup slots are never sent work.

`CHAT_ENABLED=false` continues to park only the **legacy** `/run`, `/callback`, `/job/*`, `/memory/clear` pipeline. Its production logic, old mode orchestration, context and credit accounting remain untouched. That old implementation still refers to `env.VIKTOR_WEBHOOK_URL` and `env.CALLBACK_SECRET`; the new Chat tab neither reads them nor needs them. Re-enabling the old pipeline is a separate change. Its old prompt/result bounds do not apply to the new chat.

## Routes

| Route | Protection / behavior |
| --- | --- |
| `GET /` | The one public shell (sign-in, chat, Settings sheet), no secrets; actual data requires the session. |
| `GET /dashboard`, browser `GET /settings` | Old pages: `302` to `/#settings` (the Settings sheet). |
| `GET /chat` | Old Chat address: `302` to `/`, query kept; the browser keeps the `#chat-id`. |
| `GET /auth/status` | Configured/authenticated/legacy-upgrade state; no hashes or tokens. |
| `POST /auth/setup` | Private first claim only: `{setup_key,email,password,confirm_password,display_name?}`; requires the configured server-side setup digest. |
| `POST /auth/claim-owner` | Private legacy claim: setup key, account fields and existing `current_password` / `legacy_pin` proof; preserves data and revokes shared sessions. |
| `POST /auth/login` | Private owner: `{email,password}`. Legacy `{password}` / `{legacy_pin}` compatibility never confers the private-owner role. |
| `POST /auth/migrate` | Legacy-session alias for private claim; also requires setup key and existing credential proof, plus its unexpired-session guard. |
| `POST /auth/profile` | Private owner session + same-origin JSON; editable `{display_name}` only. |
| `POST /auth/logout` | Invalidates only the current session, not a newer device. |
| `/credits`, `/webhooks`, `/settings` (fetch) | Existing protected JSON APIs used by the Settings sheet; retired `change_pin` refuses with 410. |
| `GET /api/chat/status`, `/models` | Protected connection status and configured exact catalog. |
| `GET/POST/DELETE /api/chat/connection` | Protected singleton write-only connection. No full URL in responses. |
| `GET /api/chat/threads`, `GET/DELETE /api/chat/threads/:id` | Protected history and deletion. |
| `POST /api/chat/send` | Protected persisted asynchronous send. |
| `GET /api/chat/jobs/:id`, `POST /api/chat/jobs/:id/cancel` | Protected polling / stop waiting. |
| `POST /api/chat/callback/:id?token=...` | One-message capability; no session/origin required. |
| `GET/POST /api/settings` | Extended settings (the `/settings` fields plus Jobs, pool and context-bus controls), strict validation. `/settings` is unchanged. |
| `GET/POST /api/projects`, `PATCH/DELETE /api/projects/:id` | Projects (pinned objective, memory tier, scope lock, primary endpoint, failover). |
| `GET/DELETE /api/projects/:id/context-bus` | Read or clear a project's zero-credit handoff packets. |
| `GET/POST /api/jobs`, `GET /api/jobs/:id`, `POST /api/jobs/:id/resume`, `POST /api/jobs/:id/cancel` | Persistent Jobs; reads also reattach interrupted jobs. |
| `GET/POST /api/pool/endpoints`, `PATCH/DELETE /api/pool/endpoints/:id` | Pool endpoints: masked labels only, same-workspace confirmation required. |
| `POST /api/pool/sync`, `GET /api/pool/status` | Cooldown-respecting credit refresh and freshness-labelled guardrail status. |
| Legacy `/run`, `/callback`, `/job/*`, `/memory/clear` | Paused / 503 unchanged. |

Every `/api/projects`, `/api/jobs`, `/api/pool` and `/api/settings` request (reads included) needs the signed-in session and a same-origin request.

## Development and verification

Node 22, built-in `node:sqlite`, no install step:

```sh
node --test test/chat.test.mjs
node --test test/worker.test.mjs test/chat.test.mjs test/password.test.mjs test/keyless-billing.test.mjs test/router-jobs.test.mjs
node --check worker.js && node --check webhook-chat.js
# Actual workerd + local D1, fail-closed synthetic outbound service:
npm install --prefix /tmp/router-workerd miniflare@5.20261208.1 esbuild@0.28.2
WORKERD_TEST_MODULES=/tmp/router-workerd/node_modules node test/workerd-chat.cjs
WORKERD_TEST_MODULES=/tmp/router-workerd/node_modules node test/workerd-billing.cjs
WORKERD_TEST_MODULES=/tmp/router-workerd/node_modules node test/workerd-jobs.cjs
node test/dev-server.mjs
# Explicit local asynchronous webhook/callback fixture, never a paid agent:
PREVIEW_WORKSPACE=1 PORT=8788 node test/dev-server.mjs
# Playwright + Chromium installed outside this dependency-free repository:
PLAYWRIGHT_MODULE=/path/to/playwright node test/ui-home.cjs   # chat-first home, sign-in, old addresses
PLAYWRIGHT_MODULE=/path/to/playwright node test/ui-jobs.cjs   # Worker + SQLite, synthetic callbacks, no outside requests
PLAYWRIGHT_MODULE=/path/to/playwright node test/ui-settings.cjs "$PWD" /tmp/router-sessions
PLAYWRIGHT_MODULE=/path/to/playwright node test/ui-chat.cjs
PLAYWRIGHT_MODULE=/path/to/playwright node test/ui-speech.cjs
PLAYWRIGHT_MODULE=/path/to/playwright node test/ui-modes.cjs
npx --yes wrangler deploy --dry-run --outdir /tmp/router-build
```

Local data resets on server restart. Use a made-up password of at least 8 characters. `PREVIEW_WEBHOOKS=1` stubs add-on HEAD checks; `PREVIEW_CHAT=1` separately exercises the paused legacy runner. Production has no simulated answer fallback.

Browser tests walk real controls for password setup/login, remembered device, Settings tabs and drafts, write-only connection save/disconnect, missing-connection state, exact model/effort picks, attachment, queued send, reload before callback, answer/summary, history, delete and lock on desktop and phone. Fixtures are explicitly labelled; they are not evidence of paid model inference. A describe-only Fable 5.2 Low handler test succeeded in Viktor, but site-to-Viktor-to-site callback delivery, attachments and the other models still require live verification.

Keep the existing D1 binding `DB`; tables/migrations auto-create. `keep_vars:true` remains. A deploy dry-run does not verify Cloudflare's non-production `wrangler versions upload` build path. GitHub's full check history shows branch previews also failed on the previous PRs/Settings commits whose main builds succeeded minutes later. Preview failure is a known setup-specific branch-build issue, not evidence that this code causes it; its exact cause is unknown. A main build after an owner-approved merge, followed by the real signed-in workflow, is the deployment proof. This task does not merge or deploy.


### Settings/session regression proof

`node --test test/worker.test.mjs test/chat.test.mjs test/password.test.mjs` covers five-device eviction, concurrent logins, expiry, logout/revoke-all, existing-cookie compatibility, password change/lockout and revoked in-flight requests. No live owner account or D1 data is used.

Optional phone/browser base-vs-head driver (Playwright installed outside the repo):
`PLAYWRIGHT_MODULE=/path/to/playwright PLAYWRIGHT_BROWSERS_PATH=/path/to/browsers node test/ui-settings.cjs <head-root> <output-dir>`.
With an old pre-fix checkout as a middle `<base-root>` argument it also reproduces the old second-login eviction and missing Settings deep link. It compares cross-site navigation cookies, changes a fixture password through Settings, checks two isolated browsers, saves a switch, reloads, and checks 320/375/390/430/768/1440 widths. It does not test real Google account prompts or a real Android app's browser surface.

### Local delayed-reply UI regression

No real webhook, model, credentials or chat data are used. The IPC-controlled
fixture holds delivery and releases synthetic callbacks on demand.

```sh
npm install --prefix /tmp/router-browser playwright@1.58.2
/tmp/router-browser/node_modules/.bin/playwright install chromium
PLAYWRIGHT_MODULE=/tmp/router-browser/node_modules/playwright node test/ui-honest-wait.cjs
```

This checks desktop and phone controls, delivery confirmation vs. unknown delivery,
the 60-second display-only notice (including reload), read-only reply checks,
failed polls and late callbacks. The notice does not retry, cancel or expire a run.
Explicit **Stop waiting** remains available with confirmation that late replies
will not be saved in that chat.

### Public progress callbacks and fast display

The same message-scoped callback capability accepts a nonterminal public snapshot:

```json
{"job_id":"<current job id>","status":"progress","seq":1,"answer":"Received your message."}
```

- `seq` is an integer from 1 to 1000. The first snapshot must be 1; later snapshots
  replace the previous one only if their sequence is larger. Each `answer` is a
  cumulative public snapshot, not a delta, capped at 4000 Unicode characters.
- Only the four shown fields are accepted on a progress callback. Do not include
  private reasoning, raw tools, credentials or hidden system instructions.
- Fresh durable progress returns `{"ok":true}`. A duplicate/stale/spent callback
  returns `{"ok":true,"duplicate":true}`; expired callbacks return 410, malformed
  bodies 400, and invalid capabilities 401. A handler must get a **fresh seq1 ACK**
  before starting generation, and must never launch on a duplicate/ignored ACK.
- Final `done` / `error` callbacks keep the existing full-answer contract, with no
  `seq`. Progress does not become conversation history or get replayed to the
  next turn. Final replies remain chunked, not truncated to the progress limit.
- Pending browser polls use `?updates=1` and transfer only the bounded snapshot;
  terminal polls return the complete saved thread. The browser checks every
  500 ms while active, with no overlapping heartbeat and no automatic resend.
  Background tabs pause checking and resume on visibility/online events.
- Public updates are displayed only when actually received. This is snapshot
  polling, **not token streaming**, live private reasoning or invented activity.
  Saved progress and the full final answer survive reload.

Run the browser proof with the isolated Playwright install documented above:

```sh
PLAYWRIGHT_MODULE=/tmp/router-browser/node_modules/playwright node test/ui-live-chat.cjs
```

The synthetic fixture measures local click-to-echo, mock receipt, progress-to-DOM
and final-callback-to-DOM timing. These are not production latency guarantees.


## Keyless workspace credit bridge (reviewed activation required)

This custom bridge is pinned to this owner's exact Viktor inbound source and exact
production Router origin in `keyless-billing.mjs`. An arbitrary Viktor webhook does
not expose billing. The owner has approved snapshot sharing to all shared-password
viewers. Saving the approved Chat URL auto-connects; existing saves use **Connect
workspace credits**. No user-managed API key is required.

### Moving the owner-approved source without changing Chat

A working Chat connection does **not** authorize billing. For a different source,
an authorized operator can set server-only `VIKTOR_BILLING_APPROVED_SOURCE` to its
exact **token-free** inbound URL:
`https://api.viktor.com/api/triggers/in/webhook/wh_<owner-verified-source-id>`.
This replaces (does not extend) the historical source pin. Only canonical HTTPS
Viktor inbound URLs with one source ID qualify; no token, query, fragment, userinfo
or trailing slash belongs in this setting. An absent setting preserves the
historical binding; an empty or malformed setting disables source approval.
Never infer approval from the browser's saved URL or copy its token into this
setting, source control, logs or screenshots.

Before setting it, verify the source belongs to the intended Viktor workspace and
get its owner's explicit approval to share that workspace's billing with **every
signed-in shared-password holder**. Separately install/review the deterministic
Viktor-side handler below, bound to that exact source and this Router origin, and
deliberately enable it. A source pin is not ownership verification or handler
activation. No pin or live handler is installed by this change.

After an authorized release and setup, keep the working Chat URL unchanged, sign
in, open Settings → Credits and select **Connect workspace credits** once. Inspect
the named pools, source and update time, not just HTTP acceptance. A pending state
that expires means the counterpart did not supply a valid snapshot; it is not zero
credits. Disconnect clears the snapshot and revokes outstanding capabilities.
Changing the deployment pin likewise invalidates an enabled connection and pending
callbacks on their next access, even if the first access is the old callback.
Reconnecting still requires the saved Chat source to match the newly approved pin.

This is a two-sided setup: the Router fix alone cannot make billing available.
Do not change the Worker environment or activate workspace billing until the owner
has reviewed both the code and the disclosure scope.

Authenticated `POST /api/billing/connect`, `/refresh`, `/disconnect` control sharing.
`GET /credits` and `GET /api/billing/status` only read cache, including the optional
advanced API adapter. No timer initiates billing reads. Save/connect and explicit
manual Refresh send a reserved deterministic script request (not a model task).
They may use platform credits. Refreshes coalesce for 30 seconds / while pending.
An explicit retry of a failed delivery after 30 seconds revokes the old capability.
Pending requests expire after five minutes. The Settings sheet's 30-second
reads (only while it is open) observe cache; account usage can post later, so this is a snapshot, not
settled realtime or per-message cost.

Only `model=router.billing`, `effort=snapshot`,
`purpose=router.billing.snapshot.v1`, `kind=chat.message`, `messages=[]` is reserved.
The Viktor-side deterministic handler must reserve this envelope, and ordinary
Chat/model subscriptions must exclude this purpose before activation. Historical
source subscriptions do not automatically apply to a newly pinned source.
Existing Chat fields/callback behavior remain unchanged.
Request includes UUID `job_id`, UUID `connection_id`, UTC `requested_at`/`expires_at`
and a short-lived callback URL. This URL and the inbound token are secrets: never log
them. Callback POST is a separate namespace `/api/billing/callback/<request-id>`,
with a one-use random 256-bit capability stored SHA-256-hashed, exact origin,
generation, expiry, bounded schema/body and atomic update/consume checks.

Callback keys: `request_id`, `connection_id`, `observed_at`, `billing_credits`,
`top_up_credits`, `reward_credits`, `usage_this_month`, `error`.
Numbers are nullable nonnegative JS-safe integers; `error` is null or
`billing_unavailable`. SDK pools are displayed separately, never summed. Monthly
usage is workspace-wide `this_month`, not an inferred billing window. Valid partial
fields update independently; missing fields remain unavailable. Total read failure
retains the previous snapshot visibly stale; age >5 minutes is stale. Disconnect
or replacing/removing Chat clears cache and invalidates pending generation.

The workspace counterpart is reviewed and installed separately from this
repository. It must read only supported account SDK calls, construct this fixed
snapshot and never copy inbound claimed balances. Keep its config disabled until
the owner approves the exact source, Router callback origin and disclosure scope.
App review/deployment and a separate deliberate workspace activation are required;
this branch does not export real billing data or deploy anything.

Offline bridge checks: `node --test test/keyless-billing.test.mjs`.
`PREVIEW_WORKSPACE=1` uses only invented snapshot values and local callbacks.
No production D1, token or billing credential is needed for tests.


### Displaying SDK credit pools

Reward credits are permanent credits that can fund work after rollover/billing/
top-up pools; they are not unusable points. Workspaces billed through another
workspace spend that payer's credits instead. Reference:
https://viktor.com/help/category/credits/how-credits-work and the verified Viktor
account plans reference. The SDK exposes no rollover balance or documented
formula defining the relationship of `credits_balance` and top-up/rollover.
Do not invent an all-in total. The dashboard shows Reward, Billing and Top-up
prominently with independent zero/unavailable/stale states and a shared-billing
caveat. The orb is labelled Pools rather than repeating a billing-only zero.
This display change does not alter the bridge/callback protocol, enable polling,
request more account data, or change manual refresh.


## Projects, Jobs, pool failover and the context bus

Use the strip above Chat to select a project or open **Projects & Context Bus** (folder). Create or edit a project there, inspect its handoffs, or clear just those packets without deleting chats. Only the selected project ID is kept in session storage; locking clears it.

**Pool** shows Reward, Billing and Top-up separately, or the single verified API balance if that is the configured source. Tap for full figures and source details. An em dash means unknown, not zero. The strip checks the cache while visible. Only an explicit sync asks for a new snapshot from the strip; it respects the bridge cooldown and can use credits.

**Make a Job** starts a fresh chat using Balanced, not the ordinary composer’s draft or model. Choose a project or none, supply the prompt, and optionally override the credit limit (blank = workspace default, 0 = no limit), Persistent Mode and failover. Failover also requires permission in workspace settings and on any selected project.

A reload or mobile reopen reads `/api/jobs?active=1` without another dispatch POST. Tap the active banner or **☰ → Recent jobs** for details, pause, resume or cancel. A paused job keeps its chat until it resumes or ends. Cancel records a failure and ignores late replies; like pause, it cannot stop work already started elsewhere. Explicit resume can spend credits again.

`test/ui-jobs.cjs` drives these controls through the real page and `router-jobs.mjs` with local, controlled delivery and billing callbacks. Set `PROOF_DIR` for optional screenshots. No paid requests or production database are involved.

- **A Job** is a prompt sent as a normal Chat message (same one-message callback capability, same `workspace_chat_*` storage, so it shows up in its chat), tracked in `router_jobs` with status `queued`, `running`, `handed_off`, `paused_limit`, `paused_topup`, `paused_manual`, `completed` or `failed`. The owner's words are saved; only the dispatch carries the rules/context block.
- **Settings** (`/api/settings`): `persistent_mode` (on), `pool_failover` (on), `low_credit_floor` (1500), `default_job_credit_limit` (0 = none), `protect_topup` (on), `scope_lock` (`strict`/`scoped`/`wide`, default `scoped`), `plan_first` (off), `auto_attach_context` (on). Stored values are clamped on read; writes are strictly validated.
- **Pool**: the primary Chat connection, then enabled, confirmed add-on endpoints by `priority_order`. Adding one needs `same_workspace: true` and the usual HEAD-only check; links saved before this change are `unconfirmed` and get no work until confirmed. Labels are masked; URLs are never returned. A dispatch refusal, network error or no 2xx within `job_timeout_s` (the delivery deadline, not a generation limit) hands the job to the next endpoint with a handoff packet, `handoff_count + 1`, `handed_off` → `running`. The old endpoint's capability is cancelled; a timed-out run may still use credits and its late answer is ignored.
- **Persistent Mode**: job state lives in D1. Reading `/api/jobs` or `/api/jobs/:id` reattaches: interrupted dispatches resume (or become `paused_manual` when Persistent Mode is off), finished messages settle and `paused_topup` jobs resume once credits allow. A transient failure (network, timeout, 5xx, 408/425/429) gets **one** retry of the identical payload; `job_id` is the idempotency key for the handler.
- **Credit guardrails** use the cached bridge snapshot (or the optional API adapter) with `synced_at`, `age_ms` and `stale`. Before each dispatch and after each job callback the Router asks for a refresh through the existing bridge rules (30-second cooldown, approved source and origin only) or the API cache (60 seconds). `protect_topup` pauses a job (`paused_topup`) when billing + reward credits are at or below the floor while top-up credits remain; resume with `approve_topup: true`. Below the floor without top-up at risk the job runs and reports `low_credit`. A per-job `credit_limit` pauses a running job (`paused_limit`) once the workspace total has dropped by that much since dispatch; resume with a higher limit or 0. **Every pool endpoint shares this one workspace's credits, so credit guardrails pause rather than fail over.** Spend is a workspace-balance delta and can include other activity in the workspace at the same time.
- **Context bus** (`router_context_bus`): completion, pauses and handoffs write a short deterministic packet (goal, completed, remaining; 0 credits, no network). With `auto_attach_context` and a project, the newest two packets plus the pinned objective are put in front of the job prompt; the scope-lock rule and the plan-first line are always included. 20 packets are kept per project.


## Workspace integrations: GitHub and Cloudflare MCP

**Chat → Tools · GitHub & Cloudflare** and **Settings → Connections → Connected tools**
now offer deterministic, owner-authorized, read-only actions: list up to 20 open pull
requests in a selected approved repository, or inspect an approved Worker's latest
deployment. These are explicit tool controls in Chat, **not** free-text model tool use.
The last result stays in the owner-only tools view; it is not added to model history.

**Open Viktor integrations** opens the documented, generic
`https://app.viktor.com/integrations` catalog. Connect/reconnect the provider in the
source owner's intended workspace, then return and run an approved action. This does
not create a webhook, automatically resume a callback, grant access to every webhook,
or prove provider access. No team-qualified connect/setup link is embedded.

Resource checks remain available alongside these read actions. The previous Chat-generated authorization/status claims and
“I've Authorized / Verify” attestation do not prove access and are retired. Existing
legacy records/history are preserved for rollback but are never treated as connected.
Ordinary Chat remains text-only; neither Chat nor Jobs gains provider tools or a
model-generated “active integration” capability line.

### Disabled by default; activation is a separate operator task

Do not activate this by merely connecting a Chat webhook or knowing the shared Router
password. Before any deployment/activation, an authorized operator and each source owner
must approve the exact webhook source, provider identity, allowed resources and their
disclosure to the designated owner-key holder. This PR changes no live settings,
permissions, subscriptions, provider data or deployments.

1. In the source owner's Viktor workspace, connect GitHub and/or Cloudflare MCP with
   only the permissions needed for the resources below. Verify the expected provider
   identity independently. Router never receives provider tokens or Viktor credentials.
2. Install and review the included deterministic counterpart
   `integrations/viktor_counterpart.py` with its owner-controlled disabled example
   config (see `integrations/README.md`). It runs in the source owner's Viktor runtime,
   separately from the Worker; it is not automatically installed by a Worker deploy. A matching text-only
   `router/reply.py` cannot handle this protocol. Configure its trusted platform source
   ID/path/kind, logical source ID, endpoint, expected provider identity and exact resource
   allowlist. Enable it only after explicit authorization. Its subscription must filter
   `$.kind == "router.integration.request.v1"`; all ordinary Chat/model subscriptions
   must exclude this kind. Do not send integration requests/capabilities to a model.
3. Configure the server-only `ROUTER_INTEGRATION_SOURCES` JSON registry. Its `source_url`
   is the **token-free**, canonical exact approved inbound URL, not an origin-wide
   allowlist. The saved endpoint still holds the existing tokenized webhook privately.
   Both sides' source/resource IDs and resource values must agree:

   ```json
   [{
     "endpoint_id": "primary",
     "source_id": "synthetic-source",
     "source_url": "https://api.viktor.com/api/triggers/in/webhook/wh_SYNTHETIC_ONLY",
     "owner_approved": true,
     "providers": {
       "github": {"actions": ["check", "list_pull_requests"], "resources": [{"id": "repo", "repository": "synthetic-owner/synthetic-repo"}]},
       "cloudflare": {"actions": ["check", "latest_deployment"], "resources": [{"id": "worker", "account_id": "00000000000000000000000000000000", "script_name": "synthetic-worker"}]}
     }
   }]
   ```

   These are deliberately unusable example identifiers, not approved live resources.
   Omit unapproved providers/resources/actions. Omitting `actions` permits only the
   legacy `check`, never the new reads. Both registries must approve each exact action.
   Each source is pinned to one endpoint; at most
   50 sources/resources per provider are accepted. Invalid registries fail closed.
4. Separately provision a random, high-entropy owner tools access key (at least 32 random
   bytes). Store **only its lowercase SHA-256 hex digest** as the server secret
   `ROUTER_INTEGRATIONS_OWNER_KEY_SHA256`; deliver the key securely only to the designated
   source-approved owner. Never put it in a URL, repo, Chat or localStorage. Do not reuse
   a Router password, provider token or Viktor credential. Possession of this key grants
   access to all scopes in this Router registry; per-person grants are not implemented.
5. After an independently authorized deployment and activation, test with the product's
   own controls: sign in, open Connections, unlock owner tools, select an approved resource
   and run a check. Verify actual provider identity/scope and response shape, including
   GitHub `GET /user` availability for the chosen connection type. No live provider
   compatibility or OAuth flow is proved by the synthetic tests in this PR.

The browser keeps the owner key only in memory, in a header on integration routes.
It clears the input on submit and locks on either tools view's close, reload, sign-out or explicit
**Lock owner tools**. It is not a second provider credential and does not grant shared
Router logins automatic access. Use a trusted device/browser; this does not protect
against a compromised browser or somebody taking over an already-unlocked sheet.

### Useful scoped reads, not an arbitrary tool proxy

- **GitHub:** fixed `GET /user` identity check, then either repository metadata
  (`GET /repos/{approved owner/repo}`) or `GET /repos/{approved owner/repo}/pulls?state=open&per_page=20`.
  The latter projects only PR number/title/open state/draft flag and a canonical GitHub
  link; it does not fetch PR bodies or files. Titles are untrusted data, rendered only
  as text, never instructions. No arbitrary commands, PR writes or merges.
- **Cloudflare MCP:** fixed `whoami` identity check (`data.id`, pinned independently
  from the approved account ID), then a fixed GET of the approved
  Worker's deployments through MCP. Returns only Worker name and the newest deployment's
  ID, creation time and version count. No logs, binding values, secrets, D1 reads, DNS
  changes, deployments or arbitrary JavaScript accepted from Router. Empty/unexpected
  deployment responses fail closed as unavailable.

**Check access / Read again** explicitly performs the read. **Refresh status** reads
saved state only. A provider tool approval draft shows **Approval required in Viktor**,
never success; Router does not submit approvals. Success expires visually after five minutes and is labelled out of
date, not perpetual access. **Clear saved check** invalidates its pending callback but
does not revoke upstream OAuth access. Revoke that at Viktor/the provider.

### Protocol and safeguards

**Upgrade note:** the matched Router/counterpart protocol now requires `action`
on every request and callback, including `check`. Update both sides together;
older in-flight action-less callbacks fail closed and time out. Existing source
policies without an `actions` list still permit only metadata `check`. No live
registry or handler is changed by this source-code update.

- Authenticated same-origin `GET /api/integrations` lists locked cards without the owner
  key; approved resource names/results require it. POST
  `/api/integrations/:endpointId/:provider/check` accepts exactly `{ "resource_id": "…" }`;
  POST `…/run` accepts exactly `{ "resource_id": "…", "action": "list_pull_requests" }`
  (or the other explicitly approved provider action). DELETE `/api/integrations/:endpointId/:provider` clears only that saved check. Session
  and origin checks remain mandatory alongside the separate owner header.
- Requests are typed `router.integration.request.v1`, never `chat.message`: request ID,
  logical source ID, endpoint/provider/resource/action, timestamps and one-use callback URL.
  The callback must echo the exact action; projected PR data is bounded to 20 records
  and 200 Unicode characters per title, within a 32 KiB callback body.
  Callbacks use `/api/integrations/callback/:requestId?token=…`, with hashed capabilities,
  strict result schemas and a five-minute security expiry. Only the approved production
  Router callback origin (or explicit localhost test mode) can start checks.
- Endpoint/token replacement, source/resource policy changes, owner key rotation,
  disabling/removing an endpoint or reset invalidate cached/in-flight proof. Concurrent
  checks coalesce to one in-flight request per endpoint/provider. No automatic resend;
  refused delivery is an error, uncertain delivery remains pending until expiry.
- Callback capability possession is the bridge's authentication boundary, not proof
  from text. Keep the separate deterministic handler and source verifier trustworthy.
  The counterpart pins observed provider identity and strips raw/errors/identity fields.
  Unexpected provider shapes fail closed. No browser/Worker/model receives SDK tokens.

Synthetic checks:
`node --test test/integrations.test.mjs`,
`WORKERD_TEST_MODULES=/tmp/router-tools/node_modules node test/workerd-integrations.cjs`,
`PLAYWRIGHT_MODULE=/tmp/router-tools/node_modules/playwright node test/ui-integrations.cjs`.
`PROOF_DIR` optionally captures mobile/desktop plus a real-speed local flow recording.
The included adapter has offline Python tests and a no-read/no-send dry run; see its
README. No production access or real data is used. A read-only Cloudflare `whoami`
shape inspection confirmed `{id,email}` in this workspace; actual selected-connection
identity, GitHub response compatibility, deployment reads, provider approval and the
installed source-to-Router round trip still require separately authorized activation.


## Bounded coding runs

The top-center heading is intentionally blank for a future replacement. The existing pearl
controls and private Chat stay intact. **Start job** still offers a focused Agent job; choose
Orchestrator or Swarm for tracked milestones. **☰ → Coding runs → Start job** also starts a
tracked, single-milestone Agent run. Tracked runs require a saved job/context-bus container.

- **Agent**: one focused dispatch. **Orchestrator**: sequential milestones driven by structured
  callback handoffs. **Swarm**: at most three roles per wave (read-only planner/scout,
  builder, read-only verifier). Role scope is an instruction to the workspace handler, not a
  new filesystem permission boundary. Only the builder is instructed to edit implementation.
- Every role returns JSON: `complete`, `files_touched`, `current_state`, `key_decisions`,
  `exact_next_step`. Only explicit verified completion ends a multi-step objective; invalid
  output remains readable context and the milestone limit bounds further work.
- The unified endpoint list shows priority, last delivery state and measured latency (or
  unavailable). Legacy endpoints need an explicit same-workspace confirmation. No balance is
  pooled across accounts and no manual credit figure or invented combined meter is displayed.
- Settings has a separate **wrap-up floor** (default 500). The existing low-credit/protected
  top-up threshold stays 1,500, deliberately preserving existing owner settings and protections.
  At/below the wrap-up floor, a tracked run stops launching normal work and enters
  `wrapping_up`. Already accepted roles finish before the single final stabilization/handoff
  dispatch, avoiding concurrent edits with wrap-up. That callback is cached and the run pauses.
  Zero known spendable credits, protected top-up or a role's spending limit always win: no
  wrap-up request bypasses them. Unknown/stale snapshots remain labelled and cannot guarantee
  a spending cap. Real spend is workspace-wide, not isolated attribution.
- Structured handoffs are retained densely (up to 24,000 characters per packet; newest 20
  packets per saved job) and attached to later roles. URLs, labelled credentials and callback
  hashes are scrubbed; raw connection URLs and callback capabilities stay server-only.
- Persistent Mode uses `*/2 * * * *`. It is a bounded heartbeat, **not** a continuously running
  model: one run and one launch/delivery slot per tick; live-view checks also advance slots.
  Reserving a Job and delivering it occur in separate invocations to honor D1 Free's
  50-query budget. Swarm roles can overlap after their separate slots launch.
  Only an actual schema upgrade uses a schema-only tick; a persisted schema version lets every later cold heartbeat progress without browser activity.
- Delivery retries reuse the same message capability/idempotency key. Refusal/HTTP timeout
  failover yields before trying the next confirmed endpoint. A crash after sending begins or
  an accepted callback that expires pauses for review instead of risking another paid run.
  Heartbeats use only the callback origin validated and stored on authenticated start; there
  is no guessed production origin or fallback destination.

Private same-origin API: `POST /api/orchestrator` with `project_id`, `objective`, `mode`,
`max_steps` (1–50, default 12), `persistent_mode`, `failover_enabled`; `GET /api/orchestrator`;
`GET /api/orchestrator/:id` (run, tasks, handoff cache);
`POST /api/orchestrator/:id/{pause,resume,stop}`. Resume requires recovered credits above the
wrap-up floor, keeps cached handoffs and skips old interrupted slots rather than resending them.
Stopped/completed runs cannot resume. Wrap-up waves have independent monotonic wave IDs:
they do not consume the normal-milestone budget or count as Agent implementation completion.
After a refill, an initially wrapped run can still execute its first normal milestone with
the cached exact next step. Only the newest wrap-up's own callback settles that wrap.
The normal milestone cap remains in force across refills. Review max-step pauses before
starting a new bounded run.

Local proof only: `node --test test/*.test.mjs`, `test/ui-orchestrator.cjs` through real mobile
controls and `test/workerd-jobs.cjs` against bundled workerd/local D1. Tests assert concurrent
claims, staged swarm/failover, wrap-up precedence, redaction, scheduled advancement and per-
invocation D1 counts (batches count once). No live agent, webhook, billing account or deploy is
used. Merging main still follows this repository's existing deployment workflow.

## Organized Settings

The chat header keeps only the job picker, Start job and active-job status. Pool balances,
freshness, sync and workspace runway live in Settings → Credits; expand Pool status & runway
for snapshot detail. Material low-credit, protected-balance and stale-snapshot warnings still
surface above chat. Settings groups saved job defaults under Jobs, connection actions and
delivery defaults under Connections, and password/devices under Account with optional
Diagnostics. Persistent Mode scrolls with Jobs rather than occupying every tab. The existing
pearl kit, keyboard tabs and explicit save/discard safeguards are unchanged.

## Backend virtual files (IDE Part 1)

The authenticated File API stores virtual files in D1; it does not change the
page, serve file contents as HTML/JavaScript, run code, or contact an AI.
Paths and content are returned as JSON data only.

| Method | Route | Request / result |
| --- | --- | --- |
| GET | `/api/projects/:projectId/files` | `{ files: [...] }`, ordered by path; each file has `id`, `path`, `content`, `language`, `size_bytes`, `updated_at` |
| GET | `/api/projects/:projectId/files?seed=1` | Atomically creates `index.html`, `style.css`, `app.js` only when this `project_id` has zero files |
| PUT | `/api/projects/:projectId/files` | `{ path, content }` → `{ ok: true, file }`; upserts without changing an existing file's ID |
| PATCH | `/api/projects/:projectId/files/move` | `{ oldPath, newPath, overwrite?: true }` → `{ ok: true, file }`; collision is 409 unless explicitly overwritten |
| DELETE | `/api/projects/:projectId/files` | `{ path }` → `{ ok: true, deleted: 0 or 1 }` |

Use the existing HttpOnly `vr_session` cookie (`router_auth` /
`router_sessions`). All file routes use the existing same-origin checks, including
GET/seed; writes additionally require `Content-Type: application/json`.
Unauthenticated requests return 401, cross-origin/non-JSON writes 403, invalid
paths/body 400, oversized content/body 413, missing containers/move sources 404, and
file-cap/rename conflicts 409. Like the rest of this single-workspace app,
all signed-in password holders can access all file containers.

Backslashes become slashes, leading `/` and `./` prefixes are removed and repeated
slashes collapsed. Empty paths, paths longer than 240 characters, `..` anywhere,
control characters, internal `.` segments and directory-only trailing slashes are
rejected. Content is limited to **204800 UTF-8 bytes** per file; each `project_id` can have
**100 files**. Existing files remain editable at that cap. Extensions are
case-insensitive: html/css/js/ts/json/py/md/sql/txt map to editor language IDs;
unknown extensions, extensionless names and dotfiles use `plaintext`.

`migrations/0001_project_files.sql` is an idempotent D1 migration. The Worker also
creates exactly the same tables/indexes lazily on authenticated File API access,
matching the app's existing schema convention and preserving zero-install,
zero-build operation. No live migration is part of this change.
Both new tables reference `router_projects(id)` with `ON DELETE CASCADE`.
Only deleting that `router_projects` row through `/api/projects/:projectId`
removes its files and history; deleting a distinct `router_jobs` row does not.

Every successful seed/upsert/move/delete commits before/after snapshots in the
same D1 batch as the files. Since these routes have no chat message parameter,
`message_id` is a server-generated **`file:<UUID>` operation ID**, not a foreign
key to Chat. Seed rows share one ID; moves record removal of the old path and
creation/replacement at the new path under one ID, including overwritten content.
Null previous/new content means creation/deletion; empty content stays an empty
string. Missing deletes and same-path moves do not add history. These snapshots
are storage for later revert work, not a new history/revert endpoint.
The list response streams JSON one file at a time to avoid a second full-size
serialized copy; the public contract remains a single `{ files: [...] }` response.

Checks (Node 22, no app dependencies):

```sh
node --test test/project-files.test.mjs
node --test test/*.test.mjs
WORKERD_TEST_MODULES=/tmp/router-workerd/node_modules node test/workerd-files.cjs
```

The tests include real SQLite transaction rollback, migration/runtime schema
parity, and actual local workerd/D1 concurrency for seeding and the 100-file cap.
They use fabricated accounts/files, not live D1. Cloudflare production CPU
measurements, especially listing 100 maximum-size files, are not established by
these local tests.


## IDE backend — step 2 (no IDE UI in this change)

All file/patch/Python routes share the existing `router_auth` session and same-origin
checks, JSON write headers, existing-job validation and post-handler session recheck.
No changes to Chat/Jobs navigation, pearl styling, or authentication. No runtime
packages, bundler, diff engine, ZIP code, or preview execution were added.

### File and patch contract

- `GET /api/projects/:projectId/files[?seed=1]`: sorted full files, retaining the
  existing atomic three-file starter only when empty.
- `PUT .../files`: `{path,content}`, UTF-8 limit 204800 bytes, 100 files per job;
  normalizes slashes and leading `./` or `/`, rejects traversal/control characters,
  and limits paths to 240 Unicode characters. Extension inference now also covers
  JSX, TSX and shell. Existing exact-file response/identity semantics are preserved.
- `PATCH .../files/move`: `{oldPath,newPath,overwrite?}`. Exact file first, otherwise
  directory-prefix move using path-segment boundaries. Directory prefixes accept plain names or trailing `/` or `\` separators. Rejects collisions unless overwrite is true and refuses moves
  into the same folder or its descendants. All renamed paths are revalidated.
- `DELETE .../files`: `{path}` for a file, or `{prefix:"src/"}` for a directory.
  Prefix deletion does not affect `srcish/`; SQL LIKE wildcard characters are literal.
- `POST .../apply-edits`: `{messageId,edits:[{path,action:"upsert",content}|{path,action:"delete"}]}`.
  Only saved proposals from that assistant message can be applied (a subset is
  allowed). Snapshots, file changes, ownership and per-path applied state commit
  in one D1 batch. Max 100 unique proposed paths; file-count limit is checked on
  the complete resulting filesystem, including deletions.
- `POST .../revert-edits`: `{messageId,paths:[...]}` restores the selected original
  contents, including deleted/new files, and records `reverted`. Applied/reverted
  state is returned with each assistant message as `applied_paths`, together with
  its stable `id` and `edits` proposals on thread/poll reload.

- `GET .../edit-bases?messageId=<id>`: read-only diff baselines for the message's
  currently **applied** paths, `{ok:true,bases:[{path,previous_content}]}` from the
  snapshot taken just before Apply (`null` = the file did not exist). Never-applied and
  reverted paths have no entry; their baseline is the live file. Same session and
  same-origin checks as the other file routes.

Repeating Apply is an idempotent no-op for already applied paths, never an overwrite
of subsequent work. Repeating Revert is a no-op. To intentionally reuse the same
proposal after Revert, send the Apply payload with `reapply:true` (no model call
needed). The restored paths must be untouched since Revert; fresh snapshots are
saved for the next Revert. Without this explicit opt-in a reverted path returns
409, so a delayed retry of the original Apply cannot undo a Revert. Revert returns 409 if *any* requested
path has changed since apply, even when it was changed back to identical content
or deleted/recreated (per-path versions retain tombstones). A request racing another
filesystem mutation returns 409 with no partial changes: reload before retrying.
Existing Chat and Jobs messages without edits remain readable with empty edit state.

Send optional `project_id` with an IDE chat request to bind proposals to its job;
`ide_context.project_id` is also accepted. Existing Jobs already supply this binding.
The specification's `ide_context` sample without an ID remains valid: its first
successful Apply atomically binds the assistant message to that job. No later apply
or revert can use a different job, including after deletion of the original job.

### Webhook context and callback persistence

`POST /api/chat/send` accepts optional `ide_context` with `active_path` (string or
null), `open_tabs`, `file_tree:[{path,size}]`, and `files:[{path,content}]`. The browser
sends the compact form `{file_tree:[{path,size}], active_file:{path,content}|null}`
(optionally with `project_id`); it is normalized to that canonical shape (`active_path`,
`open_tabs:[path]`, `files:[active_file]`) before validation and forwarding, so the
webhook keeps one shape and the active file is sent once. Mixing both forms is a 400. Arrays are
bounded to 100, paths use the same validation, and contents use the same byte limit.
Both the raw IDE request and **the entire outgoing webhook** (history, files,
attachments, callback URL and JSON overhead) must be strictly less than 240 KiB.
Oversized requests return 413 without dispatch or a stuck active chat. Ordinary
Chat without `ide_context` keeps its previous send limits and payload shape.

Callbacks still require their one-use, job-scoped capability; valid optional
`edits` are saved atomically alongside answer/plan in 16000-character chunks,
without splitting Unicode surrogate pairs. Malformed edits return 400 without
spending the callback. Duplicate callbacks cannot replace saved proposals/state. Proposed file contents
are never passed through the prose sanitizer: known private capabilities cause a
400 rejection, not a silent rewrite; ordinary source hashes remain unchanged.
Integration-setup and error replies never retain executable edit proposals.
Callback and Apply JSON bodies have a 24 MiB streaming ceiling to bound memory;
individual files remain at most 200 KiB. This ceiling also covers JSON escaping.
Revert JSON is capped at 296192 bytes; Python requests use a separate 1.21 MB bound
sufficient for 100000 source codepoints even when JSON-escaped.

`migrations/0002_ide_backend.sql` is additive/idempotent after `0001_project_files.sql`.
It mirrors lazy runtime initialization, retaining the original file/snapshot tables
unchanged and adding chunked proposals, ownership, status, transaction gates and
file-version triggers. No production migration or deployment is performed here.

### Optional Python execution (trusted users only)

`POST .../run-python` accepts `{path,code}`. Without `VIKTOR_API_KEY` it returns
`{ok:false,unconfigured:true,message:...}`; browser HTML/CSS/JS preview needs no key.
Only configure a server-side Cloudflare **secret** named `VIKTOR_API_KEY` if every
signed-in password holder is trusted to execute as that key's owner with its
workspace SDK access. It needs `scripts:execute`. The separate usage/billing-only
keys are deliberately **not** reused. Never put this key in source, vars or the UI.

The verified [public API](https://viktor.com/docs/public-api) endpoint is
`POST https://api.viktor.com/api/public/v1/scripts/runs`, not the website root.
The proxy sends code with `timeout_seconds:60`, `wait_seconds:25`, bearer auth and
a fresh Idempotency-Key, refuses redirects, and polls `/scripts/runs/{id}` at most
once for queued/in_progress (or explicit wait_timed_out) responses. Results map
nested `result` fields to `{ok,status,exit_code,stdout,stderr}` plus run ID and
truncation flags. Pending runs remain pending with null output. The vendor's
100000-codepoint source limit is enforced separately from filesystem size.
Upstream failures return generic 502s without bodies/keys; the error warns that
execution may have started. There is no automatic POST retry, background polling,
or cancellation. Calling this endpoint again explicitly starts a fresh logical run.
No live execution or secret installation is part of this change.

### Local checks

```sh
node --test test/*.test.mjs
WORKERD_TEST_MODULES=/tmp/router-workerd/node_modules node test/workerd-ide.cjs
```

The IDE tests use real SQLite transactions and real session middleware, with
synthetic webhook/Python responses only. Both configured Python create/poll and
redirect refusal are also covered under actual workerd (manual redirect mode),
not just the Node fetch mock. The workerd fixture exercises 100-file
apply/revert batches and concurrent retries under the actual Workers/D1 runtime.
CPU headroom is preserved architecturally by keeping all diff/parsing/bundling/ZIP
work out of the Worker; a universal production <10 ms CPU guarantee is not measured
by local fixture wall time, especially for maximum-size file bodies/responses.

## Code (Frontend Part A)

Choose an active job, then use **Code** in the header. Files seeds the three starter
files on first open; tap a file to edit. Changes save after 900ms idle. If a save
fails, the draft stays in this tab with **Unsaved** and **Retry save**; don't close
the browser until it says **Saved**. Rename/delete use native confirmation dialogs.
Preview runs saved local HTML/CSS/JS in an opaque sandbox with a text-only Console.
Run on Python uses the existing optional server endpoint (no key is added here).
ZIP and enhanced editing use pinned esm.sh modules; blocked CDN access leaves the
native editor fully usable and ZIP uses a no-dependency, UTF-8 store fallback. Preview has no network
access, external imports/assets or server runtime; CSS/JS must be referenced by
index.html. Local module import graphs are not bundled in this slice.

New browser check (isolated Playwright 1.58.2):
`PLAYWRIGHT_MODULE=/path/to/playwright node test/ui-code.cjs`.
Use `CODE_CDN=1` for the real CDN path and `PROOF_DIR=/tmp/code-proof` for fixture
screenshots. No production account, deployment, webhook delivery or live Python
request is part of this check.

## Chat code review (Frontend B1)

With an active job that has files, Chat shows a compact pill above the composer
(`📄 app.js + 2 files`, **Attached** / **Off**). While it is on, each send attaches
`ide_context` with every file's path and UTF-8 size plus the file you opened in the Editor
(picked, selected, opened from a card, typed in, or shown when you choose the Editor tab by
click or keyboard; renames follow it; including an unsaved draft; an automatically selected
first file is not attached); the job is sent as `project_id` either way so proposals
stay bound to it. Discovery reads files without `?seed=1`, so Chat never creates
starter files. The browser keeps the whole request and its estimated webhook
(history, callback URL, canonical-context overhead) strictly below 240 KiB: it drops the
active file content first, then the context, and says so under the pill. If even the
message without code would exceed the limit, nothing is sent and the draft stays. Every
job-bound request is also below 240 KiB serialized. A server 413 keeps the draft and is
never resent.

Assistant replies render **Plan** and **Reasoning summary** as collapsed pearl rows.
`edits` render a changes bar (`2 files changed · +14 -3`, **Apply All** / **Revert All**)
and per-file rows with path, `Created` / `Modified` / `Deleted`, `+added -removed`,
**Open** and **Apply** / **Revert**; tapping a row expands a unified line diff. Diffs are
computed in the browser: unapplied or reverted paths against the live file, applied paths
against `edit-bases` snapshots, so counts stay truthful after Apply and on reload.
Apply/Revert save open drafts first, lock the editor, call the atomic routes (reverted
paths are re-applied with `reapply:true`), then replace the Code file list, editor buffer
and Live Preview from the returned files. Conflicts (409) are shown on the card and change
nothing. Every card of a job recompares after any Apply/Revert, Code save or refresh, so
overlapping proposals show current counts. **Open** on a file that does not exist (proposed,
reverted creation, or deleted by Apply) shows a read-only proposal or pre-Apply snapshot in
the Editor panel with no writes; applying or reverting from that view switches to the real,
editable file once it exists. Open on another job waits for that job's files before
selecting the file and never seeds starter files (only the Code button seeds an empty job). All model text, paths and diff lines are DOM text nodes; `chat.html` has no raw
HTML assignment.

Browser check: `PLAYWRIGHT_MODULE=/path/to/playwright node test/ui-code-review.cjs`
(`PROOF_DIR=/tmp/b1-proof` for fixture screenshots). It uses the dev server's opt-in
`PREVIEW_HOLD_CHAT=1` fixture, which holds chat webhooks for inspection
(`GET /__fixture/webhooks`) and answers the newest one in-process
(`POST /__fixture/answer`, callback fields only). `CODE_CDN=1` runs it with the real
pinned CodeMirror. No agent, webhook delivery, deployment or production data.


## Workspace usage report

Settings → Credits now has an **Overall usage** report and one usage bar per
independently authorized workspace. This counts each source workspace's **full
activity**, not just Router calls. It does not share workspace access, route work
through another workspace, transfer credits, or change job spending guardrails.
The existing workspace balance pools and Chat billing bridge stay separate.

The headline is **used / monthly reporting target**. The independent overall target
defaults to **10,000,000 credits per UTC calendar month**, not the sum of workspace
budgets. An authorized operator can override server setting
`VIKTOR_USAGE_MONTHLY_TARGET` with a positive decimal JS-safe integer string
(`1`–`9007199254740991`, no spaces/exponents). An invalid override makes the target
and overall percentage unavailable; it is never silently replaced.

This target is a comparison amount, **not a subscription allowance, spendable
balance or spending cutoff**. Going over it does not block snapshots, Chat or jobs.
It does not grant credits or remove actual provider/platform limits or existing
job guardrails. Remaining balances, rewards, top-ups and monthly usage are never
added together to infer a denominator.

Overall percentage is sum of complete observed usage divided by this independent
target. Each workspace percentage still uses its own optional configured reporting
budget. A missing, zero or previous-month row budget leaves that row's percentage
unavailable, but does not hide complete overall usage. Row budgets are tied to one
UTC calendar month and must be deliberately renewed/changed for the next month.

Every row must represent a distinct operator-verified usage/billing identity.
Duplicate workspace identities, source IDs or inbound webhook paths fail the
entire approved registry closed, rather than double-counting one account through
multiple webhooks. Shared-payer or aliased sources must use the same underlying
identity and cannot be listed twice. User-entered labels are not identity proof.

### Owner-authorized setup (not activated by this change)

1. Each workspace's owner must independently authorize the exact aggregate usage
   and period to be visible to **every signed-in shared-password holder** of this
   Router. Merely knowing a Chat webhook, connecting it for Chat or owning another
   workspace is not permission. Do not put unapproved workspace identities in
   browser code or connect them automatically.
2. Verify a stable, distinct usage identity and that the source's full-workspace
   usage covers the **same UTC calendar-month window**. Install a deterministic,
   narrowly filtered handler separately, running with that source owner's
   authority. Reserve `kind=router.usage.request.v1`; exclude it from all ordinary
   Chat/model handlers. No prompt or model request is involved.
3. An authorized operator supplies server-secret `VIKTOR_USAGE_SOURCES`, a JSON
   array of independently approved sources. Schema example uses placeholders:

   ```json
   [{
     "id": "report-a",
     "label": "Workspace A",
     "workspace_id": "operator-verified-distinct-usage-identity",
     "webhook_url": "https://api.viktor.com/api/triggers/in/webhook/wh_SOURCE?token=SECRET",
     "owner_approved": true,
     "budget": {"month": "YYYY-MM", "credits": 12000}
   }]
   ```

   Replace placeholders securely; `YYYY-MM` must be a valid actual reporting
   month. The illustrative budget is not a default. `budget:null` is allowed and
   shows usage with an unavailable workspace percentage, without affecting the
   independent overall target. Only exact canonical
   HTTPS Viktor inbound URLs with one token parameter qualify. Source IDs and
   workspace identities are 1–100 letters, digits, underscores or hyphens. Labels
   are 1–100 characters. The bounded registry allows at most 50 entries. Unapproved
   entries are neither listed nor fetched; malformed approved config fails closed.
   Keep tokens and this JSON out of source control, screenshots and chat. No value
   is installed by this PR; no live connection or billing disclosure is authorized.
4. Keep `CHAT_LOCAL_PREVIEW` absent in production. In an authorized release, sign
   in and select **Refresh usage** once in Settings → Credits. This explicitly
   requests each approved source; ordinary cache reads never contact workspaces.
   Refreshes may use Viktor credits. Review source count, period, status and update
   times—not just request acceptance. Remove a source/approval or rotate its
   identity/credentials to stop displaying it and invalidate its old callbacks.
   Do not clear or replace the working Chat connection.

### Snapshot contract and unavailable data

Authenticated same-origin `GET /api/usage` reads private cache;
`POST /api/usage/refresh` explicitly requests snapshots (JSON required). Each
source request contains its configured `source_id`, `workspace_id`, UUID
`request_id`, exact `period:{month,timezone,start,end}`, UTC `requested_at` and
`expires_at`, and a short-lived callback URL. Callback is exclusively
`POST /api/usage/callback/<source-id>/<request-id>?token=<capability>` on the exact
production Router origin. The independent 256-bit capability is stored hashed,
expires after five minutes, is single-use and is bound to the complete approved
source configuration. No incoming claimed total or budget is accepted. Never
log callback URLs, inbound tokens, raw errors or account responses.

Callback JSON has exactly `request_id`, `source_id`, `workspace_id`, `month`,
`timezone` (`UTC`), `observed_at`, `used_credits`, `error`. Usage is a nullable
nonnegative JS-safe integer; error is null with a value or `usage_unavailable`
with null. The handler must derive it from a supported, independently authorized
**full-workspace same-period** read, not Router counts or claimed inbound values.
The existing account SDK's `get_usage_overview(period="this_month").total_credits`
can supply an aggregate, but its response does not itself certify the timezone or
window: an adapter must verify those semantics before using it here. Do not
silently call a subscription billing cycle a UTC calendar month. No SDK field is
assumed to establish an all-credit allowance; the overall reporting target and
optional row budgets are explicit comparisons instead. A disabled offline
counterpart can be reviewed separately.

Missing observations yield a partial overall report with a clearly labeled
known-usage subtotal, not a complete-looking percentage. The known target remains
visible beside unknown usage; no sources does not imply zero usage. Zero observed
usage is valid. Tiny nonzero percentages retain up to six decimal places; values
below `0.000001%` are labeled `<0.000001%`, never fake zero. Over-target and
over-budget usage can exceed 100%; only the drawn bar clamps at 100%.
Observations older than five minutes or followed by a failed read
are stale. Previous-month observations never enter the current-month aggregate.
Removing/changing approval, identity, credentials or budget hides cached data
under the previous binding. Integer overflow is unavailable, not rounded data.
No source identities/URLs, credentials or capabilities are returned to browsers.

Offline checks: `node --test test/workspace-usage.test.mjs`,
`WORKERD_TEST_MODULES=/tmp/router-tools/node_modules node test/workerd-usage.cjs`,
and `PLAYWRIGHT_MODULE=/tmp/router-tools/node_modules/playwright node test/ui-workspace-usage.cjs`.
`PREVIEW_WORKSPACE=1 PREVIEW_USAGE=1 node test/dev-server.mjs` uses invented sources,
budgets and callbacks only. `PROOF_DIR` saves browser screenshots.
