// Fabricated local endpoints and one-message capabilities only; no live OAuth.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { loadWorker, fakeDB, executionContext } from "./harness.mjs";
import { integrationsSchema, validatedSetupURL, extractIntegrationResult } from "../workspace-integrations.mjs";
const ORIGIN = "http://localhost:8788", PASSWORD = "fixture pearl ocean lantern";
const PRIMARY = "https://hooks.example.com/chat?token=fixture-primary-credential";
const ADDON = "https://hooks.example.com/alternate?token=fixture-addon-credential";
const GH = "https://github.com/login/oauth/select_account?redirect_uri=https%3A%2F%2Fapi.viktor.com%2Foauth%2Fgithub&client_id=fixture";
const CF = "https://dash.cloudflare.com/oauth2/auth?client_id=fixture";
let worker, env, cookie, sent, contexts, oldFetch, oldInfo, logs, response;
beforeEach(async () => {
  worker = await loadWorker(); env = { DB:fakeDB(), CHAT_LOCAL_PREVIEW:"1", CALLBACK_SECRET:"fixture-shared-secret" };
  sent=[]; contexts=[]; logs=[]; response=202; oldFetch=globalThis.fetch; oldInfo=console.info;
  console.info=(...args)=>logs.push(args.join(" "));
  globalThis.fetch=async (url, init) => {
    if (init.method==="HEAD") return new Response(null,{status:204});
    sent.push({url:String(url),payload:JSON.parse(init.body)});
    if (response instanceof Error) throw response;
    return new Response(null,{status:response});
  };
  const r=await call("/auth/setup",{method:"POST",cookie:"",body:{password:PASSWORD,confirm_password:PASSWORD}});
  cookie=r.headers.get("Set-Cookie").split(";")[0];
  assert.equal((await call("/api/chat/connection",{method:"POST",body:{url:PRIMARY}})).status,200);
  await drain(); sent=[];
});
afterEach(()=>{globalThis.fetch=oldFetch; console.info=oldInfo;});
function call(path,{method="GET",body,cookie:session=cookie,headers={}}={}) {
  const ctx=executionContext(); contexts.push(ctx);
  return worker.fetch(new Request(ORIGIN+path,{method,headers:{Cookie:session||"","Content-Type":"application/json",...headers},
    body:body===undefined?undefined:JSON.stringify(body)}),env,ctx);
}
async function drain(){while(contexts.length) await Promise.all(contexts.splice(0).map(c=>c.drain()));}
const read=async()=>{const r=await call("/api/integrations");assert.equal(r.status,200);return r.json();};
const state=async(provider="github",endpoint="primary")=>(await read()).endpoints.find(e=>e.id===endpoint).integrations[provider];
async function connect(provider="github",endpoint="primary"){
  const r=await call(`/api/integrations/${endpoint}/${provider}/connect`,{method:"POST",body:{}});assert.equal(r.status,202);await drain();return r.json();
}
async function finish(payload,answer,status="done",extra={}) {
  const u=new URL(payload.callback_url);
  const r=await call(u.pathname+u.search,{method:"POST",cookie:"",body:{job_id:payload.job_id,status,answer,...extra}});
  await drain();return r;
}
function clean(text) {
  for (const secret of [PRIMARY,ADDON,"fixture-primary-credential","fixture-addon-credential",env.CALLBACK_SECRET,"callback_hash","connection_hash"])
    assert.ok(!text.includes(secret),"leaked private field");
  for(const {payload} of sent) {
    const token=new URL(payload.callback_url).searchParams.get("token");
    assert.ok(!text.includes(token),"leaked callback capability");
    const hash=env.DB.db.prepare("SELECT callback_hash FROM workspace_chat_jobs WHERE id=?").get(payload.job_id)?.callback_hash;
    if(hash) assert.ok(!text.includes(hash),"leaked callback digest");
  }
}
test("migration is idempotent on old D1 and provider check is enforced",async()=>{
  await read();await integrationsSchema(env);await integrationsSchema(env);
  const columns=env.DB.db.prepare("PRAGMA table_info(router_workspace_integrations)").all();
  assert.deepEqual(columns.map(c=>c.name),["endpoint_id","provider","status","setup_url","account_label","updated_at"]);
  env.DB.db.prepare("INSERT INTO router_workspace_integrations(endpoint_id,provider) VALUES('primary','github')").run();
  const saved=env.DB.db.prepare("SELECT * FROM router_workspace_integrations").get();
  assert.equal(saved.status,"disconnected");assert.equal(saved.setup_url,"");assert.equal(saved.updated_at,0);
  assert.throws(()=>env.DB.db.prepare("INSERT INTO router_workspace_integrations(endpoint_id,provider) VALUES('primary','evil')").run());
});
test("strict HTTPS allowlist validates exact hosts, paths and Viktor redirect URIs",()=>{
  for(const url of [GH,"https://github.com/login/oauth/authorize?redirect_uri=https%3A%2F%2Fapi.viktor.com%2F&client_id=x","https://github.com/apps/viktor/installations/new"])
    assert.ok(validatedSetupURL("github",url),url);
  for(const url of [CF,"https://mcp.cloudflare.com/setup","https://a.b.cloudflare.com/approve"]) assert.ok(validatedSetupURL("cloudflare",url),url);
  for(const url of ["http://github.com/apps/viktor","javascript:alert(1)","https://github.com.evil.test/apps/viktor",
    "https://evil.test/github.com/apps/viktor","https://github.com/login","https://github.com/login/oauth/authorize",
    "https://github.com/login/oauth/select_account?redirect_uri=https://api.viktor.com.evil.test/",
    "https://github.com/login/oauth/select_account?redirect_uri=https://api.viktor.com@evil.test/",
    "https://github.com/login/oauth/select_account?redirect_uri=http://api.viktor.com/",
    "https://github.com/login/oauth/select_account?redirect_uri=https://api.viktor.com:444/",
    "https://github.com/login/oauth/select_account?redirect_uri=https://api.viktor.com",
    "https://github.com/login/oauth/select_account?redirect_uri=https://api.viktor.com/&redirect_uri=https://evil.test/",
    "https://github.com/apps/viktor?token=secret","https://github.com/apps/viktor?code=credential","https://github.com:444/apps/viktor",
    "https://user:pass@github.com/apps/viktor","https://github.com/apps/viktor#fragment",
    "https://github.com\\@evil.test/apps/viktor","https://github.com/apps/viktor%0aevil"])
    assert.equal(validatedSetupURL("github",url),"",url);
  for(const url of ["https://cloudflare.com/","https://cloudflare.com.evil.test/","https://notcloudflare.com/",
    "https://dash.cloudflare.com@evil.test/","https://evil.test/","http://mcp.cloudflare.com/","https://mcp.cloudflare.com:444/"])
    assert.equal(validatedSetupURL("cloudflare",url),"",url);
});
test("URL control characters are refused without rejecting normal hyphens",()=>{
  const url="https://github.com/apps/viktor-native/installations/new?state=fixture-state";
  assert.equal(validatedSetupURL("github",url),url);
  for(const n of [0,1,8,9,10,13,31,127]){
    assert.equal(validatedSetupURL("github",String.fromCharCode(n)+url),"");
    assert.equal(validatedSetupURL("github",url+String.fromCharCode(n)),"");
  }
});
test("callback extractor accepts links in native prose/JSON and rejects ambiguous connection claims",()=>{
  assert.equal(extractIntegrationResult("github",`Approve [Viktor](${GH}).`).setup_url,GH);
  assert.equal(extractIntegrationResult("cloudflare",JSON.stringify({setup_url:CF})).setup_url,CF);
  assert.equal(extractIntegrationResult("github",'{"status":"connected"}').status,"connected");
  for(const text of ["not connected","already connected","failed but connected","https://evil.test/",""])
    assert.equal(extractIntegrationResult("github",text).status,"error");
  assert.equal(extractIntegrationResult("github",GH,"error").status,"error");
});
test("all integration routes require owner session, same origin, and valid endpoint/provider",async()=>{
  for(const [method,path] of [["GET","/api/integrations"],["POST","/api/integrations/primary/github/connect"],
    ["POST","/api/integrations/primary/github/verify"],["DELETE","/api/integrations/primary/github"]]){
    assert.equal((await call(path,{method,cookie:"",body:method==="GET"?undefined:{}})).status,401);
    assert.equal((await call(path,{method,headers:{Origin:"https://evil.test"},body:method==="GET"?undefined:{}})).status,403);
  }
  for(const path of ["/api/integrations/primary/gitlab/connect","/api/integrations/nope/github/connect"])
    assert.equal((await call(path,{method:"POST",body:{}})).status,404);
  assert.equal((await call("/api/integrations/primary/github/verify",{method:"POST",body:{}})).status,409);
});
test("GET enumerates primary plus disabled/unconfirmed addons without exposing private metadata",async()=>{
  await read();
  const id=crypto.randomUUID();
  env.DB.db.prepare("INSERT INTO addon_webhooks(id,url,latency_ms,created_at,label,enabled,status) VALUES(?,?,1,1,?,0,'unconfirmed')").run(id,ADDON,PRIMARY);
  env.DB.db.prepare("INSERT INTO router_workspace_integrations VALUES(?, 'github','link_ready',? ,?,1)").run(id,"https://evil.test/",PRIMARY);
  const data=await read();assert.equal(data.endpoints.length,2);assert.equal(data.endpoints[1].eligible,false);
  assert.equal(data.endpoints[1].integrations.github.status,"disconnected");clean(JSON.stringify(data));
  assert.equal((await call(`/api/integrations/${id}/github/connect`,{method:"POST",body:{}})).status,409);
  clean(await (await call("/")).text());
});
test("connect coalesces dispatch, callback extracts a safe link, verify attests, and reset does not revoke upstream",async()=>{
  const setup=await connect();assert.equal((await state()).status,"pending");
  const again=await connect();assert.equal(again.job_id,setup.job_id);assert.equal(sent.length,1);
  assert.equal(sent[0].url,PRIMARY);const payload=sent[0].payload;
  assert.equal(payload.kind,"chat.message");assert.equal(payload.mode,"viktor");
  assert.match(payload.messages[0].content,/native GitHub OAuth\/App setup/);
  assert.equal((await finish(payload,`Use [GitHub](${GH}).`)).status,200);
  assert.equal((await state()).status,"link_ready");assert.equal((await state()).setup_url,GH);
  const thread=await (await call(`/api/chat/threads/${setup.chat_id}`)).json();
  assert.equal(thread.messages.at(-1).integration.provider,"github");clean(JSON.stringify(thread));
  const verified=await call("/api/integrations/primary/github/verify",{method:"POST",body:{}});
  assert.equal(verified.status,200);assert.equal((await state()).status,"connected");assert.equal((await state()).setup_url,"");
  await call("/api/integrations/primary/github",{method:"DELETE"});
  assert.equal((await state()).status,"disconnected");assert.equal(sent.length,1);
  clean(JSON.stringify(await read()));clean(logs.join(""));
});
test("native connected confirmation settles without storing tokens or arbitrary callback text",async()=>{
  const setup=await connect("cloudflare");await finish(sent[0].payload,'{"status":"connected"}');
  assert.equal((await state("cloudflare")).status,"connected");
  assert.equal((await call(`/api/chat/threads/${setup.chat_id}`)).status,200);
});
test("untrusted link, OAuth token prose/plan/reasoning, and progress cannot leak capabilities",async()=>{
  const setup=await connect();const payload=sent[0].payload;
  const token=new URL(payload.callback_url).searchParams.get("token");
  const secretText=[PRIMARY,ADDON,payload.callback_url,token,env.CALLBACK_SECRET].join(" ");
  await finish(payload,secretText,"progress",{seq:1});
  clean(await (await call(`/api/chat/jobs/${payload.job_id}`)).text());
  await finish(payload,secretText+" https://evil.test/","done",{reasoning:secretText,plan:secretText});
  assert.equal((await state()).status,"error");
  clean(await (await call(`/api/chat/threads/${setup.chat_id}`)).text());clean(JSON.stringify(await read()));clean(logs.join(""));
  const another=await connect();
  await finish(sent.at(-1).payload,`https://github.com/apps/${encodeURIComponent("fixture-primary-credential")}`);
  assert.notEqual((await state()).status,"link_ready","secret embedded in an allowlisted URL is rejected");
});
test("reset/replacement invalidates a late callback generation",async()=>{
  const first=await connect();const old=sent.at(-1).payload;
  await call("/api/integrations/primary/github",{method:"DELETE"});
  await connect();const current=sent.at(-1).payload;
  await finish(old,GH);assert.equal((await state()).status,"pending");
  await finish(current,GH);assert.equal((await state()).status,"link_ready");
  assert.equal((await finish(current,'{"status":"connected"}')).status,200);assert.equal((await state()).status,"link_ready","duplicate cannot alter state");
  await call("/api/chat/connection",{method:"POST",body:{url:"https://hooks.example.com/replacement?token=fake-new"}});
  assert.equal((await state()).status,"disconnected");
  assert.equal((await call(`/api/chat/threads/${first.chat_id}`)).status,200);
});
test("delivery refusal is an explicit retryable error; network uncertainty never resends",async()=>{
  response=401;await connect();assert.equal((await state()).status,"error");assert.equal(sent.length,1);
  response=new Error(PRIMARY);await connect();assert.equal((await state()).status,"pending");assert.equal(sent.length,2);
  await connect();assert.equal(sent.length,2);clean(logs.join(""));
});
test("ordinary native chat links become persisted inline setup cards and active capabilities augment only their endpoint",async()=>{
  const id=crypto.randomUUID();
  const send=await call("/api/chat/send",{method:"POST",body:{id,text:"Connect my tools",model:"gpt-6.1-sol",effort:"medium",mode:"viktor",attachments:[]}});
  assert.equal(send.status,202);await drain();
  await finish(sent.at(-1).payload,`Approve GitHub: ${GH}\nApprove Cloudflare: ${CF}`);
  const thread=await (await call(`/api/chat/threads/${id}`)).json();
  assert.equal(thread.messages.at(-1).integrations.length,2);assert.equal((await state()).status,"link_ready");
  for(const provider of ["github","cloudflare"]) await call(`/api/integrations/primary/${provider}/verify`,{method:"POST",body:{}});
  const job=await call("/api/jobs",{method:"POST",body:{prompt:"Use workspace tools",failover_enabled:false}});
  assert.equal(job.status,202);await drain();
  assert.match(sent.at(-1).payload.messages.at(-1).content,/Workspace integrations active: GitHub, Cloudflare MCP\./);
  clean(JSON.stringify(await read()));
});

