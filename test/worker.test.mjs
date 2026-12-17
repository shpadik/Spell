import { fixtureAuthBody } from "./owner-fixture.cjs";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { loadWorker, fakeDB, executionContext } from "./harness.mjs";

const worker = await loadWorker({ chatEnabled: true }), dashboard = await loadWorker();
const ORIGIN = "https://router.example", PASSWORD = "amber birch cedar delta ember frost grove hazel ivory juniper kelp lunar maple north ocean pebble"; // Invented fixture, not an owner credential.
const WRONG_PASSWORD = "wrong " + PASSWORD.split(" ").slice(1).join(" ");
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
    body: raw ?? (body === undefined ? undefined : JSON.stringify(fixtureAuthBody(env,path,body))),
  }), env, ctx);
}
async function setup(target = worker) {
  const response = await call("/auth/setup", { method: "POST", cookie: "", body: { password: PASSWORD, confirm_password: PASSWORD } }, target);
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

test("one page preserves lock, credits and safe text rendering", async () => {
  const res = await call("/"), html = await res.text();
  assert.equal(res.status, 200);
  for (const text of ['id="creditsTitle">Workspace credits</h3>', 'id="settingsDialog"', "localStorage", "textContent"]) assert.ok(html.includes(text), text);
  for (const secret of [PASSWORD, env.CALLBACK_SECRET, env.VIKTOR_WEBHOOK_URL]) assert.ok(!html.includes(secret));
  assert.match(res.headers.get("Content-Security-Policy"), /frame-ancestors 'none'/);
});
test("all active API routes require a session; removed routes stay removed", async () => {
  for (const cookie of ["", "vr_session=nope"]) for (const [path, method] of [["/credits", "GET"], ["/run", "POST"], ["/job/x", "GET"], ["/memory/clear", "POST"]])
    assert.equal((await call(path, { method, cookie, body: ["POST", "PATCH"].includes(method) ? {} : undefined })).status, 401);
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
  assert.equal((await credits()).remaining, null);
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
  assert.equal((await credits()).remaining, null); assert.equal(sent.length, 4);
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
  // Authentication hashes resolve asynchronously: Promise array order does not
  // determine which simultaneous callback reaches the conditional UPDATE first.
  const drafts = await job(p);
  assert.ok(["A draft", "bad rewrite"].includes(drafts.result_a));
  assert.ok(["B draft", "bad rewrite"].includes(drafts.result_b));
  await Promise.all([cb(p.job_id + ":A", "late A"), cb(p.job_id + ":B", "late B")]);
  assert.equal((await job(p)).result_a, drafts.result_a);
  assert.equal((await job(p)).result_b, drafts.result_b);
  await Promise.all([cb(p.job_id + ":REVIEW", "Final"), cb(p.job_id + ":REVIEW", "Bad")]);
  const winner = (await job(p)).result;
  assert.ok(["Final", "Bad"].includes(winner));
  await cb(p.job_id + ":REVIEW", "late overwrite");
  assert.equal((await job(p)).result, winner);
  assert.equal((memory().match(/Outcome:/g) || []).length, 1);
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
test("credits preserve historical completed count but do not estimate spend", async () => {
  env.DB = fakeDB(Array.from({ length: 200 }, (_, i) => ({ job_id: "old" + i, status: "done" })));
  await setup();
  const c = await credits(); assert.equal(c.remaining, null); assert.equal(c.used, null);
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
  assert.ok(!page.includes('id="runner"'), "the parked pipeline screen is gone from the page");
  assert.equal((await call("/credits", {}, dashboard)).status, 200);
  for (const [path, method] of [["/run", "POST"], ["/callback", "POST"], ["/job/old", "GET"], ["/memory/clear", "POST"]]) {
    const res = await call(path, { method, body: ["POST", "PATCH"].includes(method) ? {} : undefined }, dashboard);
    assert.equal(res.status, 503); assert.match((await res.json()).error, /paused/);
  }
  assert.equal(sent.length, 0);
});
test("first-visit status, password setup and remembered cookie work with DB only", async () => {
  env = { DB: fakeDB() };
  const before = await (await call("/auth/status", { cookie: "" }, dashboard)).json();
  assert.equal(before.configured, false); assert.equal(before.authenticated, false);
  assert.equal(before.legacy_pin, false); assert.equal(before.remembered_device, true);
  assert.equal(before.remember_device_days, 400); assert.equal(before.chat_enabled, false); assert.equal(before.reason, null);
  const response = await setup(dashboard), header = response.headers.get("Set-Cookie");
  for (const flag of ["HttpOnly", "SameSite=Lax", "Secure", "Max-Age=34560000", "Path=/"]) assert.ok(header.includes(flag), flag);
  assert.equal((await (await call("/auth/status", {}, dashboard)).json()).authenticated, true);
  assert.equal((await (await call("/auth/status", { cookie: "" }, dashboard)).json()).configured, true);
  const db = env.DB.db.prepare("SELECT * FROM router_auth").get();
  assert.match(db.pin_hash, /^[a-f0-9]{64}$/); assert.match(db.salt, /^[a-f0-9]{64}$/);
  assert.notEqual(db.pin_hash, PASSWORD); assert.ok(!JSON.stringify(db).includes(PASSWORD));
  assert.notEqual(db.session_hash, sessionCookie.split("=")[1]);
  const html = await (await call("/", {}, dashboard)).text();
  assert.ok(!html.includes(PASSWORD)); assert.ok(!html.includes(db.pin_hash)); assert.ok(!html.includes(db.salt));
  assert.ok(!html.includes("localStorage.setItem(KEY, pin)"));
});
test("setup cannot overwrite an existing owner and mismatch is rejected", async () => {
  const overwrite = await call("/auth/setup", { method: "POST", body: { password: WRONG_PASSWORD, confirm_password: WRONG_PASSWORD } }, dashboard);
  assert.equal(overwrite.status, 409); assert.equal((await overwrite.json()).configured, true);
  env = { DB: fakeDB() };
  assert.equal((await call("/auth/setup", { method: "POST", body: { password: PASSWORD, confirm_password: WRONG_PASSWORD } }, dashboard)).status, 400);
  assert.equal((await (await call("/auth/status", {}, dashboard)).json()).configured, false);
});
test("simultaneous first-visit claims allow only one password owner", async () => {
  env = { DB: fakeDB() };
  const responses = await Promise.all([PASSWORD, WRONG_PASSWORD].map(password => call("/auth/setup", {
    method: "POST", cookie: "", body: { password, confirm_password: password },
  }, dashboard)));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) AS n FROM router_auth").get().n, 1);
});
test("a second device login preserves the first token", async () => {
  const first = sessionCookie;
  const login = await call("/auth/login", { method: "POST", cookie: "", body: { password: PASSWORD } }, dashboard);
  assert.equal(login.status, 200);
  const second = login.headers.get("Set-Cookie").split(";")[0];
  assert.notEqual(first, second);
  assert.equal((await call("/credits", { cookie: first }, dashboard)).status, 200);
  assert.equal((await call("/credits", { cookie: second }, dashboard)).status, 200);
  const status = await (await call("/auth/status", { cookie: first }, dashboard)).json();
  assert.equal(status.authenticated, true); assert.equal(status.reason, null);
});
test("simultaneous logins preserve multiple active tokens", async () => {
  const results = await Promise.all(Array.from({ length: 3 }, () => call("/auth/login", {
    method: "POST", cookie: "", body: { password: PASSWORD },
  }, dashboard)));
  const cookies = results.map(r => r.headers.get("Set-Cookie").split(";")[0]);
  const statuses = await Promise.all(cookies.map(cookie => call("/credits", { cookie }, dashboard)));
  assert.equal(statuses.filter(r => r.status === 200).length, 3);
});
test("wrong password does not evict the active device; five guesses trigger a global one-minute lockout", async () => {
  for (let i = 0; i < 5; i++) assert.equal((await call("/auth/login", { method: "POST", cookie: "", body: { password: WRONG_PASSWORD } }, dashboard)).status, 401);
  const blocked = await call("/auth/login", { method: "POST", cookie: "", body: { password: PASSWORD } }, dashboard);
  assert.equal(blocked.status, 429); assert.equal(blocked.headers.get("Retry-After"), "60");
  assert.equal((await call("/credits", {}, dashboard)).status, 200);
  env.DB.db.prepare("UPDATE router_auth SET locked_until = ?").run(Date.now() - 1);
  assert.equal((await call("/auth/login", { method: "POST", cookie: "", body: { password: PASSWORD } }, dashboard)).status, 200);
});
test("parallel guesses cannot bypass the attempt limit", async () => {
  const results = await Promise.all(Array.from({ length: 12 }, () => call("/auth/login", {
    method: "POST", cookie: "", body: { password: WRONG_PASSWORD },
  }, dashboard)));
  assert.equal(results.filter(r => r.status === 401).length, 5);
  assert.equal(results.filter(r => r.status === 429).length, 7);
});
test("logout invalidates current cookie; a stale device cannot log out the new device", async () => {
  const first = sessionCookie;
  const login = await call("/auth/login", { method: "POST", cookie: "", body: { password: PASSWORD } }, dashboard);
  const second = login.headers.get("Set-Cookie").split(";")[0];
  await call("/auth/logout", { method: "POST", cookie: first, body: {} }, dashboard);
  assert.equal((await call("/credits", { cookie: second }, dashboard)).status, 200);
  const logout = await call("/auth/logout", { method: "POST", cookie: second, body: {} }, dashboard);
  assert.match(logout.headers.get("Set-Cookie"), /Max-Age=0/);
  assert.equal((await call("/credits", { cookie: second }, dashboard)).status, 401);
});
test("expired, forged and old PIN-header credentials are rejected", async () => {
  assert.equal((await call("/credits", { cookie: "vr_session=" + "a".repeat(64) }, dashboard)).status, 401);
  assert.equal((await call("/credits", { cookie: "", headers: { "X-Access-Pin": "246810" } }, dashboard)).status, 401);
  env.DB.db.prepare("UPDATE router_auth SET expires_at = 0").run();
  assert.equal((await call("/credits", {}, dashboard)).status, 401);
});
test("auth endpoints validate passwords, JSON, same-origin writes and route methods", async () => {
  for (const password of ["", "12345", "1234567", "abcdef", 246810, null])
    assert.equal((await call("/auth/login", { method: "POST", body: { password } }, dashboard)).status, 400);
  assert.equal((await call("/auth/login", { method: "POST", raw: "{" }, dashboard)).status, 400);
  for (const path of ["/auth/setup", "/auth/login", "/auth/logout", "/auth/migrate"])
    for (const headers of [{ Origin: "https://other.example" }, { "Sec-Fetch-Site": "cross-site" }, { "Content-Type": "text/plain" }])
      assert.equal((await call(path, { method: "POST", headers, body: { password: PASSWORD, confirm_password: PASSWORD } }, dashboard)).status, 403);
  assert.equal((await call("/auth/login", {}, dashboard)).status, 404);
  assert.equal((await call("/auth/unknown", {}, dashboard)).status, 404);
});

test("password hashing uses Workers-supported rounds and the session heartbeat stays bounded", async () => {
  const { readFileSync } = await import("node:fs");
  const worker = readFileSync(new URL("../worker.js", import.meta.url), "utf8");
  const page = readFileSync(new URL("../chat.html", import.meta.url), "utf8");
  const rounds = Number(worker.match(/const PASSWORD_ITERATIONS = (\d+);/)?.[1]);
  assert.equal(rounds, 10000);
  assert.match(worker, /PASSWORD_ITERATIONS/);
  // One heartbeat for the whole page: the chat script's, every 3 s while idle and visible.
  const beat = Number(page.match(/setInterval\(\(\)=>\{ if\(!busy \|\| jobHere\(\)\) heartbeat\(\); \},(\d+)\)/)?.[1]);
  assert.ok(beat >= 2000 && beat <= 5000, `heartbeat ${beat} ms`);
  assert.match(page, /if\(checking \|\| !authenticated \|\| document\.hidden\) return;/);
  assert.ok(!page.includes("checkSession"), "Settings adds no second session poll");
});


// Add-on fixtures are invented example hosts. No network request leaves these tests.
const addHook = (url, options = {}) => call("/webhooks", { method: "POST", body: { url }, ...options }, dashboard);
function headStub(status = 204, headers = {}) {
  globalThis.fetch = async (url, init) => {
    sent.push({ url, init });
    return new Response(null, { status, headers });
  };
}
test("add-on routes require a session, and writes require the same origin", async () => {
  headStub();
  for (const [path, method] of [["/webhooks", "GET"], ["/webhooks", "POST"], ["/webhooks/" + "a".repeat(36), "DELETE"], ["/webhooks/" + "a".repeat(36), "PATCH"]]) {
    assert.equal((await call(path, { method, cookie: "", body: ["POST", "PATCH"].includes(method) ? {} : undefined }, dashboard)).status, 401);
    if (method !== "GET") for (const headers of [{ Origin: "https://other.example" }, { "Sec-Fetch-Site": "cross-site" }])
      assert.equal((await call(path, { method, headers, body: ["POST", "PATCH"].includes(method) ? {} : undefined }, dashboard)).status, 403);
  }
  assert.equal(sent.length, 0);
});
test("HEAD-only add stores latency privately, masks every token, updates total and removal", async () => {
  headStub(405); // Method not allowed is still an answer; do not fall back to a trigger-capable method.
  const secretURL = "https://hooks.example.com/secret-path-token?token=private-query";
  const response = await addHook(secretURL);
  assert.equal(response.status, 201);
  const result = await response.json();
  assert.equal(result.label, "hooks.example.com/…");
  assert.ok(Number.isInteger(result.latency_ms) && result.latency_ms >= 0 && result.latency_ms < 900);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, secretURL); assert.equal(sent[0].init.method, "HEAD");
  assert.equal(sent[0].init.redirect, "manual"); assert.ok(sent[0].init.signal instanceof AbortSignal);
  assert.equal(sent[0].init.body, undefined);
  const row = env.DB.db.prepare("SELECT * FROM addon_webhooks").get();
  assert.equal(row.url, secretURL); assert.equal(row.latency_ms, result.latency_ms);
  const listed = await (await call("/webhooks", {}, dashboard)).json();
  assert.equal(listed.webhooks.length, 1); assert.equal("limit" in listed, false); assert.equal("credits_per_webhook" in listed, false); assert.equal(listed.webhooks[0].credits, undefined);
  const exposed = JSON.stringify([result, listed]);
  for (const hidden of [secretURL, "secret-path-token", "private-query", "?token", '"url"']) assert.ok(!exposed.includes(hidden), hidden);
  assert.equal((await credits()).total, null); assert.equal((await credits()).remaining, null);
  env.DB.db.prepare("INSERT INTO jobs VALUES (?, 'done', NULL)").run("completed-fixture");
  assert.equal((await credits()).remaining, null);
  const removed = await call("/webhooks/" + result.id, { method: "DELETE" }, dashboard);
  assert.equal(removed.status, 200); assert.equal((await credits()).total, null);
  assert.equal((await credits()).remaining, null);
  assert.equal((await call("/webhooks/" + result.id, { method: "DELETE" }, dashboard)).status, 404);
  assert.equal(sent.length, 1); // Listing, counting and deletion never contact saved webhooks.
});
test("Viktor hosts are accepted and their saved label hides the host", async () => {
  headStub();
  for (const url of ["https://viktor.com/a", "https://API.ViKtOr.CoM/a?token=fake", "https://deep.api.viktor.com/a"]) {
    const response = await addHook(url);
    assert.equal(response.status, 201, url); assert.equal((await response.json()).label, "Private link");
  }
  assert.equal(sent.length, 3);
  const listed = await (await call("/webhooks", {}, dashboard)).json();
  assert.deepEqual(listed.webhooks.map(h => h.label), ["Private link", "Private link", "Private link"]);
});
test("redirect Locations are never followed and still count as an HTTP answer", async () => {
  headStub(307, { Location: "https://viktor.com/a" });
  assert.equal((await addHook("https://redirect.example.com/webhook")).status, 201);
  assert.equal(sent.length, 1); assert.equal(sent[0].url, "https://redirect.example.com/webhook");
  assert.equal((await credits()).total, null);
});
test("any timely non-5xx HTTP response is accepted, including 4xx", async () => {
  for (const status of [200, 204, 301, 400, 401, 403, 404, 405, 429]) {
    headStub(status);
    assert.equal((await addHook("https://hooks.example.com/status/" + status)).status, 201, String(status));
  }
});
test("5xx and DNS failures have plain safe reasons and add no credits", async () => {
  for (const status of [500, 502, 503, 599]) {
    headStub(status); const response = await addHook("https://dead.example.com/secret?token=fake");
    assert.equal(response.status, 422); assert.match((await response.json()).error, /server.*problem.*5xx/i);
  }
  globalThis.fetch = async () => { throw Error("DNS failure at https://dead.example.com/private-token"); };
  const response = await addHook("https://dead.example.com/private-token");
  assert.equal(response.status, 422); const text = await response.text();
  assert.match(text, /Could not reach/); assert.ok(!text.includes("private-token"));
  assert.equal((await credits()).total, null);
});
test("an unanswered check aborts near 900ms, even if fetch ignores cancellation", async () => {
  let signal;
  globalThis.fetch = async (_, init) => { signal = init.signal; return new Promise(() => {}); };
  const started = performance.now(), response = await addHook("https://slow.example.com/webhook");
  const elapsed = performance.now() - started;
  assert.equal(response.status, 422); assert.match((await response.json()).error, /0.9 seconds/);
  assert.ok(elapsed >= 850 && elapsed < 1100, `deadline elapsed ${elapsed}ms`); assert.equal(signal.aborted, true);
  assert.equal((await credits()).total, null);
});
test("duplicates normalize fragments and default ports; concurrent adds have no cap and preserve uniqueness", async () => {
  headStub();
  const url = "https://hooks.example.com/webhook";
  assert.equal((await addHook(url)).status, 201);
  assert.equal((await addHook("https://HOOKS.example.com:443/webhook#ignored")).status, 409);
  assert.equal(sent.length, 1);
  const same = await Promise.all(Array.from({ length: 5 }, () => addHook("https://hooks.example.com/concurrent")));
  assert.equal(same.filter(r => r.status === 201).length, 1);
  const many = await Promise.all(Array.from({ length: 25 }, (_, i) => addHook("https://hooks.example.com/extra/" + i)));
  assert.equal(many.filter(r => r.status === 201).length, 25);
  assert.equal((await (await call("/webhooks", {}, dashboard)).json()).webhooks.length, 27);
  assert.equal((await credits()).total, null);
  const calls = sent.length; assert.equal((await addHook("https://hooks.example.com/beyond-old-cap")).status, 201);
  assert.equal(sent.length, calls + 1);
});
test("checker validates JSON, https and public hostnames without fetching", async () => {
  headStub();
  for (const url of [null, 7, "", "not a url", "http://example.com/a", "ftp://example.com/a", "https://user:pass@example.com",
    "https://localhost/a", "https://127.0.0.1/a", "https://10.0.0.1/a", "https://[::1]/a", "https://service.local/a", "x".repeat(4097)])
    assert.equal((await addHook(url)).status, 400, String(url));
  assert.equal((await addHook("https://example.com", { raw: "{" })).status, 400);
  assert.equal((await addHook("https://example.com", { raw: " ".repeat(8193) })).status, 413);
  assert.equal((await addHook("https://example.com", { headers: { "Content-Type": "text/plain" } })).status, 400);
  assert.equal(sent.length, 0);
});
test("a session replaced during the check cannot save a webhook", async () => {
  globalThis.fetch = async () => {
    env.DB.db.prepare("UPDATE router_auth SET session_hash = NULL").run();
    return new Response(null, { status: 204 });
  };
  assert.equal((await addHook("https://hooks.example.com/webhook")).status, 401);
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) AS n FROM addon_webhooks").get().n, 0);
});
test("phone add-on uses safe text, dynamic total/meter and existing polling only", async () => {
  const html = await (await call("/", {}, dashboard)).text();
  for (const text of ['id="webhookForm"', 'id="webhookUrl"', 'id="webhookList"', 'id="total"', '$("meter").hidden = true',
    'name.textContent = endpointLabel(hook.label)', 'loadDashboard()', 'The provider is detected from each link.'])
    assert.ok(html.includes(text), text);
  assert.ok(html.indexOf('id="webhookForm"') > html.indexOf('id="creditCount"'));
  assert.equal((settingsScript(html).match(/setInterval\(/g) || []).length, 1, "Settings polls only while its sheet is open");
  assert.equal((await call("/run", { method: "POST", body: {} }, dashboard)).status, 503);
});

test("zero webhooks starts unavailable, including the initial shell", async () => {
  const c = await credits();
  assert.equal(c.total, null); assert.equal(c.remaining, null); assert.equal(c.used, null);
  const html = await (await call("/", {}, dashboard)).text();
  assert.match(html, /id="remaining">—</);
  assert.match(html, /id="total">Unavailable</);
  assert.match(html, /<textarea class="field-input" id="webhookUrl"/);
  assert.ok(!html.includes("MAX_WEBHOOKS"));
  assert.match(html, /settingsDialog\.open && !document\.hidden\) loadDashboard\(\)\.catch\(function \(\) \{\}\); \}, 30000\)/);
});

