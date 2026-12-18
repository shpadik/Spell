> **Private Router owner login:** after the one-time private owner migration in the root README, the owner signs in with email + password. Router uses that verified session for approved reads; there is no separate tools-key prompt. This does not change any source/account/resource/action approval below. The old owner-key instructions describe legacy API compatibility only; the key cannot bypass a configured private owner account. Existing counterpart configuration and provider isolation prerequisites remain unchanged.

# Owner-installed Viktor read-only counterpart

`viktor_counterpart.py` is an opt-in **deterministic script**, not a model prompt
or Chat handler. It uses Python 3.10+ and the owner workspace's generated Viktor
SDK. Core validation, disabled invocation, dry-run and fixture tests require only
the standard library. Nothing here installs a subscription, authorizes provider
access, changes Router settings, or performs a live verification.

Protocol base reviewed: `af51956` (2026-12-16),
`workspace-integrations.mjs`. This counterpart additionally **requires `action`**
on both request and callback, including `check`. Deploy the matching Router
action support first: the old exact-schema callback rejects this version and
old requests are intentionally rejected. No fallback to action-less requests.

## Authority and installation

Each source owner must approve the exact source, provider identity, resources,
actions and Router audience independently. A shared Router password or a Chat
webhook is not authorization. Keep the handler/config in the source owner's
restricted execution environment. Do not copy credentials or team-specific
connection URLs into this repository, prompts, screenshots, logs or Chat.

From a checkout in the **owning Viktor workspace**, install reviewed files:

```sh
install -d -m 700 /work/integrations/router-counterpart
install -m 600 integrations/viktor_counterpart.py \
  /work/integrations/router-counterpart/viktor_counterpart.py
install -m 600 integrations/viktor-counterpart.example.json \
  /work/integrations/router-counterpart/owner-config.json
python /work/integrations/router-counterpart/viktor_counterpart.py \
  --config owner --dry-run
```

The `--config` argument is a fixed selector, not a file path: `owner` reads
`owner-config.json` beside the installed script; `example` reads the shipped
`viktor-counterpart.example.json` there. Arbitrary paths and symlinks are rejected,
and reads are bounded before JSON parsing.

The shipped config is **disabled and deliberately unusable**: synthetic `.invalid`
origin, placeholder identity pins, invalid account ID, no actual source/connection.
Disabled invocation exits silently without even importing SDK/event helpers.
In a private copy, replace all pins; remove unused providers. The source kind must
be `webhook`, `source_path` is the exact trigger path, `trigger_source_id` is the
SDK **envelope's** source ID, and `source_id` is Router's independently configured
source ID. They are not interchangeable. Set the canonical HTTPS Router origin
(no path/trailing slash/userinfo/query), endpoint ID, per-provider resource IDs
and exact resource values to match the owner's Router registry. GitHub login
comparison is case-sensitive and exact. Cloudflare connection ID is explicit;
its account ID must also match every approved worker's account. Pin the
Cloudflare user ID independently with `expected_user_id`, copied exactly from
`whoami().data.id`. Accepted forms are 32 lowercase hex characters or
`user:` followed by 32 lowercase hex characters. Preserve the prefix if present:
the runtime comparison is exact, with no normalization or prefix stripping.

`actions` is an explicit per-provider allowlist. Start with `["check"]`. Separately
authorize `"list_pull_requests"` for GitHub or `"latest_deployment"` for Cloudflare;
Router's owner registry must allow those same actions. Never infer permission
from an inbound payload. Config allows at most two providers and 20 resources
per provider. Changing/revoking authorization means disabling the handler and
revoking/removing the corresponding Router registry permission, not merely hiding
its UI. Provider metadata/PR titles are disclosed to the approved Router audience.

Only after actual owner approval, set both `owner_approved` and `enabled` to true.
Then run the same `--dry-run` command: it validates config only; it still imports
no SDK, reads no event, calls no provider, and sends no callback. It does **not**
certify credentials or that the provider payload shapes below match this account.

Create a private executable wrapper for the script subscription:

```sh
cat > /work/integrations/router-counterpart/handler.sh <<'SH'
#!/bin/sh
exec uv run --directory /work python \
  /work/integrations/router-counterpart/viktor_counterpart.py \
  --config owner
SH
chmod 700 /work/integrations/router-counterpart/handler.sh
```

Direct live invocation (requires a genuine trigger runtime envelope):

```sh
uv run --directory /work python \
  /work/integrations/router-counterpart/viktor_counterpart.py \
  --config owner
```

`get_event()` supplies the runtime envelope. The handler checks its source path,
source ID and source kind against private owner config before treating its
`payload` as untrusted request data. Never construct the envelope from payload
fields or read `full_payload_path` to bypass this validation.

