import { fixtureAuthBody } from "./owner-fixture.cjs";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { loadWorker, fakeDB, executionContext } from "./harness.mjs";

const ORIGIN = "https://viktor-router.fixture.workers.dev";
const PASSWORD = "amber breeze canyon drift ember forest gentle harbor island jasmine kettle lantern meadow north ocean pebble";
const ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
let worker, env, cookie, realFetch, sent, contexts, deliveryStatus, deliveryThrows, deliveryCancelThrows;
beforeEach(async () => {
  worker = await loadWorker();
  env = { DB: fakeDB(), VIKTOR_WEBHOOK_URL: "https://hooks.example.com/chat?token=fixture-private-webhook-token",
    CALLBACK_SECRET: "fixture-legacy-secret-not-for-new-chat" };
  sent = []; contexts = []; deliveryStatus = 202; deliveryThrows = false; deliveryCancelThrows = false;
  realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push({ url, init, payload: JSON.parse(init.body) });
    if (deliveryThrows) throw new TypeError("fixture uncertain delivery");
    if (deliveryCancelThrows) return new Response(new ReadableStream({
      cancel() { throw new TypeError("fixture response cleanup failed after headers"); },
    }), { status: deliveryStatus });
    return new Response("{}", { status: deliveryStatus });
  };
  const res = await call("/auth/setup", { method: "POST", body: { password: PASSWORD, confirm_password: PASSWORD }, session: "" });
  cookie = res.headers.get("Set-Cookie").split(";")[0];
  await call("/api/chat/connection",{method:"POST",body:{url:"https://api.viktor.com/api/triggers/in/webhook/fixture?token=fixture-private-webhook-token"}});

});
afterEach(() => { globalThis.fetch = realFetch; });
function call(path, { method = "GET", body, raw, headers = {}, session = cookie, origin = ORIGIN } = {}) {
  const ctx = executionContext(); contexts.push(ctx);
  return worker.fetch(new Request(origin + path, { method,
    headers: { Cookie: session || "", "Content-Type": "application/json", ...headers },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(fixtureAuthBody(env,path,body))),
  }), env, ctx);
}
async function drain() { while(contexts.length) await Promise.all(contexts.splice(0).map(c=>c.drain())); }
async function send(changes = {}, options = {}) {
  const res = await call("/api/chat/send", { method:"POST", body:{
    id:ID, text:"Help me plan", model:"claude-fable-5-2", effort:"high", attachments:[], ...changes,
  }, ...options }); await drain(); return res;
}
async function callback(payload = sent.at(-1).payload, changes = {}, options = {}) {
  const url = new URL(options.url || payload.callback_url);
  return call(url.pathname+url.search,{method:"POST", session:"", headers:{Origin:"https://viktor.example",...options.headers},
    body:{job_id:payload.job_id,status:"done",answer:"A useful answer.",reasoning:"Compared alternatives.\nChose a reversible first step.",...changes}});
}
const getThread = async () => (await call("/api/chat/threads/"+ID)).json();