// The Settings sheet's own script (credits, webhooks, account), the first of the page's two.
function publicLabelScript(html) {
  return html.slice(html.indexOf("  const sensitive = value"), html.indexOf("  function api(path, opts)"));
}
function settingsScript(html) { return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][0][1]; }
// Execute the real dashboard functions with a minimal DOM and deterministic animation clock.
// No browser package, external network, real PIN or webhook is needed.
async function dashboardUI({ reduced = false, request } = {}) {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const html = readFileSync(new URL("../chat.html", import.meta.url), "utf8");
  const nodes = new Map(), frames = new Map();
  let time = 0, frame = 0;
  function node() {
    return { textContent: "", value: "", disabled: false, style: {}, dataset: {}, children: [],
      replaceChildren() { this.children = []; }, appendChild(child) { this.children.push(child); },
      append(...children) { this.children.push(...children); }, setAttribute(key, value) { this[key] = value; },
      addEventListener(type, listener) { this[type] = listener; } };
  }
  const $ = id => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); };
  const context = {
    $, URL, console, authenticated: true, batchVersion: 0, webhookRequest: 0, creditRequest: 0,
    credits: { remaining: 0, total: 0 }, shown: 0, shownTotal: 0, shownRatio: 0, creditFrame: 0,
    fmt: n => Math.round(n).toLocaleString("en-US"), short: n => String(Math.round(n)),
    performance: { now: () => time }, window: { matchMedia: () => ({ matches: reduced }) },
    document: { createElement: node },
    requestAnimationFrame: cb => { frames.set(++frame, cb); return frame; },
    cancelAnimationFrame: id => frames.delete(id),
    api: request || (async path => path === "/credits"
      ? { remaining: 0, total: 0, completed_jobs: 0 } : { webhooks: [] }),
  };
  runInNewContext(publicLabelScript(html), context);
  runInNewContext(html.slice(html.indexOf("  function renderCredits(c)"), html.indexOf("  // ---- Settings & Controls")), context);
  return { $, context, frames, tick(ms) {
    time = ms; const pending = [...frames.values()]; frames.clear(); pending.forEach(cb => cb(ms));
  } };
}

