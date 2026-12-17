// Actual workerd/D1; provider/model responses are invented, not live.
const assert=require("node:assert/strict"),{randomUUID}=require("node:crypto");
const {createFixture}=require("./workerd-chat.cjs");
(async()=>{
  const {codingFixture,NEXT}=await import("./github-coding-fixture.mjs");
  const {DESTINATION,SHA,toolAnswer,readRequest,reviewGithub,consentBody}=await import("./github-fixture.mjs");
  const github=codingFixture();
  const {mf,state,call}=await createFixture({bindings:github.env,destination:DESTINATION,
    outbound:async request=>github.fetcher(request.url,{method:request.method,
      headers:{Authorization:request.headers.get("Authorization")},redirect:"manual",
      ...(!["GET","HEAD"].includes(request.method)?{body:await request.text()}:{})})});
  async function until(read,predicate){const deadline=Date.now()+7000;do{
    const value=await read();if(predicate(value))return value;await new Promise(r=>setTimeout(r,20));
  }while(Date.now()<deadline);assert.fail("Fixture did not settle");}
  const finish=(payload,answer)=>call(payload.callback_url,{cookie:"",body:{job_id:payload.job_id,status:"done",answer}});
  const send=async id=>{
    const response=await call("/api/chat/send",{body:{id,text:"Fix fixture",model:"claude-fable-5-2",effort:"high",mode:"viktor",planning:true,attachments:[]}});
    assert.equal(response.status,202);const job=(await response.json()).job_id;
    await until(async()=>(await(await call("/api/chat/jobs/"+job)).json()).job,j=>j.status==="waiting");return state.receipts.at(-1);
  };
  async function request(value){
    const count=state.receipts.length;
    assert.equal((await finish(state.receipts.at(-1),toolAnswer([value]))).status,202);
    await until(async()=>state.receipts,rows=>rows.length>count);
    const context=state.receipts.at(-1).messages.find(m=>m.content.startsWith("Router-fetched"));
    return JSON.parse(context.content.split("question:\n")[1])[0];
  }
  const action=(name,extra={})=>({action:name,repository:"fixture-org/router",...extra});
  try{
    const setup=await call("/auth/setup",{body:{password:"fixture-coding-password",confirm_password:"fixture-coding-password"}});
    state.cookie=setup.headers.get("Set-Cookie").split(";")[0];
    await call("/api/chat/connection",{body:{url:DESTINATION}});
    const old=randomUUID(),future=randomUUID();
    await send(old);await finish(state.receipts.at(-1),"Before GitHub");
    const review=await reviewGithub(call);
    assert.equal(review.coding_enabled,true);
    assert.equal((await call("/api/github/connect",{body:consentBody(review,{repository_mode:"selected"})})).status,200);
    for(const id of [old,future]){
      await send(id);assert.match(JSON.stringify(state.receipts.at(-1).messages),/coding enabled/);
      assert.match((await request(readRequest())).content,/fixture code/);
      assert.match((await request(action("create_branch",{repository:"excluded/private",branch:"router/fix",base_sha:SHA}))).error,/not selected/);
      await request(action("create_branch",{branch:"router/fix",base_sha:SHA}));
      const commit=await request(action("commit_files",{branch:"router/fix",expected_head:SHA,message:"Fix fixture",
        files:[{path:"src/worker.js",content:"fixed fixture code\n"}]}));assert.equal(commit.commit,NEXT);
      const merge=await request(action("merge_pull_request",{number:7,head_sha:NEXT}));
      assert.equal(merge.approval_required,true);
      assert.equal(github.state.mutations.filter(m=>m.method==="PUT").length,id===old?0:1);
      assert.equal((await call("/api/github/approvals/decide",{body:{id:merge.approval_id,decision:"approve"}})).status,200);
      assert.equal((await call("/api/github/approvals/decide",{body:{id:merge.approval_id,decision:"approve"}})).status,409);
      await finish(state.receipts.at(-1),"Fixture coding completed");github.state.head=SHA;
    }
    assert.ok(!github.state.calls.some(c=>c.path.includes("/repos/excluded")));
    assert.ok(!JSON.stringify(state.receipts.map(p=>p.messages)).includes("github_pat_"));
    await call("/api/github",{method:"DELETE"});
    for(const id of [old,future]){
      await send(id);assert.ok(!JSON.stringify(state.receipts.at(-1).messages).includes("Router GitHub access is enabled"));
      await finish(state.receipts.at(-1),"Disconnected");
    }
    console.log("PASS actual workerd coding: existing/new ordinary callback reads, excluded repo denied, branch+commit+non-force push, owner-only one-use merge, credential non-disclosure and disconnect. Synthetic providers/model only.");
  }finally{await mf.dispose();}
})().catch(error=>{console.error(error);process.exitCode=1});
