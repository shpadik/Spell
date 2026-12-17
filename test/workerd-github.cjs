// Actual workerd/crypto/D1 with a disposable key and deterministic GitHub service.
const assert = require("node:assert/strict");
const { createFixture } = require("./workerd-chat.cjs");
(async () => {
  const { githubFixture, DESTINATION } = await import("./github-fixture.mjs"), github = githubFixture();
  const { mf, state, call } = await createFixture({ bindings: github.env, destination: DESTINATION,
    outbound: async request => github.fetcher(request.url, { method: request.method,
      headers: { Authorization: request.headers.get("Authorization") }, redirect: "error",
      ...(request.method === "POST" ? { body: await request.text() } : {}) }),
  });
  try {
    const setup = await call("/auth/setup", { body: {
      password: "fixture-github-owner-password", confirm_password: "fixture-github-owner-password" } });
    assert.equal(setup.status, 200); state.cookie = setup.headers.get("Set-Cookie").split(";")[0];
    await call("/api/chat/threads"); await call("/api/chat/connection", { body: { url: DESTINATION } });
    const db = await mf.getD1Database("DB"), chat = "11111111-2222-4333-8444-555555555555";
    await db.prepare("INSERT INTO workspace_chats(id,title,updated_at) VALUES (?,?,?)").bind(chat, "Fixture chat", Date.now()).run();
    assert.equal((await call("/api/github/connect", { body: {} })).status, 200);
    const body = { chat_id: chat, repository_id: 17, path: "src/worker.js", ref: "" };
    assert.equal((await call("/api/github/read", { body })).status, 403);
    assert.equal((await call("/api/github/approve", { body: { chat_id: chat, repository_id: 17 } })).status, 200);
    const response = await call("/api/github/read", { body }), result = await response.json();
    assert.equal(response.status, 200); assert.equal(result.content, github.state.content); assert.equal(result.untrusted, true);
    github.state.treeMode = "120000";
    assert.equal((await call("/api/github/read", { body })).status, 413);
    github.state.treeMode = "100644";
    assert.equal((await call("/api/github", { method: "DELETE" })).status, 200);
    assert.equal((await call("/api/github/read", { body })).status, 409);
    assert.equal((await call("/api/github", { cookie: "" })).status, 401);
    assert.deepEqual(state.receipts, []); assert.deepEqual(state.unexpected, []);
    console.log("PASS workerd GitHub: real RSA App signing, selected repositories, D1 chat grants, pinned file, symlink refusal, disconnect and no webhook dispatch; synthetic only");
  } finally { await mf.dispose(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