test("chat shell has no secrets, strict CSP, native picker and honest summary wording", async () => {
  const res = await call("/",{session:""}), html = await res.text();
  assert.equal(res.status,200); assert.match(res.headers.get("Content-Security-Policy"),/connect-src 'self'/);
  for(const text of ['id="locked"','id="modelDialog"','type="file"',"prefers-reduced-motion","Reasoning summary","id=\"thinkToggle\"","Viktor credits","Stop waiting"])
    assert.ok(html.includes(text),text);
  for(const secret of [env.VIKTOR_WEBHOOK_URL,env.CALLBACK_SECRET]) assert.ok(!html.includes(secret));
  assert.ok(!html.includes("OpenRouter")); assert.ok(!html.includes("OPENROUTER_API_KEY"));
  const scripts=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m=>m[1]);
  assert.equal(scripts.length,2,"settings sheet and chat");
  for(const source of scripts) assert.doesNotThrow(()=>new vm.Script(source));
  // One page: credits and settings are a sheet here, never a link to another address.
  assert.ok(!/href="\/(dashboard|settings)/.test(html),"no links to the old dashboard or settings pages");
  for(const text of ['id="settingsDialog"','id="openSettings"','id="creditsTitle">Workspace credits</h3>','id="webhookForm"','id="changePasswordForm"','id="presetSlider"','id="modelBack"'])
    assert.ok(html.includes(text),text);
});
test("chat is the home page with the sign-in on it; old addresses keep working",async()=>{
  for(const session of ["",cookie]) {
    const home=await call("/",{session}), html=await home.text();
    assert.equal(home.status,200); assert.match(html,/<title>Chat · Viktor Router<\/title>/);
    // Credits and settings live in a closed sheet on this page, shown only after sign-in.
    assert.match(html,/<div id="app" class="shell" hidden>/); assert.match(html,/<dialog id="settingsDialog" class="sheet settings"/);
    // Named fields, a fixed identity and a page load after success: what password managers need.
    for(const text of ['<form id="gateForm" method="post" action="/auth/setup" autocomplete="on">',
      '<input type="hidden" name="username" value="owner" autocomplete="username">',
      'id="password" name="password" type="password" minlength="8"','id="confirmPassword" name="confirm_password" type="password"',
      'id="legacyPin" name="legacy_pin" type="password"','$("password").autocomplete = create ? "new-password" : "current-password"',
      'location.replace("/?signed-in=1" + location.hash)','settingsSheet().signedIn?.();','window.location.replace("/?password=changed#settings")'])
      assert.ok(html.includes(text),text);
    assert.ok(!html.includes("Go to sign in"));
    // Old /chat bookmarks land on the home page; the browser carries any #chat-id across.
    const old=await call("/chat?from=bookmark",{session});
    assert.equal(old.status,302); assert.equal(old.headers.get("Location"),"/?from=bookmark");
    assert.equal(old.headers.get("Cache-Control"),"no-store"); assert.equal(await old.text(),"");
    assert.ok(!html.includes("/dashboard"),"nothing sends people to the old dashboard");
    assert.match(home.headers.get("Content-Security-Policy"),/form-action 'none'/);
    // Old /dashboard and /settings pages open the Settings sheet on the one page.
    for(const [path,headers] of [["/dashboard",{}],["/dashboard?x=1",{}],["/settings",{Accept:"text/html,application/xhtml+xml"}],["/settings",{"Sec-Fetch-Mode":"navigate"}]]) {
      const moved=await call(path,{session,headers});
      assert.equal(moved.status,302,path); assert.equal(moved.headers.get("Location"),"/#settings");
      assert.equal(moved.headers.get("Cache-Control"),"no-store"); assert.equal(await moved.text(),"");
    }
  }
  assert.equal((await call("/chat",{method:"POST",body:{}})).status,404);
});
test("browser routes require the current session and same origin, including reads",async()=>{
  for(const [path,method] of [["/status","GET"],["/models","GET"],["/threads","GET"],["/threads/"+ID,"GET"],["/threads/"+ID,"DELETE"],["/jobs/"+ID,"GET"],["/jobs/"+ID+"/cancel","POST"],["/send","POST"]]) {
    assert.equal((await call("/api/chat"+path,{method,session:"",body:method==="POST"?{}:undefined})).status,401);
    assert.equal((await call("/api/chat"+path,{method,headers:{Origin:"https://evil.example"},body:method==="POST"?{}:undefined})).status,403);
  }
  await call("/auth/login",{method:"POST",body:{password:PASSWORD}});
  assert.equal((await call("/api/chat/status")).status,200);
  await call("/settings",{method:"POST",body:{action:"revoke_sessions"}});
  assert.equal((await call("/api/chat/status")).status,401); assert.equal(sent.length,0);
});
test("missing or bare webhook URL is disconnected; catalog and dashboard still work; legacy chat stays parked",async()=>{
  for(const value of [undefined,"https://hooks.example.com/chat","http://hooks.example.com/chat?token=x"]) {
    await env.DB.prepare("DELETE FROM router_chat_connection").run();
    if(value) await env.DB.prepare("INSERT INTO router_chat_connection VALUES (1, ?, ?)").bind(value,Date.now()).run();
    const status=await (await call("/api/chat/status")).json();
    assert.equal(status.configured,false); assert.match(status.message,/Paste your Viktor/);
    assert.equal((await send()).status,503);
    assert.equal((await call("/api/chat/models")).status,200);
    assert.equal((await call("/credits")).status,200);
    assert.equal((await call("/run",{method:"POST",body:{}})).status,503);
  }
  assert.equal(sent.length,0);
});
test("catalog matches the exact 14-model, 67-handler contract; unknown recommendations stay null",async()=>{
  const data=await (await call("/api/chat/models")).json();
  assert.equal(data.models.length,14); assert.equal(data.models.reduce((n,m)=>n+m.efforts.length,0),67);
  assert.equal(data.models.find(m=>m.id==="claude-fable-5-2").default_effort,"high");
  assert.equal(data.models.find(m=>m.id==="gpt-6.3-astra").default_effort,null);
  assert.ok(!data.models.find(m=>m.id==="grok-4.7").efforts.includes("max"));
  assert.equal(sent.length,0);
});
test("send returns 202 and dispatches exactly one whole-conversation webhook event with a scoped token",async()=>{
  const res=await send(); assert.equal(res.status,202);
  const data=await res.json(), p=sent[0].payload;
  assert.equal(sent.length,1); assert.equal(sent[0].url,"https://api.viktor.com/api/triggers/in/webhook/fixture?token=fixture-private-webhook-token");
  assert.equal(p.kind,"chat.message"); assert.equal(p.model,"claude-fable-5-2"); assert.equal(p.effort,"high");
  assert.deepEqual(p.messages,[{role:"user",content:"Help me plan"}]);
  assert.match(p.callback_url,/^https:\/\/viktor-router\.fixture\.workers\.dev\/api\/chat\/callback\//);
  const token=new URL(p.callback_url).searchParams.get("token");
  assert.match(token,/^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(p).includes(env.CALLBACK_SECRET)); assert.ok(!JSON.stringify(p).includes(env.VIKTOR_WEBHOOK_URL));
  const row=env.DB.db.prepare("SELECT * FROM workspace_chat_jobs WHERE id=?").get(p.job_id);
  assert.equal(row.callback_hash.length,64); assert.notEqual(row.callback_hash,token);
  assert.ok(!JSON.stringify(data).includes(token)); assert.equal(data.thread.messages.length,1);
  const saved=await getThread(); assert.equal(saved.job.status,"waiting");
  assert.equal((await call("/api/chat/jobs/"+p.job_id)).status,200);
});
test("omitted options retain Basic AI and planning-off defaults",async()=>{
  const response=await send(); assert.equal(response.status,202);
  assert.equal(sent[0].payload.mode,"basic"); assert.equal(sent[0].payload.planning,false);
  const user=(await getThread()).messages[0];
  assert.equal(user.mode,"basic"); assert.equal(user.planning,false);
  await callback();
  const assistant=(await getThread()).messages[1];
  assert.equal(assistant.mode,"basic"); assert.equal(assistant.planning,false);
  assert.equal(assistant.plan,undefined);
});
test("both modes support planning on or off independently of the model preset",async()=>{
  for(const mode of ["basic","viktor"]) for(const planning of [false,true]) {
    const id=crypto.randomUUID();
    const response=await send({id,mode,planning,model:"gpt-6.1-sol",effort:"medium"});
    assert.equal(response.status,202);
    const payload=sent.at(-1).payload;
    assert.equal(payload.mode,mode);assert.equal(payload.planning,planning);
    assert.equal(payload.model,"gpt-6.1-sol");assert.equal(payload.effort,"medium");
    assert.equal((await callback(payload,planning?{plan:"## Plan\\n1. Understand.\\n2. Answer."}:{})).status,200);
    const saved=await (await call("/api/chat/threads/"+id)).json();
    assert.equal(saved.messages[0].mode,mode);assert.equal(saved.messages[0].planning,planning);
    assert.equal(saved.messages[1].mode,mode);assert.equal(saved.messages[1].planning,planning);
    assert.equal(saved.messages[1].plan,planning?"## Plan\\n1. Understand.\\n2. Answer.":undefined);
  }
});
test("invalid mode or planning values are rejected, never coerced or dispatched",async()=>{
  for(const mode of ["Viktor","Basic AI","unknown",null,1,{}]) assert.equal((await send({mode})).status,400);
  for(const planning of ["true","false",null,0,1,[],{}]) assert.equal((await send({planning})).status,400);
  assert.equal(sent.length,0);
  assert.equal((await (await call("/api/chat/threads")).json()).threads.length,0);
});
test("optional plan is a string, persists across reads and is not replayed as an instruction",async()=>{
  await send({mode:"viktor",planning:true});
  for(const plan of [null,false,1,[],{}]) assert.equal((await callback(sent[0].payload,{plan})).status,400);
  const plan="## Plan\\n- Keep this separate from conversation instructions.\\n<script>never execute</script>";
  assert.equal((await callback(sent[0].payload,{plan})).status,200);
  assert.equal((await getThread()).messages[1].plan,plan);
  await callback(sent[0].payload,{plan:"Overwrite attempt"});
  assert.equal((await getThread()).messages[1].plan,plan);
  await send({text:"A follow-up",mode:"basic",planning:false});
  assert.equal(sent[1].payload.mode,"basic");assert.equal(sent[1].payload.planning,false);
  assert.ok(!JSON.stringify(sent[1].payload.messages).includes("conversation instructions"));
  assert.ok(sent[1].payload.messages.every(m=>Object.keys(m).sort().join(",")==="content,role"));
});
test("long Unicode plans use chunked storage, are atomic and are deleted with their chat",async()=>{
  await send({planning:true});
  const plan="x".repeat(63999)+"🚀"+"y".repeat(70000);
  await callback(sent[0].payload,{plan});
  assert.equal((await getThread()).messages[1].plan,plan);
  assert.equal(env.DB.db.prepare("SELECT count(*) AS n FROM workspace_chat_plan_chunks").get().n,3);
  const metadata=env.DB.db.prepare("SELECT metadata FROM workspace_chat_messages WHERE role='assistant'").get().metadata;
  assert.ok(!metadata.includes("xxxx"),"plan is not squeezed into the D1 metadata value");
  await call("/api/chat/threads/"+ID,{method:"DELETE"});
  assert.equal(env.DB.db.prepare("SELECT count(*) AS n FROM workspace_chat_plan_chunks").get().n,0);
});
test("concurrent callbacks cannot mix one plan with another answer",async()=>{
  await send({mode:"viktor",planning:true});const payload=sent[0].payload;
  await Promise.all([callback(payload,{answer:"First",plan:"First plan"}),callback(payload,{answer:"Second",plan:"Second plan"})]);
  const saved=await getThread();assert.equal(saved.messages.length,2);
  assert.equal(saved.messages[1].plan,saved.messages[1].content+" plan");
  assert.equal(env.DB.db.prepare("SELECT count(*) AS n FROM workspace_chat_plan_chunks").get().n,1);
});
test("adding the plan table keeps pre-existing chat messages readable",async()=>{
  await send();await callback();
  env.DB.db.exec("DROP TABLE workspace_chat_plan_chunks");
  env.DB.db.prepare("UPDATE workspace_chat_messages SET metadata='{}'").run();
  const saved=await getThread();
  assert.equal(saved.messages.length,2);assert.equal(saved.messages[1].content,"A useful answer.");
  assert.equal(saved.messages[1].plan,undefined);
});
test("callback needs no cookie, is idempotent, and reasoning is not replayed as an instruction",async()=>{
  await send(); const p=sent[0].payload;
  assert.equal((await callback(p)).status,200);
  assert.equal((await callback(p,{answer:"Overwrite attempt"})).status,200);
  let t=await getThread(); assert.equal(t.messages.length,2); assert.equal(t.messages[1].content,"A useful answer.");
  assert.match(t.messages[1].reasoning,/Compared alternatives/); assert.equal(t.job.status,"done");
  assert.equal((await send({text:"Follow up",effort:"max"})).status,202);
  assert.equal(sent.length,2); assert.equal(sent[1].payload.messages.length,3);
  assert.ok(!JSON.stringify(sent[1].payload.messages).includes("reasoning"));
  assert.notEqual(sent[1].payload.callback_url,p.callback_url);
});
test("simultaneous callbacks append exactly one assistant message",async()=>{
  await send(); const p=sent[0].payload;
  await Promise.all([callback(p,{answer:"First"}),callback(p,{answer:"Second"})]);
  const t=await getThread();
  assert.equal(t.messages.length,2); assert.ok(["First","Second"].includes(t.messages[1].content));
  await callback(p,{answer:"Late overwrite"}); assert.equal((await getThread()).messages[1].content,t.messages[1].content);
});
test("callback token cannot be used on another message, expired message or malformed callback",async()=>{
  await send(); const p=sent[0].payload, url=new URL(p.callback_url);
  url.searchParams.set("token","f".repeat(64)); assert.equal((await callback(p,{}, {url:url.href})).status,401);
  url.pathname="/api/chat/callback/"+ID; assert.equal((await callback(p,{}, {url:url.href})).status,401);
  assert.equal((await callback(p,{job_id:ID})).status,400);
  assert.equal((await callback(p,{status:"running"})).status,400);
  assert.equal((await callback(p,{answer:""})).status,400);
  assert.equal((await callback(p,{}, {headers:{"Content-Type":"text/plain"}})).status,415);
  env.DB.db.prepare("UPDATE workspace_chat_jobs SET expires_at=? WHERE id=?").run(Date.now()-1,p.job_id);
  assert.equal((await callback(p)).status,410); assert.equal((await getThread()).messages.length,1);
  assert.equal((await getThread()).job.status,"timed_out");
});
test("stop waiting discards late answers and releases the chat without resending",async()=>{
  await send(); const p=sent[0].payload;
  assert.equal((await call("/api/chat/jobs/"+p.job_id+"/cancel",{method:"POST",body:{}})).status,200);
  await callback(p);
  const t=await getThread(); assert.equal(t.messages.length,1); assert.equal(t.job.status,"cancelled");
  assert.equal(sent.length,1); assert.equal((await send({text:"Another question"})).status,202);
});
test("deletion erases the transcript and makes late callbacks harmless",async()=>{
  await send(); const p=sent[0].payload;
  await call("/api/chat/threads/"+ID,{method:"DELETE"});
  assert.equal((await callback(p)).status,200);
  assert.equal((await call("/api/chat/threads/"+ID)).status,404);
  assert.deepEqual((await (await call("/api/chat/threads")).json()).threads,[]);
});
test("agent errors become terminal answer-only messages with a summary",async()=>{
  await send(); await callback(sent[0].payload,{status:"error",answer:"This model is unavailable."});
  const t=await getThread(); assert.equal(t.job.status,"error");
  assert.equal(t.messages[1].content,"This model is unavailable.");
});
test("same-chat concurrency permits one dispatch and refuses the competing request",async()=>{
  const results=await Promise.all([send(),send()]);
  assert.deepEqual(results.map(r=>r.status).sort(),[202,409]); assert.equal(sent.length,1);
});
test("there is no site rate or daily quota and no output-token budget",async()=>{
  const results=await Promise.all(Array.from({length:11},()=>send({id:crypto.randomUUID()})));
  assert.equal(results.filter(r=>r.status===202).length,11); assert.equal(sent.length,11);
  assert.equal(env.DB.db.prepare("SELECT name FROM sqlite_master WHERE name='workspace_chat_limits'").get(),undefined);
  for(const {payload} of sent) for(const key of ["max_tokens","max_output_tokens","max_completion_tokens","daily_limit"])
    assert.equal(payload[key],undefined);
});
test("answers above the former output limit are preserved in chunks without splitting emoji",async()=>{
  await send(); const answer="x😀".repeat(360000);
  assert.equal((await callback(sent[0].payload,{answer})).status,200);
  assert.equal((await getThread()).messages[1].content,answer);
  assert.ok(env.DB.db.prepare("SELECT COUNT(*) AS n FROM workspace_chat_chunks").get().n>2);
});
test("dispatch uses workerd-compatible manual redirects and refuses all redirect statuses",async()=>{
  for(const status of [301,302,303,307,308]) {
    deliveryStatus=status;
    const before=sent.length;
    assert.equal((await send({id:crypto.randomUUID()})).status,202);
    assert.equal(sent.length,before+1);
    assert.equal(sent.at(-1).init.redirect,"manual");
    const jobID=sent.at(-1).payload.job_id;
    const state=await (await call("/api/chat/jobs/"+jobID)).json();
    assert.equal(state.job.status,"error");
    assert.match(state.job.error,/refused delivery/);
    await call("/api/chat/jobs/"+jobID);
    assert.equal(sent.length,before+1);
  }
});
test("delivery refusals are safe; uncertain delivery remains pending and is never automatically retried",async()=>{
  deliveryStatus=401; await send();
  let t=await getThread(); assert.equal(t.job.status,"error"); assert.match(t.job.error,/token/);
  deliveryThrows=true; await send({text:"Uncertain network"}); const p=sent.at(-1).payload;
  t=await getThread(); assert.equal(t.job.status,"waiting"); assert.match(t.job.error,/not confirmed/);
  assert.equal(sent.length,2); await callback(p); assert.equal((await getThread()).job.status,"done");
});
test("only approved workers.dev callback origins dispatch; preview prefix works, custom host fails closed",async()=>{
  assert.equal((await send({}, {origin:"https://evil.example"})).status,503);
  assert.equal(sent.length,0);
  assert.equal((await send({}, {origin:"https://abc123-viktor-router.fixture.workers.dev"})).status,202);
  assert.match(sent[0].payload.callback_url,/^https:\/\/abc123-viktor-router\.fixture\.workers\.dev\//);
});
test("attachments use the handler's MIME/base64 contract, newest message only",async()=>{
  const a=[{name:"note.txt",type:"text/plain",data_base64:"YWJj"},{name:"photo.png",type:"image/png",data_base64:"YWJj"}];
  assert.equal((await send({attachments:a})).status,202);
  assert.deepEqual(sent[0].payload.attachments,a);
  assert.equal(typeof sent[0].payload.messages[0].content,"string");
  await callback(); await send({text:"Follow up"});
  assert.equal(sent[1].payload.attachments,undefined);
  assert.ok(!JSON.stringify(sent[1].payload.messages).includes("data_base64"));
  assert.deepEqual((await getThread()).messages[0].attachments,a);
});
test("invalid pairs, unsafe attachments and oversized incoming request bodies cannot dispatch",async()=>{
  for(const change of [{model:"not-configured"},{model:"grok-4.7",effort:"max"},{effort:"none"},{id:"bad"},{text:" "},{attachments:null},
    {attachments:[{name:"a.svg",type:"image/svg+xml",data_base64:"YWJj"}]},
    {attachments:[{name:"a.txt",type:"text/plain",data_base64:"https://internal.example"}]},
    {attachments:[{name:"large.png",type:"image/png",data_base64:"YWJj".repeat(33334)}]}])
    assert.equal((await send(change)).status,400);
  assert.equal((await call("/api/chat/send",{method:"POST",raw:"{"})).status,400);
  assert.equal((await call("/api/chat/send",{method:"POST",raw:"x".repeat(250001)})).status,400);
  assert.equal((await send({}, {headers:{"Content-Type":"text/plain"}})).status,415); assert.equal(sent.length,0);
});
test("whole-thread replay has no application conversation-count cap",async()=>{
  await send(); await callback();
  const add=env.DB.db.prepare("INSERT INTO workspace_chat_messages (id,chat_id,role,metadata) VALUES (?,?,?,'{}')");
  const part=env.DB.db.prepare("INSERT INTO workspace_chat_chunks (message_id,part,content) VALUES (?,0,'History')");
  for(let i=0;i<60;i++) { const id=crypto.randomUUID(); add.run(id,ID,i%2?"assistant":"user"); part.run(id); }
  assert.equal((await send()).status,202); assert.equal(sent[1].payload.messages.length,63);
});
test("model presentation metadata matches reference tiers without changing handler pairs",async()=>{
  const {models}=await (await call("/api/chat/models")).json();
  assert.deepEqual([...new Set(models.map(m=>m.provider))],["anthropic","openai","google","xai"]);
  assert.equal(models.filter(m=>m.fast).length,8);
  assert.equal(models.find(m=>m.id==="claude-fable-5-2").price_tier,3);
  assert.equal(models.find(m=>m.id==="claude-opus-5-5").price_tier,2);
  assert.equal(models.find(m=>m.id==="claude-sonnet-5-5").price_tier,1);
  assert.ok(models.filter(m=>m.provider==="google"||m.provider==="xai").every(m=>m.price_tier===null));
  for(const [id,effort] of [["gpt-6.1-sol","medium"],["claude-opus-5-5","medium"],["claude-opus-5-5","high"]])
    assert.ok(models.find(m=>m.id===id).efforts.includes(effort));
});
test("script uses safe text rendering, scoped polling and no external provider path",()=>{
  const html=readFileSync(new URL("../chat.html",import.meta.url),"utf8");
  assert.ok(!html.includes("innerHTML")); assert.match(html,/body.textContent = m.content/);
  assert.match(html,/if\(busy && !jobHere\(\)\) heartbeat\(\); },500/);
  assert.match(html,/if\(!busy \|\| jobHere\(\)\) heartbeat\(\); },3000/);
  assert.match(html,/if\s*\(!authenticated \|\| document\.hidden \|\| !job \|\| jobRead \|\| jobWrite\) return;/);
  assert.ok(!html.includes("Viktor agent handler"));
  assert.ok(!html.includes("Only configured model/effort pairs are shown"));
  assert.ok(!html.includes("openrouter.ai"));
  // Plan and reasoning summary are collapsed disclosures rendered as text.
  assert.match(html,/\[\["plan","Plan",m\.plan,"message-plan"\],\["reasoning","Reasoning summary",m\.reasoning,"thought"\]\]/);
  assert.match(html,/pre\.textContent=text;/);
  assert.ok(!html.includes("insertAdjacentHTML"));
  assert.match(html,/const chatMode="viktor", planning=false;/);
  assert.doesNotMatch(html.match(/<dialog id="modelDialog"[\s\S]*?<\/dialog>/)[0], /Plan first/);
  assert.match(html, /id="planFirst" data-setting="plan_first"/, "Plan first is a Jobs setting only");
  for(const gone of ["Answer style","data-chat-mode","chat-preferences",'id="planning"']) assert.ok(!html.includes(gone),gone);
});


