import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { loadWorker, fakeDB } from "./harness.mjs";

const worker = await loadWorker();
const ORIGIN = "https://router.example";
const PIN = "pin-1234";
let env, sent, realFetch, webhookStatus;

beforeEach(() => {
  env = { DB: fakeDB(), VIKTOR_WEBHOOK_URL: "https://viktor.example/in?token=t", CALLBACK_SECRET: "cb s/ecret", ACCESS_PIN: PIN };
  sent = [];
  webhookStatus = 200;
  realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return new Response("{}", { status: webhookStatus });
  };
});
afterEach(() => { globalThis.fetch = realFetch; });

const call = (path, { method = "GET", pin, body } = {}) =>
  worker.fetch(
    new Request(ORIGIN + path, {
      method,
      headers: { ...(pin ? { "X-Access-Pin": pin } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }),
    env
  );

test("GET / serves the page and holds no secret", async () => {
  const res = await call("/");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Workspace Credits/);
  for (const s of [env.VIKTOR_WEBHOOK_URL, env.CALLBACK_SECRET, env.ACCESS_PIN]) assert.ok(!html.includes(s));
});

test("old admin, pool and key routes are gone", async () => {
  for (const [path, method] of [["/admin", "GET"], ["/admin/add", "POST"], ["/v1/run", "POST"]]) {
    const res = await call(path, { method, pin: PIN });
    assert.equal(res.status, 404, path);
  }
});

test("API refuses a missing or wrong PIN", async () => {
  for (const pin of [undefined, "nope"]) {
    assert.equal((await call("/credits", { pin })).status, 401);
    assert.equal((await call("/run", { method: "POST", pin, body: { prompt: "hi" } })).status, 401);
    assert.equal((await call("/job/x", { pin })).status, 401);
  }
  assert.equal(sent.length, 0);
});

test("fails closed when a secret is missing", async () => {
  delete env.ACCESS_PIN;
  assert.equal((await call("/credits", { pin: "" })).status, 503);
  assert.equal((await call("/credits", { pin: "undefined" })).status, 503);
});

test("credits are 16000 minus 85 per completed job, never below zero", async () => {
  assert.deepEqual(await (await call("/credits", { pin: PIN })).json(), { total: 16000, per_job: 85, completed_jobs: 0, used: 0, remaining: 16000 });
  env.DB = fakeDB([{ job_id: "a", status: "done" }, { job_id: "b", status: "done" }, { job_id: "c", status: "pending" }, { job_id: "d", status: "failed" }]);
  assert.equal((await (await call("/credits", { pin: PIN })).json()).remaining, 16000 - 170);
  env.DB = fakeDB(Array.from({ length: 200 }, (_, i) => ({ job_id: "j" + i, status: "done" })));
  assert.equal((await (await call("/credits", { pin: PIN })).json()).remaining, 0);
});

test("run -> callback -> job returns the answer and spends 85 credits", async () => {
  const res = await call("/run", { method: "POST", pin: PIN, body: { prompt: "  12*12  " } });
  assert.equal(res.status, 202);
  const { job_id } = await res.json();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, env.VIKTOR_WEBHOOK_URL);
  assert.deepEqual(sent[0].body, { job_id, prompt: "12*12", callback_url: `${ORIGIN}/callback?secret=cb%20s%2Fecret` });

  assert.equal((await (await call("/job/" + job_id, { pin: PIN })).json()).status, "pending");

  const cb = await worker.fetch(new Request(sent[0].body.callback_url, { method: "POST", body: JSON.stringify({ job_id, result: "144" }) }), env);
  assert.equal(cb.status, 200);
  assert.deepEqual(await (await call("/job/" + job_id, { pin: PIN })).json(), { job_id, status: "done", result: "144" });
  assert.equal((await (await call("/credits", { pin: PIN })).json()).remaining, 15915);

  // A replay cannot rewrite the answer.
  const again = await worker.fetch(new Request(sent[0].body.callback_url, { method: "POST", body: JSON.stringify({ job_id, result: "hacked" }) }), env);
  assert.equal(again.status, 404);
  assert.equal((await (await call("/job/" + job_id, { pin: PIN })).json()).result, "144");
});

test("callback refuses a wrong or missing secret", async () => {
  const { job_id } = await (await call("/run", { method: "POST", pin: PIN, body: { prompt: "x" } })).json();
  for (const q of ["", "?secret=wrong"]) {
    const res = await call("/callback" + q, { method: "POST", pin: PIN, body: { job_id, result: "x" } });
    assert.equal(res.status, 401);
  }
  assert.equal(env.DB.jobs.get(job_id).status, "pending");
});

test("bad prompts are rejected before anything is sent", async () => {
  assert.equal((await call("/run", { method: "POST", pin: PIN, body: { prompt: "   " } })).status, 400);
  assert.equal((await call("/run", { method: "POST", pin: PIN, body: { prompt: "x".repeat(8001) } })).status, 413);
  assert.equal(sent.length, 0);
});

test("a refused webhook marks the job failed and costs nothing", async () => {
  webhookStatus = 401;
  const res = await call("/run", { method: "POST", pin: PIN, body: { prompt: "x" } });
  assert.equal(res.status, 502);
  const { job_id, error } = await res.json();
  assert.ok(!error.includes("token"));
  assert.equal((await (await call("/job/" + job_id, { pin: PIN })).json()).status, "failed");
  assert.equal((await (await call("/credits", { pin: PIN })).json()).remaining, 16000);
});
