# Viktor Router

A private credits dashboard with a large liquid orb and a smaller gradient number bubble. Chat is paused, not deleted. The dashboard and login need only the existing D1 binding `DB`: no Cloudflare Secrets.

## First visit and one-device login

The page clearly says **No PIN is set yet** until the first visitor chooses and confirms a six-digit PIN. After setup it says **A PIN is already set**. Claim the lock yourself before sharing the URL: there is no way to identify the owner before that first setup. Existing setup cannot be overwritten from the page.

The PIN is never hardcoded or saved in localStorage. D1 `router_auth` holds a unique random salt and a PBKDF2-SHA-256 hash (10,000 iterations, to stay inside the Workers Free CPU limit per request), not the PIN. A random session token is kept in an HttpOnly, SameSite=Strict cookie, Secure on HTTPS, for up to 30 days. Only its SHA-256 hash is stored in D1. Old plaintext localStorage PINs are removed by the page.

There is one active session hash. Each successful login replaces it and immediately revokes the old token on every protected request. A signed-in, visible page checks every three seconds and shows the lock again when revoked (lock screens do not poll); suspended/offline/background pages detect it on their next successful check or on return. Tabs on the same browser share the same cookie and do not count as separate devices. Lock logs out the current session. An old device cannot log out a newer one.

Five failed PIN attempts trigger a shared one-minute lockout, including parallel guesses; a wrong attempt never signs out the active device. A six-digit PIN is still low-entropy, and a global lockout can temporarily block the owner too. Use HTTPS. If somebody else claims the first setup, only the owner/operator should reset the singleton `router_auth` row directly in D1 after confirming permission; there is no public reset route.

## Parked chat: one switch

`const CHAT_ENABLED = false` in `worker.js` is the single production switch. It controls both the rendered UI and the `/run`, `/callback`, `/job/*` and `/memory/clear` routes, which return 503 while paused. No webhook is called. All orchestrator code, UI and tests remain.

To restore chat later, set the switch to `true` and supply `VIKTOR_WEBHOOK_URL` and `CALLBACK_SECRET` as Cloudflare **Secrets**. The webhook URL contains a token and must never be put in this public repository. No `ACCESS_PIN` Secret is used, even when chat returns: browser APIs use the D1-backed device session.

### Preserved modes

- **Auto** (default): trimmed prompts under 120 characters use Fast; 120 or more use Deep. Short multi-part prompts still use Fast: this deliberately follows the explicit length rule, without another classifier job.
- **Fast**: one `:FAST` job receives the prompt and session context.
- **Deep**: `:PLAN` returns strict `{"task_a":"...","task_b":"..."}` JSON (a code fence or sentence around the object is tolerated); independent `:A` and `:B` jobs launch in parallel with `Promise.all`; `:REVIEW` merges, verifies and polishes the drafts. Four webhook jobs across three stages.

`POST /run` returns 202 immediately; the page polls D1-backed progress. Malformed PLAN JSON, `ERROR:` stage results and webhook delivery failures terminate the pipeline with a clear error and no retry. Duplicate callbacks are acknowledged without overwriting results or dispatching another stage. D1 conditional updates claim each transition once, including concurrent A/B callbacks.

## Shared memory and credits

The browser creates a session UUID in localStorage. Each completed pipeline appends a deterministic, concise topic/outcome excerpt (no additional AI call), retaining the last 2,000 characters. Completion and memory append share a D1 transaction. Failed outcomes are remembered too. Clear Session Memory deletes that session's scratchpad and rotates the browser session so a late old callback cannot refill the new topic.

Credits are `max(0, 16000 - completed_jobs * 85)` from D1 `jobs`. Each callback-completed webhook job counts, including an `ERROR:` reply; a fully completed Deep pipeline uses 340 credits. Refused webhook sends do not count. Existing completed jobs remain included.

The Worker auto-creates `jobs`, `pipelines` and `session_memory` using `CREATE TABLE IF NOT EXISTS`. Legacy `workers` and `api_keys` remain untouched and unused.

## Routes

| Route | Auth | What it does |
| --- | --- | --- |
| `GET /` | none (holds no secrets) | Dashboard shell and PIN setup/login. |
| `GET /auth/status` | none | Whether a PIN is set and whether this cookie is active; no hashes/tokens returned. |
| `POST /auth/setup` | first claim only | `{pin, confirm_pin}` sets the lock once and signs in. |
| `POST /auth/login` | PIN + attempt limit | `{pin}` replaces the active device session. |
| `POST /auth/logout` | current cookie | Clears this session without affecting a newer one. |
| `GET /credits` | session cookie | D1 credit totals. |
| `POST /run` | paused | Retained `{prompt, session_id, mode?}` pipeline route. |
| `GET /job/:pipeline_id` | paused | Retained pipeline status route. |
| `POST /memory/clear` | paused | Retained scratchpad clearing route. |
| `POST /callback?secret=` | paused | Retained authenticated Viktor callback route. |

Session IDs accept 1–100 letters, numbers, underscores and hyphens. Prompts are capped at 8,000 characters; callback results at 100,000. Stage job IDs are `${pipeline_id}:FAST`, `:PLAN`, `:A`, `:B`, `:REVIEW`. Webhook payloads stay `{job_id, prompt, callback_url}`.

## Deployment

Keep the existing D1 binding `DB`. Auth and credits tables auto-create. No Cloudflare Secret is needed with chat paused. `keep_vars: true` preserves existing dashboard variables; this change does not delete any dashboard settings.

Main is auto-deployed by Cloudflare Workers Builds. Push only after tests pass. Do not deploy separately.

## Develop

Plain Node 22 with built-in `node:sqlite`; no install step.

```sh
node --test test/worker.test.mjs
node test/dev-server.mjs
```

Preview: http://localhost:8787. Set a made-up six-digit PIN in the page; the in-memory SQLite/D1 harness resets when the server restarts. No default PIN exists. `PREVIEW_CHAT=1 node test/dev-server.mjs` exercises the parked chat with simulated Viktor; production remains paused. A prompt containing `preview-error` demonstrates failure. SQLite can print an experimental warning on Node 22.

## Operational limits

The single webhook allows 10 jobs/minute and 200/day; Deep consumes four jobs. This change adds no pooling, rate-limit scheduler or retries. Delivery requests time out after 15 seconds. No callback means the pipeline remains pending; after ten minutes the page explains that it may still finish. Exactly-once outbound delivery cannot be guaranteed across a Worker interruption between a D1 stage claim and the webhook send; no recovery retry is attempted. `waitUntil` keeps short dispatch work alive, not the minute-long agent runs, which resume via callbacks.