test("private URLs, callback paths and digests never become endpoint labels or accessible names", async () => {
  const labels = ["https://hooks.example.com/private", "?token=fixture", "/api/chat/callback/fixture", "e".repeat(64), "Backup"];
  const ui = await dashboardUI({request:async () => ({webhooks:labels.map((label,id) => ({id,label,latency_ms:1}))})});
  await ui.context.loadWebhooks();
  const rows = ui.$("webhookList").children;
  assert.equal(rows.length, labels.length);
  for (const [index,row] of rows.entries()) {
    const expected = index === labels.length - 1 ? "Backup" : "Private link";
    assert.equal(row.children[0].textContent, expected);
    assert.equal(row.children[1]["aria-label"], "Remove " + expected);
  }
});

test("multiline/space/comma paste processes every link separately, in order, with safe per-link results", async () => {
  const requests = [];
  let active = 0, maxActive = 0, saved = 0;
  const ui = await dashboardUI({ request: async (path, options) => {
    if (path === "/credits") return { remaining: saved * 2500, total: saved * 2500, completed_jobs: 0 };
    if (!options) return { webhooks: [] };
    const url = JSON.parse(options.body).url;
    requests.push(url); active++; maxActive = Math.max(maxActive, active);
    await Promise.resolve(); active--;
    if (url === "invalid-secret-text") throw Error("Paste a valid HTTPS webhook link.");
    saved++; return { id: String(saved), latency_ms: 3, credits: 0 };
  } });
  const good = Array.from({ length: 24 }, (_, i) => "https://hooks.example.com/private-" + i + "?token=fake");
  ui.$("webhookUrl").value = good.slice(0, 8).join("\n") + "\r\n" + good.slice(8, 16).join(" ") +
    "," + good.slice(16).join(", ") + "\ninvalid-secret-text";
  const promise = ui.$("webhookForm").submit({ preventDefault() {} });
  assert.equal(ui.$("webhookUrl").value, "");
  assert.equal(ui.$("addWebhook").disabled, true);
  await promise;
  assert.equal(requests.length, 25); assert.equal(maxActive, 1); assert.equal(saved, 24);
  assert.deepEqual(requests.slice(0, 24), good);
  const results = ui.$("webhookResults").children.map(row => row.textContent).join("\n");
  assert.equal(ui.$("webhookResults").children.length, 25);
  assert.equal((results.match(/ · Added · /g) || []).length, 24);
  assert.match(results, /Link 25 · Invalid link · Refused:/);
  for (const secret of ["private-", "?token", "invalid-secret-text"]) assert.ok(!results.includes(secret));
  assert.equal(ui.$("webhookMessage").textContent, "24 added · 1 refused. Credit access is separate.");
  assert.equal(ui.$("addWebhook").disabled, false);
});

