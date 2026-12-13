# Viktor Router

A private, single-workspace prompt runner on Cloudflare Workers. The page at `/` sends a prompt to one Viktor webhook and shows the answer Viktor posts back.

## Routes

| Route | Auth | What it does |
| --- | --- | --- |
| `GET /` | none (holds no secrets) | The UI. Asks for the PIN once and keeps it in localStorage. |
| `GET /credits` | `X-Access-Pin` | `16000 - completed_jobs * 85`, counted from D1. |
| `POST /run` | `X-Access-Pin` | `{prompt}` -> `{job_id}`. Forwards to Viktor. |
| `GET /job/:id` | `X-Access-Pin` | Job status and result. The UI polls this. |
| `POST /callback?secret=` | `CALLBACK_SECRET` | Viktor posts `{job_id, result}` here. |

## Secrets

Add these in Cloudflare (Worker > Settings > Variables and Secrets, type Secret) or with `npx wrangler secret put NAME`. Without all three, every route except `/` answers 503.

- `VIKTOR_WEBHOOK_URL`: the full Viktor webhook URL, including `?token=...`
- `CALLBACK_SECRET`: a long random string
- `ACCESS_PIN`: the PIN for the UI. Make it long; nothing limits guesses.

## Develop

```
node --test test/worker.test.mjs   # tests, no install needed
node test/dev-server.mjs           # preview at http://localhost:8787, PIN 1234, fake Viktor
npx wrangler deploy                # deploy
```
