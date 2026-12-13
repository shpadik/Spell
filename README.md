# Viktor Router

A private credits dashboard with a large liquid orb, plus a separate **Chat** tab at `/chat`. The legacy webhook chat is paused, not deleted. The dashboard and login still need only the existing D1 binding `DB`: no Cloudflare Secrets.

## Direct-model chat workspace

Open **Chat ↗** in the dashboard header after PIN sign-in. `/chat` uses the same cookie, one-device session and same-origin protection as Settings. A signed-out visitor sees only a sign-in link. Lock and session revocation clear the displayed chat and attachments; chats are not stored in localStorage.

The provisional provider is **OpenRouter**. Its protocol is isolated in `direct-chat.js` so a different provider can replace it without changing authentication, the dashboard or the parked pipeline. Provider selection still needs owner confirmation before deployment.

### Enable real responses

1. In Cloudflare's Worker settings, add `OPENROUTER_API_KEY` as an encrypted **Secret**, never a plaintext variable in this repository. Enter the value directly in Cloudflare, not in a chat, issue or pull request.
2. Redeploy/reload the Worker as Cloudflare requires. The Chat tab loads current text-output models from OpenRouter's `/api/v1/models`, cached in the Worker isolate for five minutes.
3. Choose a model, check its current input/output token prices and supported thinking levels, and send a message. Usage is billed by OpenRouter and **does not use or grant dashboard credits**.

Without a key, Chat explicitly names the missing Secret and disables sending. Dashboard credits, Settings, PIN rules, add-on webhooks and `CHAT_ENABLED=false` are unaffected. No secret reaches the browser. No invented Viktor-only model names are substituted: only models actually returned by the provider appear. Availability depends on the provider account.

### Thinking, files and history

- The provider catalog's `reasoning.supported_efforts` determines the slider, ordered Low → Medium → High → XHigh → Max where supported. A `null` list means all gateway efforts are accepted; absent metadata means no effort selector. Minimal/none-only models use provider defaults. `reasoning.default_effort`, when advertised and selectable, gets the distinctive glow; no recommendation is invented. Each higher level has a brighter, faster contained colour flow; reduced-motion settings disable motion.
- The browser's native picker provides Photos/Google Photos/Files where the device offers them. No Google Photos API or account access is involved. Up to three PNG/JPEG/WebP images or plain-text/code files can be attached, 500 KB total (text files 100 KB each). Images require a vision model. PDFs and other binary documents are explicitly refused. Attachments are sent to the selected model provider and stored with that chat in D1.
- Responses include an expandable **Provider-shared reasoning** section only if the provider returns one. Hidden reasoning is not invented or exposed. Provider reasoning is display-only and not replayed as an instruction.
- `direct_chats` is auto-created in the existing D1 database. It stores titles, messages, attachments, model/effort metadata and provider-shared reasoning, with no separate per-person accounts (the site is one private PIN workspace). Recent 50 chats appear on the left, or behind the history button on phones. Each can be reopened or permanently deleted; operator D1 backups may retain deleted data. These chats are separate from legacy session memory.
- Replies use a non-streaming request with a 60-second timeout and an 8,192-token combined visible/reasoning output cap. The UI shows an honest waiting state and Stop control, not fake intermediate thoughts. Stop cancels waiting; the provider may still finish, save a reply and bill work already started. Check history before retrying. There are no automatic retries.
- Maximum 60 messages per conversation, bounded request/history sizes, and a 75-second same-chat concurrency lease limit individual requests. Completed conversations are not automatically pruned. D1 and Workers request/storage quotas still apply; a PIN owner can incur provider charges. There is no application-level daily spend cap—set provider-side limits.
- Dashboard Settings (mode, memory tier, pinned goal, retry, timeout and auto-summarize) remain saved but are **not consumed by direct chat**. Model and thinking controls in Chat apply to direct requests. GitHub tools, repository access, background agents and website execution are not part of this change.

### Local verification

```sh
node --test test/chat.test.mjs
node --test test/worker.test.mjs test/chat.test.mjs
node --check worker.js && node --check direct-chat.js
node test/dev-server.mjs
# Optional deterministic UI fixture, never a real provider call:
PREVIEW_PROVIDER=1 PORT=8788 node test/dev-server.mjs
# Optional: after installing Playwright + Chromium outside the repo
PLAYWRIGHT_MODULE=/path/to/playwright node test/ui-chat.cjs
```

The fixture catalog is clearly named "Local fixture" and only exists in the opt-in test server. The normal preview and production never fall back to simulated replies. Live paid inference requires the owner's Cloudflare Secret and was not verified without it.

