import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { loadWorker, fakeDB, executionContext } from "./harness.mjs";

const worker = await loadWorker({ chatEnabled: true }), dashboard = await loadWorker();
const ORIGIN = "https://router.example", PIN = "246810"; // Made-up fixture, never the owner's PIN.
let env, sent, realFetch, webhookStatus, contexts, sessionCookie;
beforeEach(async () => {
  env = { DB: fakeDB(), VIKTOR_WEBHOOK_URL: "https://viktor.example/in?token=t", CALLBACK_SECRET: "cb s/ecret" };
  sent = []; contexts = []; webhookStatus = 200; realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push({ url, ...JSON.parse(init.body) });
    return new Response("{}", { status: webhookStatus });
  };
  await setup();
});
afterEach(() => { globalThis.fetch = realFetch; });
async function call(path, { method = "GET", cookie = sessionCookie, body, raw, headers = {} } = {}, target = worker) {
  const ctx = executionContext(); contexts.push(ctx);
  return target.fetch(new Request(ORIGIN + path, { method,
    headers: { ...(cookie ? { Cookie: cookie } : {}), "Content-Type": "application/json", ...headers },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  }), env, ctx);
}
async function setup(target = worker) {
  const response = await call("/auth/setup", { method: "POST", cookie: "", body: { pin: PIN, confirm_pin: PIN } }, target);
  assert.equal(response.status, 200);
  sessionCookie = response.headers.get("Set-Cookie").split(";")[0];
  return response;
}
async function drain() { while (contexts.length) await Promise.all(contexts.splice(0).map(c => c.drain())); }
async function run(prompt = "Hello", mode = "auto", session_id = "session-1") {
  const res = await call("/run", { method: "POST", body: { prompt, mode, session_id } });
  assert.equal(res.status, 202);
  const p = await res.json(); await drain(); return p;
}
async function cb(id, result) {
  const res = await call("/callback?secret=cb%20s%2Fecret", { method: "POST", cookie: "", body: { job_id: id, result } });
  await drain(); return res;
}
const job = async (p) => (await call("/job/" + p.job_id)).json();
const credits = async () => (await call("/credits")).json();
const memory = (session = "session-1") => env.DB.db.prepare("SELECT scratchpad FROM session_memory WHERE session_id = ?").get(session)?.scratchpad || "";
const plan = JSON.stringify({ task_a: "Write a launch plan", task_b: "List risks independently" });
async function deep() {
  const p = await run("Launch our app with a clear plan and an independent risk assessment.", "deep");
  await cb(p.job_id + ":PLAN", plan); return p;
}

