import { fixtureAuthBody } from "./owner-fixture.cjs";
// Offline only. Every capability, balance and source credential is fabricated.
import {test,beforeEach,afterEach} from "node:test";
import assert from "node:assert/strict";
import {loadWorker,fakeDB,executionContext} from "./harness.mjs";
import {BRIDGE_ORIGIN,BRIDGE_SOURCE,approvedSource,resetBridge,readBridge,requestBridge,billingCallback} from "../keyless-billing.mjs";
let env,ctx,receipts,realFetch,realNow,now;
beforeEach(async()=>{
 env={DB:fakeDB()};ctx=executionContext();receipts=[];
 realFetch=globalThis.fetch;realNow=Date.now;now=realNow();Date.now=()=>now;
 globalThis.fetch=async(url,init)=>{receipts.push({url,init,payload:JSON.parse(init.body)});return Response.json({accepted:true},{status:202});};
 await resetBridge(env);
 await env.DB.prepare("INSERT INTO router_chat_connection VALUES (1,?,?)").bind(BRIDGE_SOURCE+"?token=fixture-only",now).run();
});
afterEach(async()=>{await ctx.drain();Date.now=realNow;globalThis.fetch=realFetch;});
const connect=()=>requestBridge(env,new URL(BRIDGE_ORIGIN),ctx,true);
const refresh=()=>requestBridge(env,new URL(BRIDGE_ORIGIN),ctx);
const latest=()=>receipts.at(-1).payload;
const body=(p=latest(),extra={})=>({request_id:p.job_id,connection_id:p.connection_id,
 observed_at:new Date(now).toISOString(),billing_credits:0,top_up_credits:13,reward_credits:7,usage_this_month:19,error:null,...extra});
const callback=(data=body(),url=latest().callback_url,headers={"Content-Type":"application/json"})=>
 billingCallback(new Request(url,{method:"POST",headers,body:typeof data==="string"?data:JSON.stringify(data)}),env,new URL(url));