test("one in-app connection is write-only, validated, replaceable, removable and makes no network calls",async()=>{
  sent.length=0;
  const link="https://api.viktor.com/api/triggers/in/webhook/replaced?token=NEVER-ECHO-THIS-TOKEN";
  for(const url of ["http://api.viktor.com/api/triggers/in/webhook/x?token=x","https://evil.example/chat?token=x","https://api.viktor.com/api/triggers/in/webhook/x","https://api.viktor.com.evil.example/api/triggers/in/webhook/x?token=x","https://user@api.viktor.com/api/triggers/in/webhook/x?token=x","https://api.viktor.com:444/api/triggers/in/webhook/x?token=x"]) {
    assert.equal((await call("/api/chat/connection",{method:"POST",body:{url}})).status,400);
  }
  for(const method of ["GET","POST","DELETE"]){
    assert.equal((await call("/api/chat/connection",{method,session:"",body:method==="POST"?{url:link}:undefined})).status,401);
    assert.equal((await call("/api/chat/connection",{method,headers:{Origin:"https://evil.example"},body:method==="POST"?{url:link}:undefined})).status,403);
  }
  const saved=await call("/api/chat/connection",{method:"POST",body:{url:link}});
  assert.equal(saved.status,200);assert.ok(!(await saved.text()).includes("NEVER-ECHO"));
  for(const route of ["/api/chat/status","/api/chat/connection","/settings","/","/dashboard","/chat"])assert.ok(!(await (await call(route)).text()).includes("NEVER-ECHO"));
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) n FROM router_chat_connection").get().n,1);
  assert.equal(sent.length,0,"saving must not start a paid run");
  await send();assert.equal(sent[0].url,link);
  assert.ok(!JSON.stringify(sent[0].payload).includes("NEVER-ECHO"));
  assert.equal((await call("/api/chat/connection",{method:"DELETE"})).status,200);
  assert.equal((await (await call("/api/chat/status")).json()).configured,false);
});


