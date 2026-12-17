import { fixtureAuthBody } from "./owner-fixture.cjs";
// Synthetic providers and capabilities only. Never calls a real integration.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { loadWorker, fakeDB, executionContext } from "./harness.mjs";
import { integrationsSchema } from "../workspace-integrations.mjs";
const ORIGIN="http://localhost:8788", PASSWORD="fixture pearl ocean lantern";
const KEY="fixture-owner-only-key-with-32-bytes-minimum";
const PRIMARY="https://api.viktor.com/api/triggers/in/webhook/wh_fixture?token=fixture-primary";
const source={endpoint_id:"primary",source_id:"fixture-source",source_url:PRIMARY.split("?")[0],owner_approved:true,
  providers:{github:{resources:[{id:"repo",repository:"fixture-org/router"}]},
    cloudflare:{resources:[{id:"worker",account_id:"a".repeat(32),script_name:"fixture-router"}]}}};
const digest=async text=>[...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(text)))].map(n=>n.toString(16).padStart(2,"0")).join("");
let worker,env,cookie,sent,contexts,oldFetch,delivery;
beforeEach(async()=>{
  worker=await loadWorker();env={DB:fakeDB(),CHAT_LOCAL_PREVIEW:"1",
    ROUTER_INTEGRATIONS_OWNER_KEY_SHA256:await digest(KEY),ROUTER_INTEGRATION_SOURCES:JSON.stringify([source])};
  sent=[];contexts=[];delivery=202;oldFetch=globalThis.fetch;
  globalThis.fetch=async(url,init)=>{
    if(init.method==="HEAD")return new Response(null,{status:204});
    sent.push({url:String(url),payload:JSON.parse(init.body),redirect:init.redirect});
    if(delivery instanceof Error)throw delivery;
    return new Response(null,{status:delivery});
  };
  const r=await call("/auth/setup",{method:"POST",cookie:"",body:{password:PASSWORD,confirm_password:PASSWORD}});
  cookie=r.headers.get("Set-Cookie").split(";")[0];
  env.DB.db.prepare("UPDATE router_auth SET owner_email=NULL,display_name=NULL").run(); // Explicit legacy shared-owner fixture.
  assert.equal((await call("/api/chat/connection",{method:"POST",body:{url:PRIMARY}})).status,200);
  await drain();sent=[];
});
afterEach(()=>{globalThis.fetch=oldFetch;});
function call(path,{method="GET",body,cookie:session=cookie,owner=true,headers={}}={}){
  const ctx=executionContext();contexts.push(ctx);
  return worker.fetch(new Request(ORIGIN+path,{method,headers:{Cookie:session||"","Content-Type":"application/json",
    ...(owner?{"X-Router-Integration-Key":KEY}:{}),...headers},body:body===undefined?undefined:JSON.stringify(fixtureAuthBody(env,path,body))}),env,ctx);
}
async function drain(){while(contexts.length)await Promise.all(contexts.splice(0).map(c=>c.drain()));}
async function read(options){const r=await call("/api/integrations",options);assert.equal(r.status,200);return r.json();}
const state=async(provider="github",options)=>(await read(options)).endpoints[0].integrations[provider];
async function check(provider="github",resource_id=provider==="github"?"repo":"worker"){
  const r=await call(`/api/integrations/primary/${provider}/check`,{method:"POST",body:{resource_id}});
  assert.equal(r.status,202);await drain();return r.json();
}
function result(payload,overrides={}){
  return {request_id:payload.request_id,source_id:payload.source_id,endpoint_id:payload.endpoint_id,
    provider:payload.provider,resource_id:payload.resource_id,action:payload.action,status:"connected",observed_at:Date.now(),
    result:payload.provider==="github"?{repository:"fixture-org/router",default_branch:"main",open_issues:7,archived:false,private:true}:
      {worker:"fixture-router",deployment_id:"11111111-2222-4333-8444-555555555555",created_on:"2026-12-15T10:00:00.000Z",versions:1},
    error:null,...overrides};
}
async function finish(payload,overrides={}){
  const url=new URL(payload.callback_url);
  return call(url.pathname+url.search,{method:"POST",cookie:"",owner:false,body:result(payload,overrides)});
}
test("shared password login cannot grant itself connected status",async()=>{
  const r=await call("/api/integrations/primary/github/verify",{method:"POST",owner:false,body:{}});
  assert.notEqual(r.status,200);
  assert.notEqual((await state("github",{owner:false})).status,"connected");
});
test("migration is idempotent and legacy connected text is not provider proof",async()=>{
  await read();await integrationsSchema(env);await integrationsSchema(env);
  env.DB.db.prepare("INSERT INTO router_workspace_integrations VALUES('primary','github','connected','','',1)").run();
  assert.equal((await state()).status,"disconnected");
});
test("owner-only key gates all private reads and writes without persisting the key",async()=>{
  const locked=await read({owner:false});
  assert.equal(locked.owner_unlocked,false);assert.equal(locked.endpoints[0].integrations.github.status,"locked");
  assert.ok(!JSON.stringify(locked).includes("fixture-org"));
  for(const method of ["POST","DELETE"]){
    const path="/api/integrations/primary/github"+(method==="POST"?"/check":"");
    assert.equal((await call(path,{method,owner:false,body:{resource_id:"repo"}})).status,403);
    assert.equal((await call(path,{method,headers:{"X-Router-Integration-Key":"x".repeat(40)},body:{resource_id:"repo"}})).status,403);
  }
  assert.equal((await read()).owner_unlocked,true);
});
test("session and same origin are still mandatory with owner key",async()=>{
  for(const [method,path] of [["GET","/api/integrations"],["POST","/api/integrations/primary/github/check"],
    ["DELETE","/api/integrations/primary/github"]]){
    assert.equal((await call(path,{method,cookie:"",body:method==="GET"?undefined:{resource_id:"repo"}})).status,401);
    assert.equal((await call(path,{method,headers:{Origin:"https://evil.example"},body:method==="GET"?undefined:{resource_id:"repo"}})).status,403);
  }
});
test("disabled or invalid registry fails closed before dispatch",async()=>{
  for(const config of [undefined,"{}",JSON.stringify([{...source,owner_approved:false}]),
    JSON.stringify([{...source,source_url:PRIMARY}]),JSON.stringify([{...source,providers:{github:{resources:[{id:"repo",repository:"../evil"}]}}}])]){
    if(config===undefined)delete env.ROUTER_INTEGRATION_SOURCES;else env.ROUTER_INTEGRATION_SOURCES=config;
    assert.equal((await call("/api/integrations/primary/github/check",{method:"POST",body:{resource_id:"repo"}})).status,409);
  }
  assert.equal(sent.length,0);
});
test("source pin and current endpoint eligibility are checked, not inferred from webhook provider",async()=>{
  env.ROUTER_INTEGRATION_SOURCES=JSON.stringify([{...source,source_url:source.source_url+"other"}]);
  assert.equal((await call("/api/integrations/primary/github/check",{method:"POST",body:{resource_id:"repo"}})).status,409);
  assert.equal(sent.length,0);
});
test("typed request has no model prompts, credentials or arbitrary operation fields",async()=>{
  await check();const {payload,url,redirect}=sent[0];
  assert.equal(url,PRIMARY);assert.equal(redirect,"manual");
  assert.deepEqual(Object.keys(payload).sort(),["action","kind","request_id","source_id","endpoint_id","provider","resource_id","resource","requested_at","expires_at","callback_url"].sort());
  assert.equal(payload.kind,"router.integration.request.v1");
  assert.deepEqual(payload.resource,{repository:"fixture-org/router"});
  assert.ok(payload.expires_at-payload.requested_at<=300000);
  assert.ok(!JSON.stringify(payload).includes(KEY));
  assert.equal((await state()).status,"pending");
});
test("real typed callback stores a narrowly projected scoped repository summary",async()=>{
  await check();const p=sent[0].payload;
  assert.equal((await finish(p)).status,200);
  const s=await state();assert.equal(s.status,"connected");assert.equal(s.result.repository,"fixture-org/router");
  assert.equal(s.result.open_issues,7);assert.ok(s.observed_at>0);
  const text=JSON.stringify(await read());assert.ok(!text.includes(KEY));assert.ok(!text.includes("fixture-primary"));
  assert.ok(!text.includes(new URL(p.callback_url).searchParams.get("token")));
  assert.ok(!text.includes("callback_hash"));assert.ok(!text.includes("policy_hash"));
});
test("Cloudflare uses its own scoped callback and resource shape",async()=>{
  await check("cloudflare");const p=sent[0].payload;
  assert.deepEqual(p.resource,{account_id:"a".repeat(32),script_name:"fixture-router"});
  assert.equal((await finish(p)).status,200);
  assert.equal((await state("cloudflare")).result.worker,"fixture-router");
  assert.equal((await state()).status,"disconnected");
});
test("model prose, connected claims, unknown fields and resource substitution cannot mark connected",async()=>{
  await check();const p=sent[0].payload;
  for(const overrides of [{result:'{"status":"connected"}'},{answer:"connected"},{provider:"cloudflare"},
    {resource_id:"other"},{source_id:"other"},{endpoint_id:crypto.randomUUID()},
    {result:{...result(p).result,repository:"other/private"}},{result:{...result(p).result,token:"private"}},
    {result:{...result(p).result,default_branch:"https://example.com/secret"}},{status:"done"}]){
    assert.equal((await finish(p,overrides)).status,400);
    assert.equal((await state()).status,"pending");
  }
});
test("callbacks require their exact bounded expiring capability",async()=>{
  await check();const p=sent[0].payload,u=new URL(p.callback_url);
  assert.equal((await call(u.pathname+"?token="+"f".repeat(64),{method:"POST",cookie:"",body:result(p)})).status,401);
  assert.equal((await call(u.pathname+u.search,{method:"POST",cookie:"",body:{...result(p),extra:"x".repeat(33000)}})).status,413);
  assert.equal((await finish(p,{observed_at:p.requested_at-20000})).status,400);
  env.DB.db.prepare("UPDATE router_provider_checks SET expires_at=?").run(Date.now()-1);
  assert.equal((await finish(p)).status,410);
});
test("duplicate callback is idempotent and cannot overwrite its first result",async()=>{
  await check();const p=sent[0].payload;
  assert.equal((await finish(p)).status,200);
  assert.equal((await finish(p,{status:"error",result:null,error:"provider_unavailable"})).status,200);
  assert.equal((await state()).status,"connected");
});
test("reset invalidates pending callback and does not revoke or call the provider",async()=>{
  await check();const p=sent[0].payload;
  assert.equal((await call("/api/integrations/primary/github",{method:"DELETE",body:{}})).status,200);
  assert.equal((await finish(p)).status,401);assert.equal((await state()).status,"disconnected");assert.equal(sent.length,1);
});
test("endpoint replacement, policy or owner key revocation invalidate cached and in-flight proof",async()=>{
  await check();const p=sent[0].payload;
  await finish(p);
  env.ROUTER_INTEGRATIONS_OWNER_KEY_SHA256=await digest("different-owner-key-with-at-least-32-bytes");
  assert.equal((await read({owner:false})).endpoints[0].integrations.github.status,"locked");
  env.ROUTER_INTEGRATIONS_OWNER_KEY_SHA256=await digest(KEY);
  env.ROUTER_INTEGRATION_SOURCES=JSON.stringify([{...source,source_id:"changed"}]);
  assert.equal((await state()).status,"disconnected");
  assert.equal((await finish(p)).status,410);
  env.ROUTER_INTEGRATION_SOURCES=JSON.stringify([source]);
  env.DB.db.prepare("UPDATE router_chat_connection SET url=?").run(PRIMARY+"changed");
  assert.notEqual((await state()).status,"connected");
  assert.equal((await finish(p)).status,410);
});
test("check coalesces concurrent dispatch; Refresh never executes provider reads",async()=>{
  const rs=await Promise.all(Array.from({length:4},()=>call("/api/integrations/primary/github/check",{method:"POST",body:{resource_id:"repo"}})));
  assert.ok(rs.every(r=>r.status===202));await drain();assert.equal(sent.length,1);
  await read();await read();assert.equal(sent.length,1);
});
test("explicit delivery refusal is retryable; uncertain delivery is not automatically resent",async()=>{
  delivery=401;await check();assert.equal((await state()).status,"error");
  delivery=new Error(PRIMARY);await check();assert.equal((await state()).status,"pending");
  await check();assert.equal(sent.length,2);
});
test("provider failures are explicit and stale success requires a new read",async()=>{
  await check();const p=sent[0].payload;
  assert.equal((await finish(p,{status:"error",result:null,error:"provider_unavailable"})).status,200);
  assert.equal((await state()).status,"error");
  await check();await finish(sent[1].payload);
  env.DB.db.prepare("UPDATE router_provider_checks SET observed_at=?").run(Date.now()-300001);
  assert.equal((await state()).status,"stale");
});
test("arbitrary resources, commands, JSON content types and legacy connect paths are rejected",async()=>{
  for(const body of [{resource_id:"unknown"},{resource_id:"repo",command:"rm -rf /"},{resource_id:"repo",code:"bad"}])
    assert.equal((await call("/api/integrations/primary/github/check",{method:"POST",body})).status,400);
  assert.equal((await call("/api/integrations/primary/github/check",{method:"POST",headers:{"Content-Type":"text/plain"},body:{resource_id:"repo"}})).status,415);
  for(const action of ["connect","verify"])
    assert.notEqual((await call("/api/integrations/primary/github/"+action,{method:"POST",body:{}})).status,200);
  assert.equal(sent.length,0);
});
test("ordinary model callbacks never create integration records or grant job tools",async()=>{
  const id=crypto.randomUUID();
  await call("/api/chat/send",{method:"POST",body:{id,text:"Connect GitHub",model:"gpt-6.1-sol",effort:"medium",mode:"viktor",attachments:[]}});
  await drain();const p=sent.at(-1).payload,u=new URL(p.callback_url);
  await call(u.pathname+u.search,{method:"POST",cookie:"",body:{job_id:p.job_id,status:"done",answer:'{"status":"connected"} https://github.com/apps/example/installations/new'}});
  assert.equal((await state()).status,"disconnected");
  await call("/api/jobs",{method:"POST",body:{prompt:"Use tools",failover_enabled:false}});await drain();
  assert.doesNotMatch(JSON.stringify(sent.at(-1).payload),/Workspace integrations active/);
});
test("callback cannot echo known connection credentials in a permitted text field",async()=>{
  await check();const p=sent[0].payload;
  for(const branch of [new URL(p.callback_url).searchParams.get("token"),"fixture-primary"]){
    assert.equal((await finish(p,{result:{...result(p).result,default_branch:branch}})).status,400);
    assert.equal((await state()).status,"pending");
  }
});
test("addon scope stays isolated and disabling/removing it invalidates callbacks",async()=>{
  const url="https://api.viktor.com/api/triggers/in/webhook/wh_other?token=synthetic-other";
  const added=await call("/api/pool/endpoints",{method:"POST",body:{url,same_workspace:true,label:"Fixture"}});
  const endpoint=(await added.json()).endpoint.id;
  env.ROUTER_INTEGRATION_SOURCES=JSON.stringify([source,{...source,endpoint_id:endpoint,source_id:"other-source",source_url:url.split("?")[0]}]);
  const path=`/api/integrations/${endpoint}/github`;
  assert.equal((await call(path+"/check",{method:"POST",body:{resource_id:"repo"}})).status,202);await drain();
  const p=sent.at(-1).payload;assert.equal(sent.at(-1).url,url);assert.equal((await finish(p)).status,200);
  const data=await read();assert.equal(data.endpoints[1].integrations.github.status,"connected");assert.equal((await state()).status,"disconnected");
  await call(path+"/check",{method:"POST",body:{resource_id:"repo"}});await drain();const pending=sent.at(-1).payload;
  await call(`/api/pool/endpoints/${endpoint}`,{method:"PATCH",body:{enabled:false}});
  assert.equal((await finish(pending)).status,410);
  assert.equal((await call(path+"/check",{method:"POST",body:{resource_id:"repo"}})).status,409);
  await call(`/api/pool/endpoints/${endpoint}`,{method:"DELETE",body:{}});
  assert.equal((await finish(pending)).status,401);
});

