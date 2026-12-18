import { fixtureAuthBody } from "./owner-fixture.cjs";
// Every workspace, budget, capability and webhook credential is invented.
import {test,beforeEach,afterEach} from "node:test";
import assert from "node:assert/strict";
import {fakeDB,executionContext,loadWorker} from "./harness.mjs";
import {BRIDGE_ORIGIN} from "../keyless-billing.mjs";
import {usagePeriod,readWorkspaceUsage,refreshWorkspaceUsage,workspaceUsageCallback} from "../workspace-usage.mjs";
let env,ctx,receipts,originalFetch,originalNow,now;
const source=(id,credits=16000)=>({id,label:"Workspace "+id,workspace_id:"verified-"+id,
  webhook_url:`https://api.viktor.com/api/triggers/in/webhook/wh_fixture_${id}?token=synthetic`,
  owner_approved:true,budget:{month:"2026-12",credits}});
const configure=rows=>env.VIKTOR_USAGE_SOURCES=JSON.stringify(rows);
beforeEach(()=>{
  now=Date.parse("2026-12-16T22:00:00Z");originalNow=Date.now;Date.now=()=>now;
  env={DB:fakeDB()};ctx=executionContext();receipts=[];configure([source("a"),source("b")]);
  originalFetch=globalThis.fetch;globalThis.fetch=async(url,init)=>{receipts.push({url,payload:JSON.parse(init.body)});return new Response(null,{status:202});};
});
afterEach(async()=>{await ctx.drain();globalThis.fetch=originalFetch;Date.now=originalNow;});
const refresh=()=>refreshWorkspaceUsage(env,new URL(BRIDGE_ORIGIN),ctx);
const snapshot=(index=0,extra={})=>{
  const p=receipts[index].payload;
  return {request_id:p.request_id,source_id:p.source_id,workspace_id:p.workspace_id,month:p.period.month,
    timezone:"UTC",observed_at:new Date(now).toISOString(),used_credits:8000,error:null,...extra};
};
const callback=(index=0,extra={},target=receipts[index].payload.callback_url,headers={"Content-Type":"application/json"})=>
  workspaceUsageCallback(new Request(target,{method:"POST",headers,body:JSON.stringify(snapshot(index,extra))}),env,new URL(target));
