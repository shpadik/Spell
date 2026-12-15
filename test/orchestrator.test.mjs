// Projects, Jobs, pool failover, credit guardrails, Persistent Mode and the context bus.
// Offline only: every link, token, balance and answer below is fabricated.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { loadWorker, fakeDB, executionContext } from "./harness.mjs";
import { sanitizeJobSettings, evaluateGuardrails, buildJobPrompt, handoffPacket, creditView, addMissingColumns,
  jobsSchema, JOB_SETTING_DEFAULTS, SCOPE_RULES, ACTIVE_STATUSES, JOB_STATUSES } from "../router-jobs.mjs";

const ORIGIN = "http://localhost:8788"; // explicit local fixture origin (CHAT_LOCAL_PREVIEW)
const PASSWORD = "fixture quartz lantern meadow ocean pebble river stone";
const PRIMARY = "https://hooks.example.com/chat?token=fixture-primary-token-123";
const ADDON = "https://backup.example.com/hooks/addon-path-secret?token=fixture-addon-token-456";
const ADDON2 = "https://second.example.com/in?token=fixture-second-token-789";
const SETTINGS = { ...JOB_SETTING_DEFAULTS, job_timeout_s: 15, memory_tier: "standard", pinned_objective: "" };
let worker, env, cookie, sent, contexts, respond, logs, realFetch, realInfo;

beforeEach(async () => {
  worker = await loadWorker();
  env = { DB: fakeDB(), CHAT_LOCAL_PREVIEW: "1" };
  sent = []; contexts = []; logs = [];
  respond = () => 202;
  realFetch = globalThis.fetch; realInfo = console.info;
  console.info = (...args) => logs.push(args.join(" "));
  globalThis.fetch = async (url, init = {}) => {
    const payload = init.body ? JSON.parse(init.body) : null;
    sent.push({ url: String(url), method: init.method, payload });
    if (init.method === "HEAD") return new Response(null, { status: 204 });
    const status = await respond(String(url), payload);
    if (status instanceof Error) throw status;
    return new Response("{}", { status });
  };
  const res = await call("/auth/setup", { method: "POST", body: { password: PASSWORD, confirm_password: PASSWORD }, session: "" });
  cookie = res.headers.get("Set-Cookie").split(";")[0];
  assert.equal((await call("/api/chat/connection", { method: "POST", body: { url: PRIMARY } })).status, 200);
  await drain(); sent.length = 0;
});
afterEach(() => { globalThis.fetch = realFetch; console.info = realInfo; });

function call(path, { method = "GET", body, raw, headers = {}, session = cookie } = {}) {
  const ctx = executionContext(); contexts.push(ctx);
  return worker.fetch(new Request(ORIGIN + path, { method,
    headers: { Cookie: session || "", "Content-Type": "application/json", ...headers },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) }), env, ctx);
}
async function drain() { while (contexts.length) await Promise.all(contexts.splice(0).map(c => c.drain())); }
const getJSON = async path => { const r = await call(path); await drain(); return r.json(); };
const jobs = () => sent.filter(s => s.method === "POST" && s.payload?.kind === "chat.message" && s.payload.purpose === undefined);
const billingRequests = () => sent.filter(s => s.payload?.purpose === "router.billing.snapshot.v1");
const row = id => env.DB.db.prepare("SELECT * FROM router_jobs WHERE id = ?").get(id);
const sha = text => createHash("sha256").update(text).digest("hex");
async function setSettings(settings) {
  const res = await call("/api/settings", { method: "POST", body: { action: "update", settings } });
  assert.equal(res.status, 200, JSON.stringify(await res.clone().json())); return (await res.json()).settings;
}
async function addEndpoint(url = ADDON, extra = {}) {
  const res = await call("/api/pool/endpoints", { method: "POST", body: { url, same_workspace: true, label: "Backup", ...extra } });
  assert.equal(res.status, 201, JSON.stringify(await res.clone().json())); return (await res.json()).endpoint;
}
async function createProject(fields = {}) {
  const res = await call("/api/projects", { method: "POST", body: { name: "Router upgrade", pinned_objective: "Ship the pool safely.", ...fields } });
  assert.equal(res.status, 201); return (await res.json()).project;
}
async function createJob(fields = {}) {
  const res = await call("/api/jobs", { method: "POST", body: { prompt: "Refactor the billing tests.", ...fields } });
  const data = await res.json(); await drain();
  assert.equal(res.status, 202, JSON.stringify(data)); return data.job;
}
// Writes a bridge snapshot the way an accepted callback would (fabricated values).
async function snapshot({ billing, top_up, reward, at = Date.now(), requested = at }) {
  await getJSON("/api/pool/status");
  env.DB.db.prepare(`UPDATE router_billing_bridge SET enabled = 1, connection_hash = ?, status = 'connected', error = '',
    snapshot = ?, observed_at = ?, requested_at = ? WHERE id = 1`).run(sha(PRIMARY), JSON.stringify({
    request_id: "fixture", connection_id: "fixture", observed_at: new Date(at).toISOString(), billing_credits: billing,
    top_up_credits: top_up, reward_credits: reward, usage_this_month: 10, error: null }), at, requested);
  // The fixture snapshot answers any request still pending from the connection save.
  env.DB.db.prepare("UPDATE router_billing_requests SET status = 'consumed' WHERE status = 'pending'").run();
}
async function finish(payload, changes = {}) {
  const url = new URL(payload.callback_url);
  const res = await call(url.pathname + url.search, { method: "POST", session: "",
    body: { job_id: payload.job_id, status: "done", answer: "Done: billing tests refactored.", ...changes } });
  await drain(); return res;
}
function assertNoSecrets(text, label) {
  for (const secret of [PRIMARY, ADDON, ADDON2, "fixture-primary-token-123", "fixture-addon-token-456", "fixture-second-token-789",
    "addon-path-secret", "callback_hash", "token_hash", "pin_hash", "session_hash", PASSWORD, cookie.split("=")[1]])
    assert.ok(!text.includes(secret), `${label} leaked ${secret.slice(0, 24)}`);
  for (const job of jobs()) {
    const token = new URL(job.payload.callback_url).searchParams.get("token");
    assert.ok(!text.includes(token), `${label} leaked a callback token`);
    const hash = env.DB.db.prepare("SELECT callback_hash FROM workspace_chat_jobs WHERE id = ?").get(job.payload.job_id)?.callback_hash;
    if (hash) assert.ok(!text.includes(hash), `${label} leaked a callback hash`);
  }
}