test("endpoint fingerprint prevents stale connected records and capabilities across replacement races",async()=>{
  await connect();await finish(sent.at(-1).payload,'{"status":"connected"}');
  assert.equal((await state()).status,"connected");
  // Simulate connection replacement between the connection write and reset cleanup.
  env.DB.db.prepare("UPDATE router_chat_connection SET url=?").run("https://hooks.example.com/other?token=fixture-other");
  assert.equal((await state()).status,"disconnected");
  assert.equal((await call("/api/integrations/primary/github/verify",{method:"POST",body:{}})).status,409);
  await call("/api/jobs",{method:"POST",body:{prompt:"Check no stale capability",failover_enabled:false}});
  await drain();assert.doesNotMatch(sent.at(-1).payload.messages.at(-1).content,/Workspace integrations active/);
});
test("addon setup dispatches only to the selected endpoint and reset blocks its late callback",async()=>{
  const add=await call("/api/pool/endpoints",{method:"POST",body:{url:ADDON,same_workspace:true,label:"Backup"}});
  assert.equal(add.status,201);const endpoint=(await add.json()).endpoint.id;
  await connect("cloudflare",endpoint);assert.equal(sent.at(-1).url,ADDON);const payload=sent.at(-1).payload;
  await finish(payload,CF);assert.equal((await state("cloudflare",endpoint)).setup_url,CF);
  assert.equal((await state("cloudflare")).status,"disconnected");
  await call(`/api/integrations/${endpoint}/cloudflare/verify`,{method:"POST",body:{}});
  await call("/api/jobs",{method:"POST",body:{prompt:"Primary only",failover_enabled:false}});await drain();
  assert.doesNotMatch(sent.at(-1).payload.messages.at(-1).content,/Cloudflare MCP\./);
  await call(`/api/pool/endpoints/${endpoint}`,{method:"DELETE"});
  assert.equal((await read()).endpoints.length,1);clean(JSON.stringify(await read()));
});

