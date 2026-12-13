import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { loadWorker, fakeDB, executionContext } from "./harness.mjs";

const worker = await loadWorker(), ORIGIN = "https://router.example", PIN = "pin-1234";
let env, sent, realFetch, webhookStatus, contexts;
beforeEach(() => {
  env = { DB: fakeDB(), VIKTOR_WEBHOOK_URL: "https://viktor.example/in?token=t", CALLBACK_SECRET: "cb s/ecret", ACCESS_PIN: PIN };
  sent = []; contexts = []; webhookStatus = 200; realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push({ url, ...JSON.parse(init.body) });
    return new Response("{}", { status: webhookStatus });
  };
});
afterEach(() => { globalThis.fetch = realFetch; });
async function call(path, { method = "GET", pin = PIN, body, raw } = {}) {
  const ctx = executionContext(); contexts.push(ctx);
  return worker.fetch(new Request(ORIGIN + path, { method,
    headers: { ...(pin ? { "X-Access-Pin": pin } : {}), "Content-Type": "application/json" },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  }), env, ctx);
}
async function drain() { while (contexts.length) await Promise.all(contexts.splice(0).map(c => c.drain())); }
async function run(prompt = "Hello", mode = "auto", session_id = "session-1") {
  const res = await call("/run", { method: "POST", body: { prompt, mode, session_id } });
  assert.equal(res.status, 202);
  const p = await res.json(); await drain(); return p;
}
async function cb(id, result) {
  const res = await call("/callback?secret=cb%20s%2Fecret", { method: "POST", pin: "", body: { job_id: id, result } });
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
test("all API routes require the PIN; removed routes stay removed", async () => {
  for (const pin of ["", "nope"]) for (const [path, method] of [["/credits", "GET"], ["/run", "POST"], ["/job/x", "GET"], ["/memory/clear", "POST"]])
    assert.equal((await call(path, { method, pin, body: method === "POST" ? {} : undefined })).status, 401);
  for (const path of ["/admin", "/admin/add", "/v1/run"]) assert.equal((await call(path)).status, 404);
  assert.equal(sent.length, 0);
});
test("missing secrets fail closed, but page is public", async () => {
  for (const name of ["ACCESS_PIN", "CALLBACK_SECRET", "VIKTOR_WEBHOOK_URL"]) {
    const value = env[name]; delete env[name];
    assert.equal((await call("/credits")).status, 503);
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
