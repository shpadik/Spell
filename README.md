# Viktor Router

A private, single-workspace prompt runner with Auto / Fast / Deep orchestration and a D1 shared scratchpad. One webhook, no agent-to-agent messages, no revision loops.

## Modes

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
| `GET /` | none (holds no secrets) | Dark glass UI; PIN is kept in localStorage. |
| `GET /credits` | `X-Access-Pin` | D1 credit totals. |
| `POST /run` | `X-Access-Pin` | `{prompt, session_id, mode?}` → `{pipeline_id, job_id, mode, stage, status}`. |
| `GET /job/:pipeline_id` | `X-Access-Pin` | Pipeline, stage, drafts and final result. |
| `POST /memory/clear` | `X-Access-Pin` | `{session_id}` deletes its scratchpad. |
| `POST /callback?secret=` | `CALLBACK_SECRET` | Viktor posts `{job_id, result}`; result must be a non-empty string. |

Session IDs accept 1–100 letters, numbers, underscores and hyphens. Prompts are capped at 8,000 characters; callback results at 100,000. Stage job IDs are `${pipeline_id}:FAST`, `:PLAN`, `:A`, `:B`, `:REVIEW`. Webhook payloads stay `{job_id, prompt, callback_url}`.

## Secrets and deployment

Add `VIKTOR_WEBHOOK_URL`, `CALLBACK_SECRET`, and `ACCESS_PIN` in Cloudflare Worker Settings as **Secrets**. No values are stored in this repository. Without all three, every API route returns 503. Keep the existing D1 binding `DB`.

`keep_vars: true` also preserves dashboard plain-text variables during deployment; Secrets are still the recommended storage. The page asks for the PIN once using a numeric keypad. Nothing limits PIN guesses: use a long PIN.

Main is auto-deployed by Cloudflare Workers Builds. Push only after tests pass. Do not deploy separately.

## Develop

Plain Node 22 with built-in `node:sqlite`; no install step.

```sh
node --test test/worker.test.mjs
node test/dev-server.mjs
```

Preview: http://localhost:8787, fixture PIN `1234`, simulated Viktor and in-memory SQLite behind a D1-shaped harness. It demonstrates all stages at three seconds per callback. A prompt containing `preview-error` demonstrates failure. SQLite can print an experimental warning on Node 22.

## Operational limits

The single webhook allows 10 jobs/minute and 200/day; Deep consumes four jobs. This change adds no pooling, rate-limit scheduler or retries. Delivery requests time out after 15 seconds. No callback means the pipeline remains pending; after ten minutes the page explains that it may still finish. Exactly-once outbound delivery cannot be guaranteed across a Worker interruption between a D1 stage claim and the webhook send; no recovery retry is attempted. `waitUntil` keeps short dispatch work alive, not the minute-long agent runs, which resume via callbacks.
