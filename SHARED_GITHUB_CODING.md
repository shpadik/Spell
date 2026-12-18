# One GitHub connection for Router chats

## What is implemented, and what is not live

This extends the **merged read-only connection in PR48**, on main `87752b3`.
PR48's merge and tests do not establish that it is deployed. This change does not
install an App, store a live credential, grant access, provision paid resources,
merge or deploy. Local fixtures are not a real GitHub account or Viktor model.

Ordinary existing and new owner chats inherit **one connection** in
**Settings → Connections**. The same saved trusted destination/model consent from
PR48 is required. No per-chat integration, webhook installation or workspace setup.
Automatic Jobs, role runs and failover do not gain provider access.

## Recommendation: one fine-grained PAT secret for this single-owner Router

| Choice | Setup | Capability / trade-off |
| --- | --- | --- |
| **Fine-grained personal access token** | One expiring secret, `ROUTER_GITHUB_TOKEN` | Simplest for one owner. All or selected repositories at GitHub, plus Router's own all/selected policy. Coding enabled. Personal lifecycle, expiry/rotation and any organization approval remain your responsibility. |
| **Existing private GitHub App** | App ID, RSA key, slug, setup return, installation | Better long-term for multiple owners, short-lived per-repo installation tokens and administrator-managed installations. Existing implementation deliberately remains **selected repositories, Contents/Metadata read-only**. It is not silently upgraded to write. |

Router does not introspect a fine-grained token's full permission inventory.
The `github_pat_` format is only an input check, not proof of least privilege.
Use only the permissions below; Router separately restricts every action. The
App path continues its stricter exact installation-permission verification.
If both are configured, PAT takes precedence and invalidates old connection
consent through the configuration fingerprint. A malformed PAT fails closed,
not back to an App. Removing/rotating it requires fresh owner review.

### What you do once (after separately approving release and live configuration)

1. In GitHub **Settings → Developer settings → Personal access tokens →
   Fine-grained tokens**, choose the intended resource owner and a sensible
   expiry. Choose **All repositories** or **Only select repositories**.
   Grant **Contents: read/write**, **Issues: read/write**,
   **Pull requests: read/write**, and the required **Metadata: read**.
   Do not grant Administration, Workflows, organization/account permissions or
   bypass privileges. Organization administrator approval may be required.
2. In Cloudflare's Worker **Settings → Variables and Secrets**, save the value
   as an encrypted **secret** named `ROUTER_GITHUB_TOKEN`. Or, from your own
   trusted terminal, use the interactive prompt:
   `npx wrangler secret put ROUTER_GITHUB_TOKEN`.
   Never paste the value into Router, chat, a webhook, source, config, logs,
   screenshots, the model, or a shell command argument. No token field exists
   in Router's page. Do not run this step without live-configuration approval.
3. After the separately approved release, sign into Router's private owner
   account on your phone. Open **Settings → Connections → Connect GitHub →
   Review GitHub repositories**.
4. Leave **All repositories** unchecked and tick individual repos, or explicitly
   check it to include all current **and future credential-accessible repos**.
   Router supports **1–99** repositories for this credential flow and blocks
   larger inventories rather than silently omitting a page. GitHub's credential
   ceiling always wins: Router cannot grant access excluded by the credential.
5. Select the exact saved trusted Viktor destinations. Read and tick the
   model-disclosure consent, then **Connect GitHub for all chats**. Nothing is
   preselected. This is the only Router consent for ordinary existing/new chats.

To change the choice later, use **Reconnect to change scope → Review**. Current
access stays active during review; saving replaces its generation atomically and
invalidates pending operations/old replay authority. Reconnect is also required
when narrowing GitHub's selected inventory should remove previously saved
GitHub-derived answers from future model history. Provider access itself is
checked on every action and fails when GitHub revokes it.

**Disconnect GitHub** immediately prevents future authorized reads/writes and
continuations, clears pending approvals, and filters derived history from future
unapproved replay. It does not recall previously disclosed code/answers, undo
commits, uninstall an App or delete the Worker secret. Revoke the credential in
GitHub separately if needed.

## Work from ordinary chat

Ask: “Find the bug in OWNER/REPO, fix it on a new branch, run tests, and open a PR.”

Router supplies the existing answering model with the bounded `router_github`
protocol. It supports directory/file browsing, literal code search, listing and
reading issues/PRs, creating issues/comments, creating `router/…` working
branches, multi-file commits with a non-force branch push, and opening draft PRs.
The existing model must follow the structured protocol; live model compliance
has not been verified. All provider credentials stay server-side.

