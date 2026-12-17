import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { verify } from "node:crypto";
import { loadWorker, fakeDB, executionContext } from "./harness.mjs";
import { githubFixture, SOURCE, DESTINATION, SHA } from "./github-fixture.mjs";
import { EMAIL, SETUP_KEY, SETUP_HASH } from "./owner-fixture.cjs";

const ORIGIN = "https://router.example", CHAT = "11111111-2222-4333-8444-555555555555",
  OTHER = "11111111-2222-4333-8444-666666666666";
let worker, env, cookie, fixture, realFetch;
function call(path, { data, method = data === undefined ? "GET" : "POST", headers = {}, session = cookie } = {}) {
  return worker.fetch(new Request(ORIGIN + path, { method, headers: {
    Cookie: session || "", "Content-Type": "application/json", ...headers },
    body: data === undefined ? undefined : JSON.stringify(data) }), env, executionContext());
}
const connect = () => call("/api/github/connect", { data: {} });
const approve = (chat = CHAT) => call("/api/github/approve", { data: { chat_id: chat, repository_id: 17 } });
const read = (extra = {}) => call("/api/github/read", { data: {
  chat_id: CHAT, repository_id: 17, path: "src/worker.js", ref: "", ...extra } });
beforeEach(async () => {
  worker = await loadWorker(); fixture = githubFixture();
  env = { ...fixture.env, DB: fakeDB(), ROUTER_OWNER_SETUP_KEY_SHA256: SETUP_HASH };
  const setup = await call("/auth/setup", { data: { email: EMAIL, setup_key: SETUP_KEY,
    password: "synthetic-private-owner-password", confirm_password: "synthetic-private-owner-password" } });
  cookie = setup.headers.get("Set-Cookie").split(";")[0];
  await call("/api/chat/threads");
  env.DB.db.prepare("INSERT INTO workspace_chats(id,title,updated_at) VALUES (?,?,?)").run(CHAT, "Fixture chat", Date.now());
  env.DB.db.prepare("INSERT INTO workspace_chats(id,title,updated_at) VALUES (?,?,?)").run(OTHER, "Other chat", Date.now());
  await call("/api/chat/connection", { data: { url: DESTINATION } });
  realFetch = globalThis.fetch; globalThis.fetch = fixture.fetcher;
});
afterEach(() => { globalThis.fetch = realFetch; env.DB.db.close(); });