async function ready(){assert.equal((await connect()).status,202);await ctx.drain();assert.equal(receipts.length,1);}
test("only this source can share billing; parsed spoof cases never qualify",()=>{
 assert.equal(approvedSource(BRIDGE_SOURCE+"?token=fixture",env),true);
 for(const value of [BRIDGE_SOURCE,BRIDGE_SOURCE+"?token=x&token=y",BRIDGE_SOURCE+"?token=x&extra=y",
  BRIDGE_SOURCE+"?token=x#fragment",BRIDGE_SOURCE.replace("api.viktor.com","api.viktor.com.evil.invalid")+"?token=x",
  BRIDGE_SOURCE.replace("https://","https://user@")+"?token=x",BRIDGE_SOURCE.replace("wh_","other_")+"?token=x",
  "https://hooks.example.com/chat?token=x"])
  assert.equal(approvedSource(value,env),false);
});
test("wrong Router origin rejects without network",async()=>{
 for(const origin of ["https://evil.invalid","https://preview-viktor-router.claudeiscool67.workers.dev","http://localhost:8818"])
  assert.equal((await requestBridge(env,new URL(origin),ctx,true)).status,403);
 assert.equal(receipts.length,0);
});
test("connect sends only reserved script protocol and never exposes capability",async()=>{
 const response=await connect(),data=await response.json();await ctx.drain();
 const p=latest();assert.equal(p.kind,"chat.message");assert.equal(p.purpose,"router.billing.snapshot.v1");
 assert.equal(p.model,"router.billing");assert.equal(p.effort,"snapshot");assert.deepEqual(p.messages,[]);
 assert.equal(receipts[0].url,BRIDGE_SOURCE+"?token=fixture-only");
 assert.equal(receipts[0].init.redirect,"manual");assert.match(new URL(p.callback_url).searchParams.get("token"),/^[a-f0-9]{64}$/);
 assert.equal(JSON.stringify(data).includes(new URL(p.callback_url).searchParams.get("token")),false);
 assert.equal(env.DB.db.prepare("SELECT token_hash FROM router_billing_requests").get().token_hash.length,64);
 assert.notEqual(env.DB.db.prepare("SELECT token_hash FROM router_billing_requests").get().token_hash,new URL(p.callback_url).searchParams.get("token"));
});
test("GET/cache reads do not contact webhook and repeated connects coalesce",async()=>{
 await ready();for(let i=0;i<4;i++){await readBridge(env);assert.equal((await (await refresh()).json()).coalesced,true);}
 await ctx.drain();assert.equal(receipts.length,1);
});
test("successful zero is current; separate pools never summed; usage this month",async()=>{
 await ready();assert.equal((await callback()).status,200);
 const c=await readBridge(env);assert.equal(c.balance.value,0);assert.equal(c.balance.status,"current");
 assert.equal(c.balance.label,"Billing credits remaining");assert.equal(c.pools.top_up.value,13);assert.equal(c.pools.reward.value,7);
 assert.equal(c.usage.value,19);assert.equal(c.usage.period,"this_month");assert.equal(c.balance.source,"Viktor account SDK");
});
test("duplicate callback cannot overwrite accepted snapshot",async()=>{
 await ready();await callback();assert.equal((await (await callback(body(latest(),{billing_credits:999}))).json()).duplicate,true);
 assert.equal((await readBridge(env)).balance.value,0);
});
test("concurrent callbacks have one winner and one duplicate",async()=>{
 await ready();const responses=await Promise.all([callback(),callback()]);
 const a=await Promise.all(responses.map(r=>r.json()));assert.equal(a.filter(x=>x.duplicate).length,1);
 assert.equal((await readBridge(env)).balance.value,0);
});
test("wrong capability, generation or request ID cannot write",async()=>{
 await ready();const p=latest(),u=new URL(p.callback_url);u.searchParams.set("token","0".repeat(64));
 assert.equal((await callback(body(),u.href)).status,401);
 assert.equal((await callback(body(p,{connection_id:crypto.randomUUID()}))).status,400);
 assert.equal((await callback(body(p,{request_id:crypto.randomUUID()}))).status,400);
 assert.equal((await readBridge(env)).balance.value,null);
});
test("expired capabilities fail and pending reads become explicit error",async()=>{
 await ready();now+=300001;assert.equal((await callback()).status,410);
 const c=await readBridge(env);assert.equal(c.bridge.status,"error");assert.equal(c.balance.value,null);
});
test("disconnect revokes pending generation and clears data",async()=>{
 await ready();const p=latest();await callback();await resetBridge(env);
 assert.equal((await readBridge(env)).balance.value,null);assert.equal((await readBridge(env)).bridge.enabled,false);
 await callback(body(p,{billing_credits:999}),p.callback_url);assert.equal((await readBridge(env)).balance.value,null);
});
test("replacing saved source invalidates old generation without fetching arbitrary URL",async()=>{
 await ready();const p=latest();env.DB.db.prepare("UPDATE router_chat_connection SET url=?").run("https://evil.invalid/?token=fixture");
 assert.equal((await readBridge(env)).bridge.enabled,false);
 await callback(body(p),p.callback_url);assert.equal((await readBridge(env)).balance.value,null);assert.equal(receipts.length,1);
 assert.equal((await connect()).status,409);
});
test("strict numbers, schema, timestamp and content-type are enforced",async()=>{
 await ready();for(const v of [-1,0.1,"0",true,Number.MAX_SAFE_INTEGER+1,{},[]]){
  assert.equal((await callback(body(latest(),{billing_credits:v}))).status,400);
 }
 for(const extra of [{surprise:1},{observed_at:"not-time"},{observed_at:new Date(now+11000).toISOString()},
  {observed_at:new Date(now-11000).toISOString()},{error:"arbitrary provider text"}])
  assert.equal((await callback(body(latest(),extra))).status,400);
 assert.equal((await callback("{bad")).status,400);
 assert.equal((await callback("x".repeat(8193))).status,413);
 assert.equal((await callback(body(),latest().callback_url,{"Content-Type":"text/plain"})).status,415);
 assert.equal((await callback(body(),latest().callback_url+"&token="+"1".repeat(64))).status,401);
 assert.equal((await readBridge(env)).balance.value,null);
});
test("nulls remain unavailable rather than zero",async()=>{
 await ready();assert.equal((await callback(body(latest(),{billing_credits:null,reward_credits:null,error:"billing_unavailable"}))).status,200);
 const c=await readBridge(env);assert.equal(c.balance.value,null);assert.equal(c.pools.reward.value,null);assert.equal(c.bridge.status,"partial");
 assert.equal(c.pools.top_up.value,13);
});
test("read age makes successful snapshot stale with unchanged observed time",async()=>{
 await ready();await callback();const c=await readBridge(env);now+=300001;
 const stale=await readBridge(env);assert.equal(stale.balance.status,"stale");assert.equal(stale.balance.updated_at,c.balance.updated_at);
 assert.equal(receipts.length,1);
});
test("later refresh failure retains successful snapshot as stale, not invented zero",async()=>{
 await ready();await callback(body(latest(),{billing_credits:123}));now+=31000;await refresh();await ctx.drain();
 await callback(body(latest(),{billing_credits:null,top_up_credits:null,reward_credits:null,usage_this_month:null,error:"billing_unavailable"}));
 const c=await readBridge(env);assert.equal(c.balance.value,123);assert.equal(c.balance.status,"stale");assert.equal(c.bridge.status,"error");
});
test("partial refresh replaces valid siblings and leaves unavailable fields null",async()=>{
 await ready();await callback(body(latest(),{billing_credits:123}));now+=31000;await refresh();await ctx.drain();
 await callback(body(latest(),{billing_credits:222,reward_credits:null,error:"billing_unavailable"}));
 const c=await readBridge(env);assert.equal(c.balance.value,222);assert.equal(c.pools.reward.value,null);assert.equal(c.balance.status,"current");
});
test("app save auto-connects only exact approved source and delete clears snapshot",async()=>{
 const app=await loadWorker();const call=(path,method,input,cookie="")=>
  app.fetch(new Request(BRIDGE_ORIGIN+path,{method,headers:{"Content-Type":"application/json",Cookie:cookie},
   ...(input?{body:JSON.stringify(fixtureAuthBody(env,path,input))}:{})}),env,ctx);
 const login=await call("/auth/setup","POST",{password:"fixture-only-password",confirm_password:"fixture-only-password"});
 const cookie=login.headers.get("Set-Cookie").split(";")[0];
 const save=await call("/api/chat/connection","POST",{url:BRIDGE_SOURCE+"?token=fixture-only"},cookie);
 assert.equal(save.status,200);await ctx.drain();assert.equal(receipts.length,1);
 await callback();assert.equal((await readBridge(env)).balance.value,0);
 assert.equal((await call("/api/chat/connection","DELETE",null,cookie)).status,200);
 assert.equal((await readBridge(env)).balance.value,null);
 const other=await call("/api/chat/connection","POST",{url:"https://api.viktor.com/api/triggers/in/webhook/other?token=fixture-only"},cookie);
 assert.equal(other.status,200);await ctx.drain();assert.equal(receipts.length,1);
 assert.equal((await readBridge(env)).bridge.available,false);
});
test("delivery refusal is sanitized and manual retry waits for pending expiry",async()=>{
 globalThis.fetch=async()=>{throw Error("secret callback token should not escape");};
 const response=await connect();await ctx.drain();const c=await readBridge(env);
 assert.equal(c.bridge.status,"error");assert.equal(JSON.stringify(c).includes("secret callback"),false);
 assert.equal(response.status,202);assert.equal((await (await refresh()).json()).coalesced,true);
 now+=31000;globalThis.fetch=async(url,init)=>{receipts.push({url,init,payload:JSON.parse(init.body)});return new Response(null,{status:202});};
 await refresh();await ctx.drain();assert.equal(receipts.length,1);
});
test("stale invalidation decision cannot revoke a newly connected generation",async()=>{
 await ready();const old=env.DB.db.prepare("SELECT * FROM router_billing_bridge").get();
 await resetBridge(env);await connect();await ctx.drain();const generation=latest().connection_id;
 await resetBridge(env,{generation:old.generation,connection_hash:old.connection_hash,url:BRIDGE_SOURCE+"?token=fixture-only"});
 assert.equal((await readBridge(env)).bridge.enabled,true);
 assert.equal(env.DB.db.prepare("SELECT generation FROM router_billing_bridge").get().generation,generation);
 assert.equal(env.DB.db.prepare("SELECT status FROM router_billing_requests WHERE id=?").get(latest().job_id).status,"pending");
});
test("explicit retry supersedes failed send; late old callback cannot write",async()=>{
 globalThis.fetch=async(url,init)=>{receipts.push({url,init,payload:JSON.parse(init.body)});return new Response(null,{status:500});};
 await ready();const old=latest();now+=29000;assert.equal((await (await refresh()).json()).coalesced,true);
 now+=2000;await refresh();await ctx.drain();assert.equal(receipts.length,2);
 assert.equal((await (await callback(body(old,{billing_credits:999}),old.callback_url)).json()).duplicate,true);
 assert.equal((await readBridge(env)).balance.value,null);
});
test("steady-state refresh prunes expired capability history",async()=>{
 await ready();await callback();const old=latest().job_id;now+=86400000+300001;
 await refresh();await ctx.drain();
 assert.equal(env.DB.db.prepare("SELECT * FROM router_billing_requests WHERE id=?").get(old),undefined);
 assert.equal(env.DB.db.prepare("SELECT COUNT(*) AS n FROM router_billing_requests").get().n,1);
});
test("older observations cannot regress snapshot",async()=>{
 await ready();await callback(body(latest(),{observed_at:new Date(now+9000).toISOString(),billing_credits:123}));
 now+=31000;await refresh();await ctx.drain();
 // Simulate a persisted observation newer than this request (e.g. another writer).
 env.DB.db.prepare("UPDATE router_billing_bridge SET observed_at=?").run(now+10000);
 await callback(body(latest(),{billing_credits:1}));assert.equal((await readBridge(env)).balance.value,123);
});
test("app requires session and same-origin for connection actions; callbacks use cap not session",async()=>{
 const app=await loadWorker();const call=(path,{cookie="",origin=BRIDGE_ORIGIN,method="POST",body:input={}}={})=>
  app.fetch(new Request(BRIDGE_ORIGIN+path,{method,headers:{"Content-Type":"application/json",Cookie:cookie,Origin:origin},
   ...(method==="GET"?{}:{body:JSON.stringify(fixtureAuthBody(env,path,input))})}),env,ctx);
 for(const path of ["/api/billing/connect","/api/billing/refresh","/api/billing/disconnect"])
  assert.equal((await call(path)).status,401);
 const login=await call("/auth/setup",{body:{password:"fixture-only-password",confirm_password:"fixture-only-password"}});
 const cookie=login.headers.get("Set-Cookie").split(";")[0];
 assert.equal((await call("/api/billing/connect",{cookie,origin:"https://evil.invalid"})).status,403);
 assert.equal((await call("/api/billing/connect",{cookie})).status,202);await ctx.drain();
 assert.equal((await callback()).status,200);
 for(const path of ["/credits","/api/billing/status"])assert.equal((await call(path,{cookie,method:"GET"})).status,200);
 assert.equal(receipts.length,1);assert.equal((await call("/api/billing/disconnect",{cookie})).status,200);
});