test("failed content persistence rolls back the job and active claim before any paid dispatch",async()=>{
  await call("/api/chat/threads");
  env.DB.db.exec("CREATE TEMP TRIGGER fixture_fail BEFORE INSERT ON workspace_chat_chunks BEGIN SELECT RAISE(ABORT, 'fixture storage failure'); END;");
  await assert.rejects(send(),/fixture storage failure/);
  assert.equal(sent.length,0);
  assert.equal(env.DB.db.prepare("SELECT active_job FROM workspace_chats WHERE id=?").get(ID).active_job,null);
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) n FROM workspace_chat_jobs").get().n,0);
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) n FROM workspace_chat_messages").get().n,0);
  env.DB.db.exec("DROP TRIGGER fixture_fail");
  assert.equal((await send()).status,202);
});


function photoFixture({width=4032,height=3024,decodeFails=false,noCanvas=false}={}) {
  const html=readFileSync(new URL("../chat.html",import.meta.url),"utf8"), calls=[],state={closed:0};
  const canvas={width:0,height:0,getContext:()=>noCanvas?null:{fillRect(){},drawImage(){}},
    toBlob(done,type,quality){calls.push({width:canvas.width,height:canvas.height,type,quality});done({size:Math.ceil(canvas.width*canvas.height*quality*.5)});}};
  class Reader { readAsDataURL(blob){this.result="data:image/jpeg;base64,"+Buffer.alloc(blob.size).toString("base64");this.onload();} }
  const context=vm.createContext({FileReader:Reader,Math,Error,
    createImageBitmap:async(file,options)=>{state.orientation=options.imageOrientation;if(decodeFails)throw Error("fixture decode");return{width,height,close(){state.closed++;}};},
    document:{createElement:name=>{assert.equal(name,"canvas");return canvas;}}});
  vm.runInContext(html.slice(html.indexOf("  // ---- Photo preparation:"),html.indexOf("  // ---- end Photo preparation")),context);
  return {context,calls,state};
}
test("multi-MB phone photo is locally resized/re-encoded, orientation-aware and originals are not uploaded",async()=>{
  const {context,calls,state}=photoFixture();
  const source={name:"phone-photo.HEIC",type:"image/heic",size:6500000};
  const result=await context.preparePhoto(source,80000);
  assert.equal(result.type,"image/jpeg");assert.equal(result.name,"phone-photo.jpg");
  assert.ok(result.size<=80000);assert.ok(Math.max(result.width,result.height)<=1280);
  assert.equal(Buffer.from(result.data_base64,"base64").length,result.size);
  assert.ok(calls.length>4,"quality and dimensions adapt until the transport target fits");
  assert.ok(calls.every(c=>c.type==="image/jpeg"&&Math.max(c.width,c.height)<=1280));
  assert.equal(state.closed,1);assert.equal(state.orientation,"from-image");assert.equal(source.size,6500000,"source is untouched");
});
test("three prepared photos share the existing transport allowance without changing usage/output caps",async()=>{
  const {context,state}=photoFixture();let total=0;
  for(let i=0;i<3;i++){const result=await context.preparePhoto({name:"photo.png",size:4000000},Math.floor((100000-total)/(3-i)));total+=result.size;}
  assert.ok(total<=100000);assert.equal(state.closed,3);
});
test("photo preparation refuses unsafe/decode failures plainly and releases decoded resources",async()=>{
  for(const [options,file,budget,pattern,closed]of [
    [{},{name:"huge.jpg",size:40000001},80000,/too large to open safely/,0],
    [{},{name:"photo.jpg",size:4000000},2000,/Remove a file/,0],
    [{decodeFails:true},{name:"photo.heic",size:4000000},80000,/Choose a JPEG or PNG/,0],
    [{width:10000,height:10000},{name:"photo.jpg",size:4000000},80000,/too large to open safely/,1],
    [{noCanvas:true},{name:"photo.jpg",size:4000000},80000,/unavailable/,1],
  ]) {const fixture=photoFixture(options);await assert.rejects(fixture.context.preparePhoto(file,budget),pattern);assert.equal(fixture.state.closed,closed);}
});