test("GitHub status is offline, honest and private; missing App requires operator preparation", async () => {
  delete env.ROUTER_GITHUB_PRIVATE_KEY;
  const response = await call("/api/github"), data = await response.json();
  assert.equal(data.configured, false); assert.equal(data.connected, false);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal((await connect()).status, 503); assert.equal(fixture.state.calls.length, 0);
  assert.equal((await call("/api/github", { session: "" })).status, 401);
});
test("shared cookies, integration keys, callbacks and cross-origin requests cannot use direct GitHub", async () => {
  env.DB.db.prepare("UPDATE router_auth SET owner_email=NULL").run();
  for (const path of ["/api/github", "/api/github/connect", "/api/github/read"])
    assert.equal((await call(path, { data: path.endsWith("github") ? undefined : {},
      headers: { "X-Router-Integration-Key": "a".repeat(64) } })).status, 403);
  assert.equal(fixture.state.calls.length, 0);
  assert.equal((await call("/api/github", { headers: { Origin: "https://evil.example" } })).status, 403);
  assert.equal((await call("/api/github/callback", { session: "", data: {} })).status, 401);
});
test("Connect verifies selected-repository minimal App permissions; JWT is real RS256 and never exposed", async () => {
  assert.equal((await connect()).status, 200);
  const signed = fixture.state.calls[0].authorization.slice(7), [header, payload, signature] = signed.split(".");
  assert.equal(JSON.parse(Buffer.from(header, "base64url")).alg, "RS256");
  const claims = JSON.parse(Buffer.from(payload, "base64url")); assert.equal(claims.iss, "123");
  assert.ok(claims.exp - claims.iat <= 600);
  assert.ok(verify("RSA-SHA256", Buffer.from(header + "." + payload), fixture.state.publicKey, Buffer.from(signature, "base64url")));
  const state = await (await call("/api/github")).json();
  assert.equal(state.connected, true); assert.equal(state.repositories[0].eligible, true);
  assert.equal(state.manage_url, "https://github.com/organizations/fixture-org/settings/installations/456");
  assert.ok(state.chats.every(c => c.repository_ids.length === 0));
  const serialized = JSON.stringify(state) + env.DB.db.prepare("SELECT * FROM router_github_connection").get().repositories;
  assert.ok(!serialized.includes("PRIVATE KEY")); assert.ok(!serialized.includes("synthetic-installation-token"));
  assert.ok(fixture.state.calls.every(c => c.redirect === "manual"));
});
for (const [name, patch] of [
  ["all repositories", { repository_selection: "all" }],
  ["suspended App", { suspended_at: "2026-12-17T00:00:00Z" }],
  ["wrong installation", { id: 999 }],
  ["wrong App", { app_id: 999 }],
  ["write Contents", { permissions: { contents: "write", metadata: "read" } }],
  ["additional permission", { permissions: { contents: "read", metadata: "read", administration: "read" } }],
]) test("Connect refuses " + name, async () => {
  Object.assign(fixture.state.info, patch); assert.equal((await connect()).status, 403);
  assert.equal(fixture.state.calls.length, 1);
  assert.equal((await (await call("/api/github")).json()).connected, false);
});
test("no pasted token, arbitrary API, resource or unexpected request fields are accepted", async () => {
  assert.equal((await call("/api/github/connect", { data: { token: "pasted-token" } })).status, 400);
  assert.equal((await connect()).status, 200);
  assert.equal((await call("/api/github/run", { data: { url: "https://evil.example" } })).status, 404);
  assert.equal((await read({ action: "write" })).status, 400);
  assert.equal((await call("/api/github/approve", { data: { chat_id: CHAT, repository_id: 999 } })).status, 403);
});
test("chat approval is separate, repository-specific, source-scoped; exact file read never stores code or dispatches a webhook", async () => {
  await connect(); const count = fixture.state.calls.length;
  assert.equal((await read()).status, 403); assert.equal(fixture.state.calls.length, count);
  assert.equal((await approve()).status, 200);
  assert.equal((await read({ chat_id: OTHER })).status, 403);
  const response = await read(), result = await response.json();
  assert.equal(response.status, 200); assert.equal(result.content, fixture.state.content);
  assert.equal(result.commit, SHA); assert.equal(result.untrusted, true);
  const mint = fixture.state.calls.filter(c => c.path.endsWith("access_tokens")).at(-1);
  assert.deepEqual(mint.body, { permissions: { contents: "read", metadata: "read" }, repository_ids: [17] });
  assert.ok(fixture.state.calls.some(c => c.path.endsWith("?ref=" + SHA)));
  const dump = env.DB.db.prepare("SELECT sql,name FROM sqlite_master WHERE type='table'").all()
    .filter(t => t.name.startsWith("router_github")).map(t => env.DB.db.prepare(`SELECT * FROM ${t.name}`).all());
  assert.ok(!JSON.stringify(dump).includes(fixture.state.content));
  assert.equal(env.DB.db.prepare("SELECT count(*) n FROM workspace_chat_messages").get().n, 0);
});
for (const [name, change] of [
  ["webhook token rotation", async () => {
    env.DB.db.prepare("UPDATE router_chat_connection SET url=?").run(DESTINATION.replace("synthetic-only", "rotated"));
  }],
  ["source revocation", async () => { env.ROUTER_INTEGRATION_SOURCES = "[]"; }],
  ["resource policy change", async () => {
    const source = structuredClone(SOURCE); source.providers.github.resources[0].repository = "other/repo";
    env.ROUTER_INTEGRATION_SOURCES = JSON.stringify([source]);
  }],
  ["invalid registry", async () => { env.ROUTER_INTEGRATION_SOURCES = "not-json"; }],
  ["App configuration rotation", async () => { env.ROUTER_GITHUB_APP_ID = "999"; }],
  ["deleted chat", async () => { env.DB.db.prepare("DELETE FROM workspace_chats WHERE id=?").run(CHAT); }],
]) test(name + " invalidates approval before any provider read", async () => {
  await connect(); await approve(); await change();
  const count = fixture.state.calls.length; assert.ok([403, 409].includes((await read()).status));
  assert.equal(fixture.state.calls.length, count);
});
test("unapproved sources and unconfirmed pool endpoints never inherit this connection", async () => {
  await connect(); env.ROUTER_INTEGRATION_SOURCES = JSON.stringify([{ ...SOURCE, endpoint_id: OTHER }]);
  assert.equal((await approve()).status, 403);
  env.ROUTER_INTEGRATION_SOURCES = JSON.stringify([{ ...SOURCE, owner_approved: false }]);
  assert.equal((await approve()).status, 403);
});
test("disconnect and reconnect revoke all prior chat grants; disconnect beats an in-flight connect", async () => {
  await connect(); await approve();
  await call("/api/github", { method: "DELETE" });
  assert.equal((await read()).status, 409);
  await connect(); assert.equal((await read()).status, 403);
  await approve(); await connect(); assert.equal((await read()).status, 403);
  fixture.state.onList = () => call("/api/github", { method: "DELETE" });
  assert.equal((await connect()).status, 409);
  assert.equal((await (await call("/api/github")).json()).connected, false);
});
for (const name of ["revoke", "disconnect", "logout", "source-change", "configuration-change"]) {
  test("in-flight file content is discarded on " + name, async () => {
    await connect(); await approve();
    fixture.state.onFile = async () => {
      if (name === "revoke") await call("/api/github/revoke", { data: { chat_id: CHAT, repository_id: 17 } });
      if (name === "disconnect") await call("/api/github", { method: "DELETE" });
      if (name === "logout") await call("/auth/logout", { data: {} });
      if (name === "source-change") env.ROUTER_INTEGRATION_SOURCES = "[]";
      if (name === "configuration-change") env.ROUTER_GITHUB_APP_ID = "999";
    };
    const response = await read(); assert.ok([401, 403, 409].includes(response.status));
    assert.ok(!(await response.text()).includes(fixture.state.content));
  });
}
test("revoke then reapprove cannot revive an in-flight read's old grant", async () => {
  await connect(); await approve();
  const old = env.DB.db.prepare("SELECT generation FROM router_github_chat_grants").get().generation;
  fixture.state.onFile = async () => {
    await call("/api/github/revoke", { data: { chat_id: CHAT, repository_id: 17 } });
    assert.equal((await approve()).status, 200);
  };
  assert.equal((await read()).status, 403);
  assert.notEqual(env.DB.db.prepare("SELECT generation FROM router_github_chat_grants").get().generation, old);
  fixture.state.onFile = null;
  assert.equal((await read()).status, 200, "new reads use the fresh approval");
});
test("older saved chats remain authorized and selectable when open, beyond the recent-100 window", async () => {
  await connect(); await approve();
  env.DB.db.prepare("UPDATE workspace_chats SET updated_at=0 WHERE id=?").run(CHAT);
  for (let index = 0; index < 101; index++)
    env.DB.db.prepare("INSERT INTO workspace_chats(id,title,updated_at) VALUES (?,?,?)")
      .run(`22222222-2222-4333-8444-${String(index).padStart(12, "0")}`, "Recent fixture " + index, Date.now() + index);
  assert.equal((await read()).status, 200);
  assert.equal((await approve()).status, 200);
  const state = await (await call("/api/github?chat_id=" + CHAT)).json();
  assert.ok(state.chats.find(chat => chat.id === CHAT)?.repository_ids.includes(17));
  assert.equal(state.chats.length, 101);
});
test("path/ref traversal, URLs and missing chat IDs are refused without provider calls", async () => {
  await connect(); await approve(); const count = fixture.state.calls.length;
  for (const path of ["../secret", "/etc/passwd", "a//b", "a/./b", "a\\b", "https://evil.example/x", "a%2fb", "a?b", "a#b", "a\u0000b"])
    assert.equal((await read({ path })).status, 400, path);
  for (const ref of ["../main", "-bad", "refs//main", "main?x", "a..b"])
    assert.equal((await read({ ref })).status, 400, ref);
  assert.equal((await read({ chat_id: "" })).status, 400);
  assert.equal(fixture.state.calls.length, count);
});
for (const [name, patch] of [
  ["directory", { type: "dir" }], ["symlink", { type: "symlink" }],
  ["dereferenced symlink metadata", { target: "secret" }], ["submodule", { submodule_git_url: "https://github.com/x/y" }],
  ["oversize", { size: 65537 }], ["wrong path", { path: "secret" }],
  ["bad encoding", { encoding: "none" }], ["binary", { size: 1, content: "AA==" }],
  ["bad UTF-8", { size: 1, content: "/w==" }], ["size mismatch", { size: 1 }],
]) test("rejects " + name + " rather than displaying provider data", async () => {
  await connect(); await approve(); fixture.state.file = patch;
  assert.ok([413, 415, 502].includes((await read()).status));
});
test("GitHub suspension/revocation is rechecked for every read; provider errors and redirects are not reflected", async () => {
  await connect(); await approve(); fixture.state.info.repository_selection = "all";
  assert.equal((await read()).status, 403);
  globalThis.fetch = async () => new Response("private-token-and-provider-error", { status: 302, headers: { Location: "https://evil.example" } });
  const response = await read(); assert.equal(response.status, 502);
  assert.ok(!(await response.text()).includes("private-token-and-provider-error"));
});
test("Git tree modes block transparent Contents API symlinks and symlink directories", async () => {
  await connect(); await approve();
  for (const mode of ["120000", "160000", "040000"]) {
    fixture.state.treeMode = mode;
    assert.equal((await read()).status, 413);
  }
  fixture.state.treeMode = "100644"; fixture.state.directoryMode = "120000";
  assert.equal((await read()).status, 413);
  assert.ok(!fixture.state.calls.some(call => call.path.includes("/contents/")));
});
test("bounded JSON rejects giant request bodies and API responses", async () => {
  assert.equal((await call("/api/github/connect", { data: { token: "x".repeat(5000) } })).status, 413);
  globalThis.fetch = async () => new Response("x".repeat(300000));
  assert.equal((await connect()).status, 413);
});