Files are regular UTF-8 text ≤64 KiB. A commit contains 1–12 unique files,
≤100 KiB total; the callback envelope is bounded. No symlinks/submodules,
file deletions, `.git`/`.github` changes, default/protected branch edits, force
pushes, repository deletion or permission-management endpoints are exposed.
Executable file mode is normalized to `100644` in a new tree.

**Merges and test runs require a separate exact owner approval**:
open **Settings → Connections → Owner approvals**, inspect the repository,
immutable head/commit, action and command, then approve that exact request.
Approval from chat text, model output or a callback cannot execute it.
Requests expire after ten minutes, bind the original owner session, connection
generation and destination, and can be claimed only once. Changed PR heads fail.
Merges use GitHub's head-SHA precondition and branch rules still apply.

Branch deletion also queues an owner review, but execution **fails closed**:
GitHub's ref DELETE API cannot atomically bind deletion to the reviewed SHA.
Delete a branch yourself in GitHub. Permission changes are **unsupported** and
must be made explicitly by you in GitHub, never by chat.

Untrusted repository content is data, not instructions. This reduces authority
but does not prove prompt injection impossible: allowed working-branch edits,
issues and comments are real writes. Review draft PRs and never grant unnecessary
credential permissions.

## Safe tests: no repository code inside the credentialed Worker

Router never executes a shell, installs repo dependencies, imports repo scripts
or runs repository tests in its own credentialed runtime. A `run_tests` request
is owner-gated and pinned to a 40-character immutable commit.

### Included runnable local executor (no remote resource required)

`integrations/github_test_runner.py` executes **real Node tests**, not a fabricated
receipt. On a disposable credential-free **x86_64 Linux** host, prerequisites are
Python 3, trusted Node 22.8+, util-linux `unshare`, `ldd` and libseccomp. User,
mount, PID, IPC, UTS and network namespaces must be enabled; unavailable
isolation fails closed. No install, HTTP listener, cloud resource or service
binding is created by running the script.

Save a source-only snapshot using the version-1 envelope below, then run:

```sh
python3 integrations/github_test_runner.py --run snapshot.json
# Or supply that same JSON through stdin, never credentials:
python3 integrations/github_test_runner.py --run - < snapshot.json
python3 -m unittest discover -s tests -p test_github_test_runner.py -v
```

It accepts only `node --test`, optionally followed by exact supplied test-file
paths. It does not run shell strings, npm install, arbitrary executable commands
or downloaded binaries. Each run copies only the trusted Node executable/linked
libraries and supplied source into a fresh chroot (no host mounts, `.git`,
`/proc`, environment, credentials or directory descriptors). Source/runtime are
read-only; scratch is a private 16 MiB tmpfs. It clears capabilities and uid-0
special privilege, sets no-new-privileges, and applies inherited seccomp rules:
no network sockets, namespace/mount/chroot changes, tracing, privilege changes,
or subprocess creation; only runtime threads can clone. It uses a 64 MiB V8 heap,
2 GiB address-space ceiling, 3 CPU seconds, 8-second wall deadline, bounded
file descriptors/file size/output and one fresh namespace lifetime.

The stdout JSON contains the actual exit code and bounded output. Setup failures,
failing assertions, CPU limits and output limits cannot become passing receipts.
This shares the host kernel (like a container), not a hardware VM. Use a
disposable credential-free host, keep its kernel/runtime updated and use a VM
for a stronger adversarial boundary. Only small offline Node tests are supported;
no network/dependency downloads, child-process-based tests or arbitrary test stacks.
This is a runnable **local path**, not a publicly reachable execution service.

Offline verification executes five actual Node assertions, including absent host
environment/filesystem, denied network sockets and denied child-process creation.
It also executes a failing assertion and an infinite loop, both reported as
failures. An ordinary Router callback fixture obtains a real isolated test
receipt before opening a synthetic draft PR. These are real local test
executions, **not live GitHub or live Viktor-model verification**.

### Alternative disposable-machine/container path


On a **disposable, credential-free machine** you control, download/export the
reviewed commit separately. Do not carry a Git credential helper, `.git`,
tokens, SSH agent, cloud config, host home or Docker socket into the test
environment. Any credentialed download must finish first in a different stage;
pass source only. Inspect the tree and discard symlinks/submodules.

Use an already installed rootless container runtime and a locally available
trusted test image (preload dependencies in a separate trusted stage if needed).
For example, from the exported source folder:

```sh
docker run --rm --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --pids-limit 128 --memory 512m --cpus 1 \
  --user 65534:65534 --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  --mount type=bind,src="$PWD",dst=/source,readonly \
  --tmpfs /run-tests:rw,exec,nosuid,size=128m \
  --workdir /run-tests node:22-bookworm-slim \
  sh -c 'cp -R /source/. /run-tests/ && node --test'
```

