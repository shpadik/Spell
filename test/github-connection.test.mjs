import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { verify, randomUUID } from "node:crypto";
import { loadWorker, fakeDB, executionContext } from "./harness.mjs";
import { githubFixture, DESTINATION, SHA, FILE_SHA,
  readRequest, toolAnswer, reviewGithub, consentBody } from "./github-fixture.mjs";
import { EMAIL, SETUP_KEY, SETUP_HASH } from "./owner-fixture.cjs";

const ORIGIN = "https://viktor-router.fixture.workers.dev", OLD = randomUUID(), NEW = randomUUID();
let worker, env, cookie, fixture, realFetch, receipts, deliveryStatus;
// Every HTTP entry, including callbacks, gets a real ctx. Drain the work it
// schedules: a 202 tool callback must finish its continuation before assertions.
async function call(path, { body, method = body === undefined ? "GET" : "POST",
  headers = {}, session = cookie } = {}) {
  const ctx = executionContext();
  const response = await worker.fetch(new Request(path.startsWith("http") ? path : ORIGIN + path,
    { method, headers: { Cookie: session || "", "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  await ctx.drain();
  return response;
}
const status = async () => (await (await call("/api/github")).json());
const connect = async (patch = {}) => call("/api/github/connect", { body: consentBody(await reviewGithub(call), patch) });
const finish = (payload, answer, extra = {}) => call(payload.callback_url,
  { session: "", body: { job_id: payload.job_id, status: "done", answer, ...extra } });
const job = async id => (await (await call("/api/chat/jobs/" + id)).json()).job;
async function send(id = OLD, text = "Explain the synthetic worker") {
  const response = await call("/api/chat/send", { body: { id, text,
    model: "claude-fable-5-2", effort: "high", mode: "viktor", planning: true, attachments: [] } });
  assert.equal(response.status, 202, await response.clone().text());
  return (await response.json()).job_id;
}
const latest = () => receipts.at(-1);
const context = payload => payload.messages.find(message => message.content.startsWith("Router-fetched GitHub context"));
function noSecrets(value) {
  const text = JSON.stringify(value);
  for (const secret of ["PRIVATE KEY", "synthetic-installation-token", "synthetic-only"])
    assert.ok(!text.includes(secret), secret);
}
function databaseDump() {
  return env.DB.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()
    .map(({ name }) => [name, env.DB.db.prepare(`SELECT * FROM "${name}"`).all()]);
}
beforeEach(async () => {
  worker = await loadWorker(); fixture = githubFixture(); receipts = []; deliveryStatus = 202;
  env = { ...fixture.env, DB: fakeDB(), ROUTER_OWNER_SETUP_KEY_SHA256: SETUP_HASH };
  const response = await call("/auth/setup", { body: { email: EMAIL, setup_key: SETUP_KEY,
    password: "synthetic-owner-password", confirm_password: "synthetic-owner-password" }, session: "" });
  assert.equal(response.status, 200);
  cookie = response.headers.get("Set-Cookie").split(";")[0];
  realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (new URL(url).origin === "https://api.github.com") return fixture.fetcher(url, init);
    assert.equal(url, DESTINATION, "no live/unknown destination permitted by fixture");
    assert.equal(init.method, "POST"); assert.equal(init.redirect, "manual");
    receipts.push(JSON.parse(init.body));
    return new Response("Synthetic only", { status: deliveryStatus,
      headers: deliveryStatus >= 300 ? { Location: "https://canary.invalid" } : {} });
  };
  await call("/api/chat/connection", { body: { url: DESTINATION } });
  // A real chat created by ordinary send BEFORE connecting, not a hand-inserted
  // chat row. This old saved chat and a future chat must inherit one connection.
  await send(OLD, "Synthetic message before GitHub setup");
  assert.equal((await finish(latest(), "Synthetic ordinary answer")).status, 200);
  receipts.length = 0;
});
afterEach(() => { globalThis.fetch = realFetch; env.DB.db.close(); });

test("offline private status, operator preparation and retired per-chat routes", async () => {
  delete env.ROUTER_GITHUB_PRIVATE_KEY;
  const response = await call("/api/github"), data = await response.json();
  assert.equal(data.configured, false); assert.equal(data.connected, false);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal((await call("/api/github/start", { body: {} })).status, 503);
  assert.equal(fixture.state.calls.length, 0);
  assert.equal((await call("/api/github", { session: "" })).status, 401);
  Object.assign(env, fixture.env);
  for (const route of ["approve", "revoke", "read", "run"])
    assert.equal((await call("/api/github/" + route, { body: {} })).status, 404);
});
test("shared sessions, integration keys and cross-origin callers cannot configure GitHub", async () => {
  assert.equal((await call("/api/github/start", { body: {}, headers: { Origin: "https://evil.example" } })).status, 403);
  env.DB.db.prepare("UPDATE router_auth SET owner_email=NULL").run();
  for (const route of ["", "/start", "/prepare", "/connect"])
    assert.equal((await call("/api/github" + route, { body: route ? {} : undefined,
      headers: { "X-Router-Integration-Key": "a".repeat(64) } })).status, 403);
  assert.equal(fixture.state.calls.length, 0);
});
test("setup start/callback state is session-bound, one-use and never activates sharing", async () => {
  const start = await (await call("/api/github/start", { body: {} })).json();
  const url = new URL(start.authorization_url);
  assert.equal(url.origin + url.pathname, "https://github.com/apps/synthetic-router/installations/new");
  assert.equal(fixture.state.calls.length, 0);
  const callback = "/api/github/setup?installation_id=456&state=" + url.searchParams.get("state");
  assert.equal((await call(callback + "bad")).status, 403);
  assert.equal((await call(callback)).status, 303);
  assert.equal((await status()).connected, false);
  assert.equal((await status()).candidate.repositories[0].id, 17);
  const count = fixture.state.calls.length;
  assert.equal((await call(callback)).status, 403);
  assert.equal(fixture.state.calls.length, count);
  await send(NEW);
  assert.ok(!latest().messages.some(message => message.content.includes("router_github")));
});
for (const kind of ["expiry", "configuration", "logout", "origin", "disconnect"])
  test("setup callback refuses changed " + kind + " before discovery", async () => {
    const start = await (await call("/api/github/start", { body: {} })).json();
    let callback = "/api/github/setup?installation_id=456&state=" + new URL(start.authorization_url).searchParams.get("state");
    if (kind === "expiry") env.DB.db.prepare("UPDATE router_github_app_setup SET expires_at=0").run();
    if (kind === "configuration") env.ROUTER_GITHUB_APP_SLUG = "rotated";
    if (kind === "logout") await call("/auth/logout", { body: {} });
    if (kind === "origin") callback = "https://other.example" + callback;
    if (kind === "disconnect") await call("/api/github", { method: "DELETE" });
    assert.ok([401, 403].includes((await call(callback)).status));
    assert.equal(fixture.state.calls.length, 0);
  });
test("review requires explicit model-sharing, selected repos and exact saved destination binding", async () => {
  const review = await reviewGithub(call);
  assert.equal(review.connected, false); assert.equal(receipts.length, 0);
  for (const patch of [{ share_with_models: false }, { destinations: [] }, { repository_ids: [] },
    { token: "pasted" }, { candidate_generation: randomUUID() }, { repository_ids: [999] },
    { destinations: [{ id: "primary", binding: "stale" }] }]) {
    const response = await call("/api/github/connect", { body: consentBody(review, patch) });
    assert.ok([400, 409].includes(response.status), JSON.stringify(patch));
    assert.equal((await status()).connected, false);
  }
  assert.equal((await call("/api/github/connect", { body: consentBody(review) })).status, 200);
  assert.equal((await call("/api/github/connect", { body: consentBody(review) })).status, 409);
  const data = await status();
  assert.equal(data.destinations[0].trusted, true); assert.equal(data.repositories[0].id, 17);
  noSecrets(data);
  const signed = fixture.state.calls[0].authorization.slice(7), [header, payload, signature] = signed.split(".");
  assert.equal(JSON.parse(Buffer.from(header, "base64url")).alg, "RS256");
  const claims = JSON.parse(Buffer.from(payload, "base64url"));
  assert.equal(claims.iss, "123"); assert.ok(claims.exp - claims.iat <= 600);
  assert.ok(verify("RSA-SHA256", Buffer.from(header + "." + payload), fixture.state.publicKey, Buffer.from(signature, "base64url")));
  assert.ok(fixture.state.calls.every(call => call.redirect === "manual"));
});
for (const [name, patch] of [
  ["all repositories", { repository_selection: "all" }], ["suspension", { suspended_at: "2026-12-17T00:00:00Z" }],
  ["wrong installation", { id: 999 }], ["wrong app", { app_id: 999 }],
  ["write access", { permissions: { contents: "write", metadata: "read" } }],
  ["extra permission", { permissions: { contents: "read", metadata: "read", administration: "read" } }],
]) test("review refuses " + name, async () => {
  Object.assign(fixture.state.info, patch);
  assert.equal((await call("/api/github/prepare", { body: {} })).status, 403);
  assert.equal((await status()).connected, false); assert.equal(fixture.state.calls.length, 1);
});
test("ordinary callback tool loop works for actual pre-existing and future chats, without raw code storage", async () => {
  assert.equal((await connect()).status, 200);
  for (const id of [OLD, NEW]) {
    const jobId = await send(id), initial = latest();
    assert.ok(initial.messages.some(message => message.content.includes("ALL owner chats")));
    noSecrets(initial.messages);
    assert.equal((await finish(initial, toolAnswer([readRequest({ action: "list_directory", path: "" })]))).status, 202);
    const directory = latest();
    assert.ok(context(directory).content.includes('"name":"src"'));
    assert.ok(!context(directory).content.includes(fixture.state.content));
    assert.equal((await finish(directory, toolAnswer())).status, 202);
    const continuation = latest(), fetched = context(continuation);
    assert.equal(continuation.kind, "chat.message"); assert.equal(continuation.job_id, jobId);
    assert.ok(fetched.content.includes(JSON.stringify(fixture.state.content)));
    assert.ok(fetched.content.includes(SHA)); assert.match(fetched.content, /untrusted repository data/);
    assert.notEqual(continuation.callback_url, directory.callback_url);
    assert.equal((await finish(directory, "stale callback")).status, 401);
    noSecrets(continuation.messages);
    assert.equal((await finish(continuation, "Synthetic derived answer")).status, 200);
    assert.equal((await job(jobId)).status, "done");
    const thread = await (await call("/api/chat/threads/" + id)).json();
    assert.equal(thread.messages.at(-1).content, "Synthetic derived answer");
    assert.ok(thread.messages.at(-1).github_context.generation);
    const dump = JSON.stringify(databaseDump());
    assert.ok(!dump.includes(JSON.stringify(fixture.state.content).slice(1, -1)));
    assert.ok(!dump.includes("Router-fetched GitHub context"));
  }
  const mint = fixture.state.calls.filter(call => call.path.endsWith("access_tokens")).at(-1);
  assert.deepEqual(mint.body, { permissions: { contents: "read", metadata: "read" }, repository_ids: [17] });
  assert.ok(fixture.state.calls.some(call => call.path.endsWith("?ref=" + SHA)));
});
for (const change of ["disconnect", "reconnect"])
  test("one scope snapshot prevents untracked private history during " + change, async () => {
    await connect(); await send(); await finish(latest(), "DERIVED-RACE-SENTINEL");
    receipts.length = 0;
    const originalPrepare = env.DB.prepare;
    let fired = false;
    env.DB.prepare = sql => {
      const wrap = statement => ({
        ...statement, bind: (...args) => wrap(statement.bind(...args)),
        first: async () => {
          const row = await statement.first();
          if (!fired && sql === "SELECT * FROM router_github_app_connection WHERE id=1") {
            fired = true;
            env.DB.db.prepare("UPDATE router_github_app_connection SET generation=?,config_hash=?")
              .run(randomUUID(), change === "disconnect" ? "" : row.config_hash);
          }
          return row;
        },
      });
      return wrap(originalPrepare(sql));
    };
    const id = await send();
    assert.equal(fired, true);
    assert.equal(receipts.length, 0, "old history is never sent under missing/replacement consent");
    assert.equal(env.DB.db.prepare("SELECT status FROM workspace_chat_jobs WHERE id=?").get(id).status, "error");
  });
test("connect cannot commit global sharing after owner logout at the atomic batch", async () => {
  const review = await reviewGithub(call), originalPrepare = env.DB.prepare;
  let fired = false;
  env.DB.prepare = sql => {
    const wrap = statement => ({
      ...statement, bind: (...args) => wrap(statement.bind(...args)),
      run: () => {
        if (!fired && sql.includes("UPDATE router_github_app_connection SET config_hash=")) {
          fired = true;
          env.DB.db.prepare("UPDATE router_auth SET session_hash='',expires_at=0").run();
          env.DB.db.prepare("DELETE FROM router_sessions").run();
        }
        return statement.run();
      },
    });
    return wrap(originalPrepare(sql));
  };
  assert.ok([401, 409].includes((await call("/api/github/connect", { body: consentBody(review) })).status));
  assert.equal(fired, true);
  assert.equal(env.DB.db.prepare("SELECT config_hash FROM router_github_app_connection WHERE id=1").get().config_hash, "");
});
test("ordinary non-code answers need no provider read", async () => {
  await connect(); const count = fixture.state.calls.length;
  await send(NEW, "Say hello");
  assert.equal((await finish(latest(), "Hello")).status, 200);
  assert.equal(fixture.state.calls.length, count);
});
for (const change of ["disconnect", "reconnect", "configuration", "destination"])
  test("tagged final answer is omitted from replay after " + change, async () => {
    await connect(); await send(); await finish(latest(), toolAnswer());
    await finish(latest(), "DERIVED-SECRET-SENTINEL");
    if (change === "disconnect") await call("/api/github", { method: "DELETE" });
    if (change === "reconnect") await connect();
    if (change === "configuration") env.ROUTER_GITHUB_APP_ID = "999";
    if (change === "destination") {
      env.DB.db.prepare("UPDATE router_chat_connection SET url=?").run(DESTINATION.replace("synthetic-only", "changed"));
      // Adapter is fail-closed; inspect filtering directly at the same interface
      // used for all outgoing chat payloads rather than allowing a second URL.
      const { githubFilterMessages } = await import("../github-chat.mjs");
      const thread = await (await call("/api/chat/threads/" + OLD)).json();
      const filtered = await githubFilterMessages(env, DESTINATION.replace("synthetic-only", "changed"), thread.messages);
      assert.ok(!JSON.stringify(filtered).includes("DERIVED-SECRET-SENTINEL"));
      return;
    }
    await send();
    assert.ok(!JSON.stringify(latest().messages).includes("DERIVED-SECRET-SENTINEL"));
    assert.ok(JSON.stringify(latest().messages).includes("GitHub-derived answer omitted"));
  });
for (const change of ["disconnect", "reconnect", "configuration", "destination", "session", "turn-expiry", "job-expiry", "chat"])
  test("callback refuses revoked " + change + " without provider reads or final storage", async () => {
    await connect(); const id = await send(), payload = latest();
    if (change === "disconnect") await call("/api/github", { method: "DELETE" });
    if (change === "reconnect") await connect();
    if (change === "configuration") env.ROUTER_GITHUB_APP_ID = "999";
    if (change === "destination") env.DB.db.prepare("UPDATE router_chat_connection SET url=?").run(DESTINATION + "changed");
    if (change === "session") await call("/auth/logout", { body: {} });
    if (change === "turn-expiry") env.DB.db.prepare("UPDATE router_github_turns SET expires_at=0").run();
    if (change === "job-expiry") env.DB.db.prepare("UPDATE workspace_chat_jobs SET expires_at=0 WHERE id=?").run(id);
    if (change === "chat") env.DB.db.prepare("UPDATE workspace_chats SET active_job=NULL WHERE id=?").run(OLD);
    const count = fixture.state.calls.length, deliveries = receipts.length;
    assert.ok([401, 403, 409, 410].includes((await finish(payload, toolAnswer())).status));
    assert.equal(fixture.state.calls.length, count); assert.equal(receipts.length, deliveries);
    assert.ok(!JSON.stringify(databaseDump()).includes(JSON.stringify(fixture.state.content).slice(1, -1)));
  });
for (const change of ["disconnect", "configuration", "destination", "session", "reconnect"])
  test("in-flight file data discarded on " + change, async () => {
    await connect(); const id = await send(), payload = latest(), count = receipts.length;
    fixture.state.onFile = async () => {
      if (change === "disconnect") await call("/api/github", { method: "DELETE" });
      if (change === "configuration") env.ROUTER_GITHUB_APP_ID = "999";
      if (change === "destination") env.DB.db.prepare("UPDATE router_chat_connection SET url=?").run(DESTINATION + "changed");
      if (change === "session") await call("/auth/logout", { body: {} });
      if (change === "reconnect") await connect();
    };
    assert.equal((await finish(payload, toolAnswer())).status, 202);
    assert.equal(receipts.length, count);
    assert.equal(env.DB.db.prepare("SELECT status FROM workspace_chat_jobs WHERE id=?").get(id).status, "error");
    assert.ok(!JSON.stringify(databaseDump()).includes(JSON.stringify(fixture.state.content).slice(1, -1)));
  });
test("disconnect wins an in-flight candidate preparation and consent review", async () => {
  fixture.state.onList = () => call("/api/github", { method: "DELETE" });
  assert.ok([403, 409].includes((await call("/api/github/prepare", { body: {} })).status));
  assert.equal((await status()).candidate, null);
  fixture.state.onList = null;
  const review = await reviewGithub(call);
  fixture.state.onList = () => call("/api/github", { method: "DELETE" });
  assert.ok([403, 409].includes((await call("/api/github/connect", { body: consentBody(review) })).status));
  assert.equal((await status()).connected, false);
});
for (const phase of ["final", "progress"]) for (const change of ["disconnect", "logout", "destination"])
  test("atomic " + phase + " publication guard beats " + change + " after preflight", async () => {
    await connect(); await send();
    await finish(latest(), toolAnswer());
    const payload = latest(), originalPrepare = env.DB.prepare;
    let fired = false;
    // This adapter hook runs AFTER async preflight, at the actual SQLite write.
    // It models a concurrent owner's revocation, without editing the backend.
    const revoke = () => {
      fired = true;
      if (change === "disconnect")
        env.DB.db.prepare("UPDATE router_github_app_connection SET generation=?").run(randomUUID());
      if (change === "logout") {
        env.DB.db.prepare("UPDATE router_auth SET session_hash='',expires_at=0").run();
        env.DB.db.prepare("DELETE FROM router_sessions").run();
      }
      if (change === "destination")
        env.DB.db.prepare("UPDATE router_chat_connection SET url=?").run(DESTINATION + "changed");
    };
    env.DB.prepare = sql => {
      const wrap = statement => ({
        ...statement,
        bind: (...args) => wrap(statement.bind(...args)),
        run: () => {
          if (!fired && sql.includes(phase === "final" ?
            "UPDATE workspace_chat_jobs SET status = ?" : "INSERT INTO workspace_chat_progress"))
            revoke();
          return statement.run();
        },
      });
      return wrap(originalPrepare(sql));
    };
    const response = phase === "final" ? await finish(payload, "MUST-NOT-BE-PUBLISHED") :
      await call(payload.callback_url, { session: "", body: { job_id: payload.job_id,
        status: "progress", seq: 1, answer: "MUST-NOT-BE-PUBLISHED" } });
    assert.equal(response.status, 200);
    assert.equal(fired, true);
    assert.ok(!JSON.stringify(databaseDump()).includes("MUST-NOT-BE-PUBLISHED"));
  });
test("unknown, unconfirmed and unsupported pool destinations cannot inherit consent", async () => {
  await reviewGithub(call);
  env.DB.db.prepare("INSERT INTO addon_webhooks(id,url,label,enabled,status,latency_ms,created_at) VALUES (?,?,?,?,?,?,?)")
    .run("unknown", DESTINATION.replace("wh_github_fixture", "wh_unknown"), "Synthetic", 1, "unconfirmed", 0, Date.now());
  const review = await status(), unconfirmed = review.destinations.find(row => row.id === "unknown");
  assert.equal(unconfirmed.eligible, false);
  assert.equal((await call("/api/github/connect", { body: consentBody(review,
    { destinations: [{ id: unconfirmed.id, binding: unconfirmed.binding }] }) })).status, 409);
  assert.equal((await connect()).status, 200);
  assert.equal((await status()).destinations.find(row => row.id === "unknown").trusted, false);
  const { githubScope } = await import("../github-connection.mjs");
  assert.equal(await githubScope(env, DESTINATION.replace("wh_github_fixture", "wh_unknown")), null);
  env.DB.db.prepare("UPDATE addon_webhooks SET url=?,status='ready'").run("https://evil.example/?token=synthetic");
  assert.equal((await status()).destinations.find(row => row.id === "unknown").eligible, false);
});
test("delivery errors never fail over or follow redirects with disclosed context", async () => {
  await connect();
  // A healthy saved pool endpoint exists, but it was NOT explicitly approved
  // for model sharing. A GitHub-bearing turn must never retry there.
  env.DB.db.prepare("INSERT INTO addon_webhooks(id,url,label,enabled,status,latency_ms,created_at) VALUES (?,?,?,?,?,?,?)")
    .run("untrusted", DESTINATION.replace("wh_github_fixture", "wh_pool"), "Synthetic pool", 1, "ready", 1, Date.now());
  deliveryStatus = 302;
  const count = receipts.length, id = await send();
  assert.equal(receipts.length, count + 1);
  assert.equal((await job(id)).status, "error");
  assert.equal(fixture.state.calls.filter(call => call.path.includes("/contents/")).length, 0);
  await call("/api/chat/jobs/" + id); assert.equal(receipts.length, count + 1);
});
test("current-scope replay is retained only for approved destinations and owner requests", async () => {
  await connect(); await send(); await finish(latest(), toolAnswer());
  await finish(latest(), "APPROVED-DERIVED-ANSWER");
  const { githubFilterMessages } = await import("../github-chat.mjs");
  const thread = await (await call("/api/chat/threads/" + OLD)).json();
  assert.ok(JSON.stringify(await githubFilterMessages(env, DESTINATION, thread.messages)).includes("APPROVED-DERIVED-ANSWER"));
  assert.ok(!JSON.stringify(await githubFilterMessages(env, DESTINATION, thread.messages, false)).includes("APPROVED-DERIVED-ANSWER"));
  assert.ok(!JSON.stringify(await githubFilterMessages(env, DESTINATION.replace("wh_github_fixture", "wh_unknown"), thread.messages))
    .includes("APPROVED-DERIVED-ANSWER"));
});
test("malformed/oversized tool blocks are rejected; concurrent callbacks read once", async () => {
  await connect(); await send(); const payload = latest();
  for (const answer of ["```router_github\nno\n```", "```router_github\n" + " ".repeat(8000) + "\n``", toolAnswer([]),
    toolAnswer(Array(4).fill(readRequest())), "```router_github\n" + "x".repeat(8200) + "\n```"])
    assert.equal((await finish(payload, answer)).status, 400);
  const count = receipts.length;
  const responses = await Promise.all([finish(payload, toolAnswer()), finish(payload, toolAnswer())]);
  assert.ok(responses.every(response => [202, 403, 409, 410].includes(response.status)));
  assert.equal(receipts.length, count + 1);
  assert.equal(fixture.state.calls.filter(call => call.path.includes("/contents/")).length, 1);
});
for (const request of [readRequest({ repository: "unselected/repo" }), readRequest({ action: "write" }),
  ...["../secret", "/etc/passwd", "a//b", "a/./b", "a\\b", "https://evil.example/x", "a%2fb", "a?b", "a#b", "a\u0000b"]
    .map(path => readRequest({ path })),
  ...["../main", "-bad", "refs//main", "main?x", "a..b"].map(ref => readRequest({ ref }))])
  test("tool request rejected without provider contact: " + JSON.stringify(request), async () => {
    await connect(); await send(); const count = fixture.state.calls.length;
    assert.equal((await finish(latest(), toolAnswer([request]))).status, 202);
    assert.match(context(latest()).content, /"error"/);
    assert.equal(fixture.state.calls.length, count);
    assert.ok(!context(latest()).content.includes(JSON.stringify(fixture.state.content)));
  });
for (const [name, patch] of [
  ["directory", { type: "dir" }], ["symlink", { type: "symlink" }], ["target", { target: "secret" }],
  ["submodule", { submodule_git_url: "https://github.com/x/y" }], ["wrong path", { path: "secret" }],
  ["wrong sha", { sha: "f".repeat(40) }], ["encoding", { encoding: "none" }],
  ["invalid utf8", { size: 1, content: "/w==" }], ["size mismatch", { size: 1 }],
]) test("file " + name + " never enters model context", async () => {
  await connect(); await send(); fixture.state.file = patch;
  await finish(latest(), toolAnswer());
  assert.match(context(latest()).content, /"error"/);
  assert.ok(!context(latest()).content.includes(JSON.stringify(fixture.state.content)));
});
for (const [name, mutate] of [
  ["oversize", state => { state.content = "x".repeat(65537); }],
  ["binary", state => { state.content = "\u0000"; }],
  ["symlink tree", state => { state.treeMode = "120000"; }],
  ["submodule tree", state => { state.treeMode = "160000"; }],
  ["symlink directory", state => { state.directoryMode = "120000"; }],
  ["suspension", state => { state.info.suspended_at = "2026-12-17"; }],
]) test(name + " is an ordinary safe tool error, never raw file data", async () => {
  await connect(); await send(); mutate(fixture.state);
  await finish(latest(), toolAnswer());
  assert.match(context(latest()).content, /"error"/);
  assert.ok(!JSON.stringify(databaseDump()).includes("Router-fetched GitHub context"));
});
test("directory listing excludes symlinks/submodules and is capped at 80", async () => {
  await connect(); await send();
  fixture.state.directoryEntries = [
    { path: "link", type: "blob", mode: "120000", sha: FILE_SHA },
    { path: "submodule", type: "commit", mode: "160000", sha: FILE_SHA },
    ...Array.from({ length: 81 }, (_, index) => ({ path: "file" + index, type: "blob", mode: "100644", sha: FILE_SHA })),
  ];
  await finish(latest(), toolAnswer([readRequest({ action: "list_directory", path: "src" })]));
  const data = JSON.parse(context(latest()).content.split("\n").slice(1).join("\n"))[0];
  assert.equal(data.entries.length, 80); assert.equal(data.truncated, true);
  assert.ok(!data.entries.some(entry => ["link", "submodule"].includes(entry.name)));
  assert.ok(!fixture.state.calls.some(call => call.path.includes("/contents/")));
});
test("three tool rounds, per-turn 128 KiB context and request/provider body limits", async () => {
  await connect(); const id = await send();
  fixture.state.content = "x".repeat(65536);
  await finish(latest(), toolAnswer([readRequest(), readRequest(), readRequest()]));
  const first = context(latest()).content;
  assert.equal((first.match(/budget exhausted/g) || []).length, 2);
  await finish(latest(), toolAnswer()); await finish(latest(), toolAnswer());
  assert.equal((await finish(latest(), toolAnswer())).status, 410);
  assert.equal((await job(id)).status, "error");
  assert.equal((await call("/api/github/connect", { body: { token: "x".repeat(17000) } })).status, 413);
  globalThis.fetch = async () => new Response("x".repeat(300000));
  assert.equal((await call("/api/github/prepare", { body: {} })).status, 413);
});
test("provider redirect/errors are sanitized, never followed or echoed", async () => {
  await connect(); await send();
  globalThis.fetch = async (url, init) => {
    if (new URL(url).origin === "https://api.github.com")
      return new Response("private-provider-token", { status: 302, headers: { Location: "https://evil.example" } });
    assert.equal(url, DESTINATION); receipts.push(JSON.parse(init.body)); return new Response(null, { status: 202 });
  };
  await finish(latest(), toolAnswer());
  assert.match(context(latest()).content, /"error"/);
  assert.ok(!JSON.stringify(latest()).includes("private-provider-token"));
});

const automatic = { destination_mode: "all_eligible", destinations: [] };
function pool(id, { url = DESTINATION.replace("wh_github_fixture", "wh_" + id), enabled = 1, status = "ready" } = {}) {
  env.DB.db.prepare("INSERT INTO addon_webhooks(id,url,label,enabled,status,latency_ms,created_at) VALUES (?,?,?,?,?,?,?)")
    .run(id, url, "Synthetic", enabled, status, 0, Date.now());
  return url;
}
test("automatic destination scope requires explicit owner review and model consent; legacy defaults remain exact", async () => {
  const review = await reviewGithub(call);
  assert.equal(review.destination_mode, "selected");
  for (const patch of [
    { ...automatic, share_with_models: false }, { ...automatic, destination_mode: "all" },
    { ...automatic, destination_mode: null }, { destination_mode: "all_eligible" },
    { ...automatic, repository_ids: [] },
  ]) assert.equal((await call("/api/github/connect", { body: consentBody(review, patch) })).status, 400);
  assert.equal((await call("/api/github/connect", { session: "", body: consentBody(review, automatic) })).status, 401);
  assert.equal((await call("/api/github/connect", { body: consentBody(review, automatic), headers: { Origin: "https://evil.invalid" } })).status, 403);
  assert.equal((await status()).connected, false);
  assert.equal((await connect()).status, 200);
  // Missing policy row is the real upgrade path for existing consents.
  env.DB.db.prepare("DELETE FROM router_github_destination_policy").run();
  const future = pool("future_exact");
  const { githubScope } = await import("../github-connection.mjs");
  assert.equal((await status()).destination_mode, "selected");
  assert.equal(await githubScope(env, future), null);
  assert.ok(await githubScope(env, DESTINATION));
});
test("automatic scope includes current and future eligible endpoints, never expands repository selection", async () => {
  const current = pool("current");
  assert.equal((await connect(automatic)).status, 200);
  const { githubScope, githubRepositoryAccess } = await import("../github-connection.mjs");
  assert.ok(await githubScope(env, current));
  const future = pool("future");
  const scope = await githubScope(env, future);
  assert.ok(scope); assert.equal(scope.repository_mode, "selected");
  assert.deepEqual(scope.repositories.map(repo => repo.id), [17]);
  await assert.rejects(githubRepositoryAccess(env, scope, "excluded/private", async () => {}), /not selected/);
  assert.equal((await status()).destination_mode, "all_eligible");
  assert.ok((await status()).destinations.filter(row => row.eligible).every(row => row.trusted));
  await call("/api/github", { method: "DELETE" });
  assert.equal(await githubScope(env, future), null);
});
test("automatic scope never authorizes disabled, unconfirmed, deleted or unsupported endpoints", async () => {
  await connect(automatic);
  const { githubScope } = await import("../github-connection.mjs");
  for (const [id, options] of [
    ["disabled", { enabled: 0 }], ["unconfirmed", { status: "unconfirmed" }],
    ["unsupported", { url: "https://evil.invalid/receiver?token=synthetic" }],
  ]) {
    const url = pool(id, options);
    assert.equal(await githubScope(env, url), null);
    assert.equal((await status()).destinations.find(row => row.id === id).trusted, false);
  }
  const confirmed = DESTINATION.replace("wh_github_fixture", "wh_unconfirmed");
  env.DB.db.prepare("UPDATE addon_webhooks SET status='ready' WHERE id='unconfirmed'").run();
  assert.ok(await githubScope(env, confirmed), "future confirmation joins without reconnect");
  env.DB.db.prepare("DELETE FROM addon_webhooks WHERE id='unconfirmed'").run();
  assert.equal(await githubScope(env, confirmed), null);
});
test("automatic scope can be consented with zero eligible endpoints; no code flows until eligibility", async () => {
  env.DB.db.prepare("DELETE FROM router_chat_connection").run();
  assert.equal((await connect(automatic)).status, 200);
  assert.deepEqual((await status()).destinations, []);
  const url = pool("later", { status: "unconfirmed" });
  const { githubScope } = await import("../github-connection.mjs");
  assert.equal(await githubScope(env, url), null);
  env.DB.db.prepare("UPDATE addon_webhooks SET status='ready' WHERE id='later'").run();
  assert.ok(await githubScope(env, url));
});
test("automatic URL replacement: only confirmed replacement joins; old turns never rebind or broadcast", async () => {
  await connect(automatic);
  await send(); const pending = latest(), count = fixture.state.calls.length, deliveries = receipts.length;
  const replacement = DESTINATION.replace("wh_github_fixture", "wh_replaced");
  env.DB.db.prepare("UPDATE router_chat_connection SET url=?").run(replacement);
  const { githubScope } = await import("../github-connection.mjs");
  assert.equal(await githubScope(env, DESTINATION), null);
  assert.ok(await githubScope(env, replacement), "saving primary connection is its existing confirmation flow");
  assert.equal((await finish(pending, toolAnswer())).status, 410);
  assert.equal(fixture.state.calls.length, count); assert.equal(receipts.length, deliveries);
  const blocked = pool("replace_pool");
  env.DB.db.prepare("UPDATE addon_webhooks SET url=?,status='unconfirmed' WHERE id='replace_pool'").run(blocked + "new");
  assert.equal(await githubScope(env, blocked + "new"), null);
  env.DB.db.prepare("UPDATE addon_webhooks SET status='ready' WHERE id='replace_pool'").run();
  assert.ok(await githubScope(env, blocked + "new"));
  const fallback = globalThis.fetch;
  globalThis.fetch = (url, init) => url === replacement ? fallback(DESTINATION, init) : fallback(url, init);
  const before = receipts.length;
  await send(NEW);
  assert.equal(receipts.length, before + 1, "one selected chat destination, never a broadcast");
  assert.ok(latest().messages.some(message => message.content.includes("Router GitHub access")));
});
for (const change of ["disconnect", "logout", "disabled", "deleted", "unconfirmed", "reconnect"])
  test("automatic turn/callback stays fail-closed after " + change, async () => {
    await connect(automatic); await send(); const pending = latest();
    let calls = fixture.state.calls.length; const deliveries = receipts.length;
    if (change === "disconnect") await call("/api/github", { method: "DELETE" });
    if (change === "logout") await call("/auth/logout", { body: {} });
    if (change === "reconnect") { await connect(automatic); calls = fixture.state.calls.length; }
    if (["disabled", "deleted", "unconfirmed"].includes(change)) {
      // Seed this already-dispatched turn as bound to the same URL's pool ID,
      // so revoking the pool record exercises the callback authorization seam.
      pool("revoked", { url: DESTINATION });
      env.DB.db.prepare("UPDATE router_github_turns SET destination_id='revoked' WHERE job_id=?").run(pending.job_id);
      env.DB.db.prepare("DELETE FROM router_chat_connection").run();
      if (change === "disabled") env.DB.db.prepare("UPDATE addon_webhooks SET enabled=0").run();
      if (change === "deleted") env.DB.db.prepare("DELETE FROM addon_webhooks").run();
      if (change === "unconfirmed") env.DB.db.prepare("UPDATE addon_webhooks SET status='unconfirmed'").run();
      const before = fixture.state.calls.length;
      assert.equal((await finish(latest(), toolAnswer())).status, 410);
      assert.equal(fixture.state.calls.length, before);
    } else {
      assert.equal((await finish(pending, toolAnswer())).status, 410);
      assert.equal(fixture.state.calls.length, calls); assert.equal(receipts.length, deliveries);
    }
  });