test("explicitly approved GitHub action returns bounded open pull requests without a model",async()=>{
  env.ROUTER_INTEGRATION_SOURCES=JSON.stringify([{...source,providers:{
    github:{...source.providers.github,actions:["check","list_pull_requests"]}}}]);
  const route="/api/integrations/primary/github/run";
  assert.equal((await call(route,{method:"POST",body:{resource_id:"repo",action:"list_pull_requests"}})).status,202);
  await drain();const p=sent[0].payload;
  assert.equal(p.action,"list_pull_requests");assert.equal(p.messages,undefined);assert.equal(p.kind,"router.integration.request.v1");
  const prs={repository:"fixture-org/router",pull_requests:[{number:17,title:"Improve webhook routing",state:"open",draft:false,url:"https://github.com/fixture-org/router/pull/17"}]};
  assert.equal((await finish(p,{result:prs})).status,200);
  assert.deepEqual((await state()).result,prs);assert.equal((await state()).action,"list_pull_requests");
  assert.equal((await state("github",{owner:false})).result,undefined);
  assert.equal(env.DB.db.prepare("SELECT count(*) AS n FROM workspace_chat_messages").get().n,0,"private result never becomes model history");
});
test("read actions require explicit policy and reject writes or arbitrary arguments",async()=>{
  for(const [action,extra] of [["list_pull_requests",{}],["merge",{}],["check",{command:"anything"}]])
    assert.equal((await call("/api/integrations/primary/github/run",{method:"POST",body:{resource_id:"repo",action,...extra}})).status,400);
  assert.equal(sent.length,0);
});
test("pull request result is action-bound and rejects unsafe or excessive remote data",async()=>{
  env.ROUTER_INTEGRATION_SOURCES=JSON.stringify([{...source,providers:{
    github:{...source.providers.github,actions:["list_pull_requests"]}}}]);
  await call("/api/integrations/primary/github/run",{method:"POST",body:{resource_id:"repo",action:"list_pull_requests"}});await drain();
  const p=sent[0].payload,pr={number:17,title:"Safe title",state:"open",draft:false,url:"https://github.com/fixture-org/router/pull/17"};
  for(const invalid of [{...pr,url:"javascript:alert(1)"},{...pr,title:"bad\u202etitle"},{...pr,state:"closed"},{...pr,body:"private"},{...pr,number:1.5},{...pr,title:"x".repeat(201)}])
    assert.equal((await finish(p,{result:{repository:"fixture-org/router",pull_requests:[invalid]}})).status,400);
  assert.equal((await finish(p,{action:"check",result:{repository:"fixture-org/router",pull_requests:[pr]}})).status,400);
  assert.equal((await finish(p,{result:{repository:"fixture-org/router",pull_requests:Array.from({length:21},(_,i)=>({...pr,number:i+1,url:`https://github.com/fixture-org/router/pull/${i+1}`}))}})).status,400);
  assert.equal((await finish(p,{result:{repository:"fixture-org/router",pull_requests:[]}})).status,200);
});
test("Cloudflare latest-deployment action and policy revocation are scoped independently",async()=>{
  env.ROUTER_INTEGRATION_SOURCES=JSON.stringify([{...source,providers:{
    cloudflare:{...source.providers.cloudflare,actions:["latest_deployment"]}}}]);
  assert.equal((await call("/api/integrations/primary/cloudflare/run",{method:"POST",body:{resource_id:"worker",action:"latest_deployment"}})).status,202);
  await drain();const p=sent[0].payload;assert.equal(p.action,"latest_deployment");
  assert.equal((await finish(p)).status,200);assert.equal((await state("cloudflare")).action,"latest_deployment");
  env.ROUTER_INTEGRATION_SOURCES=JSON.stringify([source]);assert.equal((await state("cloudflare")).status,"disconnected");
  assert.equal((await finish(p)).status,410);
});