async function requested(){assert.equal((await refresh()).status,202);await ctx.drain();}
test("no sources means no fabricated overall or network; unapproved labels remain private",async()=>{
  configure([{...source("secret"),owner_approved:false}]);
  const result=await readWorkspaceUsage(env);assert.equal(result.sources.length,0);assert.equal(result.summary.used,null);
  assert.equal(result.summary.known_used,null);
  assert.equal(result.summary.total,10000000);assert.equal(result.summary.percent,null);
  assert.equal(JSON.stringify(result).includes("secret"),false);await requested();assert.equal(receipts.length,0);
});
test("overall uses the independent monthly target while row budgets retain their own percentages",async()=>{
  configure([source("a",10000),source("b",30000)]);await requested();
  await callback(0,{used_credits:5000});await callback(1,{used_credits:6000});
  const result=await readWorkspaceUsage(env);
  assert.equal(result.summary.used,11000);assert.equal(result.summary.total,10000000);
  assert.ok(Math.abs(result.summary.percent-0.11)<1e-10,"0.11% of overall target, not summed budgets");
  assert.deepEqual(result.sources.map(s=>s.percent),[50,20]);
  assert.equal(result.summary.status,"current");assert.equal(result.summary.denominator,"reporting_target");
  const serialized=JSON.stringify(result);for(const secret of ["verified-a","webhook","token=","callback_url"])assert.equal(serialized.includes(secret),false);
});
test("partial sources never display a complete total or guessed percentage",async()=>{
  await requested();assert.equal((await readWorkspaceUsage(env)).summary.known_used,null);await callback(0);
  const s=(await readWorkspaceUsage(env)).summary;
  assert.equal(s.used,null);assert.equal(s.total,10000000);assert.equal(s.percent,null);assert.equal(s.known_used,8000);
  assert.equal(s.reported,1);assert.equal(s.status,"partial");
});
test("missing or wrong-month workspace budgets do not hide complete overall usage",async()=>{
  configure([{...source("a"),budget:null},{...source("b"),budget:{month:"2026-11",credits:32000}}]);
  await requested();await callback(0);await callback(1);
  const result=await readWorkspaceUsage(env);
  assert.equal(result.summary.used,16000);assert.equal(result.summary.total,10000000);
  assert.equal(result.summary.percent,0.16);assert.equal(result.summary.status,"current");
  assert.ok(result.sources.every(s=>s.total===null&&s.percent===null));
});
test("zero budget, zero usage and over-budget retain exact values without fake percentages",async()=>{
  configure([source("a",0),source("b",1)]);await requested();
  await callback(0,{used_credits:0});await callback(1,{used_credits:2});
  const result=await readWorkspaceUsage(env);assert.equal(result.sources[0].used,0);assert.equal(result.sources[0].percent,null);
  assert.equal(result.sources[1].percent,200);
  assert.ok(Math.abs(result.summary.percent-0.00002)<1e-12);
});
test("monthly target is configurable and invalid values are unavailable, never silently replaced",async()=>{
  for(const target of ["1","25000000",String(Number.MAX_SAFE_INTEGER)]){
    env.VIKTOR_USAGE_MONTHLY_TARGET=target;
    const report=await readWorkspaceUsage(env);
    assert.equal(report.summary.total,Number(target));assert.equal(report.target_configuration_error,false);
  }
  for(const target of ["","0","-1","1.5","1e7"," 10","private-target-invalid","Infinity",
    "9007199254740992",10000000,null,true]){
    env.VIKTOR_USAGE_MONTHLY_TARGET=target;
    const report=await readWorkspaceUsage(env);
    assert.equal(report.summary.total,null);assert.equal(report.summary.percent,null);
    assert.equal(report.target_configuration_error,true);assert.equal(report.configuration_error,false);
    assert.equal(JSON.stringify(report).includes("private-target-invalid"),false);
  }
  assert.equal(receipts.length,0);
});
test("zero and tiny measured usage remain exact without fabricating unknown observations",async()=>{
  await requested();await callback(0,{used_credits:0});await callback(1,{used_credits:1});
  const report=await readWorkspaceUsage(env);
  assert.equal(report.summary.used,1);assert.equal(report.summary.total,10000000);
  assert.ok(Math.abs(report.summary.percent-0.00001)<1e-15);assert.ok(report.summary.percent>0);
  assert.equal(report.sources[0].percent,0);
});
test("passing the target does not reject snapshots or cap measured usage",async()=>{
  await requested();await callback(0,{used_credits:12000000});await callback(1,{used_credits:8000000});
  const report=await readWorkspaceUsage(env);
  assert.equal(report.summary.used,20000000);assert.equal(report.summary.total,10000000);
  assert.equal(report.summary.percent,200);assert.equal(report.summary.status,"current");
  now+=31000;await requested();assert.equal(receipts.length,4);
});
test("overflowing workspace budget sum does not affect the independent overall target",async()=>{
  configure([source("a",Number.MAX_SAFE_INTEGER),source("b",Number.MAX_SAFE_INTEGER)]);
  await requested();await callback(0,{used_credits:1});await callback(1,{used_credits:2});
  const report=await readWorkspaceUsage(env);
  assert.equal(report.summary.used,3);assert.equal(report.summary.total,10000000);
  assert.equal(report.summary.status,"current");
});
test("duplicate verified workspaces, source IDs or inbound hooks fail the whole registry closed",async()=>{
  for(const row of [{...source("b"),workspace_id:"verified-a"},{...source("b"),id:"a"},
    {...source("b"),webhook_url:source("a").webhook_url}]){
    configure([source("a"),row]);assert.equal((await readWorkspaceUsage(env)).configuration_error,true);
    assert.equal((await refresh()).status,409);
  }
  assert.equal(receipts.length,0);
});
test("invalid config and arbitrary credential destinations never qualify",async()=>{
  for(const value of ["not-json","{}",JSON.stringify([{...source("a"),webhook_url:"https://evil.invalid/?token=x"}]),
    JSON.stringify([{...source("a"),budget:{month:"2026-12",credits:-1}}]),
    JSON.stringify([{...source("a"),workspace_id:123}])]){
    env.VIKTOR_USAGE_SOURCES=value;assert.equal((await refresh()).status,409);
  }assert.equal(receipts.length,0);
});
test("private URL, callback, digest or source-token display fields fail closed without disclosure",async()=>{
  for(const value of [source("a").webhook_url,"/api/usage/callback/a/request",
    "Workspace ?token=credential","f".repeat(64),"Workspace synthetic"]){
    configure([{...source("a"),label:value}]);
    const result=await readWorkspaceUsage(env);
    assert.equal(result.configuration_error,true);assert.deepEqual(result.sources,[]);
    assert.equal(JSON.stringify(result).includes(value),false);assert.equal((await refresh()).status,409);
  }
  configure([{...source("a"),label:"Workspace other-source-secret"},
    {...source("b"),webhook_url:source("b").webhook_url.replace("synthetic","other-source-secret")}]);
  assert.equal((await readWorkspaceUsage(env)).configuration_error,true);
  configure([{...source("synthetic"),label:"Workspace A"}]);
  assert.equal((await readWorkspaceUsage(env)).configuration_error,true);
  assert.equal(receipts.length,0);
});
test("reads never refresh; explicit refresh coalesces across tabs",async()=>{
  await requested();await Promise.all([refresh(),refresh(),readWorkspaceUsage(env)]);await ctx.drain();
  assert.equal(receipts.length,2);assert.equal(receipts[0].payload.kind,"router.usage.request.v1");
  assert.equal(Object.hasOwn(receipts[0].payload,"messages"),false);
});
test("concurrent initial refreshes mint only one pending capability per source",async()=>{
  await Promise.all([refresh(),refresh()]);await ctx.drain();assert.equal(receipts.length,2);
  const row=env.DB.db.prepare("SELECT * FROM router_usage_snapshots WHERE id='a'").get();
  const capability=new URL(receipts.find(r=>r.payload.source_id==="a").payload.callback_url).searchParams.get("token");
  assert.equal(row.token_hash.length,64);assert.notEqual(row.token_hash,capability);
});
test("oversized callback bodies are bounded and do not consume a valid capability",async()=>{
  await requested();const target=receipts[0].payload.callback_url;
  const response=await workspaceUsageCallback(new Request(target,{method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({...snapshot(),padding:"x".repeat(4096)})}),env,new URL(target));
  assert.equal(response.status,413);assert.equal((await callback()).status,200);
});
test("concurrent callbacks have at most one accepted snapshot",async()=>{
  await requested();
  await Promise.all([callback(0,{used_credits:123}),callback(0,{used_credits:456})]);
  assert.ok([123,456].includes((await readWorkspaceUsage(env)).sources[0].used));
  assert.equal((await callback(0,{used_credits:999})).status,401);
});
test("wrong origins, tokens, source identity and period fail",async()=>{
  assert.equal((await refreshWorkspaceUsage(env,new URL("https://evil.invalid"),ctx)).status,403);
  await requested();
  const valid=receipts[0].payload.callback_url;
  assert.equal((await callback(0,{},valid.replace(/token=.*/,"token="+"0".repeat(64)))).status,401);
  for(const change of [{workspace_id:"verified-b"},{source_id:"b"},{month:"2026-11"},{timezone:"Europe/London"},
    {used_credits:-1},{used_credits:"0"},{used_credits:1.5},{used_credits:true},{used_credits:Number.MAX_SAFE_INTEGER+1},
    {used_credits:null,error:null},{used_credits:3,error:"usage_unavailable"},{total_credits:16000},
    {observed_at:"2026-12-16T20:00:00Z"}])assert.equal((await callback(0,change)).status,400);
  assert.equal((await callback(0,{},valid,{"Content-Type":"text/plain"})).status,415);
  assert.equal((await readWorkspaceUsage(env)).summary.used,null);
});
test("capabilities expire and a successful callback cannot be replayed",async()=>{
  await requested();await callback(0);
  assert.equal((await callback(0,{used_credits:999})).status,401);
  now+=300001;assert.equal((await callback(1)).status,410);
  assert.equal((await readWorkspaceUsage(env)).sources[0].status,"stale");
});
test("source approval, identity or credentials changed after request invalidate callback and cache",async()=>{
  await requested();await callback(0);
  configure([{...source("a"),workspace_id:"other-account"},source("b")]);
  assert.equal((await readWorkspaceUsage(env)).sources[0].used,null);
  assert.equal((await callback(0)).status,401);
  configure([{...source("b"),owner_approved:false}]);
  assert.equal((await callback(1)).status,401);assert.equal((await readWorkspaceUsage(env)).sources.length,0);
});
test("failed read keeps prior observed data visibly stale, unknown is not zero",async()=>{
  await requested();await callback(0);await callback(1);
  now+=31000;await requested();
  await callback(2,{used_credits:null,error:"usage_unavailable"});
  const row=(await readWorkspaceUsage(env)).sources[0];
  assert.equal(row.used,8000);assert.equal(row.status,"stale");
});
test("month rollover never includes previous-month spend or budget",async()=>{
  await requested();await callback(0);await callback(1);now=Date.parse("2027-01-01T00:00:01Z");
  const result=await readWorkspaceUsage(env);assert.equal(result.summary.used,null);assert.equal(result.summary.total,10000000);
  assert.equal(result.period.month,"2027-01");assert.ok(result.sources.every(s=>s.used===null&&s.total===null));
  assert.equal(usagePeriod(Date.parse("2028-02-15T00:00:00Z")).end,"2028-03-01T00:00:00.000Z");
});
test("sum overflow is unavailable, not an imprecise overall",async()=>{
  configure([source("a",Number.MAX_SAFE_INTEGER),source("b",Number.MAX_SAFE_INTEGER)]);
  await requested();await callback(0,{used_credits:Number.MAX_SAFE_INTEGER});await callback(1,{used_credits:Number.MAX_SAFE_INTEGER});
  const s=(await readWorkspaceUsage(env)).summary;assert.equal(s.used,null);assert.equal(s.total,10000000);assert.equal(s.percent,null);
});
test("redirect response is refused without following, per-source status sanitized",async()=>{
  globalThis.fetch=async()=>new Response(null,{status:302,headers:{Location:"https://evil.invalid"}});
  await requested();assert.ok((await readWorkspaceUsage(env)).sources.every(s=>s.used===null));
});
test("actual app requires private session and same origin for reporting read/refresh",async()=>{
  const app=await loadWorker();
  const call=(path,method="GET",cookie="",origin=BRIDGE_ORIGIN)=>app.fetch(new Request(BRIDGE_ORIGIN+path,{
    method,headers:{Cookie:cookie,Origin:origin,"Content-Type":"application/json"},
    ...(method==="POST"?{body:"{}"}:{})}),env,ctx);
  assert.equal((await call("/api/usage")).status,401);
  const setup=await app.fetch(new Request(BRIDGE_ORIGIN+"/auth/setup",{method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify(fixtureAuthBody(env,"/auth/setup",{password:"synthetic-password",confirm_password:"synthetic-password"}))}),env,ctx);
  const cookie=setup.headers.get("Set-Cookie").split(";")[0];
  assert.equal((await call("/api/usage","GET",cookie,"https://evil.invalid")).status,403);
  assert.equal((await call("/api/usage/refresh","POST",cookie,"https://evil.invalid")).status,403);
  assert.equal((await call("/api/usage","GET",cookie)).status,200);
  assert.equal((await call("/api/usage/refresh","POST",cookie)).status,202);
});
