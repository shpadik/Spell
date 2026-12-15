// Real Workers runtime + local D1, synthetic webhook service only.
const assert=require("node:assert/strict");
const {createFixture,DESTINATION,PASSWORD}=require("./workerd-chat.cjs");
const gh="https://github.com/login/oauth/select_account?redirect_uri=https%3A%2F%2Fapi.viktor.com%2Foauth%2Fgithub&client_id=fixture";
async function eventually(read,predicate){
  const deadline=Date.now()+5000;
  do{const value=await read();if(predicate(value))return value;await new Promise(r=>setTimeout(r,25));}while(Date.now()<deadline);
  assert.fail("Synthetic workerd integration did not settle");
}
(async()=>{
 const {mf,state,call}=await createFixture();
 try {
  const auth=await call("/auth/setup",{cookie:"",body:{password:PASSWORD,confirm_password:PASSWORD}});
  state.cookie=auth.headers.get("Set-Cookie").split(";")[0];
  assert.equal((await call("/api/chat/connection",{body:{url:DESTINATION}})).status,200);
  const read=async()=> (await(await call("/api/integrations")).json()).endpoints[0].integrations;
  assert.equal((await read()).github.status,"disconnected");
  const started=await call("/api/integrations/primary/github/connect",{body:{}});
  assert.equal(started.status,202);const setup=await started.json();
  await eventually(()=>state.receipts,p=>p.length===1);
  const payload=state.receipts[0];assert.equal(payload.job_id,setup.job_id);
  const duplicate=await call("/api/integrations/primary/github/connect",{body:{}});
  assert.equal((await duplicate.json()).job_id,setup.job_id);assert.equal(state.receipts.length,1);
  const callback=await call(payload.callback_url,{cookie:"",body:{job_id:payload.job_id,status:"done",
    answer:gh+"\n"+DESTINATION+"\n"+payload.callback_url,reasoning:payload.callback_url,plan:DESTINATION}});
  assert.equal(callback.status,200);
  assert.equal((await read()).github.setup_url,gh);
  const thread=await(await call("/api/chat/threads/"+setup.chat_id)).text();
  for(const secret of [DESTINATION,payload.callback_url,new URL(payload.callback_url).searchParams.get("token"),"synthetic-only"])
    assert.equal(thread.includes(secret),false);
  assert.equal((await call("/api/integrations/primary/github/verify",{body:{}})).status,200);
  assert.equal((await read()).github.status,"connected");
  await call("/api/jobs",{body:{prompt:"Synthetic capabilities job",failover_enabled:false}});
  await eventually(()=>state.receipts,p=>p.length===2);
  assert.match(state.receipts[1].messages.at(-1).content,/Workspace integrations active: GitHub\./);
  assert.deepEqual(state.unexpected,[]);
  console.log("PASS workerd integrations: idempotent migration, native dispatch/coalescing, safe callback/card metadata, explicit verify and endpoint capabilities; local D1 only");
 } finally {await mf.dispose();}
})().catch(e=>{console.error(e);process.exitCode=1;});