test("approval drafts are attention states, not verified access",async()=>{
  await check();const p=sent[0].payload;
  assert.equal((await finish(p,{status:"error",result:null,error:"approval_required"})).status,200);
  const s=await state();assert.equal(s.status,"error");assert.equal(s.error,"approval_required");assert.equal(s.result,null);
});
test("different in-flight read actions report busy without pretending to run the new selection",async()=>{
  env.ROUTER_INTEGRATION_SOURCES=JSON.stringify([{...source,providers:{
    github:{...source.providers.github,actions:["check","list_pull_requests"]}}}]);
  await check();
  const r=await call("/api/integrations/primary/github/run",{method:"POST",body:{resource_id:"repo",action:"list_pull_requests"}});
  assert.equal(r.status,409);assert.match((await r.json()).error,/different read/);await drain();
  assert.equal(sent.length,1);assert.equal((await state()).action,"check");
});

test("real Router requests round-trip through included Python counterpart with fake providers",async()=>{
  const {spawnSync}=await import("node:child_process");
  env.ROUTER_INTEGRATION_SOURCES=JSON.stringify([{...source,providers:{
    github:{...source.providers.github,actions:["list_pull_requests"]},
    cloudflare:{...source.providers.cloudflare,actions:["latest_deployment"]}}}]);
  for(const [provider,action,resource_id] of [["github","list_pull_requests","repo"],["cloudflare","latest_deployment","worker"]]){
    const ctx=executionContext();contexts.push(ctx);
    const r=await worker.fetch(new Request("https://viktor-router.claudeiscool67.workers.dev/api/integrations/primary/"+provider+"/run",{
      method:"POST",headers:{Cookie:cookie,"X-Router-Integration-Key":KEY,"Content-Type":"application/json"},
      body:JSON.stringify({resource_id,action})}),env,ctx);
    assert.equal(r.status,202);await drain();const p=sent.at(-1).payload;
    const child=spawnSync("python3",["test/counterpart-fixture.py"],{
      input:JSON.stringify(p),encoding:"utf8",timeout:10000,env:{...process.env,TRIGGER_TEST_FIRE:"0"}});
    assert.equal(child.status,0,child.stderr);
    const wire=JSON.parse(child.stdout);assert.equal(wire.url,p.callback_url);
    assert.equal(wire.body.action,action);assert.equal(wire.body.status,"connected");
    assert.ok(!JSON.stringify(wire.body).includes("MUST NOT LEAK"));
    const u=new URL(wire.url);
    assert.equal((await call(u.pathname+u.search,{method:"POST",cookie:"",owner:false,body:wire.body})).status,200);
    assert.equal((await state(provider)).status,"connected");assert.equal((await state(provider)).action,action);
  }
});

test("a body stalled across sign-out cannot dispatch any provider read",async()=>{
 let release,started;
 const reading=new Promise(resolve=>{started=resolve;});
 const stream=new ReadableStream({start(controller){release=controller;}});
 const request=new Request(ORIGIN+"/api/integrations/primary/github/check",{method:"POST",duplex:"half",body:stream,
 headers:{Cookie:cookie,"Content-Type":"application/json","X-Router-Integration-Key":KEY}});
 const getReader=request.body.getReader.bind(request.body);
 request.body.getReader=()=>{started();return getReader();};
 const ctx=executionContext(),pending=worker.fetch(request,env,ctx);
 await reading;assert.equal((await call("/auth/logout",{method:"POST",body:{}})).status,200);
 release.enqueue(new TextEncoder().encode(JSON.stringify({resource_id:"repo"})));release.close();
 assert.equal((await pending).status,401);await ctx.drain();assert.equal(sent.length,0);
});