test("page preserves lock, glass orb, safe text rendering, mode and memory controls", async () => {
  const res = await call("/"), html = await res.text();
  assert.equal(res.status, 200);
  for (const text of ["Workspace Credits", 'inputmode="numeric"', 'id="orb"', "localStorage", 'value="auto" checked', "Deep (3-Stage)", "Clear Session Memory", "Executing A &amp; B", "body.textContent"]) assert.ok(html.includes(text), text);
  for (const secret of [PIN, env.CALLBACK_SECRET, env.VIKTOR_WEBHOOK_URL]) assert.ok(!html.includes(secret));
  assert.match(res.headers.get("Content-Security-Policy"), /frame-ancestors 'none'/);
});
test("all active API routes require a session; removed routes stay removed", async () => {
  for (const cookie of ["", "vr_session=nope"]) for (const [path, method] of [["/credits", "GET"], ["/run", "POST"], ["/job/x", "GET"], ["/memory/clear", "POST"]])
    assert.equal((await call(path, { method, cookie, body: method === "POST" ? {} : undefined })).status, 401);
  for (const path of ["/admin", "/admin/add", "/v1/run"]) assert.equal((await call(path)).status, 404);
  assert.equal(sent.length, 0);
});
test("dashboard needs no secrets; restored chat still fails closed without its two secrets", async () => {
  for (const name of ["CALLBACK_SECRET", "VIKTOR_WEBHOOK_URL"]) {
    const value = env[name]; delete env[name];
    assert.equal((await call("/credits")).status, 200);
    assert.equal((await call("/callback", { method: "POST", body: {} })).status, 503);
    assert.equal((await call("/")).status, 200); env[name] = value;
  }
});
test("auto-creates exact pipeline/memory columns without touching legacy tables", async () => {
  env.DB.db.exec("CREATE TABLE workers (value TEXT); INSERT INTO workers VALUES ('keep'); CREATE TABLE api_keys (value TEXT); INSERT INTO api_keys VALUES ('keep')");
  await run();
  assert.deepEqual(env.DB.db.prepare("PRAGMA table_info(pipelines)").all().map(r => r.name), ["pipeline_id", "session_id", "mode", "user_prompt", "stage", "result_a", "result_b", "final_output", "created_at"]);
  assert.deepEqual(env.DB.db.prepare("PRAGMA table_info(session_memory)").all().map(r => r.name), ["session_id", "scratchpad", "updated_at"]);
  for (const table of ["workers", "api_keys"]) assert.equal(env.DB.db.prepare(`SELECT value FROM ${table}`).get().value, "keep");
});
test("Fast sends one correctly shaped job, finishes once, updates memory and credits", async () => {
  const p = await run("  12*12  ");
  assert.equal(p.mode, "fast"); assert.equal(p.stage, "executing");
  assert.equal(sent.length, 1); assert.equal(sent[0].job_id, p.job_id + ":FAST");
  assert.equal(sent[0].url, env.VIKTOR_WEBHOOK_URL);
  assert.equal(sent[0].callback_url, ORIGIN + "/callback?secret=cb%20s%2Fecret");
  assert.match(sent[0].prompt, /12\*12/);
  assert.deepEqual(Object.keys(sent[0]).sort(), ["url", "job_id", "prompt", "callback_url"].sort());
  assert.equal((await cb(sent[0].job_id, "144")).status, 200);
  assert.equal((await job(p)).result, "144"); assert.equal((await job(p)).stage, "done");
  assert.match(memory(), /144/); const saved = memory();
  assert.equal((await cb(sent[0].job_id, "rewritten")).status, 200);
  assert.equal((await job(p)).result, "144"); assert.equal(memory(), saved);
  assert.equal((await credits()).remaining, 15915);
});
test("Auto uses literal 120-character boundary and explicit modes override", async () => {
  assert.equal((await run("x".repeat(119))).mode, "fast");
  assert.equal((await run("x".repeat(120))).mode, "deep");
  assert.equal((await run("short and multi-part")).mode, "fast");
  assert.equal((await run("x".repeat(150), "fast")).mode, "fast");
  assert.equal((await run("short", "deep")).mode, "deep");
});
test("Deep: strict plan -> independent A/B -> one review -> final, four completed jobs", async () => {
  const p = await deep();
  assert.equal((await job(p)).stage, "executing"); assert.equal(sent.length, 3);
  assert.match(sent[1].prompt, /Write a launch plan/); assert.ok(!sent[1].prompt.includes("List risks independently"));
  assert.match(sent[2].prompt, /List risks independently/); assert.ok(!sent[2].prompt.includes("Write a launch plan"));
  await cb(p.job_id + ":B", "Risk draft");
  assert.equal(sent.length, 3);
  await cb(p.job_id + ":A", "Plan draft");
  assert.equal(sent.length, 4); assert.equal((await job(p)).stage, "reviewing");
  assert.equal(sent[3].job_id, p.job_id + ":REVIEW");
  assert.match(sent[3].prompt, /Plan draft/); assert.match(sent[3].prompt, /Risk draft/);
  await cb(p.job_id + ":REVIEW", "Polished plan and mitigations.");
  assert.equal((await job(p)).result, "Polished plan and mitigations.");
  assert.equal((await credits()).completed_jobs, 4);
  assert.equal((await credits()).remaining, 15660); assert.equal(sent.length, 4);
});
test("A and B sends overlap using Promise.all", async () => {
  const p = await run("Two tasks", "deep");
  const releases = [];
  let bothStarted;
  const started = new Promise(resolve => { bothStarted = resolve; });
  globalThis.fetch = async (url, init) => {
    sent.push({ url, ...JSON.parse(init.body) });
    await new Promise(resolve => { releases.push(resolve); if (releases.length === 2) bothStarted(); });
    return new Response("{}");
  };
  const pending = cb(p.job_id + ":PLAN", plan);
  await Promise.race([started, new Promise((_, reject) => setTimeout(() => reject(Error("Parallel sends did not start")), 2000).unref())]);
  assert.equal(releases.length, 2, "Both sends started before either completed");
  releases.forEach(resolve => resolve()); await pending;
});
test("simultaneous A/B and duplicate callbacks dispatch exactly one review", async () => {
  const p = await deep();
  await Promise.all([cb(p.job_id + ":A", "A draft"), cb(p.job_id + ":B", "B draft"), cb(p.job_id + ":A", "bad rewrite"), cb(p.job_id + ":B", "bad rewrite")]);
  await drain();
  assert.equal(sent.filter(s => s.job_id.endsWith(":REVIEW")).length, 1);
  assert.equal((await job(p)).result_a, "A draft"); assert.equal((await job(p)).result_b, "B draft");
  await Promise.all([cb(p.job_id + ":REVIEW", "Final"), cb(p.job_id + ":REVIEW", "Bad")]);
  assert.equal((await job(p)).result, "Final"); assert.equal((memory().match(/Outcome:/g) || []).length, 1);
});
test("simultaneous PLAN callbacks fire A and B only once", async () => {
  const p = await run("Two tasks", "deep");
  await Promise.all([cb(p.job_id + ":PLAN", plan), cb(p.job_id + ":PLAN", plan)]);
  assert.equal(sent.length, 3);
});
test("bad PLAN replies fail clearly in one pass, without follow-up questions", async () => {
  for (const result of ["not json", "```json\nnot json\n```", "null", "[]", '{"task_a":"","task_b":"x"}', '{"task_a":"a","task_b":"b","extra":"c"}']) {
    const p = await run("two", "deep"); const before = sent.length;
    await cb(p.job_id + ":PLAN", result);
    assert.equal((await job(p)).status, "failed");
    assert.match((await job(p)).result, /PLAN must return/); assert.equal(sent.length, before);
  }
});
test("a PLAN wrapped in a code fence or a sentence is still read, in the same single pass", async () => {
  for (const wrap of [(s) => "```json\n" + s + "\n```", (s) => "Here is the plan:\n" + s + "\nDone."]) {
    const p = await run("two", "deep"); const before = sent.length;
    await cb(p.job_id + ":PLAN", wrap(plan));
    assert.equal((await job(p)).stage, "executing"); assert.equal(sent.length, before + 2);
    assert.deepEqual(sent.slice(-2).map((x) => x.job_id.split(":").pop()).sort(), ["A", "B"]);
  }
});
test("ERROR at any stage ends the pipeline without a retry", async () => {
  for (const stage of ["FAST", "PLAN", "A", "B", "REVIEW"]) {
    const p = stage === "FAST" ? await run() : ["PLAN"].includes(stage) ? await run("two", "deep") : await deep();
    if (stage === "REVIEW") { await cb(p.job_id + ":A", "A"); await cb(p.job_id + ":B", "B"); }
    const before = sent.length;
    await cb(p.job_id + ":" + stage, "ERROR: stage failed");
    assert.equal((await job(p)).status, "failed"); assert.equal((await job(p)).stage, "done");
    assert.match((await job(p)).result, /stage failed/); assert.equal(sent.length, before);
  }
});
test("late sibling callback after error cannot restart pipeline or append memory twice", async () => {
  const p = await deep(); await cb(p.job_id + ":A", "ERROR: no result");
  const saved = memory(); await cb(p.job_id + ":B", "late draft");
  assert.equal(sent.length, 3); assert.equal(memory(), saved); assert.equal((await job(p)).status, "failed");
  assert.equal((await credits()).completed_jobs, 3, "PLAN, failed A and late B all completed");
});
test("shared scratchpad is session scoped, capped at last 2000 chars, and clearable", async () => {
  const p = await run("First topic");
  await cb(p.job_id + ":FAST", "Remember blue.");
  await run("Follow up"); assert.match(sent.at(-1).prompt, /Remember blue/);
  await run("Other", "fast", "other"); assert.ok(!sent.at(-1).prompt.includes("Remember blue"));
  for (let i = 0; i < 6; i++) { const q = await run("Long " + i); await cb(q.job_id + ":FAST", "z".repeat(600) + i); }
  assert.equal(memory().length, 2000); assert.ok(!memory().includes("Remember blue")); assert.ok(memory().includes("Long 5"));
  assert.equal((await call("/memory/clear", { method: "POST", body: { session_id: "session-1" } })).status, 200);
  assert.equal(memory(), ""); await run("New topic"); assert.ok(!sent.at(-1).prompt.includes("Long 5"));
});
test("parallel pipelines append memory without lost updates", async () => {
  const p = await run("First"), q = await run("Second");
  await Promise.all([cb(p.job_id + ":FAST", "Alpha"), cb(q.job_id + ":FAST", "Beta")]);
  assert.match(memory(), /Alpha/); assert.match(memory(), /Beta/);
});
test("scratchpad adds a concise two-sentence excerpt, with no summarizer job", async () => {
  const p = await run("First topic sentence. More instructions follow.");
  await cb(p.job_id + ":FAST", "First outcome sentence. More details follow.");
  assert.equal(memory(), "Topic: First topic sentence. Outcome: First outcome sentence.\n");
  assert.equal(sent.length, 1);
});
test("callback authentication, unknown jobs, malformed bodies and results are checked", async () => {
  const p = await run();
  for (const secret of ["", "?secret=wrong"]) assert.equal((await call("/callback" + secret, { method: "POST", body: { job_id: p.job_id + ":FAST", result: "x" } })).status, 401);
  assert.equal((await cb("unknown:FAST", "x")).status, 404);
  assert.equal((await cb(p.job_id + ":REVIEW", "x")).status, 404);
  for (const result of [null, {}, "", "x".repeat(100001)]) assert.equal((await cb(p.job_id + ":FAST", result)).status, 400);
  assert.equal((await call("/callback?secret=cb%20s%2Fecret", { method: "POST", raw: "{" })).status, 400);
});
test("invalid prompts, sessions and modes are rejected before dispatch", async () => {
  for (const [body, status] of [[{ prompt: " " }, 400], [{ prompt: "x".repeat(8001) }, 413], [{ prompt: "x", mode: "no" }, 400], [{ prompt: "x", session_id: "../x" }, 400]]) {
    assert.equal((await call("/run", { method: "POST", body: { session_id: "valid", ...body } })).status, status);
  }
  assert.equal((await call("/run", { method: "POST", body: { prompt: "x" } })).status, 400);
  assert.equal((await call("/run", { method: "POST", raw: "{" })).status, 400);
  assert.equal((await call("/job/unknown")).status, 404); assert.equal(sent.length, 0);
});
test("run returns before a slow webhook responds", async () => {
  let release; globalThis.fetch = () => new Promise(resolve => { release = resolve; });
  const res = await call("/run", { method: "POST", body: { prompt: "hi", session_id: "s" } });
  assert.equal(res.status, 202);
  await new Promise(resolve => setImmediate(resolve));
  release(new Response("{}")); await drain();
});
test("refused or unreachable webhooks end clearly, never leak URL or retry", async () => {
  for (const failure of ["refused", "network"]) {
    webhookStatus = 401;
    if (failure === "network") globalThis.fetch = async () => { throw Error("secret URL"); };
    const p = await run(); const j = await job(p);
    assert.equal(j.status, "failed"); assert.ok(!j.result.includes("token")); assert.ok(!j.result.includes("secret URL"));
  }
  assert.equal((await credits()).completed_jobs, 0);
});
test("credits preserve old completed jobs and floor remaining at zero", async () => {
  env.DB = fakeDB(Array.from({ length: 200 }, (_, i) => ({ job_id: "old" + i, status: "done" })));
  await setup();
  const c = await credits(); assert.equal(c.remaining, 0); assert.equal(c.used, 17000);
});
test("delivery refusal at each Deep dispatch point ends without retries", async () => {
  for (const stage of ["PLAN", "A", "B", "REVIEW"]) {
    const p = await run("two", "deep");
    if (stage === "PLAN") {
      // This pipeline already has a successful PLAN send; use a new refused one.
      webhookStatus = 429;
      const q = await run("two", "deep");
      assert.equal((await job(q)).status, "failed"); webhookStatus = 200; continue;
    }
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body); sent.push({ url, ...body });
      return new Response("{}", { status: body.job_id.endsWith(":" + stage) ? 429 : 200 });
    };
    await cb(p.job_id + ":PLAN", plan);
    if (stage === "REVIEW") { await cb(p.job_id + ":A", "A"); await cb(p.job_id + ":B", "B"); }
    assert.equal((await job(p)).status, "failed"); assert.match((await job(p)).result, /No retry/);
    globalThis.fetch = async (url, init) => { sent.push({ url, ...JSON.parse(init.body) }); return new Response("{}"); };
  }
});