async function startRun(fields = {}) {
  const project = await createProject();
  const res = await call("/api/orchestrator", { method:"POST", body:{
    project_id:project.id, objective:"Build and verify the requested coding change.", ...fields } });
  assert.equal(res.status, 202, JSON.stringify(await res.clone().json()));
  return (await res.json()).run;
}
const detail = async id => { const res = await call("/api/orchestrator/"+id); await drain(); return res.json(); };
async function launched(run, count = 1) {
  for (let n = 0; jobs().length < count && n < 12; n++) await detail(run.id);
  assert.equal(jobs().length, count);
  return jobs().at(-1).payload;
}
test("idempotent new and old D1 schemas, settings and mode columns", async () => {
  await getJSON("/api/settings"); await getJSON("/api/orchestrator");
  await jobsSchema({DB:env.DB});
  for (const table of ["router_jobs","router_projects"]) {
    const cols=env.DB.db.prepare(`PRAGMA table_info(${table})`).all();
    assert.ok(cols.some(c=>c.name==="execution_mode" && c.dflt_value==="'agent'"));
    assert.ok(cols.some(c=>c.name==="max_steps" && c.dflt_value==="12"));
  }
  assert.equal((await getJSON("/api/settings")).settings.wrap_up_floor,500);
  assert.equal((await call("/api/settings",{method:"POST",body:{action:"update",settings:{wrap_up_floor:-1}}})).status,400);
});
test("sequential milestones, structured dense cache, explicit completion and concurrent polls", async () => {
  const run=await startRun();
  await Promise.all(Array.from({length:5},()=>detail(run.id)));
  const first=await launched(run);
  const answer=JSON.stringify({complete:false,files_touched:["worker.js"],current_state:"implemented "+"x".repeat(1200),
    key_decisions:["single workspace"],exact_next_step:"Verify the implementation."});
  await finish(first,{answer});
  let data=await detail(run.id);
  assert.ok(data.packets.some(p=>p.completed_summary.includes("exact_next_step")));
  assert.ok(data.packets.some(p=>p.completed_summary.length>1200));
  const second=await launched(run,2);
  assert.match(JSON.stringify(second.messages),/Verify the implementation/);
  await finish(second,{answer:JSON.stringify({complete:true,current_state:"Verified",exact_next_step:"None"})});
  data=await detail(run.id);
  assert.equal(data.run.status,"completed"); assert.equal(data.run.step_count,2); assert.equal(jobs().length,2);
});
test("swarm bounded to three specialized parallel slots, wave barrier and max_steps", async () => {
  const run=await startRun({mode:"swarm",max_steps:1});
  await launched(run,3);
  let data=await detail(run.id);
  assert.equal(data.tasks.length,3);
  assert.deepEqual(data.tasks.map(t=>t.role),["planner/scout","builder","verifier"]);
  await finish(jobs()[0].payload,{answer:'{"complete":false,"exact_next_step":"More work"}'});
  for(let i=0;i<3;i++) await detail(run.id);
  assert.equal(jobs().length,3,"no second wave before every role settles");
  for (const j of jobs().slice(1)) await finish(j.payload,{answer:'{"complete":false}'});
  for(let i=0;i<3;i++) data=await detail(run.id);
  assert.equal(data.run.status,"paused_limit"); assert.equal(jobs().length,3);
});
test("500 inclusive wrap-up caches full handoff once; protected top-up and zero prohibit spend", async () => {
  await setSettings({protect_topup:false});
  await snapshot({billing:500,top_up:0,reward:0});
  const run=await startRun();
  const wrap=await launched(run);
  assert.match(JSON.stringify(wrap.messages),/HIGH PRIORITY WRAP-UP/);
  await Promise.all([detail(run.id),detail(run.id)]);
  assert.equal(jobs().length,1);
  await finish(wrap,{answer:JSON.stringify({complete:false,files_touched:["chat.html"],current_state:"Stable",
    key_decisions:["Keep blank header"],exact_next_step:"Run browser tests."})});
  const data=await detail(run.id);
  assert.equal(data.run.status,"paused_topup"); assert.equal(data.run.wrap_up_sent,1);
  assert.ok(data.packets.some(p=>p.completed_summary.includes("Run browser tests.")));
  await snapshot({billing:0,top_up:0,reward:0});
  assert.equal((await call("/api/orchestrator/"+run.id+"/resume",{method:"POST",body:{}})).status,409);
});
test("protection wins over wrap-up, known zero blocks, stale/unknown are labelled not invented", async () => {
  const {runCreditDecision}=await import("../router-jobs.mjs");
  assert.equal(runCreditDecision({non_topup:500,top_up:100,total:600},SETTINGS).status,"paused_topup");
  assert.equal(runCreditDecision({non_topup:0,top_up:0,total:0},SETTINGS).status,"paused_topup");
  assert.equal(runCreditDecision({non_topup:501,total:501},SETTINGS).wrap,false);
  assert.equal(runCreditDecision({non_topup:null,total:null},SETTINGS).wrap,false);
  const run=await startRun();
  await snapshot({billing:400,top_up:100,reward:0});
  const data=await detail(run.id); assert.equal(data.run.status,"paused_topup"); assert.equal(jobs().length,0);
});
test("heartbeat advances only persistent runs, stored validated origin and no fallback", async () => {
  const run=await startRun();
  async function tick() { const ctx=executionContext(); contexts.push(ctx); await worker.scheduled({},env,ctx); await drain(); }
  await tick(); await tick(); assert.equal(jobs().length,1);
  await finish(jobs()[0].payload,{answer:'{"complete":false,"exact_next_step":"Verify"}'});
  await tick(); await tick(); assert.equal(jobs().length,2);
  env.DB.db.prepare("UPDATE router_orchestrator_runs SET callback_origin = 'https://evil.example' WHERE id = ?").run(run.id);
  await tick(); assert.equal(jobs().length,2,"no unsafe callback fallback");
  env.DB.db.prepare("UPDATE router_orchestrator_runs SET callback_origin = ?, persistent_mode = 0 WHERE id = ?").run(ORIGIN,run.id);
  await tick(); assert.equal(jobs().length,2);
});
test("pause, stop, auth, same-origin and secret-safe GETs including malicious handoffs", async () => {
  assert.equal((await call("/api/orchestrator",{session:""})).status,401);
  assert.equal((await call("/api/orchestrator",{headers:{Origin:"https://evil.example"}})).status,403);
  const run=await startRun(); const first=await launched(run);
  await finish(first,{answer:JSON.stringify({complete:false,current_state:PRIMARY,token:"fixture-primary-token-123",
    callback_hash:"private-callback-hash",exact_next_step:"Check tests"})});
  const data=await detail(run.id);
  assertNoSecrets(JSON.stringify(data),"run GET");
  assertNoSecrets(JSON.stringify(await getJSON("/api/projects/"+run.project_id+"/context-bus")),"bus GET");
  assert.ok(!JSON.stringify(data).includes("private-callback-hash"));
  assert.equal((await call("/api/orchestrator/"+run.id+"/pause",{method:"POST",body:{}})).status,200);
  const before=jobs().length; await detail(run.id); assert.equal(jobs().length,before);
  await call("/api/orchestrator/"+run.id+"/stop",{method:"POST",body:{}});
  assert.equal((await detail(run.id)).run.status,"stopped");
});
test("warm busiest run invocations stay within D1 Free 50-query budget", async () => {
  const run=await startRun({mode:"swarm"});
  const counts=[];
  for(let i=0;i<6;i++) {
    env.DB.resetQueryCount();
    await detail(run.id);
    counts.push(env.DB.queryCount());
  }
  env.DB.resetQueryCount();
  await finish(jobs()[0].payload,{answer:'{"complete":false,"exact_next_step":"Verify"}'});
  counts.push(env.DB.queryCount());
  console.error("D1 invocation counts (batch=1):",JSON.stringify(counts));
  assert.ok(counts.every(n=>n<=50),counts.join(","));
});
test("credit drop before delivery skips ordinary queued work and sends only wrap-up", async () => {
  await setSettings({protect_topup:false});
  await snapshot({billing:2000,top_up:0,reward:0});
  const run=await startRun(); await detail(run.id); // reserve ordinary job
  await snapshot({billing:500,top_up:0,reward:0});
  const payload=await launched(run);
  assert.match(JSON.stringify(payload.messages),/HIGH PRIORITY WRAP-UP/);
  assert.equal(jobs().length,1);
});
test("heartbeat and live reads cannot resend a partially sent reserved job", async () => {
  const run=await startRun(); await detail(run.id);
  const task=env.DB.db.prepare("SELECT * FROM router_agent_tasks WHERE run_id=?").get(run.id);
  env.DB.db.prepare("UPDATE router_jobs SET dispatch_started=?, lease_until=0 WHERE id=?").run(Date.now(),task.job_id);
  const ctx=executionContext(); contexts.push(ctx);
  await Promise.all([worker.scheduled({},env,ctx),detail(run.id),detail(run.id)]); await drain();
  assert.equal(jobs().length,0);
  await detail(run.id);
  assert.equal((await detail(run.id)).run.status,"paused_limit");
});
test("staged same-workspace failover preserves callback isolation and D1 budget", async () => {
  await addEndpoint();
  const run=await startRun();
  respond=url=>url===PRIMARY?401:202;
  const counts=[];
  for(let i=0;i<5;i++){env.DB.resetQueryCount();await detail(run.id);counts.push(env.DB.queryCount());}
  assert.equal(jobs().length,2);
  assert.equal(jobs()[1].url,ADDON);
  assert.notEqual(jobs()[0].payload.job_id,jobs()[1].payload.job_id);
  console.error("D1 failover invocation counts:",JSON.stringify(counts));
  assert.ok(counts.every(n=>n<=50),counts.join(","));
  await finish(jobs()[0].payload,{answer:'{"complete":true}'});
  assert.equal((await detail(run.id)).run.status,"running");
});
test("cold migration invocation stays within Free query budget", async () => {
  env.DB.resetQueryCount();
  await getJSON("/api/orchestrator");
  const count=env.DB.queryCount();
  console.error("D1 cold run schema invocation:",count);
  assert.ok(count<=50,String(count));
});