test("response cleanup failure does not discard confirmed webhook HTTP status", async () => {
  deliveryCancelThrows = true;
  await send();
  let t = await getThread();
  assert.equal(t.job.status, "waiting");
  assert.equal(t.job.error, "", "202 headers confirm delivery even if body cleanup fails");
  await callback();
  deliveryStatus = 401;
  await send({text:"Check a refused token"});
  t = await getThread();
  assert.equal(t.job.status, "error", "401 headers are still an explicit refusal");
  assert.match(t.job.error, /token/);
  assert.equal(sent.length, 2, "neither outcome causes an automatic resend");
});

// Delivery diagnostics deliberately project a fixed metadata schema, never an Error or payload.
const DIAGNOSTIC_SECRET = "sentinel-private-delivery-content";
async function captureDeliveryDiagnostics(run) {
  const original = {info: console.info, warn: console.warn, error: console.error}, records = [];
  for (const level of Object.keys(original)) console[level] = (...args) => { records.push(args); };
  try { await run(); } finally { Object.assign(console, original); }
  const events = records.map(args => {
    assert.equal(args.length, 1);
    assert.equal(typeof args[0], "string");
    return JSON.parse(args[0]);
  });
  const serialized = JSON.stringify(records);
  for (const secret of [DIAGNOSTIC_SECRET, "fixture-private-webhook-token", env.CALLBACK_SECRET,
    cookie, ...sent.map(s => s.url), ...sent.map(s => s.payload.callback_url),
    ...sent.map(s => new URL(s.payload.callback_url).searchParams.get("token"))])
    assert.ok(!serialized.includes(secret), "diagnostics must not contain sensitive input");
  for (const event of events) {
    assert.deepEqual(Object.keys(event).sort(),
      ["event", "job_id", "stage", "outcome", "http_status", "elapsed_ms"].sort());
    assert.equal(event.event, "chat_delivery");
    assert.ok(sent.some(s => s.payload.job_id === event.job_id));
    assert.ok(Number.isInteger(event.elapsed_ms) && event.elapsed_ms >= 0);
    assert.ok(Number.isInteger(event.http_status) && event.http_status >= 0 && event.http_status <= 599);
  }
  assert.ok(events.length, "delivery must emit sanitized stage diagnostics");
  return events;
}
const stages = events => events.map(e => `${e.stage}:${e.outcome}`);
function failDeliveryWrites({ refusal = false, fallback = false } = {}) {
  const prepare = env.DB.prepare;
  env.DB.prepare = sql => {
    const wrap = statement => ({
      ...statement,
      bind: (...args) => wrap(statement.bind(...args)),
      run: () => {
        const deliveryUpdate = refusal ? sql.includes("SET status = 'error', error = ?") :
          sql.includes("SET status = 'waiting' WHERE");
        if (deliveryUpdate || (fallback && sql.includes("error = 'Delivery is not confirmed.")))
          throw new Error(DIAGNOSTIC_SECRET);
        return statement.run();
      },
    });
    return wrap(prepare(sql));
  };
}
test("delivery diagnostics classify HTTP acceptance and refusals without exposing sentinel data", async () => {
  for (const status of [202, 401, 500]) {
    deliveryStatus = status;
    const events = await captureDeliveryDiagnostics(() => send({id: crypto.randomUUID(), text: DIAGNOSTIC_SECRET},
      {headers: {"X-Sentinel": DIAGNOSTIC_SECRET}}));
    assert.deepEqual(stages(events), ["fetch:response", "cleanup:completed",
      status === 202 ? "http:accepted" : "http:refused", "persistence:completed"]);
    assert.ok(events.every(e => e.http_status === status));
  }
  assert.equal(sent.length, 3, "one POST per message, never retried");
});
test("delivery diagnostics report fetch rejection without inspecting raw error fields", async () => {
  for (const name of ["TypeError", "TimeoutError", DIAGNOSTIC_SECRET]) {
    globalThis.fetch = async (url, init) => {
      sent.push({url, init, payload: JSON.parse(init.body)});
      const error = new Error(DIAGNOSTIC_SECRET); error.name = name; throw error;
    };
    const events = await captureDeliveryDiagnostics(() => send({id: crypto.randomUUID(), text: DIAGNOSTIC_SECRET}));
    assert.deepEqual(stages(events), ["fetch:failed", "uncertain_persistence:completed"]);
    assert.ok(events.every(e => e.http_status === 0), "no Response status was received");
  }
  assert.equal(sent.length, 3);
});
test("delivery diagnostics separate cleanup failure from confirmed HTTP classification", async () => {
  globalThis.fetch = async (url, init) => {
    sent.push({url, init, payload: JSON.parse(init.body)});
    return new Response(new ReadableStream({cancel() { throw new Error(DIAGNOSTIC_SECRET); }}),
      {status: deliveryStatus});
  };
  for (const status of [202, 401]) {
    deliveryStatus = status;
    const events = await captureDeliveryDiagnostics(() => send({id: crypto.randomUUID(), text: DIAGNOSTIC_SECRET}));
    assert.deepEqual(stages(events), ["fetch:response", "cleanup:failed",
      status === 202 ? "http:accepted" : "http:refused", "persistence:completed"]);
    assert.ok(events.every(e => e.http_status === status));
  }
  assert.equal(sent.length, 2);
});
test("delivery diagnostics handle responses without a body", async () => {
  globalThis.fetch = async (url, init) => {
    sent.push({url, init, payload: JSON.parse(init.body)});
    return new Response(null, {status: 204});
  };
  const events = await captureDeliveryDiagnostics(() => send());
  assert.deepEqual(stages(events), ["fetch:response", "cleanup:skipped", "http:accepted", "persistence:completed"]);
  assert.equal(sent.length, 1);
});
test("delivery diagnostics distinguish both D1 classification writes from fetch failure", async () => {
  for (const refusal of [false, true]) {
    const prepare = env.DB.prepare;
    failDeliveryWrites({refusal});
    deliveryStatus = refusal ? 401 : 202;
    const events = await captureDeliveryDiagnostics(() => send({id: crypto.randomUUID(), text: DIAGNOSTIC_SECRET}));
    env.DB.prepare = prepare;
    assert.deepEqual(stages(events), ["fetch:response", "cleanup:completed",
      refusal ? "http:refused" : "http:accepted", "persistence:failed", "uncertain_persistence:completed"]);
    assert.ok(events.every(e => e.http_status === deliveryStatus));
  }
  assert.equal(sent.length, 2);
});
test("delivery diagnostics sanitize D1 fallback failures while preserving rejection", async () => {
  failDeliveryWrites({fallback: true});
  for (const fetchFails of [false, true]) {
    if (fetchFails) globalThis.fetch = async (url, init) => {
      sent.push({url, init, payload: JSON.parse(init.body)});
      const error = new Error(DIAGNOSTIC_SECRET);
      Object.defineProperty(error, "name", {get() { throw new Error(DIAGNOSTIC_SECRET); }});
      throw error;
    };
    const events = await captureDeliveryDiagnostics(async () => {
      await assert.rejects(send({id: crypto.randomUUID(), text: DIAGNOSTIC_SECRET}), error => {
        assert.equal(error.message, "Chat delivery state persistence failed.");
        assert.ok(!error.stack.includes(DIAGNOSTIC_SECRET));
        assert.equal(error.cause, undefined);
        return true;
      });
    });
    assert.deepEqual(stages(events), fetchFails ? ["fetch:failed", "uncertain_persistence:failed"] :
      ["fetch:response", "cleanup:completed", "http:accepted", "persistence:failed", "uncertain_persistence:failed"]);
  }
  assert.equal(sent.length, 2);
});
test("delivery diagnostics cannot change dispatch or persistence if the logging sink throws", async () => {
  const original = console.info;
  console.info = () => { throw new Error(DIAGNOSTIC_SECRET); };
  try {
    assert.equal((await send()).status, 202);
    assert.equal((await getThread()).job.error, "");
    assert.equal((await getThread()).job.status, "waiting");
    assert.equal(sent.length, 1);
  } finally { console.info = original; }
});


