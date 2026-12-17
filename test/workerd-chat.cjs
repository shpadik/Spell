// Actual Cloudflare workerd + local D1; all outbound traffic terminates in this
// synthetic service. No real webhook, credentials, deployment or model calls.
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRequire } = require("node:module");
const { randomUUID } = require("node:crypto");
const dependencies = process.env.WORKERD_TEST_MODULES
  ? createRequire(path.resolve(process.env.WORKERD_TEST_MODULES, "package.json"))
  : require;
const { Miniflare, convertV4MiniflareOptions } = dependencies("miniflare");
const { build } = dependencies("esbuild");
const { fixtureAuthBody, SETUP_HASH } = require("./owner-fixture.cjs");
const ORIGIN = "https://viktor-router.fixture.workers.dev";
const DESTINATION = "https://api.viktor.com/api/triggers/in/webhook/synthetic?token=synthetic-only";
const PASSWORD = "synthetic-workerd-password";

async function createFixture({ preview = false, python = false, bindings = {}, origin = ORIGIN, destination = DESTINATION, outbound } = {}) {
  const bundled = await build({
    entryPoints: [path.join(__dirname, "..", "worker.js")],
    bundle: true, write: false, format: "esm", platform: "neutral",
    loader: { ".html": "text" },
  });
  const state = { status: 202, receipts: [], unexpected: [], cookie: "", pythonRequests: [], pythonRedirect: "" };
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: bundled.outputFiles[0].text,
    // Match wrangler.jsonc; no fetch_redirect_error flag is added.
    compatibilityDate: "2026-12-13", d1Databases: ["DB"],
    bindings: { ROUTER_OWNER_SETUP_KEY_SHA256: SETUP_HASH, ...bindings, ...(preview ? { CHAT_LOCAL_PREVIEW: "1" } : {}), ...(python ? { VIKTOR_API_KEY: "synthetic-execution-key" } : {}) },
    outboundService: async request => {
      if (outbound && new URL(request.url).origin === "https://api.github.com") return outbound(request);
      const pythonEndpoint = "https://api.viktor.com/api/public/v1/scripts/runs";
      if (python && ((request.url === pythonEndpoint && request.method === "POST") ||
          (request.url === pythonEndpoint + "/run_synthetic" && request.method === "GET"))) {
        assert.equal(request.headers.get("Authorization"), "Bearer synthetic-execution-key");
        state.pythonRequests.push({ method: request.method, url: request.url });
        const create = request.method === "POST";
        if (state.pythonRedirect === (create ? "create" : "poll"))
          return new Response(null, { status: 307, headers: { Location: "https://redirect-canary.invalid/python" } });
        if (create) {
          assert.ok(request.headers.get("Idempotency-Key"));
          assert.deepEqual(await request.json(), { code: "print(5)", timeout_seconds: 60, wait_seconds: 25 });
        }
        return Response.json({ id: "run_synthetic", status: create ? "queued" : "completed",
          result: create ? null : { exit_code: 0, stdout: "5\n", stderr: "" } }, { status: create ? 202 : 200 });
      }
      if (request.url !== destination || request.method !== "POST") {
        // Fail closed even if a future regression tries to follow Location.
        state.unexpected.push({ method: request.method, host: new URL(request.url).host });
        return new Response("Unexpected synthetic destination", { status: 502 });
      }
      const payload = await request.json();
      state.receipts.push(payload);
      return new Response(state.status === 204 ? null : "Synthetic response", {
        status: state.status,
        headers: state.status >= 300 && state.status < 400
          ? { Location: "https://redirect-canary.invalid/must-not-be-requested" } : {},
      });
    },
  }));
  const call = (route, { body, cookie = state.cookie, method = body === undefined ? "GET" : "POST", headers = {} } = {}) =>
    mf.dispatchFetch(route.startsWith("http") ? route : origin + route, {
      method, headers: { "Content-Type": "application/json", Cookie: cookie, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(fixtureAuthBody({},route,body)) }),
    });
  return { mf, state, call };
}
async function eventually(read, predicate) {
  const deadline = Date.now() + 5000;
  let value;
  do {
    value = await read();
    if (predicate(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (Date.now() < deadline);
  assert.fail("Local workerd state did not settle");
}
async function run() {
  const fixture = await createFixture();
  const { mf, state, call } = fixture;
  try {
    const setup = await call("/auth/setup", {
      body: { password: PASSWORD, confirm_password: PASSWORD }, cookie: "",
    });
    assert.equal(setup.status, 200);
    state.cookie = setup.headers.get("Set-Cookie").split(";")[0];
    // Chat is the home page under real workerd too; the old /chat address redirects to it.
    const old = await mf.dispatchFetch(ORIGIN + "/chat?from=bookmark", { redirect: "manual" });
    assert.equal(old.status, 302); assert.equal(old.headers.get("Location"), "/?from=bookmark");
    await old.arrayBuffer();
    assert.match(await (await call("/chat")).text(), /<title>Chat · Viktor Router<\/title>/, "following the redirect lands on chat");
    assert.match(await (await call("/", { cookie: "" })).text(), /<form id="gateForm"/);
    assert.match(await (await call("/dashboard")).text(), /id="creditsTitle">Workspace credits</);
    assert.equal((await call("/api/chat/connection", { body: { url: DESTINATION } })).status, 200);
    const send = async (id, text) => {
      const response = await call("/api/chat/send", {
        body: { id, text, model: "claude-fable-5-2", effort: "high",
          mode: "viktor", planning: true, attachments: [] },
      });
      assert.equal(response.status, 202);
      return (await response.json()).job_id;
    };
    const settledJob = job => eventually(
      async () => (await (await call("/api/chat/jobs/" + job)).json()).job,
      job => job.status !== "sending");
    const id = randomUUID();
    let job = await send(id, "Synthetic first turn");
    let saved = await settledJob(job);
    assert.equal(state.receipts.length, 1,
      `actual workerd must reach mock once; state=${saved.status}; warning=${saved.error}`);
    assert.equal(saved.status, "waiting");
    assert.equal(saved.error, "");
    const payload = state.receipts[0];
    assert.equal(payload.job_id, job);
    assert.equal(payload.mode, "viktor");
    assert.equal(payload.planning, true);
    assert.equal(payload.messages[0].content, "Synthetic first turn");
    const progress = async (seq, answer) => call(payload.callback_url, { cookie: "", body: {
      job_id: job, status: "progress", seq, answer,
    } });
    assert.equal((await progress(2, "Out of order first acknowledgement.")).status, 409);
    assert.deepEqual(await (await progress(1, "Received the synthetic message.")).json(), { ok: true });
    await Promise.all([progress(5, "Newest public snapshot."), progress(3, "Older snapshot.")]);
    const live = await (await call("/api/chat/jobs/" + job + "?updates=1")).json();
    assert.equal(live.thread, undefined);
    assert.equal(live.job.progress.seq, 5);
    assert.equal(live.job.progress.answer, "Newest public snapshot.");
    assert.deepEqual(await (await progress(1, "Duplicate launch.")).json(), { ok: true, duplicate: true });
    console.log("PASS workerd: fresh seq1 ACK, monotonic nonterminal public progress, bounded polling, no resend");
    const answer = "# Synthetic answer\n\n" + "Unicode 🚀 — full answer.\n".repeat(7000) + "\nFINAL-SENTINEL";
    const complete = async (p, text) => {
      const response = await call(p.callback_url, { cookie: "", body: {
        job_id: p.job_id, status: "done", answer: text, plan: "Synthetic plan", reasoning: "Synthetic summary",
      } });
      assert.equal(response.status, 200);
    };
    await complete(payload, answer);
    saved = await settledJob(job);
    assert.equal(saved.status, "done");
    for (let read = 0; read < 2; read++) {
      const thread = await (await call("/api/chat/threads/" + id)).json();
      assert.equal(thread.messages[1].content, answer);
      assert.equal(thread.messages[1].plan, "Synthetic plan");
    }
    job = await send(id, "Synthetic second turn");
    saved = await settledJob(job);
    assert.equal(saved.error, "");
    assert.equal(state.receipts.length, 2);
    assert.deepEqual(state.receipts[1].messages.map(message => message.role), ["user", "assistant", "user"]);
    assert.equal(state.receipts[1].messages[1].content, answer);
    await complete(state.receipts[1], "Synthetic second answer");
    assert.equal((await settledJob(job)).status, "done");
    console.log(`PASS workerd: send → mock → scoped callback → D1 → poll/re-read; ${answer.length} characters; two turns, two sends`);

    for (const status of [204, 401, 500, 301, 302, 303, 307, 308]) {
      state.status = status;
      const before = state.receipts.length;
      job = await send(randomUUID(), "Synthetic HTTP " + status);
      saved = await settledJob(job);
      assert.equal(state.receipts.length, before + 1);
      assert.deepEqual(state.unexpected, [], "redirect must never contact the canary");
      if (status === 204) {
        assert.equal(saved.status, "waiting");
        assert.equal(saved.error, "");
        await complete(state.receipts.at(-1), "Synthetic bodyless acceptance");
      } else {
        assert.equal(saved.status, "error");
        assert.match(saved.error, status === 401 ? /token/ : /refused delivery/);
      }
      // Repeated polling must never resend a webhook.
      await call("/api/chat/jobs/" + job);
      await call("/api/chat/jobs/" + job);
      assert.equal(state.receipts.length, before + 1);
      console.log(`PASS workerd: HTTP ${status}, one send, no redirect follow, no polling resend`);
    }
    assert.deepEqual(state.unexpected, []);
  } finally {
    await mf.dispose();
  }
}
module.exports = { createFixture, DESTINATION, PASSWORD };
if (require.main === module) run().catch(error => { console.error(error); process.exitCode = 1; });