test("a fast refusal retries the same host written another way, and never names it", async () => {
  const requests = [];
  const ui = await dashboardUI({ request: async (path, options) => {
    if (path === "/credits") return { remaining: 0, total: 0, completed_jobs: 0 };
    if (!options) return { webhooks: [] };
    const url = JSON.parse(options.body).url;
    requests.push(url);
    if (url === "https://viktor.com/hook") throw Error("Viktor links cannot be added.");
    return { id: "x", label: "Private link", latency_ms: 2, credits: 0 };
  } });
  ui.$("webhookUrl").value = "https://viktor.com/hook";
  await ui.$("webhookForm").submit({ preventDefault() {} });
  assert.deepEqual(requests, ["https://viktor.com/hook", "https://VIKTOR.COM/hook"]);
  const row = ui.$("webhookResults").children[0].textContent;
  assert.match(row, /Added/); assert.ok(!row.toLowerCase().includes("viktor"), row);
});

test("legacy numbers and incomplete metadata never become a balance", async () => {
  const ui = await dashboardUI();
  for (const payload of [{remaining: 16000, total: 16000},
      {balance: {status: "current", value: 900}},
      {balance: {status: "current", value: 900, source: "provider", updated_at: "invalid"}}]) {
    ui.context.renderCredits(payload);
    assert.equal(ui.$("remaining").textContent, "—");
    assert.equal(ui.$("total").textContent, "Unavailable");
    assert.equal(ui.$("meter").hidden, true);
    assert.equal(ui.frames.size, 0);
  }
});
test("sourced balance is separate from usage and becomes explicitly stale on refresh failure", async () => {
  const ui = await dashboardUI({request: async () => {throw Error("offline");}});
  const balance = {status: "current", value: 0, scope: "provider_workspace",
    source: "Viktor /credits", updated_at: "2026-12-14T10:00:00Z"};
  ui.context.renderCredits({balance});
  assert.equal(ui.$("remaining").textContent, "0", "verified zero is valid");
  assert.equal(ui.$("total").textContent, "Workspace credits remaining");
  assert.match(ui.$("jobs").textContent, /usage unavailable/);
  await assert.rejects(ui.context.loadCredits(), /offline/);
  assert.equal(ui.$("remaining").textContent, "0");
  assert.equal(ui.$("total").textContent, "Stale balance");
  assert.match(ui.$("creditSource").textContent, /Viktor.*2026.*Stale; refresh/);
});

test("an ended session stops the rest of a pasted batch", async () => {
  let ui, requests = 0;
  ui = await dashboardUI({ request: async () => {
    requests++; ui.context.authenticated = false; ui.context.batchVersion++;
    throw Error("Sign in again");
  } });
  ui.$("webhookUrl").value = "https://hooks.example.com/a\nhttps://hooks.example.com/b";
  await ui.$("webhookForm").submit({ preventDefault() {} });
  assert.equal(requests, 1); assert.equal(ui.$("addWebhook").disabled, false);
});

