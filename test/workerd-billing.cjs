const {fixtureAuthBody,SETUP_HASH}=require("./owner-fixture.cjs");
// Real workerd + isolated local D1. No production resources/network/account calls.
const assert=require("node:assert/strict"),path=require("node:path");
const {createRequire}=require("node:module");
const deps=createRequire(path.resolve(process.env.WORKERD_TEST_MODULES,"package.json"));
const {Miniflare,convertV4MiniflareOptions}=deps("miniflare"),{build}=deps("esbuild");
const ORIGIN="https://viktor-router.claudeiscool67.workers.dev";
const SOURCE="https://api.viktor.com/api/triggers/in/webhook/wh_owner_fixture?token=synthetic-only";
(async()=>{
 const bundled=await build({entryPoints:[path.join(__dirname,"..","worker.js")],bundle:true,write:false,format:"esm",platform:"neutral",loader:{".html":"text"}});
 const receipts=[],unexpected=[];let cookie="",status=202;
 const mf=new Miniflare(convertV4MiniflareOptions({
  modules:true,script:bundled.outputFiles[0].text,compatibilityDate:"2026-12-13",d1Databases:["DB"],
  bindings:{ROUTER_OWNER_SETUP_KEY_SHA256:SETUP_HASH,VIKTOR_BILLING_APPROVED_SOURCE:SOURCE.split("?")[0]},
  outboundService:async request=>{
   if(request.url!==SOURCE || request.method!=="POST"){unexpected.push(new URL(request.url).hostname);return new Response(null,{status:502});}
   receipts.push(await request.json());
   return new Response(null,{status,headers:status===302?{Location:"https://redirect-canary.invalid/no"}:{}});
  },
 }));
 const call=(route,body,auth=cookie)=>mf.dispatchFetch(route.startsWith("https:")?route:ORIGIN+route,{
  method:body===undefined?"GET":"POST",headers:{"Content-Type":"application/json",Cookie:auth},
  ...(body===undefined?{}:{body:JSON.stringify(fixtureAuthBody({},route,body))}),
 });
 try{
  const login=await call("/auth/setup",{password:"synthetic-workerd-password",confirm_password:"synthetic-workerd-password"},"");
  assert.equal(login.status,200);cookie=login.headers.get("Set-Cookie").split(";")[0];
  assert.equal((await call("/api/billing/connect",{},"")).status,401);
  assert.equal((await call("/api/chat/connection",{url:SOURCE})).status,200);
  // Background dispatch is observed through bounded same-app cache reads.
  for(let i=0;receipts.length===0 && i<20;i++)await call("/credits");
  assert.equal(receipts.length,1);const p=receipts[0];assert.equal(p.model,"router.billing");assert.deepEqual(p.messages,[]);
  const cap=new URL(p.callback_url).searchParams.get("token");
  assert.equal(JSON.stringify(await(await call("/credits")).json()).includes(cap),false);
  const snapshot={request_id:p.job_id,connection_id:p.connection_id,observed_at:new Date().toISOString(),billing_credits:0,top_up_credits:20,reward_credits:3,usage_this_month:7,error:null};
  assert.equal((await call(p.callback_url,snapshot,"")).status,200);
  const c=await(await call("/credits")).json();assert.equal(c.balance.value,0);assert.equal(c.pools.top_up.value,20);assert.equal(c.pools.reward.value,3);assert.equal(c.usage.period,"this_month");
  assert.equal((await(await call(p.callback_url,{...snapshot,billing_credits:999},"")).json()).duplicate,true);
  for(let i=0;i<3;i++)await call("/credits");assert.equal(receipts.length,1);
  await call("/api/billing/disconnect",{});assert.equal((await(await call("/credits")).json()).balance.value,null);
  // Redirect must be refused; capability never follows the Location.
  status=302;await call("/api/billing/connect",{});
  for(let i=0;i<20;i++){const c=await(await call("/credits")).json();if(c.bridge.status==="error")break;}
  assert.equal((await(await call("/credits")).json()).bridge.status,"error");
  assert.deepEqual(unexpected,[]);
  console.log("PASS actual workerd keyless save/dispatch/callback/zero/pools/cache/revoke/redirect; isolated D1, no external calls");
 }finally{await mf.dispose();}
})().catch(e=>{console.error(e);process.exitCode=1});
