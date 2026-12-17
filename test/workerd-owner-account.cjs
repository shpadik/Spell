// Real workerd/D1; only invented credentials, synthetic destination and capability callback.
const assert=require("node:assert/strict"),{createFixture}=require("./workerd-chat.cjs");
const {EMAIL,SETUP_HASH}=require("./owner-fixture.cjs");
(async()=>{
 const origin="https://viktor-router.claudeiscool67.workers.dev",destination="https://api.viktor.com/api/triggers/in/webhook/wh_private_fixture?token=synthetic-only";
 const source={endpoint_id:"primary",source_id:"fixture-owner",source_url:destination.split("?")[0],owner_approved:true,providers:{github:{actions:["list_pull_requests"],resources:[{id:"repo",repository:"fixture-org/router"}]}}};
 const {mf,state,call}=await createFixture({origin,destination,bindings:{ROUTER_OWNER_SETUP_KEY_SHA256:SETUP_HASH,ROUTER_INTEGRATION_SOURCES:JSON.stringify([source])}});
 try{
  const setup=await call("/auth/setup",{body:{password:"fixture-owner-password",confirm_password:"fixture-owner-password",display_name:"Fixture Owner"}});assert.equal(setup.status,200);state.cookie=setup.headers.get("Set-Cookie").split(";")[0];
  assert.equal((await(await call("/api/integrations")).json()).owner_unlocked,true,"no second key");
  assert.equal((await call("/auth/login",{body:{email:"wrong@example.invalid",password:"fixture-owner-password"}})).status,401);
  assert.equal((await call("/auth/profile",{body:{display_name:"Anne-Marie"}})).status,200);
  assert.equal((await call("/api/chat/connection",{body:{url:destination}})).status,200);
  assert.equal((await call("/api/integrations/primary/github/run",{body:{resource_id:"repo",action:"list_pull_requests"}})).status,202);
  const until=Date.now()+5000;while(!state.receipts.length&&Date.now()<until)await new Promise(r=>setTimeout(r,20));
  assert.equal(state.receipts.length,1);const p=state.receipts[0];
  assert.equal((await call(p.callback_url,{cookie:"",body:{request_id:p.request_id,source_id:p.source_id,endpoint_id:p.endpoint_id,provider:p.provider,resource_id:p.resource_id,action:p.action,status:"connected",observed_at:Date.now(),result:{repository:"fixture-org/router",pull_requests:[]},error:null}})).status,200);
  assert.equal((await(await call("/auth/status")).json()).account.email,EMAIL);
  const old=state.cookie;await call("/auth/logout",{body:{}});assert.equal((await call("/api/integrations",{cookie:old})).status,401);
  assert.deepEqual(state.unexpected,[]);console.log("PASS workerd native owner: private setup, email identity, editable name, scoped provider read without second key, independent callback, revocation; synthetic only");
 }finally{await mf.dispose();}
})().catch(e=>{console.error(e);process.exitCode=1;});