test("ordinary progress and final fields redact known webhook URLs, shared secrets and callback capabilities",async()=>{
  const id=crypto.randomUUID();
  const r=await call("/api/chat/send",{method:"POST",body:{id,text:"Safe question",model:"gpt-6.1-sol",effort:"medium",attachments:[]}});
  assert.equal(r.status,202);await drain();const payload=sent.at(-1).payload;
  const token=new URL(payload.callback_url).searchParams.get("token");
  const raw=[PRIMARY,payload.callback_url,token,env.CALLBACK_SECRET].join(" ");
  await finish(payload,raw,"progress",{seq:1});
  clean(await (await call(`/api/chat/jobs/${payload.job_id}`)).text());
  await finish(payload,raw,"done",{plan:raw,reasoning:raw});
  clean(await (await call(`/api/chat/threads/${id}`)).text());clean(logs.join(""));
});
test("expired pending setup is visible as attention-needed and reconnect creates only one fresh generation",async()=>{
  await connect();const first=sent.at(-1).payload;
  env.DB.db.prepare("UPDATE workspace_chat_jobs SET expires_at=? WHERE id=?").run(Date.now()-1,first.job_id);
  assert.equal((await state()).status,"error");
  await connect();assert.equal(sent.length,2);assert.notEqual(sent.at(-1).payload.job_id,first.job_id);
  assert.equal((await finish(first,GH)).status,200); // spent after expire() acknowledges, never reopens.
  assert.equal((await state()).status,"pending");
});
test("concurrent connect calls claim only one setup capability and one dispatch",async()=>{
  const requests=await Promise.all(Array.from({length:4},()=>call("/api/integrations/primary/github/connect",{method:"POST",body:{}})));
  assert.ok(requests.every(r=>r.status===202));await drain();assert.equal(sent.length,1);
  const results=await Promise.all(requests.map(r=>r.json()));assert.equal(new Set(results.map(r=>r.job_id)).size,1);
});