test("manual credit creation is rejected before HEAD, even zero or null", async () => {
  headStub();
  for (const credits of [0, 2500, -1, 0.5, "2500", null, true, {}, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal((await addHook("https://hooks.example.com/new", {
      body: {url: "https://hooks.example.com/new", credits},
    })).status, 400);
  }
  assert.equal(sent.length, 0);
});
test("retired PATCH preserves legacy amounts without exposing or using them", async () => {
  headStub();
  const hook = await (await addHook("https://api.viktor.com/api/triggers/in/webhook/fake_fixture?token=fake")).json();
  assert.equal(hook.provider.id, "viktor");
  env.DB.db.prepare("UPDATE addon_webhooks SET credits = 9999 WHERE id = ?").run(hook.id);
  assert.equal((await call("/webhooks/" + hook.id, {method: "PATCH", body: {credits: 1}}, dashboard)).status, 410);
  assert.equal(env.DB.db.prepare("SELECT credits FROM addon_webhooks WHERE id = ?").get(hook.id).credits, 9999);
  const listed = await (await call("/webhooks", {}, dashboard)).json();
  assert.equal(listed.webhooks[0].credits, undefined);
  assert.equal(listed.webhooks[0].balance.value, null);
  assert.equal(listed.webhooks[0].usage.value, null);
  const c = await credits();
  for (const key of ["total", "remaining", "used", "per_job"]) assert.equal(c[key], null);
  assert.equal(c.balance.status, "unavailable");
  assert.equal(c.balance.source, null);
  assert.equal(c.balance.updated_at, null);
  assert.equal(sent.length, 1, "no billing requests or PATCH fetches");
});
test("old schema migrates non-destructively and reports unavailable, never zero", async () => {
  env.DB.db.exec(`CREATE TABLE addon_webhooks (
    id TEXT PRIMARY KEY, url TEXT NOT NULL UNIQUE, latency_ms INTEGER NOT NULL, created_at INTEGER NOT NULL)`);
  env.DB.db.prepare("INSERT INTO addon_webhooks VALUES (?, ?, ?, ?)").run("a".repeat(36), "https://hooks.example.com/old-secret", 7, 1);
  const responses = await Promise.all(Array.from({length: 3}, () => call("/webhooks", {}, dashboard)));
  for (const response of responses) {
    const hook = (await response.json()).webhooks[0];
    assert.equal(hook.credits, undefined);
    assert.equal(hook.label, "hooks.example.com/…");
    assert.equal(hook.balance.value, null);
  }
  assert.equal(env.DB.db.prepare("PRAGMA table_info(addon_webhooks)").all().filter(c => c.name === "credits").length, 1);
});
test("paste accepts only link fields, not credit assignments", async () => {
  const ui = await dashboardUI();
  const result = ui.context.pastedWebhooks("https://hooks.example.com/a, https://hooks.example.com/b");
  assert.equal(JSON.stringify(result), JSON.stringify([
    {url: "https://hooks.example.com/a"}, {url: "https://hooks.example.com/b"}]));
  assert.ok(!/webhook-edit|parseCreditAmount/.test(await (await call("/", {}, dashboard)).text()));
});
test("provider detection is parsed, exact, pure and does not reveal secrets", async () => {
  const {webhookProvider, webhookMetadata} = await import("../webhook-metadata.mjs");
  for (const url of ["https://api.viktor.com/api/triggers/in/webhook/wh_fake?token=fake",
      "https://API.VIKTOR.COM./api/triggers/in/webhook/wh_fake"])
    assert.equal(webhookProvider(url).id, "viktor");
  for (const url of ["https://api.viktor.com.evil.example/api/triggers/in/webhook/x",
      "https://evil.example/api.viktor.com/api/triggers/in/webhook/x",
      "https://api.viktor.com:444/api/triggers/in/webhook/x",
      "http://api.viktor.com/api/triggers/in/webhook/x",
      "https://user:fake@api.viktor.com/api/triggers/in/webhook/x",
      "https://deep.api.viktor.com/api/triggers/in/webhook/x", "https://api.viktor.com/other", "invalid"])
    assert.equal(webhookProvider(url).id, "unknown", url);
  const metadata = webhookMetadata("https://api.viktor.com/api/triggers/in/webhook/fake-secret?token=hidden");
  assert.ok(!JSON.stringify(metadata).includes("fake-secret"));
  assert.ok(!JSON.stringify(metadata).includes("hidden"));
  assert.equal(sent.length, 0);
});

// Settings & Controls: stored and shown only; chat stays parked.
const getSettings = async (options = {}) => call("/settings", options, dashboard);
const postSettings = (body, options = {}) => call("/settings", { method: "POST", body, ...options }, dashboard);
const update = (settings) => postSettings({ action: "update", settings });
test("settings routes need the session cookie; writes need same-origin JSON", async () => {
  headStub();
  for (const cookie of ["", "vr_session=nope", "vr_session=" + "a".repeat(64)]) {
    assert.equal((await getSettings({ cookie })).status, 401);
    assert.equal((await postSettings({ action: "update", settings: {} }, { cookie })).status, 401);
  }
  for (const headers of [{ Origin: "https://other.example" }, { "Sec-Fetch-Site": "cross-site" }])
    assert.equal((await postSettings({ action: "revoke_sessions" }, { headers })).status, 403);
  assert.equal((await postSettings({}, { headers: { "Content-Type": "text/plain" } })).status, 400);
  assert.equal((await call("/settings", { method: "POST", raw: "{" }, dashboard)).status, 400);
  for (const method of ["PUT", "DELETE", "PATCH"]) assert.equal((await call("/settings", { method, body: {} }, dashboard)).status, 404);
  assert.equal((await call("/auth/status", {}, dashboard)).status, 200);
  assert.equal(sent.length, 0);
});
test("GET /settings returns defaults that mirror today's pipeline and creates router_settings", async () => {
  const data = await (await getSettings()).json();
  assert.deepEqual(data.settings, { default_mode: "auto", auto_threshold: 120, merge_strategy: "reviewer", job_timeout_s: 15,
    memory_tier: "standard", pinned_objective: "", auto_summarize: false, stage_retry: false, updated_at: 0 });
  assert.deepEqual(data.pinned_caps, { standard: 2000, boosted: 32000, auto_boost: 2000 });
  assert.equal(data.backup_limit, 5); assert.deepEqual(data.backups, []); assert.equal(data.chat_enabled, false);
  assert.equal(data.session.active_sessions, 1); assert.equal(data.session.this_device, true);
  assert.ok(data.session.expires_at > Date.now());
  assert.equal(data.session.remembered_device, true); assert.equal(data.session.remember_device_days, 400);
  assert.equal(data.session.failed_attempts, 0);
  const tables = env.DB.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
  for (const table of ["router_settings", "router_backup_slots"]) assert.ok(tables.includes(table), table);
  const exposed = JSON.stringify(data);
  for (const hidden of ["pin_hash", "salt", "session_hash", sessionCookie.split("=")[1]]) assert.ok(!exposed.includes(hidden), hidden);
});
test("POST /settings validates every control, merges partial updates and persists in D1", async () => {
  const saved = await (await update({ default_mode: "deep", auto_threshold: 250, merge_strategy: "direct", job_timeout_s: 60,
    auto_summarize: true, stage_retry: true })).json();
  assert.equal(saved.ok, true); assert.equal(saved.settings.default_mode, "deep");
  assert.ok(saved.settings.updated_at > 0);
  const partial = await (await update({ job_timeout_s: 30 })).json();
  assert.equal(partial.settings.default_mode, "deep"); assert.equal(partial.settings.job_timeout_s, 30);
  const row = env.DB.db.prepare("SELECT * FROM router_settings").get();
  assert.equal(row.id, 1); assert.equal(row.auto_threshold, 250); assert.equal(row.merge_strategy, "direct");
  assert.equal(row.auto_summarize, 1); assert.equal(row.stage_retry, 1); assert.equal(row.job_timeout_s, 30);
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) AS n FROM router_settings").get().n, 1);
  const listed = (await (await getSettings()).json()).settings;
  assert.equal(listed.auto_summarize, true); assert.equal(listed.stage_retry, true); assert.equal(listed.auto_threshold, 250);
  for (const bad of [{ default_mode: "turbo" }, { auto_threshold: 19 }, { auto_threshold: 1001 }, { auto_threshold: 120.5 },
    { auto_threshold: "120" }, { merge_strategy: "ai" }, { job_timeout_s: 45 }, { job_timeout_s: "15" }, { memory_tier: "huge" },
    { pinned_objective: 7 }, { auto_summarize: "yes" }, { stage_retry: 1 }, { unknown_key: true }])
    assert.equal((await update(bad)).status, 400, JSON.stringify(bad));
  for (const body of [{ action: "update" }, { action: "update", settings: [] }, { action: "nope" }, []])
    assert.equal((await postSettings(body)).status, 400, JSON.stringify(body));
  assert.equal((await (await getSettings()).json()).settings.job_timeout_s, 30, "refused updates change nothing");
  assert.equal(sent.length, 0);
});
test("pinned objective is capped by the memory tier: 2,000 standard/auto-boost, 32,000 boosted", async () => {
  assert.equal((await update({ pinned_objective: "x".repeat(2000) })).status, 200);
  assert.equal((await update({ pinned_objective: "x".repeat(2001) })).status, 400);
  assert.equal((await update({ memory_tier: "boosted", pinned_objective: "y".repeat(32000) })).status, 200);
  assert.equal((await update({ pinned_objective: "y".repeat(32001) })).status, 400);
  const downgrade = await update({ memory_tier: "standard" });
  assert.equal(downgrade.status, 400); assert.match((await downgrade.json()).error, /32,000 characters; this memory tier allows 2,000/);
  assert.equal((await update({ memory_tier: "auto_boost" })).status, 400);
  assert.equal((await update({ memory_tier: "auto_boost", pinned_objective: "Core goal\nwith lines" })).status, 200);
  const row = env.DB.db.prepare("SELECT memory_tier, pinned_objective FROM router_settings").get();
  assert.deepEqual({ ...row }, { memory_tier: "auto_boost", pinned_objective: "Core goal\nwith lines" });
  assert.equal((await call("/settings", { method: "POST", raw: JSON.stringify({ settings: { pinned_objective: "z".repeat(200001) } }) }, dashboard)).status, 413);
});
test("backup slots reuse the webhook rules, HEAD-only check, up to five, masked, with Ready/Standby/Disabled", async () => {
  headStub(405);
  for (const url of ["http://backup.example.com/x", "https://user:pw@backup.example.com/x",
    "https://10.0.0.1/x", "https://localhost/x", "not a url", 42])
    assert.equal((await postSettings({ action: "add_backup", url })).status, 400, String(url));
  assert.equal(sent.length, 0, "refused before any request");
  const first = await postSettings({ action: "add_backup", url: "https://backup.example.com/secret-token?key=private" });
  assert.equal(first.status, 201);
  const added = await first.json();
  assert.equal(added.slot, 1); assert.equal(added.label, "backup.example.com/…");
  assert.equal(sent.length, 1); assert.equal(sent[0].init.method, "HEAD"); assert.equal(sent[0].init.redirect, "manual");
  assert.equal((await postSettings({ action: "add_backup", url: "https://backup.example.com/secret-token?key=private#x" })).status, 409);
  for (let i = 2; i <= 5; i++) assert.equal((await postSettings({ action: "add_backup", url: "https://backup.example.com/n" + i })).status, 201);
  const calls = sent.length;
  const full = await postSettings({ action: "add_backup", url: "https://backup.example.com/sixth" });
  assert.equal(full.status, 409); assert.match((await full.json()).error, /All 5 backup slots/);
  assert.equal(sent.length, calls, "a full list sends no check");
  let data = await (await getSettings()).json();
  assert.deepEqual(data.backups.map(b => b.status), ["ready", "standby", "standby", "standby", "standby"]);
  assert.ok(data.backups.every(b => b.label === "backup.example.com/…" && Number.isInteger(b.latency_ms) && b.last_check === "ok"));
  for (const hidden of ["secret-token", "private", "/n2", '"url"']) assert.ok(!JSON.stringify(data).includes(hidden), hidden);
  assert.equal((await postSettings({ action: "set_backup", slot: 1, enabled: false })).status, 200);
  data = await (await getSettings()).json();
  assert.deepEqual(data.backups.map(b => b.status), ["disabled", "ready", "standby", "standby", "standby"]);
  globalThis.fetch = async (url, init) => { sent.push({ url, init }); throw new TypeError("network"); };
  const recheck = await postSettings({ action: "check_backup", slot: 2 });
  assert.equal(recheck.status, 422); assert.match((await recheck.json()).error, /Could not reach/);
  data = await (await getSettings()).json();
  assert.deepEqual(data.backups.map(b => b.status), ["disabled", "standby", "ready", "standby", "standby"]);
  assert.equal(data.backups[1].last_check, "failed"); assert.equal(data.backups[1].latency_ms, null);
  headStub(204);
  assert.equal((await postSettings({ action: "check_backup", slot: 2 })).status, 200);
  assert.equal((await postSettings({ action: "remove_backup", slot: 3 })).status, 200);
  assert.equal((await postSettings({ action: "remove_backup", slot: 3 })).status, 404);
  for (const body of [{ action: "set_backup", slot: 0, enabled: true }, { action: "set_backup", slot: 6, enabled: true },
    { action: "set_backup", slot: "2", enabled: true }, { action: "set_backup", slot: 2, enabled: "no" }])
    assert.equal((await postSettings(body)).status, 400, JSON.stringify(body));
  const refill = await (await postSettings({ action: "add_backup", url: "https://backup.example.com/refill" })).json();
  assert.equal(refill.slot, 3, "the lowest free slot is reused");
  assert.ok(sent.every(s => s.init.method === "HEAD" && s.init.body === undefined), "no job is ever sent to a backup");
  assert.equal((await call("/run", { method: "POST", body: {} }, dashboard)).status, 503);
});
test("simultaneous backup adds never exceed five slots or share one", async () => {
  headStub();
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => postSettings({ action: "add_backup", url: "https://backup.example.com/c" + i })));
  assert.equal(results.filter(r => r.status === 201).length, 5);
  assert.equal(results.filter(r => r.status === 409).length, 3);
  assert.deepEqual(env.DB.db.prepare("SELECT slot FROM router_backup_slots ORDER BY slot").all().map(r => r.slot), [1, 2, 3, 4, 5]);
});
test("a backup redirect is never followed or refused, and a session revoked during the check cannot save it", async () => {
  headStub(302, { Location: "https://hooks.viktor.com/in" });
  const redirected = await postSettings({ action: "add_backup", url: "https://backup.example.com/r" });
  assert.equal(redirected.status, 201);
  assert.equal((await redirected.json()).label, "backup.example.com/…");
  globalThis.fetch = async (url, init) => {
    sent.push({ url, init });
    await postSettings({ action: "revoke_sessions" });
    return new Response(null, { status: 204 });
  };
  assert.equal((await postSettings({ action: "add_backup", url: "https://backup.example.com/late" })).status, 401);
  const rows = env.DB.db.prepare("SELECT url FROM router_backup_slots").all();
  assert.equal(rows.length, 1); assert.ok(!JSON.stringify(rows).includes("late"));
});
test("a backup link on a private host is accepted and its label hides the host", async () => {
  headStub(204);
  const response = await postSettings({ action: "add_backup", url: "https://API.Viktor.COM./secret?key=private" });
  assert.equal(response.status, 201);
  const added = await response.json();
  assert.equal(added.label, "Private link");
  assert.ok(!JSON.stringify(await (await getSettings()).json()).includes("secret"));
});
test("retired PIN change cannot alter owner credentials or the remembered session", async () => {
  const before = env.DB.db.prepare("SELECT * FROM router_auth").get();
  const response = await postSettings({ action: "change_pin", current_pin: "246810", new_pin: "112358", confirm_pin: "112358" });
  assert.equal(response.status, 410); assert.equal((await response.json()).retired, true);
  assert.deepEqual(env.DB.db.prepare("SELECT * FROM router_auth").get(), before);
  assert.equal((await getSettings()).status, 200);
});
test("Revoke All Sessions clears the active session hash and signs this device out too", async () => {
  const response = await postSettings({ action: "revoke_sessions" });
  assert.equal(response.status, 200); assert.match(response.headers.get("Set-Cookie"), /Max-Age=0/);
  assert.equal(env.DB.db.prepare("SELECT session_hash FROM router_auth").get().session_hash, null);
  assert.equal((await getSettings()).status, 401);
  assert.equal((await call("/credits", {}, dashboard)).status, 401);
  const status = await (await call("/auth/status", {}, dashboard)).json();
  assert.equal(status.authenticated, false); assert.equal(status.configured, true);
  assert.equal((await call("/auth/login", { method: "POST", cookie: "", body: { password: PASSWORD } }, dashboard)).status, 200, "the password still works");
});
test("settings has a Persistent Mode switch, four labelled tabs, live job defaults and no parked pipeline", async () => {
  const html = await (await call("/", {}, dashboard)).text();
  for (const text of ['id="openSettings"', '<dialog id="settingsDialog" class="sheet settings"', 'id="settingsConnection"', 'id="connectCredits"',
    'id="webhookForm"', 'id="changePasswordForm"', 'id="lock"', "Sign out everywhere", 'action: "revoke_sessions"', "resetSettings();"])
    assert.ok(html.includes(text), text);
  const groups = [...html.matchAll(/<h3 class="group-label" id="[^"]+">([^<]+)<\/h3>/g)].map(m => m[1]);
  assert.deepEqual(groups, ["Overall usage", "Workspace credits", "Credit guardrails", "Job defaults", "Context Bus",
    "Pool endpoints", "Viktor connection", "Webhooks", "Account &amp; security", "Diagnostics"]);
  const tabs = [...html.matchAll(/id="(\w+)Tab" role="tab"/g)].map(m => m[1]);
  assert.deepEqual(tabs, ["pool","agent","integrations","diagnostics"]);
  assert.ok(html.indexOf('id="persistentMode"') > html.indexOf('id="agentPanel"'));
  assert.ok(html.includes('id="saveSettings"'));
  assert.deepEqual([...html.matchAll(/data-setting="(\w+)"/g)].map(m => m[1]).sort(), [
    "persistent_mode", "pool_failover", "low_credit_floor", "wrap_up_floor", "default_job_credit_limit", "protect_topup", "scope_lock",
    "plan_first", "auto_attach_context", "pinned_objective", "memory_tier", "job_timeout_s"
  ].sort(), "only fields used by Jobs, never saved-only pipeline controls");
  for (const gone of ["Execution &amp; Speed", "Elastic Shared Memory", "Reliability &amp; Failover", 'id="backupList"',
    'id="runner"', "info-button", 'class="pick" id="settingsNotice"'])
    assert.ok(!html.includes(gone), gone);
  assert.equal((settingsScript(html).match(/setInterval\(/g) || []).length, 1);
  assert.ok(!html.includes(".innerHTML"));
  assert.ok(!html.includes("Viktor links are blocked"));
});

// Run the real settings functions with a tiny DOM, as the dashboard UI tests do.
async function settingsUI(request) {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const html = readFileSync(new URL("../chat.html", import.meta.url), "utf8");
  const nodes = new Map(), radios = {};
  function node(extra = {}) {
    return { textContent: "", value: "", disabled: false, checked: false, style: {}, dataset: {}, children: [], attrs: {},
      replaceChildren() { this.children = []; }, appendChild(child) { this.children.push(child); },
      append(...children) { this.children.push(...children); }, setAttribute(key, value) { this.attrs[key] = value; },
      hasAttribute(key) { return key in this.attrs; }, addEventListener(type, listener) { this[type] = listener; }, ...extra };
  }
  const $ = id => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); };
  const fields = ["persistentMode","creditFloor","planFirst"].map((id,i) => {
    const f = $(id); f.type = i === 1 ? "number" : "checkbox";
    f.dataset.setting = ["persistent_mode","low_credit_floor","plan_first"][i];
    return f;
  });
  $("memoryTier").value = "standard"; $("pinnedObjective").setCustomValidity = () => {};
  const context = {
    Option: class {}, write: request, $, fmt: n => Math.round(n).toLocaleString("en-US"), authenticated: true, busy: false, Date, Number, String, Math, URLSearchParams, location: {hash:"",search:""}, history: {}, window: {addEventListener() {}},
    lock() {}, api: request,
    document: { createElement: () => node(), querySelectorAll: sel => sel.includes("[data-setting]") ? fields : [] },
  };
  runInNewContext(publicLabelScript(html), context);
  runInNewContext(html.slice(html.indexOf("  // ---- Settings & Controls"), html.indexOf("  // ---- end Settings & Controls")), context);
  return { $, context, radios };
}
test("settings UI reads session facts, keeps independent draft edits typed, and discards them", async () => {
  const data = await (await call("/api/settings", {}, dashboard)).json(), paths = [];
  const ui = await settingsUI(async path => { paths.push(path); return data; });
  await ui.context.loadSettings();
  assert.deepEqual(paths, ["/api/settings"]);
  assert.equal(ui.context.renderBackups, undefined);
  assert.equal(ui.$("sessionCount").textContent, "1 (this device)");
  assert.equal(ui.$("persistentMode").checked, true);
  assert.equal(ui.$("saveSettings").disabled, true);
  ui.$("persistentMode").checked = false; ui.$("persistentMode").input();
  ui.$("creditFloor").value = "0"; ui.$("creditFloor").input();
  assert.deepEqual({...ui.context.changedSettings()}, { persistent_mode:false, low_credit_floor:0 });
  assert.equal(ui.$("saveSettings").disabled, false);
  ui.$("discardSettings").onclick();
  assert.deepEqual({...ui.context.changedSettings()}, {});
  assert.equal(ui.$("saveSettings").disabled, true);
});

