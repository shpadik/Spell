import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { loadWorker, fakeDB, executionContext } from "./harness.mjs";

const ORIGIN = "https://router.example";
const ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
let worker, env, cookie, realFetch, calls, answer, providerStatus;
const catalog = { data: [
  { id: "fixture/vision", name: "Fixture Vision", architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] }, supported_parameters: ["reasoning"], reasoning: { supported_efforts: ["max","xhigh","high","medium","low"], default_effort:"high" }, context_length: 100000 },
  { id: "fixture/text", name: "Fixture Text", architecture: { input_modalities: ["text"], output_modalities: ["text"] }, supported_parameters: [] },
  { id: "fixture/image-output", name: "Not a chat model", architecture: { output_modalities: ["image"] } },
  { id: "fixture/subset", name: "Limited efforts", architecture: { output_modalities: ["text"] }, supported_parameters:["reasoning"], reasoning:{supported_efforts:["high","low"],default_effort:"high"} },
  { id: "fixture/all", name: "Gateway efforts", architecture: { output_modalities: ["text"] }, supported_parameters:["reasoning"], reasoning:{supported_efforts:null} },
] };
beforeEach(async () => {
  worker = await loadWorker();
  env = { DB: fakeDB(), OPENROUTER_API_KEY: "fixture-provider-secret" };
  calls = []; providerStatus = 200;
  answer = { choices: [{ message: { content: "A real-shaped fixture answer.", reasoning: "Provider-shared fixture reasoning." } }] };
  realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(String(url).endsWith("/models") ? catalog : answer), { status: providerStatus });
  };
  const res = await call("/auth/setup", { method: "POST", body: { pin: "135790", confirm_pin: "135790" } });
  cookie = res.headers.get("Set-Cookie").split(";")[0];
});
afterEach(() => { globalThis.fetch = realFetch; });
function call(path, { method = "GET", body, raw, headers = {}, session = cookie } = {}) {
  return worker.fetch(new Request(ORIGIN + path, {
    method, headers: { Cookie: session || "", "Content-Type": "application/json", ...headers },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  }), env, executionContext());
}
const send = (changes = {}, options = {}) => call("/api/chat/send", { method: "POST", body: {
  id: ID, text: "Help me plan", model: "fixture/vision", effort: "high", attachments: [], ...changes,
}, ...options });