test("authenticated public snapshots are nonterminal, monotonic and reload-safe", async () => {
  await send();
  const payload=sent[0].payload;
  const progress=(seq,answer="Received your message.")=>callback(payload,{status:"progress",seq,answer,reasoning:undefined});
  assert.equal((await progress(2)).status,409,"seq1 must establish the initial fresh ACK");
  assert.deepEqual(await (await progress(1)).json(),{ok:true});
  let data=await getThread();
  assert.equal(data.job.status,"waiting");
  assert.equal(data.messages.length,1,"snapshots are not conversation messages");
  assert.equal(data.job.progress.seq,1);
  assert.equal(data.job.progress.answer,"Received your message.");
  const snapshot="Received your message.\nPublic <script>text</script> only.";
  assert.deepEqual(await (await progress(3,snapshot)).json(),{ok:true});
  for(const seq of [1,2,3])
    assert.deepEqual(await (await progress(seq,"Stale overwrite")).json(),{ok:true,duplicate:true});
  data=await getThread(); assert.equal(data.job.progress.answer,snapshot);
  const lean=await (await call("/api/chat/jobs/"+payload.job_id+"?updates=1")).json();
  assert.equal(lean.thread,undefined); assert.equal(lean.job.progress.seq,3);
  await callback(payload,{answer:"Final full answer."});
  data=await getThread(); assert.equal(data.job.progress,null);
  assert.equal(data.messages.length,2); assert.equal(data.messages[1].content,"Final full answer.");
  assert.deepEqual(await (await progress(4)).json(),{ok:true,duplicate:true});
  const terminal=await (await call("/api/chat/jobs/"+payload.job_id+"?updates=1")).json();
  assert.equal(terminal.thread.messages[1].content,"Final full answer.");
  await send({text:"Follow-up"});
  assert.deepEqual(sent[1].payload.messages,[{role:"user",content:"Help me plan"},{role:"assistant",content:"Final full answer."},{role:"user",content:"Follow-up"}]);
  assert.equal(sent.length,2,"polling and snapshots cannot resend");
});
test("public snapshots validate capability, exact public body and bounded Unicode text", async () => {
  await send(); const p=sent[0].payload;
  const snapshot={status:"progress",seq:1,answer:"Public update",reasoning:undefined};
  for(const seq of [0,-1,1.5,1001,"1",null])
    assert.equal((await callback(p,{...snapshot,seq})).status,400);
  for(const answer of ["","  ","x".repeat(4001),null])
    assert.equal((await callback(p,{...snapshot,answer})).status,400);
  for(const extra of [{reasoning:"Private text"},{plan:"Not a progress field"},{tools:[]}])
    assert.equal((await callback(p,{...snapshot,...extra})).status,400);
  const wrong=new URL(p.callback_url); wrong.searchParams.set("token","f".repeat(64));
  assert.equal((await callback(p,snapshot,{url:wrong.href})).status,401);
  assert.deepEqual(await (await callback(p,{...snapshot,answer:"🚀".repeat(4000)})).json(),{ok:true});
  env.DB.db.prepare("UPDATE workspace_chat_jobs SET expires_at=? WHERE id=?").run(Date.now()-1,p.job_id);
  assert.equal((await callback(p,{...snapshot,seq:2})).status,410);
});
test("concurrent snapshots cannot regress or recreate progress after terminal callbacks",async()=>{
  await send(); const p=sent[0].payload;
  const progress=(seq,answer)=>callback(p,{status:"progress",seq,answer,reasoning:undefined});
  await progress(1,"Received.");
  await Promise.all([progress(5,"Latest."),progress(3,"Older."),progress(4,"Middle.")]);
  assert.equal((await getThread()).job.progress.seq,5);
  await Promise.all([progress(6,"Still working."),callback(p,{status:"error",answer:"Explicit synthetic failure."})]);
  const data=await getThread();
  assert.equal(data.job.status,"error"); assert.equal(data.job.progress,null);
  assert.equal(data.messages.length,2); assert.equal(data.messages[1].content,"Explicit synthetic failure.");
  assert.deepEqual(await (await progress(7,"Late.")).json(),{ok:true,duplicate:true});
});
test("cancelled progress is never a fresh launch acknowledgement",async()=>{
  await send(); const p=sent[0].payload;
  await call("/api/chat/jobs/"+p.job_id+"/cancel",{method:"POST"});
  assert.deepEqual(await (await callback(p,{status:"progress",seq:1,answer:"Received.",reasoning:undefined})).json(),{ok:true,duplicate:true});
  assert.equal((await getThread()).job.status,"cancelled");
});