## First visit and one-device login

The page clearly says **No PIN is set yet** until the first visitor chooses and confirms a six-digit PIN. After setup it says **A PIN is already set**. Claim the lock yourself before sharing the URL: there is no way to identify the owner before that first setup. Existing setup cannot be overwritten from the page.

The PIN is never hardcoded or saved in localStorage. D1 `router_auth` holds a unique random salt and a PBKDF2-SHA-256 hash (10,000 iterations, to stay inside the Workers Free CPU limit per request), not the PIN. A random session token is kept in an HttpOnly, SameSite=Strict cookie, Secure on HTTPS, for up to 30 days. Only its SHA-256 hash is stored in D1. Old plaintext localStorage PINs are removed by the page.

There is one active session hash. Each successful login replaces it and immediately revokes the old token on every protected request. A signed-in, visible page checks every three seconds and shows the lock again when revoked (lock screens do not poll); suspended/offline/background pages detect it on their next successful check or on return. Tabs on the same browser share the same cookie and do not count as separate devices. Lock logs out the current session. An old device cannot log out a newer one.

Five failed PIN attempts trigger a shared one-minute lockout, including parallel guesses; a wrong attempt never signs out the active device. A six-digit PIN is still low-entropy, and a global lockout can temporarily block the owner too. Use HTTPS. If somebody else claims the first setup, only the owner/operator should reset the singleton `router_auth` row directly in D1 after confirming permission; there is no public reset route.

## Parked chat: one switch

`const CHAT_ENABLED = false` in `worker.js` is the single production switch. It controls both the rendered UI and the `/run`, `/callback`, `/job/*` and `/memory/clear` routes, which return 503 while paused. No jobs are sent to any webhook. The add-on performs only an explicit HEAD check when saving a link. All orchestrator code, UI and tests remain.

To restore chat later, set the switch to `true` and supply `VIKTOR_WEBHOOK_URL` and `CALLBACK_SECRET` as Cloudflare **Secrets**. The webhook URL contains a token and must never be put in this public repository. No `ACCESS_PIN` Secret is used, even when chat returns: browser APIs use the D1-backed device session.

### Preserved modes

- **Auto** (default): trimmed prompts under 120 characters use Fast; 120 or more use Deep. Short multi-part prompts still use Fast: this deliberately follows the explicit length rule, without another classifier job.
- **Fast**: one `:FAST` job receives the prompt and session context.
- **Deep**: `:PLAN` returns strict `{"task_a":"...","task_b":"..."}` JSON (a code fence or sentence around the object is tolerated); independent `:A` and `:B` jobs launch in parallel with `Promise.all`; `:REVIEW` merges, verifies and polishes the drafts. Four webhook jobs across three stages.

`POST /run` returns 202 immediately; the page polls D1-backed progress. Malformed PLAN JSON, `ERROR:` stage results and webhook delivery failures terminate the pipeline with a clear error and no retry. Duplicate callbacks are acknowledged without overwriting results or dispatching another stage. D1 conditional updates claim each transition once, including concurrent A/B callbacks.

## Shared memory and credits

The browser creates a session UUID in localStorage. Each completed pipeline appends a deterministic, concise topic/outcome excerpt (no additional AI call), retaining the last 2,000 characters. Completion and memory append share a D1 transaction. Failed outcomes are remembered too. Clear Session Memory deletes that session's scratchpad and rotates the browser session so a late old callback cannot refill the new topic.

Credits are `max(0, sum(saved_webhook_amounts) - completed_jobs * 85)` from D1. Each saved webhook has its own owner-entered, non-negative whole-number amount (up to JavaScript’s safe-integer limit per entry). Missing amounts default to 0; there is no fixed allocation or base credit amount. These are this app’s local credits, not credits granted by any outside service. Each callback-completed webhook job counts, including an `ERROR:` reply; a fully completed Deep pipeline uses 340 credits. Refused webhook sends do not count. Existing completed jobs remain included.

The Worker auto-creates `jobs`, `pipelines` and `session_memory` using `CREATE TABLE IF NOT EXISTS`. Legacy `workers` and `api_keys` remain untouched and unused.

## Credits add-on

After PIN sign-in, add or remove any number of your own app’s HTTPS webhooks below the orb. Saving a webhook only stores and counts it; saved links are never used to send jobs, even if parked chat is restored. This does not pool Viktor workspaces or change another service’s credits.