test("non-topup threshold still wraps when top-up spending was allowed", async () => {
  const {runCreditDecision}=await import("../router-jobs.mjs");
  assert.equal(runCreditDecision({non_topup:400,top_up:1000,total:1400},{...SETTINGS,protect_topup:false}).wrap,true);
  assert.equal(runCreditDecision({non_topup:0,top_up:1000,total:1000},{...SETTINGS,protect_topup:false}).wrap,true);
});

test("cold isolate stages migrations separately from paid dispatch", async () => {
  const run=await startRun(); await detail(run.id);
  env.DB=Object.create(env.DB); // same existing SQLite, new binding identity/cache
  env.DB.resetQueryCount(); await detail(run.id);
  const count=env.DB.queryCount();
  assert.equal(jobs().length,0); assert.ok(count<=50,"cold detail "+count);
  await detail(run.id); assert.equal(jobs().length,1);
});

test("transient persistent retry and failover remain in the query budget", async () => {
  await addEndpoint(); const run=await startRun();
  respond=url=>url===PRIMARY?503:202;
  const counts=[];
  for(let i=0;i<4;i++){env.DB.resetQueryCount();await detail(run.id);counts.push(env.DB.queryCount());}
  assert.equal(jobs().length,3); assert.deepEqual(jobs()[0].payload,jobs()[1].payload);
  console.error("D1 retry/failover counts:",JSON.stringify(counts));
  assert.ok(counts.every(n=>n<=50),counts.join(","));
});
test("three-role protected-credit pause and completion callback respect Free query budget", async () => {
  const run=await startRun({mode:"swarm"});
  await launched(run,3);
  await snapshot({billing:400,top_up:100,reward:0});
  env.DB.resetQueryCount();
  await finish(jobs()[0].payload,{answer:'{"complete":false,"current_state":"Saved state","exact_next_step":"Continue after top-up"}'});
  const callbackCount=env.DB.queryCount();
  env.DB.resetQueryCount(); const data=await detail(run.id); const getCount=env.DB.queryCount();
  console.error("D1 three-role protected callback/detail:",callbackCount,getCount);
  assert.ok(callbackCount<=50 && getCount<=50,[callbackCount,getCount].join(","));
  assert.equal(data.run.status,"paused_topup"); assert.equal(jobs().length,3);
});
