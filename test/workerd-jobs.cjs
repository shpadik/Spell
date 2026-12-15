// Actual Cloudflare workerd + local D1 for Jobs: dispatch, Persistent Mode retry,
// callback completion and the context bus. All outbound traffic ends in the
// synthetic service from workerd-chat.cjs. No real webhook, account or deployment.
const assert = require("node:assert/strict");
const { createFixture, DESTINATION, PASSWORD } = require("./workerd-chat.cjs");

async function eventually(read, predicate) {
  const deadline = Date.now() + 8000;
  let value;
  do {
    value = await read();
    if (predicate(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (Date.now() < deadline);
  assert.fail("Local workerd job state did not settle: " + JSON.stringify(value));
}
(async () => {
  const { mf, state, call } = await createFixture();
  try {
    const setup = await call("/auth/setup", { body: { password: PASSWORD, confirm_password: PASSWORD }, cookie: "" });
    assert.equal(setup.status, 200);
    state.cookie = setup.headers.get("Set-Cookie").split(";")[0];
    assert.equal((await call("/api/chat/connection", { body: { url: DESTINATION } })).status, 200);
    assert.equal((await call("/api/settings", { body: { action: "update", settings: { scope_lock: "strict", plan_first: true } } })).status, 200);
    const project = (await (await call("/api/projects", { body: { name: "Synthetic project", pinned_objective: "Synthetic goal" } })).json()).project;
    const job = async (extra = {}) => {
      const response = await call("/api/jobs", { body: { prompt: "Synthetic job prompt", project_id: project.id, ...extra } });
      assert.equal(response.status, 202);
      return (await response.json()).job.id;
    };
    const read = id => eventually(async () => (await (await call("/api/jobs/" + id)).json()).job, j => !["queued", "handed_off"].includes(j.status));

    state.status = 503;
    let id = await job({ failover_enabled: false });
    let saved = await read(id);
    assert.equal(saved.status, "failed"); assert.equal(saved.retry_count, 1);
    assert.equal(state.receipts.length, 2, "one first try and exactly one Persistent Mode retry");
    assert.deepEqual(state.receipts[0], state.receipts[1], "the retry resends the same idempotent payload");
    console.log("PASS workerd jobs: 503 → one idempotent retry → failed, no third send");

    state.status = 202;
    id = await job();
    saved = await read(id);
    assert.equal(saved.status, "running");
    const payload = state.receipts.at(-1);
    assert.equal(payload.kind, "chat.message"); assert.equal(payload.mode, "viktor"); assert.equal(payload.planning, true);
    assert.match(payload.messages.at(-1).content, /^\[Viktor Router job rules\]\nScope lock \(strict\)/);
    assert.match(payload.messages.at(-1).content, /Pinned objective: Synthetic goal/);
    const polled = await (await call("/api/jobs/" + id + "?updates=1")).text();
    assert.equal(polled.includes(new URL(payload.callback_url).searchParams.get("token")), false);
    assert.equal(polled.includes("synthetic-only"), false);
    const done = await call(payload.callback_url, { cookie: "", body: { job_id: payload.job_id, status: "done", answer: "Synthetic job answer" } });
    assert.equal(done.status, 200);
    saved = await eventually(async () => (await (await call("/api/jobs/" + id)).json()).job, j => j.status === "completed");
    const bus = await (await call(`/api/projects/${project.id}/context-bus`)).json();
    assert.equal(bus.packets[0].completed_summary, "Completed on Viktor chat connection: Synthetic job answer");
    console.log("PASS workerd jobs: dispatch with context block → scoped callback → completed → context bus packet");

    await job({ chat_id: crypto.randomUUID() });
    await eventually(async () => state.receipts.length, n => n === 4);
    assert.match(state.receipts[3].messages.at(-1).content, /Handoff 1 \(from Viktor chat connection\)/);
    const cancel = await call("/api/jobs?active=1");
    assert.equal((await cancel.json()).jobs.length, 1);
    console.log("PASS workerd jobs: the next job in the project receives the zero-credit handoff packet");
    assert.deepEqual(state.unexpected, [], "no other destination was contacted");
  } finally { await mf.dispose(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