The server parses URLs and refuses `viktor.com` and all subdomains, case-insensitively, including redirect Locations to those hosts. Look-alikes such as `viktor.com.evil.net` are not treated as Viktor. Credentials in URLs, non-HTTPS links, IP literals and local hostnames are refused. Fragments are discarded; canonical duplicate URLs are refused. The database enforces URL uniqueness atomically even during concurrent adds. There is no application-level webhook cap.

The one validation request is **HEAD**, manual redirects, with an abort/deadline at 900 ms. Any timely HTTP response below 500 (including 401/404/405) is a reachability answer; 5xx, network failures and timeouts are refused in plain words. No GET, OPTIONS, POST, retry or redirect follow is sent. This checks reachability, not webhook ownership or ability to accept a future job. It assumes targets honor HTTP’s safe HEAD semantics: no client can guarantee a third-party server will not charge or perform side effects on HEAD. The network check is bounded; database/network scheduling may add time to the overall save request.

`addon_webhooks` auto-creates in existing D1, with ID, canonical full URL, measured latency in milliseconds and creation time. Full links never appear in API responses, application logs or page storage. A list shows only `host/…` (even the first path segment may be a token), measured latency and a Remove button. The multiline input accepts links separated by newlines, whitespace or commas and clears as soon as submitted. A link may be followed by its amount, for example `https://hooks.example.com/… 2,500`; an omitted amount is 0. Each saved link has an editable credit amount and Save button. Amounts are entered manually, never fetched from webhook targets. Existing tables are migrated with `ALTER TABLE ADD COLUMN credits INTEGER NOT NULL DEFAULT 0` only if the column is missing; old rows keep their links but start at 0 credits. Each link gets its own added/refused result with a masked host and reason. Checks run sequentially, one link and at most one HEAD subrequest per authenticated API request, staying below Workers Free’s 50-subrequest limit. No job is sent. HTTPS protects the browser-to-Worker request. Credits, total, meter and orb bubble animate together for 600 ms on each accepted add/removal; reduced-motion uses immediate updates. The existing 30-second visible-page poll refreshes both totals and saved links to pick up changes in another tab/session; no timer was added. A second-device sign-in during validation prevents the old session from saving.

## Settings & Controls

After PIN sign-in, **Settings** (top right, next to Lock) opens a drawer. Everything in it is stored in D1 and shown; with chat parked, the pipeline does not read these settings yet, and no job is sent anywhere. Defaults mirror today's pipeline.

- **Execution & Speed:** default mode (Auto | Fast (1x) | Deep (Parallel Split), default Auto; also preselects the parked runner's mode), auto-mode threshold slider (20–1,000 characters, step 10, default 120), merge strategy (Zero-Credit Direct Merge, 0 extra jobs | AI Reviewer, +1 job; default AI Reviewer, today's `:REVIEW` stage) and job timeout (15s | 30s | 60s, default 15s).
- **Elastic Shared Memory:** memory tier (Standard 2,000 | Boosted 32,000 | Auto-Boost on Deep mode; default Standard), a pinned Core Goal with a live `n / cap chars` meter, and an Auto-summarize switch (default off). The pinned objective is capped by the tier: 2,000 for Standard and Auto-Boost (so it stays anchored in Fast runs too), 32,000 for Boosted. The server refuses an over-cap save, including a tier downgrade that would leave the goal too long.
- **Reliability & Failover:** automatic stage retry switch (default off) and up to five **standby backup slots** for your own external HTTPS endpoints. Backups use the add-on's URL rules (no `viktor.com` or subdomains, HTTPS only, no credentials, IP literals or local hostnames; redirects to Viktor refused) and the same single 900 ms HEAD check for latency. Recheck repeats that one HEAD. Status: **Ready** = first enabled slot whose last check answered (next in line), **Standby** = other enabled slots (or a failed last check), **Disabled** = switched off. Only masked `host/…` labels are returned. Backups are config only: no job is ever sent to them.
- **Account & Security:** update the six-digit PIN (current PIN required; it goes through the same attempt counter and one-minute lockout as sign-in, and a wrong current PIN does not sign you out; the new PIN gets a fresh salt and the same PBKDF2 hash), active-session facts (signed in, expiry, one active session, failed attempts or lockout) and **Revoke All Sessions**, which clears the single active session hash and signs this device out too.

The execution, memory and retry controls save together with **Save settings** (unsaved changes are flagged; closing asks before discarding). Backup, PIN and revoke actions apply immediately. No timer was added: the drawer loads when opened and after each action. Each request makes at most one HEAD subrequest and at most two PBKDF2 hashes (PIN change: verify + new hash, about 3 ms CPU), inside Workers Free limits.