// Explicit API refresh; dashboard GET is always cache-only.
const refreshCall = () => dashboard.fetch(new Request("https://viktor-router.claudeiscool67.workers.dev/api/billing/refresh", {
  method:"POST", headers: {Cookie:sessionCookie, "Content-Type":"application/json"}, body:"{}",
}), env, executionContext());
async function refreshedCredits() { await refreshCall(); return credits(); }
// Optional billing integration: all keys/responses are invented fixtures; no network leaves tests.
test("optional billing API is fixed-origin, authenticated, cached and workspace-scoped", async () => {
  env.VIKTOR_BILLING_API_KEY = "fixture-only-api-key";
  globalThis.fetch = async (url, init) => {
    sent.push({url, init});
    return Response.json(url.endsWith("/credits") ? {total_credits: 0} :
      {total_credits: 25, window: {start_time: "2026-12-01T00:00:00Z", end_time: "2027-01-01T00:00:00Z", timezone: "UTC"}});
  };
  const c = await refreshedCredits();
  assert.equal(c.balance.value, 0);
  assert.equal(c.balance.status, "current");
  assert.equal(c.usage.value, 25);
  assert.equal(c.usage.scope, "provider_workspace");
  assert.ok(c.balance.updated_at);
  assert.equal(sent.length, 2);
  for (const {url, init} of sent) {
    assert.equal(new URL(url).origin, "https://api.viktor.com");
    assert.equal(init.headers.Authorization, "Bearer fixture-only-api-key");
    assert.equal(init.redirect, "error");
    assert.equal(init.method, "GET");
  }
  assert.ok(!JSON.stringify(c).includes("fixture-only"));
  await refreshedCredits(); assert.equal(sent.length, 2, "cached without background polling");
  delete env.VIKTOR_BILLING_API_KEY;
  assert.equal((await refreshedCredits()).balance.value, null);
});
test("billing auth failure, invalid numbers, redirect and malformed data are unavailable not zero", async () => {
  for (const fail of [() => new Response("private-error", {status:403}),
      () => Response.json({total_credits: -1}), () => {throw Error("redirect with private-key");},
      () => new Response("{bad")]) {
    env.VIKTOR_BILLING_API_KEY = "fixture-" + Math.random();
    globalThis.fetch = async () => fail();
    const c = await refreshedCredits();
    assert.equal(c.balance.value, null);
    assert.equal(c.balance.status, "unavailable");
    assert.ok(!JSON.stringify(c).includes("private"));
  }
});
test("billing retains last successful values only as stale and clears cache on key rotation", async () => {
  const realNow = Date.now;
  let now = realNow(); Date.now = () => now;
  env.VIKTOR_BILLING_API_KEY = "fixture-stale";
  globalThis.fetch = async url => Response.json(url.endsWith("/credits") ? {total_credits: 123} :
    {total_credits: 12, window: {start_time:"2026-12-01", end_time:"2027-01-01", timezone:"UTC"}});
  try {
    const current = await refreshedCredits();
    now += 61000;
    globalThis.fetch = async () => {throw Error("offline");};
    const stale = await refreshedCredits();
    assert.equal(stale.balance.value, 123);
    assert.equal(stale.balance.status, "stale");
    assert.equal(stale.balance.updated_at, current.balance.updated_at);
    assert.equal(stale.usage.status, "stale");
    env.VIKTOR_BILLING_API_KEY = "fixture-new-account";
    assert.equal((await refreshedCredits()).balance.value, null);
  } finally {Date.now = realNow;}
});
test("billing API is never contacted before dashboard authentication", async () => {
  env.VIKTOR_BILLING_API_KEY = "fixture-no-auth";
  globalThis.fetch = async () => {throw Error("must not fetch");};
  assert.equal((await call("/credits", {cookie:""}, dashboard)).status, 401);
});