## Subscription isolation (operator instructions, not executed here)

1. Inspect existing trigger and subscription definitions with `list_triggers()`
   and `list_subscriptions(source_path=...)`. Do not create a duplicate source or
   interrupt the functioning Chat subscription.
   **Verify platform-level owner-only source/subscription access before setup.**
   A private-looking path, file permissions or a shared integration label does
   not prove this. The current creation tools expose no audience ACL; if no
   supported isolation control can be established, stop rather than creating a
   shared source. The current Router transport sends JSON to a tokenized URL,
   not an HMAC signature; a signed raw source is therefore incompatible without
   a separately reviewed transport change. Never weaken webhook authentication
   or reuse Chat to bypass either blocker. Keep any approved credential in the
   operator's secure setup flow, not in source, notes, logs or Chat.
2. Prefer a dedicated owner-restricted raw webhook source. If the source is
   shared with Chat, first exclude **all reserved integration events** from every
   ordinary Chat/model handler, even malformed ones: subscription filter
   `{"not":{"jsonpath":"$.kind","equals":"router.integration.request.v1"}}`.
   Integration payloads/callback capabilities must never reach a model.
3. After owner approval, use `subscribe_script` for this handler, not
   `subscribe_agent`. Set `source_path` to the exact pinned source path,
   `script_path` to `/work/integrations/router-counterpart/handler.sh`,
   a dedicated private subscription `path`, and explicit rate limits such as
   `max_per_minute=2, max_per_day=20` (adjust only with owner approval).
   Use this filter, substituting the approved Router source and endpoint IDs:

   ```json
   {"all":[
     {"jsonpath":"$.kind","equals":"router.integration.request.v1"},
     {"jsonpath":"$.source_id","equals":"REPLACE_WITH_ROUTER_SOURCE_ID"},
     {"jsonpath":"$.endpoint_id","equals":"primary"},
     {"any":[
       {"all":[
         {"jsonpath":"$.provider","equals":"github"},
         {"jsonpath":"$.action","in":["check","list_pull_requests"]}
       ]},
       {"all":[
         {"jsonpath":"$.provider","equals":"cloudflare"},
         {"jsonpath":"$.action","in":["check","latest_deployment"]}
       ]}
     ]}
   ]}
   ```

   Remove unapproved actions/providers from that filter. Filtering reduces work;
   the independent config/envelope/request validation is still mandatory.
4. Use `test_fire_trigger(..., describe_only=True, only_subscription_path=...)`
   on a synthetic fixture before any owner-authorized live test. Test fire still
   permits reads but cannot prove a real callback: the script explicitly skips
   raw HTTP whenever `TRIGGER_TEST_FIRE == "1"`. It never submits approval drafts.
   An offline dry-run is different: no reads at all.
5. A real source-owner-approved end-to-end verification must confirm the typed
   Router result (not an accepted webhook or a draft). No such live test or
   actual subscription creation was performed for these files.

## Narrow provider contract and limitations

GitHub uses `sdk.tools.github_tools.coworker_github_cli`:

- fixed `["api", "--method", "GET", "user", "--jq", "{login}"]`, then exact `login` pin;
- `check`: `repos/{approved_repository}` -> only repository, default branch,
  open issue count, archived and private;
- `list_pull_requests`: exactly
  `repos/{approved_repository}/pulls?state=open&per_page=20` -> only
  `{repository,pull_requests:[{number,title,state,draft,url}]}`.

Each resource call also uses a fixed `--jq` projection, so raw PR bodies/authors
are not passed through CLI output. No paging, raw bodies, authors, email addresses,
logins, arbitrary CLI input or
provider-supplied URLs are forwarded. PRs must be open, numbers positive JS-safe
integers, draft boolean and URLs exactly
`https://github.com/{approved_repository}/pull/{number}`. Titles lose Unicode
controls/formats and are truncated to 200 code points. At most 20 entries; an
oversized/malformed result becomes unavailable. Raw CLI output is bounded to
256 KiB before parsing; the tool gateway may have its own limits.

Cloudflare uses `sdk.v2.connect("cloudflare", connection_id=...)`, `whoami()`,
`search(code=..., truncate=True)` and `execute(code=..., account_id=..., truncate=True)`.
The whoami adapter requires structured `result.data.id` exactly equal to the
configured `expected_user_id`; it never logs or forwards `email`. Both the
legacy hex and namespaced `user:<hex>` ID formats are permitted in config, but
they are not interchangeable pins. A mismatched prefix or user stops before
the search/deployment read. A read-only
SDK shape inspection by the main implementer confirmed whoami has `id` and
`email`, not an account ID. Account authority is therefore not inferred from
whoami: the separately pinned `account_id` is used in both the exact resource
allowlist and fixed GET, and provider API permissions enforce that scope.
Unknown identity shapes fail closed. Never loosen to substring/name matching.