test("motion stays on the compositor: no full-screen backdrop blur, transform-only Thinking sheen",()=>{
  const html=readFileSync(new URL("../chat.html",import.meta.url),"utf8"), rule=sel=>html.match(new RegExp("\\n"+sel.replace(/[.[\]]/g,"\\$&")+"\\{[^}]*\\}"))?.[0]||"";
  for(const sel of [".sheet",".drawer"]) { assert.ok(rule(sel), sel); assert.doesNotMatch(rule(sel),/backdrop-filter/,sel); }
  assert.doesNotMatch(html,/keyframes thinkSheen/);
  assert.match(html,/@keyframes sheenGo\{from\{transform:translateX\([^)]*\)\}to\{transform:translateX/);
  assert.match(html,/@keyframes drift\{/); // background keeps drifting
  assert.match(html,/prefers-reduced-motion:reduce\)\{[^\n]*\.think-sheen\{display:none\}/);
  assert.match(html,/id="thinkSheenText"/);
});

test("ordinary text above the former 250 KB guard is saved and replayed without truncation",async()=>{
  const text="🧭".repeat(70000);
  assert.equal((await send({text})).status,202);
  assert.equal(sent.at(-1).payload.messages.at(-1).content,text);
  const answer="Full reply ".repeat(30000);
  assert.equal((await callback(undefined,{answer})).status,200);
  assert.equal((await getThread()).messages.at(-1).content,answer);
  assert.equal((await send({text:"Continue"})).status,202);
  assert.equal(sent.at(-1).payload.messages.at(-2).content,answer);
});

test("completed reply stores server-measured wall time, survives job expiry, and ignores supplied timing",async()=>{
  await send();
  const payload=sent.at(-1).payload, start=Date.now()-65000;
  env.DB.db.prepare("UPDATE workspace_chat_jobs SET created_at=? WHERE id=?").run(start,payload.job_id);
  assert.equal((await callback(payload,{worked_ms:1})).status,200);
  let message=(await getThread()).messages.at(-1);
  assert.ok(message.worked_ms>=65000 && message.worked_ms<70000);
  const duration=message.worked_ms;
  await callback(payload,{worked_ms:999999});
  env.DB.db.prepare("DELETE FROM workspace_chat_jobs").run();
  message=(await getThread()).messages.at(-1);
  assert.equal(message.worked_ms,duration);
  assert.equal((await getThread()).messages[0].worked_ms,undefined);
});

test("all saved chats are reachable through deterministic cursor pages, including timestamp ties",async()=>{
  await call("/api/chat/threads");
  const put=env.DB.db.prepare("INSERT INTO workspace_chats(id,title,updated_at) VALUES(?,?,?)");
  for(let i=0;i<125;i++) put.run(crypto.randomUUID(),"Saved chat "+i,1700000000000+Math.floor(i/60));
  const ids=[];
  let cursor=null, pages=0;
  do {
    const response=await call("/api/chat/threads"+(cursor?"?before="+encodeURIComponent(cursor):""));
    assert.equal(response.status,200);
    const data=await response.json(); pages++;
    assert.ok(data.threads.length<=50);
    ids.push(...data.threads.map(t=>t.id)); cursor=data.next_cursor;
  } while(cursor && pages<10);
  assert.equal(pages,3); assert.equal(ids.length,125); assert.equal(new Set(ids).size,125);
  for(const cursor of ["bad","0:bad","9007199254740992:"+ID])
    assert.equal((await call("/api/chat/threads?before="+encodeURIComponent(cursor))).status,400);
});

test("delete clears pending progress, rejects late callback, and leaves a different chat intact",async()=>{
  await send();
  const payload=sent.at(-1).payload;
  await callback(payload,{status:"progress",seq:1,answer:"Checking files",reasoning:undefined});
  const other=crypto.randomUUID();
  await send({id:other,text:"Keep this chat"});
  assert.equal((await call("/api/chat/threads/"+ID,{method:"DELETE"})).status,200);
  assert.equal(env.DB.db.prepare("SELECT count(*) AS n FROM workspace_chat_progress WHERE job_id=?").get(payload.job_id).n,0);
  assert.deepEqual(await (await callback(payload)).json(),{ok:true,duplicate:true});
  assert.equal((await call("/api/chat/threads/"+ID)).status,404);
  assert.equal((await call("/api/chat/threads/"+other)).status,200);
});