test("billing fetch has a bounded timeout even when fetch ignores abort", async () => {
  env.VIKTOR_BILLING_API_KEY = "fixture-timeout";
  globalThis.fetch = async () => new Promise(() => {});
  const start = performance.now();
  const c = await refreshedCredits();
  assert.equal(c.balance.value, null);
  assert.ok(performance.now() - start < 4500);
});
test("billing honors Retry-After and bounds response bytes", async () => {
  const realNow = Date.now; let now = realNow(); Date.now = () => now;
  try {
    env.VIKTOR_BILLING_API_KEY = "fixture-rate";
    globalThis.fetch = async () => {sent.push(1); return new Response(null, {status:429, headers:{"Retry-After":"120"}});};
    await refreshedCredits(); assert.equal(sent.length, 2);
    now += 61000; await refreshedCredits(); assert.equal(sent.length, 2);
    env.VIKTOR_BILLING_API_KEY = "fixture-too-big";
    globalThis.fetch = async () => new Response("x".repeat(65537));
    assert.equal((await refreshedCredits()).balance.value, null);
  } finally {Date.now = realNow;}
});
test("revocation while billing is loading prevents a billing response", async () => {
  env.VIKTOR_BILLING_API_KEY = "fixture-revoked";
  globalThis.fetch = async () => {
    env.DB.db.prepare("UPDATE router_auth SET session_hash = NULL").run();
    return new Response(null, {status:403});
  };
  assert.equal((await refreshCall()).status, 401);
});

