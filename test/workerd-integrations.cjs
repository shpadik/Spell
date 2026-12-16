// Actual workerd + local D1. All traffic terminates in a synthetic service.
const assert=require("node:assert/strict"),{createHash}=require("node:crypto");
const {createFixture,PASSWORD}=require("./workerd-chat.cjs");
const KEY="fixture-owner-only-key-with-32-bytes-minimum";
const ORIGIN="https://viktor-router.claudeiscool67.workers.dev";
const DESTINATION="https://api.viktor.com/api/triggers/in/webhook/wh_integrations_fixture?token=synthetic-only";
const SOURCE={endpoint_id:"primary",source_id:"fixture-source",source_url:DESTINATION.split("?")[0],owner_approved:true,
  providers:{github:{resources:[{id:"repo",repository:"fixture-org/router"}]}}};
async function eventually(read,predicate){
  const deadline=Date.now()+5000;
  do{const value=await read();if(predicate(value))return value;await new Promise(r=>setTimeout(r,25));}while(Date.now()<deadline);
  assert.fail("Synthetic workerd check did not settle");
}
(async()=>{
 const {mf,state,call}=await createFixture({origin:ORIGIN,destination:DESTINATION,bindings:{
   ROUTER_INTEGRATIONS_OWNER_KEY_SHA256:createHash("sha256").update(KEY).digest("hex"),
   ROUTER_INTEGRATION_SOURCES:JSON.stringify([SOURCE])}});
 const owner=(path,options={})=>call(path,{...options,headers:{"X-Router-Integration-Key":KEY,...options.headers}});
 try{
  const auth=await call("/auth/setup",{cookie:"",body:{password:PASSWORD,confirm_password:PASSWORD}});
  state.cookie=auth.headers.get("Set-Cookie").split(";")[0];
  assert.equal((await call("/api/chat/connection",{body:{url:DESTINATION}})).status,200);
  assert.equal((await(await call("/api/integrations")).json()).owner_unlocked,false);
  assert.equal((await call("/api/integrations/primary/github/check",{body:{resource_id:"repo"}})).status,403);
  const read=async()=>(await(await owner("/api/integrations")).json()).endpoints[0].integrations.github;
  assert.equal((await owner("/api/integrations/primary/github/check",{body:{resource_id:"repo"}})).status,202);
  await eventually(()=>state.receipts,r=>r.length===1);
  const p=state.receipts[0];assert.equal(p.kind,"router.integration.request.v1");assert.equal(p.messages,undefined);
  assert.equal((await owner("/api/integrations/primary/github/check",{body:{resource_id:"repo"}})).status,202);
  assert.equal(state.receipts.length,1);
  const body={request_id:p.request_id,source_id:p.source_id,endpoint_id:p.endpoint_id,provider:p.provider,resource_id:p.resource_id,
    status:"connected",observed_at:Date.now(),result:{repository:"fixture-org/router",default_branch:"main",open_issues:7,archived:false,private:true},error:null};
  assert.equal((await call(p.callback_url,{cookie:"",body:{...body,result:"connected"}})).status,400);
  assert.equal((await call(p.callback_url,{cookie:"",body})).status,200);
  assert.equal((await read()).status,"connected");assert.equal((await read()).result.open_issues,7);
  assert.equal((await call(p.callback_url,{cookie:"",body})).status,200);
  const text=JSON.stringify(await read());assert.ok(!text.includes("synthetic-only"));assert.ok(!text.includes(KEY));
  await owner("/api/integrations/primary/github",{method:"DELETE",body:{}});
  assert.equal((await call(p.callback_url,{cookie:"",body})).status,401);
  // A redirect is a failed single delivery, never followed.
  state.status=307;await owner("/api/integrations/primary/github/check",{body:{resource_id:"repo"}});
  await eventually(read,r=>r.status==="error");assert.equal(state.receipts.length,2);
  assert.deepEqual(state.unexpected,[]);
  console.log("PASS workerd integrations: owner gate, typed scoped request/result, coalescing, invalid result rejection, one-use callback, reset and redirect isolation; synthetic only");
 }finally{await mf.dispose();}
})().catch(e=>{console.error(e);process.exitCode=1;});
