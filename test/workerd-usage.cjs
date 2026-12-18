const {fixtureAuthBody,SETUP_HASH}=require("./owner-fixture.cjs");
// Actual workerd and local D1; invented sources, no real billing/network calls.
const assert=require("node:assert/strict"),path=require("node:path");
const {createRequire}=require("node:module");
const deps=createRequire(path.resolve(process.env.WORKERD_TEST_MODULES,"package.json"));
const {Miniflare,convertV4MiniflareOptions}=deps("miniflare"),{build}=deps("esbuild");
const ORIGIN="https://viktor-router.claudeiscool67.workers.dev";
(async()=>{
 const month=new Date().toISOString().slice(0,7),sources=["one","two"].map(id=>({
  id,label:"Synthetic "+id,workspace_id:"verified-"+id,owner_approved:true,
  webhook_url:`https://api.viktor.com/api/triggers/in/webhook/wh_runtime_${id}?token=synthetic`,
  budget:id==="one"?{month,credits:10000}:null
 }));
 const bundle=await build({entryPoints:[path.join(__dirname,"..","worker.js")],bundle:true,write:false,format:"esm",platform:"neutral",loader:{".html":"text"}});
 const receipts=[],unexpected=[];
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0].text,
  compatibilityDate:"2026-12-13",d1Databases:["DB"],bindings:{ROUTER_OWNER_SETUP_KEY_SHA256:SETUP_HASH,VIKTOR_USAGE_SOURCES:JSON.stringify(sources)},
  outboundService:async request=>{
   if(!sources.some(s=>s.webhook_url===request.url)){unexpected.push(new URL(request.url).hostname);return new Response(null,{status:502});}
   receipts.push(await request.json());return new Response(null,{status:202});
  }}));
 let cookie="";
 const call=(route,body,auth=cookie)=>mf.dispatchFetch(route.startsWith("https:")?route:ORIGIN+route,{
  method:body===undefined?"GET":"POST",headers:{Cookie:auth,"Content-Type":"application/json"},
  ...(body===undefined?{}:{body:JSON.stringify(fixtureAuthBody({},route,body))})});
 try{
  assert.equal((await call("/api/usage")).status,401);
  const login=await call("/auth/setup",{password:"synthetic-password",confirm_password:"synthetic-password"});
  cookie=login.headers.get("Set-Cookie").split(";")[0];
  assert.equal((await call("/api/usage/refresh",{})).status,202);
  for(let i=0;receipts.length<2&&i<30;i++)await call("/api/usage");
  assert.equal(receipts.length,2);
  for(const p of receipts){
   assert.equal(p.kind,"router.usage.request.v1");
   assert.equal((await call(p.callback_url,{request_id:p.request_id,source_id:p.source_id,
    workspace_id:p.workspace_id,month:p.period.month,timezone:"UTC",observed_at:new Date().toISOString(),used_credits:5000,error:null},"")).status,200);
  }
  const report=await(await call("/api/usage")).json();
  assert.equal(report.summary.used,10000);assert.equal(report.summary.total,10000000);assert.equal(report.summary.percent,0.1);
  assert.deepEqual(report.sources.map(s=>s.percent),[50,null]);
  assert.equal(report.sources.length,2);assert.equal(report.summary.status,"current");
  assert.equal(JSON.stringify(report).includes("token="),false);assert.deepEqual(unexpected,[]);
  console.log("PASS actual workerd: independent 10m target, nullable row budgets, capability callbacks and private cache; local D1 only");
 }finally{await mf.dispose();}
})().catch(e=>{console.error(e.stack);process.exitCode=1});