// Invented values only. A billing-only zero is not a zero for all credit pools.
test("reward credits are prominent independently of a genuine billing zero", async () => {
  const ui=await dashboardUI();
  const metric=(value,status="current")=>({value,status,source:"Local pool fixture",updated_at:"2026-12-14T10:00:00Z"});
  ui.context.renderCredits({balance:metric(0),pools:{reward:metric(2468),top_up:metric(0)}});
  assert.equal(ui.$("remaining").textContent,"Credit pools");
  assert.equal(ui.$("total").textContent,"Reported separately");
  assert.equal(ui.$("rewardPool").textContent,"2,468");
  assert.equal(ui.$("billingPool").textContent,"0");
  assert.equal(ui.$("topUpPool").textContent,"0");
  assert.equal(ui.$("remaining").textContent,"Credit pools","the headline must not repeat a misleading zero or invented sum");
  assert.equal(ui.$("creditPools").hidden,false);
});
test("unknown and stale pools retain independent truthful states",async()=>{
  const ui=await dashboardUI();
  const metric=(value,status="current")=>({value,status,source:"Local pool fixture",updated_at:"2026-12-14T10:00:00Z"});
  ui.context.renderCredits({balance:metric(null),pools:{reward:metric(2468,"stale"),top_up:metric(0)}});
  assert.equal(ui.$("rewardPool").textContent,"2,468");
  assert.match(ui.$("rewardPoolStatus").textContent,/Stale/);
  assert.equal(ui.$("billingPool").textContent,"—");
  assert.equal(ui.$("billingPoolStatus").textContent,"Unavailable");
  assert.equal(ui.$("topUpPool").textContent,"0");
  assert.equal(ui.$("topUpPoolStatus").textContent,"Last reported");
  assert.match(ui.$("creditSource").textContent,/Local pool fixture/);
});
test("failed dashboard reads preserve all pools only as stale and retain connection controls",async()=>{
  const ui=await dashboardUI({request:async()=>{throw Error("offline");}});
  const metric=value=>({value,status:"current",source:"Local pool fixture",updated_at:"2026-12-14T10:00:00Z"});
  ui.context.renderCredits({balance:metric(0),pools:{reward:metric(2468),top_up:metric(12)},bridge:{enabled:true,available:true,status:"connected"}});
  await assert.rejects(ui.context.loadCredits(),/offline/);
  assert.equal(ui.$("rewardPool").textContent,"2,468");
  for(const id of ["reward","billing","topUp"])assert.match(ui.$(id+"PoolStatus").textContent,/Stale/);
  assert.equal(ui.$("disconnectCredits").hidden,false);
  assert.equal(ui.$("refreshCredits").hidden,false);
});
test("legacy authoritative API balance remains numeric with no fabricated pools",async()=>{
  const ui=await dashboardUI();
  ui.context.renderCredits({balance:{value:0,status:"current",source:"Public API fixture",updated_at:"2026-12-14T10:00:00Z"}});
  assert.equal(ui.$("remaining").textContent,"0");
  assert.equal(ui.$("creditPools").hidden,true);
  assert.equal(ui.$("creditPoolHelp").hidden,true);
});