The fixed search code reads `spec.paths` to confirm GET support on
`/accounts/{account_id}/workers/scripts/{script_name}/deployments`. It executes
no code from the search response. Fixed execute code is an async arrow function
calling **`cloudflare.request({method: "GET", path: approvedPath})`**, per the
supported SDK contract, not `fetch`, a presumed client library, arbitrary Router
code, or a prompt. It reads deployed metadata only, never script source,
bindings, environment variables, secrets, logs or deployment bodies. Both
`check` and `latest_deployment` project the newest-first endpoint response to
exactly `{worker,deployment_id,created_on,versions}` (versions is a count).
The expected provider envelope is `{success:true,result:{deployments:[deployment,...]}}`.
The object shape and newest-first behavior were checked against Cloudflare's official
[Wrangler API helper](https://github.com/cloudflare/workers-sdk/blob/main/packages/deploy-helpers/src/deploy/helpers/versions-api.ts)
and [generated SDK response type](https://github.com/cloudflare/cloudflare-python/blob/main/src/cloudflare/types/workers/scripts/deployment_list_response.py).
These contracts have fixture coverage, **not live account verification**.

Search and execute may be approval-gated. Unattended `ApprovalRequired`
exceptions and interactive `Result(kind="draft")` both become
`status:"error"`, `error:"approval_required"`, `result:null`; the owner must
finish approval/allow the fixed read tools in Viktor. This requires the Router
callback enum extension accepting `approval_required`. Other failures
(`ok != true`, denied read, missing deployment, malformed/unknown shape,
identity mismatch, timeout or provider error) use `provider_unavailable`.
A draft is not a successful read;
this code never submits it and never guesses metadata. No retries or polling.
SDK work has a 45-second total deadline (SDK/gateway cancellation behavior may
also impose limits); callbacks are skipped if the capability expires meanwhile.

## Wire and callback safety

Request has exactly:
`kind,request_id,source_id,endpoint_id,provider,resource_id,resource,action,requested_at,expires_at,callback_url`.
`resource` is exactly `{repository}` or `{account_id,script_name}` (no `id`;
the independent `resource_id` must match config). All identities/resources,
action, UUID, timestamps and callback capability are validated **before reads**.
Timestamps are integer epoch milliseconds, at most five minutes old, at most
ten seconds future skew, and have a live TTL of at most five minutes.

Callback body has exactly:
`request_id,source_id,endpoint_id,provider,resource_id,action,status,observed_at,result,error`.
Status is `connected` with a typed projection and null error, or `error` with
null result and `provider_unavailable` (or `approval_required` for a draft).
It never reports raw errors or prints
payloads, identities, secrets or logs. Requests are bounded to 16 KiB and callback bodies to 32 KiB (UTF-8);
64-hex capability-like result strings fail closed.

The URL must exactly match the configured HTTPS origin and
`/api/integrations/callback/{request_id}?token={64 lowercase hex}`. No other
query, port spelling, userinfo, redirect or fragment is accepted. Callback POST
uses stdlib urllib's verified TLS, no environment proxies, no redirects,
10-second timeout and a 16-KiB response-read limit. A failed callback is not
retried. Router remains responsible for hashed capability verification,
single use, expiry, binding/revocation and owner-gated display. Repeated valid
events may repeat reads; Router rejects duplicate callbacks. Configure source
rate limits, rather than treating an inbound request as proof of uniqueness.

## Offline checks

From the repository root:

```sh
python -m unittest discover -s tests -p 'test_viktor_counterpart.py' -v
python -m py_compile integrations/viktor_counterpart.py tests/test_viktor_counterpart.py
python integrations/viktor_counterpart.py \
  --config example --dry-run
```

Tests use synthetic envelopes, in-memory SDK module stubs and an injected
callback sender. They import/call no real SDK, provider, subscription or HTTP
service. They cover source/resource/identity/action pins, exact schema/URL/TTL,
both providers/actions, malformed data, sanitization, draft refusal, callback
limits/redirect refusal, disabled/dry-run SDK isolation and test-fire suppression.
No Python dependency manifest is needed. CI runs these Python tests and a
cross-language fixture in the Node integration suite. That fixture takes real
Router-generated requests through this handler with fake SDK providers, then
ingests its exact callback through Router's real route. It sends nothing to a
provider or external HTTP endpoint.