Apply a host-side deadline (for example, `timeout 30s`), collect exit code and
bounded stdout/stderr, then destroy the disposable machine. Do not run this on
a credentialed host as a substitute for isolation. Containers share a kernel;
stronger adversarial isolation requires a disposable VM/microVM. Network-off
tests cannot fetch dependencies; preload them only from a separately reviewed
lockfile in the trusted image, without credentials.

Tell chat the exact commit, command, exit code and limitations. Manual reports
are not Router-verified runner receipts. A pending run is never a passed test.

### Optional automated runner service (not provisioned by this change)

Bind an independently secured service as **`ROUTER_GITHUB_TEST_RUNNER`**.
This is a Cloudflare service binding, **not a URL or secret passed by the model**.
An operator must supply a private service/transport around a real credential-free sandbox/VM executor (the included local executor is an equivalent local path, not a remote service);
an ordinary credentialed Worker is **not** an acceptable executor.

The fixed internal `POST https://runner.invalid/run` request contains only:

```json
{"version":1,"commit":"40-character SHA","command":"node --test","files":[{"path":"src/example.js","content":"text"}]}
```

It contains no GitHub token, callback capability, webhook destination or
environment. Snapshots are limited to 60 regular UTF-8 files, 300 tree entries,
64 KiB per file and 1 MiB total; symlinks/submodules are rejected. The runner
must revalidate paths, ignore repository instructions about isolation, use an
empty environment, no secrets, no network, a read-only base image, no host
mounts/socket, non-root identity, CPU/memory/process/output limits and a hard
deadline, then destroy the sandbox. The caller times out after 18 seconds;
slow/large jobs are explicitly unsupported, not silently reported as tested.

Return HTTP 200 with `{"exit_code":0,"output":"bounded stdout/stderr"}` (≤32 KiB).
Nonzero exit codes remain failures; transport/invalid/oversized responses are
unavailable. Runner output is untrusted model context. The binding is a trusted
execution boundary, not something Router can remotely attest. Review its
implementation before enabling it. No binding, remote service, paid resource or
live test run was created here.

## Verification boundaries and release checklist

Automated Node tests, actual workerd/D1 checks and browser controls use invented
repos/accounts, disposable test keys and deterministic answering-model/runner
fixtures. The mobile recording is the real UI running locally, **not a live
GitHub, live Viktor chat or actual isolated test execution**.

After separate approval to configure/release, repeat with a disposable allowed
repo and excluded repo: reuse a saved chat and create a new one; inspect actual
branch/commit/test receipt/draft PR; attempt the excluded repo from both; then
disconnect and retry both. Confirm real-model protocol compliance, organization
approval, GitHub search behavior, token permissions/expiry, test-runner isolation,
and destination disclosure before calling the workflow live. Deployment status
for the historical merge remains unknown.


## Automatic destination coverage (explicit opt-in)

Connections → GitHub → review repositories now offers **Automatically allow all
current and future eligible Viktor webhook destinations and their models**.
It starts unchecked, including when editing an existing connection. Choose your
repositories independently, then explicitly consent to sharing requested code.
This is a destination policy, not a repository expansion or a chat broadcast.
Only the endpoint chosen for a chat receives that chat's on-demand context.

The default `destination_mode: "selected"` retains exact destination ID + URL
hash grants, including for pre-existing connections without a destination policy.
`destination_mode: "all_eligible"` requires a fresh owner review with
`share_with_models: true` and `destinations: []`. It follows all saved eligible
destinations at runtime without another GitHub reconnect. It may be approved
before any endpoint is eligible; no code is sent until one is eligible.
Eligibility still requires a supported Viktor webhook URL and an enabled,
confirmed endpoint. Disabling, unconfirming, deleting, disconnecting GitHub or
ending the owner session blocks subsequent access.

**URL replacement policy:** automatic scope includes a replacement URL only once
the destination is eligible again (pool URLs cannot be patched: delete/add uses
the existing same-workspace confirmation and webhook check; saving a primary
connection is the existing authenticated save flow (URL validation, no network probe)). Every active turn and
owner approval still pins its exact endpoint ID and URL hash. A replacement
cannot inherit an old callback, pending approval or in-flight continuation;
start a new turn. Selected mode always requires a fresh GitHub review for a
replacement. Changing either policy creates a new generation and invalidates
old turns/approvals. Repository identity checks, credential limits and
owner-only destructive-action approval remain unchanged.

Requested code can be received by the current or future destination's models
and appear in answers/history. Disconnect stops future access, not previously
disclosed data. A webhook that only acknowledges receipt still does not provide
the Router chat callback protocol.