test("chat shell has no key, strict CSP, dashboard link and native picker", async () => {
  const res = await call("/chat", { session: "" }), html = await res.text();
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Security-Policy"), /connect-src 'self'/);
  for (const text of ['id="locked"', 'id="modelDialog"', 'type="file"', 'prefers-reduced-motion', "Provider-shared reasoning", "GitHub tools are not connected"]) assert.ok(html.includes(text), text);
  assert.ok(!html.includes(env.OPENROUTER_API_KEY));
  const js = html.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.doesNotThrow(() => new vm.Script(js));
  assert.match(await (await call("/")).text(), /href="\/chat"/);
});
test("all new endpoints require current session and same origin, including reads", async () => {
  for (const [path, method] of [["/status","GET"],["/models","GET"],["/threads","GET"],["/threads/"+ID,"GET"],["/threads/"+ID,"DELETE"],["/send","POST"]]) {
    assert.equal((await call("/api/chat"+path,{method,session:"",body:method==="POST"?{}:undefined})).status,401);
    assert.equal((await call("/api/chat"+path,{method,headers:{Origin:"https://evil.example"},body:method==="POST"?{}:undefined})).status,403);
  }
  const newer = await call("/auth/login",{method:"POST",body:{pin:"135790"}});
  assert.equal(newer.status,200);
  assert.equal((await call("/api/chat/status")).status,401);
  assert.equal(calls.length,0);
});
test("no-key state is explicit, dashboard works and webhook chat stays parked", async () => {
  delete env.OPENROUTER_API_KEY;
  const status = await (await call("/api/chat/status")).json();
  assert.equal(status.configured,false); assert.match(status.message,/OPENROUTER_API_KEY/);
  assert.equal((await send()).status,503);
  assert.equal((await call("/api/chat/models")).status,503);
  assert.equal((await call("/credits")).status,200);
  assert.equal((await call("/run",{method:"POST",body:{}})).status,503);
  assert.equal(calls.length,0);
});
test("catalog comes from provider, filters non-text output and caches briefly", async () => {
  const res = await (await call("/api/chat/models")).json();
  assert.deepEqual(res.models.map(m=>m.id),["fixture/vision","fixture/text","fixture/subset","fixture/all"]);
  assert.equal(res.models[0].images,true); assert.equal(res.models[0].reasoning,true);
  assert.deepEqual(res.models[0].efforts,["low","medium","high","xhigh","max"]);
  assert.equal(res.models[0].default_effort,"high");
  assert.deepEqual(res.models[1].efforts,[]);
  await call("/api/chat/models"); assert.equal(calls.length,1);
  assert.equal(calls[0].init.headers.Authorization,"Bearer fixture-provider-secret");
});
test("real-shaped completion persists history, effort and provider reasoning; replay excludes reasoning", async () => {
  const res = await send(); assert.equal(res.status,200);
  const data = await res.json(); assert.equal(data.messages.length,2); assert.match(data.messages[1].reasoning,/Provider-shared/);
  let body = JSON.parse(calls.at(-1).init.body);
  assert.equal(body.model,"fixture/vision"); assert.deepEqual(body.reasoning,{effort:"high"});
  assert.equal(body.messages.length,1);
  assert.equal((await (await call("/api/chat/threads")).json()).threads[0].id,ID);
  const thread = await (await call("/api/chat/threads/"+ID)).json();
  assert.equal(thread.messages.length,2);
  await send({text:"A follow-up",effort:"max"});
  body = JSON.parse(calls.at(-1).init.body);
  assert.equal(body.messages.length,3); assert.equal(body.reasoning.effort,"max");
  assert.ok(!JSON.stringify(body.messages).includes("reasoning"));
});
test("non-thinking models get no fabricated effort parameter", async () => {
  assert.equal((await send({model:"fixture/text",effort:"xhigh"})).status,200);
  assert.equal(JSON.parse(calls.at(-1).init.body).reasoning,undefined);
  const messages = (await (await call("/api/chat/threads/"+ID)).json()).messages;
  assert.equal(messages[1].effort,null);
});
test("provider effort subsets are enforced, null means all gateway levels", async () => {
  const data = await (await call("/api/chat/models")).json();
  assert.deepEqual(data.models.find(m=>m.id==="fixture/subset").efforts,["low","high"]);
  assert.equal((await send({model:"fixture/subset",effort:"max"})).status,400);
  assert.equal((await send({model:"fixture/subset",effort:"high"})).status,200);
  assert.equal((await send({model:"fixture/all",effort:"xhigh"})).status,200);
  assert.equal(JSON.parse(calls.at(-1).init.body).reasoning.effort,"xhigh");
});
test("validated image and text attachments are forwarded, arbitrary URLs are refused", async () => {
  assert.equal((await send({attachments:[{type:"image",url:"data:image/png;base64,YWJj"},{type:"text",name:"note.txt",text:"A note"}]})).status,200);
  const content = JSON.parse(calls.at(-1).init.body).messages[0].content;
  assert.equal(content[1].type,"image_url"); assert.match(content[2].text,/note.txt/);
  for (const url of ["https://internal.example/image","data:image/svg+xml;base64,YWJj","javascript:alert(1)"])
    assert.equal((await send({attachments:[{type:"image",url}]})).status,400);
  assert.equal((await send({model:"fixture/text",attachments:[{type:"image",url:"data:image/png;base64,YWJj"}]})).status,400);
});
test("invalid input cannot supply arbitrary models or unbounded bodies", async () => {
  for (const changes of [{id:"bad"},{text:" "},{text:"a".repeat(20001)},{effort:"fake"},{model:"not-in-catalog"},{attachments:null},{attachments:[{type:"pdf"}]}])
    assert.equal((await send(changes)).status,400,JSON.stringify(changes).slice(0,100));
  assert.equal((await call("/api/chat/send",{method:"POST",raw:"{"})).status,400);
  assert.equal((await call("/api/chat/send",{method:"POST",raw:"x".repeat(750001)})).status,413);
  assert.equal((await send({}, {headers:{"Content-Type":"text/plain"}})).status,415);
  assert.equal(calls.filter(c=>String(c.url).endsWith("/chat/completions")).length,0);
});
test("provider failures are safe, release busy lock, and do not persist partial turns", async () => {
  await call("/api/chat/models"); providerStatus = 402;
  let res = await send(); assert.equal(res.status,502); assert.match((await res.json()).error,/balance/);
  let row = env.DB.db.prepare("SELECT * FROM direct_chats WHERE id=?").get(ID);
  assert.equal(row.busy_until,0); assert.equal(row.messages,"[]");
  providerStatus = 200; assert.equal((await send()).status,200);
  answer = {choices:[{message:{content:""}}]};
  res = await send(); assert.equal(res.status,502);
  assert.equal(JSON.parse(env.DB.db.prepare("SELECT messages FROM direct_chats WHERE id=?").get(ID).messages).length,2);
});
test("same-chat concurrent sends are refused; deletion is persistent", async () => {
  await send();
  env.DB.db.prepare("UPDATE direct_chats SET busy_until = ? WHERE id=?").run(Date.now()+100000,ID);
  assert.equal((await send()).status,409);
  assert.equal((await call("/api/chat/threads/"+ID,{method:"DELETE"})).status,200);
  assert.equal((await call("/api/chat/threads/"+ID)).status,404);
  assert.deepEqual((await (await call("/api/chat/threads")).json()).threads,[]);
});
test("conversation caps refuse additional provider spend", async () => {
  await send();
  const messages = Array.from({length:60},(_,i)=>({role:i%2?"assistant":"user",content:"hello"}));
  env.DB.db.prepare("UPDATE direct_chats SET messages=? WHERE id=?").run(JSON.stringify(messages),ID);
  const before = calls.length;
  assert.equal((await send()).status,413); assert.equal(calls.length,before);
});
test("raw response text is rendered via textContent, not executable HTML", () => {
  const html = readFileSync(new URL("../chat.html",import.meta.url),"utf8");
  assert.ok(!html.includes("innerHTML")); assert.match(html,/body.textContent = textOf/);
  assert.match(html,/pre.textContent = m.reasoning/);
});