`router_settings` (one row, `id = 1`: `default_mode`, `auto_threshold`, `merge_strategy`, `job_timeout_s`, `memory_tier`, `pinned_objective`, `auto_summarize`, `stage_retry`, `updated_at`) and `router_backup_slots` (`slot` 1–5, unique canonical `url`, `enabled`, `latency_ms`, `check_ok`, `checked_at`, `created_at`) auto-create in D1. Until the first save, GET returns the defaults.

## Routes

| Route | Auth | What it does |
| --- | --- | --- |
| `GET /` | none (holds no secrets) | Dashboard shell and PIN setup/login. |
| `GET /auth/status` | none | Whether a PIN is set and whether this cookie is active; no hashes/tokens returned. |
| `POST /auth/setup` | first claim only | `{pin, confirm_pin}` sets the lock once and signs in. |
| `POST /auth/login` | PIN + attempt limit | `{pin}` replaces the active device session. |
| `POST /auth/logout` | current cookie | Clears this session without affecting a newer one. |
| `GET /credits` | session cookie | D1 credit totals. |
| `GET /webhooks` | session cookie | Masked labels, IDs, latency, creation time and each link’s credit amount (no cap). Never full URLs. |
| `POST /webhooks` | session cookie + same-origin | `{url, credits?}` checks and stores one own-app webhook; returns masked metadata. |
| `PATCH /webhooks/:id` | session cookie + same-origin | `{credits}` edits one link’s amount; no target request. |
| `DELETE /webhooks/:id` | session cookie + same-origin | Removes one saved webhook and its local credit add-on. |
| `GET /settings` | session cookie | Saved settings (or defaults), tier caps, masked backup slots with status/latency, active-session facts. No hashes, tokens or full links. |
| `POST /settings` | session cookie + same-origin JSON | `{action, ...}`: `update` `{settings:{...}}` (partial, validated), `add_backup` `{url}` (one HEAD), `set_backup` `{slot, enabled}`, `check_backup` `{slot}` (one HEAD), `remove_backup` `{slot}`, `change_pin` `{current_pin, new_pin, confirm_pin}`, `revoke_sessions`. |
| `POST /run` | paused | Retained `{prompt, session_id, mode?}` pipeline route. |
| `GET /job/:pipeline_id` | paused | Retained pipeline status route. |
| `POST /memory/clear` | paused | Retained scratchpad clearing route. |
| `POST /callback?secret=` | paused | Retained authenticated Viktor callback route. |

Session IDs accept 1–100 letters, numbers, underscores and hyphens. Prompts are capped at 8,000 characters; callback results at 100,000. Stage job IDs are `${pipeline_id}:FAST`, `:PLAN`, `:A`, `:B`, `:REVIEW`. Webhook payloads stay `{job_id, prompt, callback_url}`.

## Deployment

Keep the existing D1 binding `DB`. Auth, credits and settings tables auto-create. No Cloudflare Secret is needed with chat paused. `keep_vars: true` preserves existing dashboard variables; this change does not delete any dashboard settings.

Main is auto-deployed by Cloudflare Workers Builds. Push only after tests pass. Do not deploy separately.

## Develop

Plain Node 22 with built-in `node:sqlite`; no install step.

```sh
node --test test/worker.test.mjs
node test/dev-server.mjs
```

Preview: http://localhost:8787. Set a made-up six-digit PIN in the page; the in-memory SQLite/D1 harness resets when the server restarts. No default PIN exists. `PREVIEW_CHAT=1 node test/dev-server.mjs` exercises the parked chat with simulated Viktor; production remains paused. A prompt containing `preview-error` demonstrates failure. SQLite can print an experimental warning on Node 22. `PREVIEW_WEBHOOKS=1 node test/dev-server.mjs` stubs HEAD to `hooks.example.com` (accepted) and `dead.example.com` (network failure) for deterministic local screenshots without any target traffic. All other destinations use the normal checker.

## Operational limits

The single webhook allows 10 jobs/minute and 200/day; Deep consumes four jobs. This change adds no pooling, rate-limit scheduler or retries. Delivery requests time out after 15 seconds. No callback means the pipeline remains pending; after ten minutes the page explains that it may still finish. Exactly-once outbound delivery cannot be guaranteed across a Worker interruption between a D1 stage claim and the webhook send; no recovery retry is attempted. `waitUntil` keeps short dispatch work alive, not the minute-long agent runs, which resume via callbacks.
