// Actual workerd crypto, D1 and waitUntil. Only disposable fixture credentials,
// deterministic GitHub responses and the fixed api.viktor.com transport fixture.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { createFixture } = require("./workerd-chat.cjs");
(async () => {
  const { githubFixture, DESTINATION, reviewGithub, consentBody, toolAnswer, readRequest } =
    await import("./github-fixture.mjs");
  const github = githubFixture();
  const { mf, state, call } = await createFixture({ bindings: github.env, destination: DESTINATION,
    outbound: async request => github.fetcher(request.url, { method: request.method,
      headers: { Authorization: request.headers.get("Authorization") }, redirect: "manual",
      ...(request.method === "POST" ? { body: await request.text() } : {}) }),
  });
  async function eventually(read, predicate) {
    const deadline = Date.now() + 7000;
    do {
      const value = await read();
      if (predicate(value)) return value;
      await new Promise(resolve => setTimeout(resolve, 20));
    } while (Date.now() < deadline);
    assert.fail("Synthetic workerd operation did not settle");
  }
  const finish = (payload, answer) => call(payload.callback_url, { cookie: "",
    body: { job_id: payload.job_id, status: "done", answer } });
  const readJob = async id => (await (await call("/api/chat/jobs/" + id)).json()).job;
  const settled = id => eventually(() => readJob(id), job => job.status !== "sending");
  const send = async id => {
    const response = await call("/api/chat/send", { body: { id, text: "Explain fixture worker",
      model: "claude-fable-5-2", effort: "high", mode: "viktor", planning: true, attachments: [] } });
    assert.equal(response.status, 202);
    const job = (await response.json()).job_id;
    assert.equal((await settled(job)).status, "waiting");
    return job;
  };
  const nextReceipt = count => eventually(async () => state.receipts, rows => rows.length > count);
  try {
    const setup = await call("/auth/setup", { body: {
      password: "fixture-github-owner-password", confirm_password: "fixture-github-owner-password" } });
    assert.equal(setup.status, 200); state.cookie = setup.headers.get("Set-Cookie").split(";")[0];
    await call("/api/chat/connection", { body: { url: DESTINATION } });
    const old = randomUUID(), future = randomUUID();
    await send(old);
    assert.equal((await finish(state.receipts.at(-1), "Before connecting")).status, 200);
    const started = await (await call("/api/github/start", { body: {} })).json();
    const callback = "/api/github/setup?installation_id=456&state=" + new URL(started.authorization_url).searchParams.get("state");
    const setupCallback = await mf.dispatchFetch("https://viktor-router.fixture.workers.dev" + callback,
      { redirect: "manual", headers: { Cookie: state.cookie } });
    assert.equal(setupCallback.status, 303);
    await setupCallback.arrayBuffer();
    assert.equal((await call(callback)).status, 403);
    let review = await (await call("/api/github")).json();
    assert.equal(review.connected, false);
    assert.equal((await call("/api/github/connect", { body: consentBody(review, { share_with_models: false }) })).status, 400);
    assert.equal((await call("/api/github/connect", { body: consentBody(review) })).status, 200);
    const db = await mf.getD1Database("DB");
    for (const id of [old, future]) {
      const job = await send(id), initial = state.receipts.at(-1);
      assert.ok(initial.messages.some(message => message.content.includes("ALL owner chats")));
      let count = state.receipts.length;
      assert.equal((await finish(initial, toolAnswer([readRequest({ action: "list_directory", path: "" })]))).status, 202);
      await nextReceipt(count);
      const directory = state.receipts.at(-1);
      assert.ok(directory.messages.some(message => message.content.includes('"name":"src"')));
      count = state.receipts.length;
      assert.equal((await finish(directory, toolAnswer())).status, 202);
      await nextReceipt(count);
      const continuation = state.receipts.at(-1);
      assert.equal(continuation.job_id, job);
      assert.ok(continuation.messages.some(message => message.content.includes(JSON.stringify(github.state.content))));
      assert.notEqual(continuation.callback_url, directory.callback_url);
      assert.equal((await finish(directory, "stale")).status, 401);
      assert.equal((await finish(continuation, "Derived workerd answer")).status, 200);
      const thread = await (await call("/api/chat/threads/" + id)).json();
      assert.ok(thread.messages.at(-1).github_context.generation);
      const tables = await db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
      const rows = await Promise.all(tables.results.map(({ name }) =>
        db.prepare(`SELECT * FROM "${name}"`).all()));
      assert.ok(!JSON.stringify(rows).includes(JSON.stringify(github.state.content).slice(1, -1)));
      assert.ok(!JSON.stringify(rows).includes("Router-fetched GitHub context"));
    }
    await send(old); github.state.treeMode = "120000";
    let count = state.receipts.length, files = github.state.calls.filter(row => row.path.includes("/contents/")).length;
    assert.equal((await finish(state.receipts.at(-1), toolAnswer())).status, 202);
    await nextReceipt(count);
    assert.ok(state.receipts.at(-1).messages.some(message => message.content.includes('"error"')));
    assert.equal(github.state.calls.filter(row => row.path.includes("/contents/")).length, files);
    assert.equal((await finish(state.receipts.at(-1), "Safe unavailable answer")).status, 200);
    github.state.treeMode = "100644";
    await call("/api/github", { method: "DELETE" });
    await send(old);
    assert.ok(!JSON.stringify(state.receipts.at(-1).messages).includes("Derived workerd answer"));
    assert.ok(JSON.stringify(state.receipts.at(-1).messages).includes("GitHub-derived answer omitted"));
    assert.equal((await finish(state.receipts.at(-1), "No GitHub now")).status, 200);
    review = await reviewGithub(call);
    assert.equal((await call("/api/github/connect", { body: consentBody(review) })).status, 200);
    // Real D1 policy persistence and dynamic inclusion, not a Node-only mock.
    review = await reviewGithub(call);
    assert.equal((await call("/api/github/connect", { body: consentBody(review,
      { destination_mode: "all_eligible", destinations: [] }) })).status, 200);
    const newURL = DESTINATION.replace("wh_github_fixture", "wh_workerd_future");
    await db.prepare("INSERT INTO addon_webhooks(id,url,label,enabled,status,latency_ms,created_at) VALUES (?,?,?,?,?,?,?)")
      .bind("future",newURL,"Synthetic",1,"unconfirmed",0,Date.now()).run();
    let automatic = await (await call("/api/github")).json();
    assert.equal(automatic.destination_mode, "all_eligible");
    assert.equal(automatic.destinations.find(row => row.id === "future").trusted, false);
    await db.prepare("UPDATE addon_webhooks SET status='ready' WHERE id='future'").run();
    automatic = await (await call("/api/github")).json();
    assert.equal(automatic.destinations.find(row => row.id === "future").trusted, true);
    assert.equal(automatic.repository_mode, "selected");
    const revoked = await send(future), pending = state.receipts.at(-1);
    await call("/api/github", { method: "DELETE" });
    files = github.state.calls.length; count = state.receipts.length;
    assert.equal((await finish(pending, toolAnswer())).status, 410);
    assert.equal(github.state.calls.length, files); assert.equal(state.receipts.length, count);
    assert.equal((await readJob(revoked)).status, "error");
    assert.equal((await call("/api/github", { cookie: "" })).status, 401);
    assert.deepEqual(state.unexpected, []);
    console.log("PASS workerd GitHub: real RSA/D1; one-use setup without activation; explicit destination consent; actual old/new chats; ordinary callback directory/file loop; model-visible untrusted content; no raw storage; tagged answers; replay filtering; symlink and revocation guards; synthetic only");
  } finally { await mf.dispose(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