test("deployed default is a no-secret dashboard and all chat entry points are paused", async () => {
  env = { DB: fakeDB() }; await setup(dashboard);
  const page = await (await call("/", {}, dashboard)).text();
  assert.match(page, /data-chat-enabled="false"/);
  assert.match(page, /linear-gradient\(120deg/);
  assert.match(page, /r = size \* 0\.43/);
  assert.match(page, /font-size: 16px; font-weight: 700/);
  assert.ok(page.includes('id="runner"'), "Chat remains in source");
  assert.equal((await call("/credits", {}, dashboard)).status, 200);
  for (const [path, method] of [["/run", "POST"], ["/callback", "POST"], ["/job/old", "GET"], ["/memory/clear", "POST"]]) {
    const res = await call(path, { method, body: method === "POST" ? {} : undefined }, dashboard);
    assert.equal(res.status, 503); assert.match((await res.json()).error, /paused/);
  }
  assert.equal(sent.length, 0);
});
test("first-visit status, PIN setup and remembered cookie work with DB only", async () => {
  env = { DB: fakeDB() };
  const before = await (await call("/auth/status", { cookie: "" }, dashboard)).json();
  assert.deepEqual(before, { configured: false, authenticated: false, chat_enabled: false, reason: null });
  const response = await setup(dashboard), header = response.headers.get("Set-Cookie");
  for (const flag of ["HttpOnly", "SameSite=Strict", "Secure", "Max-Age=2592000", "Path=/"]) assert.ok(header.includes(flag), flag);
  assert.equal((await (await call("/auth/status", {}, dashboard)).json()).authenticated, true);
  assert.equal((await (await call("/auth/status", { cookie: "" }, dashboard)).json()).configured, true);
  const db = env.DB.db.prepare("SELECT * FROM router_auth").get();
  assert.match(db.pin_hash, /^[a-f0-9]{64}$/); assert.match(db.salt, /^[a-f0-9]{64}$/);
  assert.notEqual(db.pin_hash, PIN); assert.ok(!JSON.stringify(db).includes(PIN));
  assert.notEqual(db.session_hash, sessionCookie.split("=")[1]);
  const html = await (await call("/", {}, dashboard)).text();
  assert.ok(!html.includes(PIN)); assert.ok(!html.includes(db.pin_hash)); assert.ok(!html.includes(db.salt));
  assert.ok(!html.includes("localStorage.setItem(KEY, pin)"));
});
test("setup cannot overwrite an existing PIN and mismatch is rejected", async () => {
  const overwrite = await call("/auth/setup", { method: "POST", body: { pin: "975310", confirm_pin: "975310" } }, dashboard);
  assert.equal(overwrite.status, 409); assert.equal((await overwrite.json()).configured, true);
  env = { DB: fakeDB() };
  assert.equal((await call("/auth/setup", { method: "POST", body: { pin: PIN, confirm_pin: "975310" } }, dashboard)).status, 400);
  assert.equal((await (await call("/auth/status", {}, dashboard)).json()).configured, false);
});
test("simultaneous first-visit claims allow only one PIN owner", async () => {
  env = { DB: fakeDB() };
  const responses = await Promise.all([PIN, "975310"].map(pin => call("/auth/setup", {
    method: "POST", cookie: "", body: { pin, confirm_pin: pin },
  }, dashboard)));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) AS n FROM router_auth").get().n, 1);
});
test("a second device login immediately invalidates the first token", async () => {
  const first = sessionCookie;
  const login = await call("/auth/login", { method: "POST", cookie: "", body: { pin: PIN } }, dashboard);
  assert.equal(login.status, 200);
  const second = login.headers.get("Set-Cookie").split(";")[0];
  assert.notEqual(first, second);
  assert.equal((await call("/credits", { cookie: first }, dashboard)).status, 401);
  assert.equal((await call("/credits", { cookie: second }, dashboard)).status, 200);
  const status = await (await call("/auth/status", { cookie: first }, dashboard)).json();
  assert.equal(status.authenticated, false); assert.equal(status.reason, "session_ended");
});
test("simultaneous logins leave exactly one active token", async () => {
  const results = await Promise.all(Array.from({ length: 3 }, () => call("/auth/login", {
    method: "POST", cookie: "", body: { pin: PIN },
  }, dashboard)));
  const cookies = results.map(r => r.headers.get("Set-Cookie").split(";")[0]);
  const statuses = await Promise.all(cookies.map(cookie => call("/credits", { cookie }, dashboard)));
  assert.equal(statuses.filter(r => r.status === 200).length, 1);
});
test("wrong PIN does not evict the active device; five guesses trigger a global one-minute lockout", async () => {
  for (let i = 0; i < 5; i++) assert.equal((await call("/auth/login", { method: "POST", cookie: "", body: { pin: "975310" } }, dashboard)).status, 401);
  const blocked = await call("/auth/login", { method: "POST", cookie: "", body: { pin: PIN } }, dashboard);
  assert.equal(blocked.status, 429); assert.equal(blocked.headers.get("Retry-After"), "60");
  assert.equal((await call("/credits", {}, dashboard)).status, 200);
  env.DB.db.prepare("UPDATE router_auth SET locked_until = ?").run(Date.now() - 1);
  assert.equal((await call("/auth/login", { method: "POST", cookie: "", body: { pin: PIN } }, dashboard)).status, 200);
});
test("parallel guesses cannot bypass the attempt limit", async () => {
  const results = await Promise.all(Array.from({ length: 12 }, () => call("/auth/login", {
    method: "POST", cookie: "", body: { pin: "975310" },
  }, dashboard)));
  assert.equal(results.filter(r => r.status === 401).length, 5);
  assert.equal(results.filter(r => r.status === 429).length, 7);
});
test("logout invalidates current cookie; a stale device cannot log out the new device", async () => {
  const first = sessionCookie;
  const login = await call("/auth/login", { method: "POST", cookie: "", body: { pin: PIN } }, dashboard);
  const second = login.headers.get("Set-Cookie").split(";")[0];
  await call("/auth/logout", { method: "POST", cookie: first, body: {} }, dashboard);
  assert.equal((await call("/credits", { cookie: second }, dashboard)).status, 200);
  const logout = await call("/auth/logout", { method: "POST", cookie: second, body: {} }, dashboard);
  assert.match(logout.headers.get("Set-Cookie"), /Max-Age=0/);
  assert.equal((await call("/credits", { cookie: second }, dashboard)).status, 401);
});
test("expired, forged and old PIN-header credentials are rejected", async () => {
  assert.equal((await call("/credits", { cookie: "vr_session=" + "a".repeat(64) }, dashboard)).status, 401);
  assert.equal((await call("/credits", { cookie: "", headers: { "X-Access-Pin": PIN } }, dashboard)).status, 401);
  env.DB.db.prepare("UPDATE router_auth SET expires_at = 0").run();
  assert.equal((await call("/credits", {}, dashboard)).status, 401);
});
test("auth endpoints validate six digits, JSON, same-origin writes and route methods", async () => {
  for (const pin of ["", "12345", "1234567", "abcdef", 246810, null])
    assert.equal((await call("/auth/login", { method: "POST", body: { pin } }, dashboard)).status, 400);
  assert.equal((await call("/auth/login", { method: "POST", raw: "{" }, dashboard)).status, 400);
  for (const path of ["/auth/setup", "/auth/login", "/auth/logout"])
    for (const headers of [{ Origin: "https://other.example" }, { "Sec-Fetch-Site": "cross-site" }, { "Content-Type": "text/plain" }])
      assert.equal((await call(path, { method: "POST", headers, body: { pin: PIN, confirm_pin: PIN } }, dashboard)).status, 403);
  assert.equal((await call("/auth/login", {}, dashboard)).status, 404);
  assert.equal((await call("/auth/unknown", {}, dashboard)).status, 404);
});

test("PIN hashing and the session heartbeat stay inside Workers Free limits", async () => {
  const { readFileSync } = await import("node:fs");
  const worker = readFileSync(new URL("../worker.js", import.meta.url), "utf8");
  const page = readFileSync(new URL("../page.html", import.meta.url), "utf8");
  const rounds = Number(worker.match(/const PIN_ITERATIONS = (\d+);/)?.[1]);
  assert.ok(rounds >= 1000 && rounds <= 20000, `PBKDF2 rounds ${rounds} must fit a 10 ms CPU budget`);
  assert.match(worker, /iterations: PIN_ITERATIONS/);
  const beat = Number(page.match(/var HEARTBEAT_MS = (\d+);/)?.[1]);
  assert.ok(beat >= 2000 && beat <= 5000, `heartbeat ${beat} ms`);
  assert.match(page, /if \(authenticated && !document\.hidden\) checkSession\(\); \}, HEARTBEAT_MS\)/);
});