// Deployment approval is independent from the Chat form. Synthetic source only.
const OWNER_SOURCE = "https://api.viktor.com/api/triggers/in/webhook/wh_owner_fixture";
test("deployment pin replaces legacy approval with one exact Viktor source", async()=>{
 env.VIKTOR_BILLING_APPROVED_SOURCE=OWNER_SOURCE;
 assert.equal(approvedSource(OWNER_SOURCE+"?token=fixture",env),true);
 assert.equal(approvedSource(BRIDGE_SOURCE+"?token=fixture",env),false);
 assert.equal((await connect()).status,409);assert.equal(receipts.length,0);
 env.DB.db.prepare("UPDATE router_chat_connection SET url=?").run(OWNER_SOURCE+"?token=fixture");
 await ready();await callback();
 assert.equal((await readBridge(env)).balance.value,0);
 const serialized=JSON.stringify(await readBridge(env));
 assert.equal(serialized.includes(OWNER_SOURCE),false);
 assert.equal(serialized.includes("token="),false);
});
test("malformed deployment pins fail closed, never fall back to legacy approval",()=>{
 for(const pin of ["",null,123,OWNER_SOURCE+"?token=x",OWNER_SOURCE+"?x=1",
  OWNER_SOURCE+"#x"," "+OWNER_SOURCE,OWNER_SOURCE+"/",OWNER_SOURCE.replace("https:","http:"),
  OWNER_SOURCE.replace("api.viktor.com","api.viktor.com.evil.invalid"),
  OWNER_SOURCE.replace("https://","https://user@"),
  OWNER_SOURCE.replace("/wh_owner_fixture","/wh_x/../wh_owner_fixture")]){
  env.VIKTOR_BILLING_APPROVED_SOURCE=pin;
  assert.equal(approvedSource(BRIDGE_SOURCE+"?token=fixture",env),false);
  assert.equal(approvedSource(OWNER_SOURCE+"?token=fixture",env),false);
 }
});
test("source pin retains token, query, credentials and fragment checks",()=>{
 env.VIKTOR_BILLING_APPROVED_SOURCE=OWNER_SOURCE;
 for(const url of [OWNER_SOURCE,OWNER_SOURCE+"?token=",OWNER_SOURCE+"?token=x&token=y",
  OWNER_SOURCE+"?token=x&extra=y",OWNER_SOURCE+"?token=x#x",
  OWNER_SOURCE.replace("https://","https://user@")+"?token=x",
  OWNER_SOURCE.replace("wh_owner_fixture","wh_different")+"?token=x"]){
  assert.equal(approvedSource(url,env),false);
 }
});
test("changing deployment approval revokes pending callback before any cache read",async()=>{
 await ready();const p=latest(),generation=p.connection_id;
 env.VIKTOR_BILLING_APPROVED_SOURCE=OWNER_SOURCE;
 await callback(body(p),p.callback_url);
 assert.notEqual(env.DB.db.prepare("SELECT generation FROM router_billing_bridge").get().generation,generation);
 assert.equal((await readBridge(env)).balance.value,null);
 assert.equal((await readBridge(env)).bridge.enabled,false);
 assert.equal(receipts.length,1);
});
test("a malformed pin revokes an enabled snapshot and sends no new billing request",async()=>{
 await ready();await callback();
 env.VIKTOR_BILLING_APPROVED_SOURCE="";
 assert.equal((await readBridge(env)).balance.value,null);
 assert.equal((await refresh()).status,409);
 assert.equal(receipts.length,1);
});
