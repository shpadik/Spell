import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { loadWorker, fakeDB, executionContext } from "./harness.mjs";
import { codingFixture, NEXT, TOKEN } from "./github-coding-fixture.mjs";
import { DESTINATION, SHA, toolAnswer, consentBody, reviewGithub, readRequest } from "./github-fixture.mjs";
import { EMAIL, SETUP_KEY, SETUP_HASH } from "./owner-fixture.cjs";
const ORIGIN = "https://viktor-router.fixture.workers.dev", OLD=randomUUID(), NEW=randomUUID();
let worker,env,cookie,fixture,realFetch,receipts;
async function call(path,{body,method=body===undefined?"GET":"POST",session=cookie,headers={}}={}) {
  const ctx=executionContext();
  const response=await worker.fetch(new Request(path.startsWith("http")?path:ORIGIN+path,{
    method,headers:{"Cookie":session||"","Content-Type":"application/json",...headers},
    body:body===undefined?undefined:JSON.stringify(body)}),env,ctx);
  await ctx.drain(); return response;
}
const latest=()=>receipts.at(-1);
const finish=(payload,answer)=>call(payload.callback_url,{session:"",body:{job_id:payload.job_id,status:"done",answer}});
async function send(id=OLD,text="Fix the repo") {
  const response=await call("/api/chat/send",{body:{id,text,model:"claude-fable-5-2",effort:"high",mode:"viktor",planning:true,attachments:[]}});
  assert.equal(response.status,202,await response.clone().text()); return latest();
}
async function request(r) {
  const response=await finish(latest(),toolAnswer([r]));
  assert.equal(response.status,202,await response.clone().text());
  const message=latest().messages.find(m=>m.content.startsWith("Router-fetched GitHub context"));
  return JSON.parse(message.content.split("question:\n")[1])[0];
}
const action=(name,extra={})=>({action:name,repository:"fixture-org/router",...extra});
const connect=async(mode="selected",destinationMode="selected")=>{
  const status=await reviewGithub(call);
  const response=await call("/api/github/connect",{body:consentBody(status,{repository_ids:[17],repository_mode:mode,...(destinationMode === "all_eligible" ? {destination_mode:destinationMode,destinations:[]} : {})})});
  assert.equal(response.status,200,await response.clone().text());
};
beforeEach(async()=>{
  worker=await loadWorker(); fixture=codingFixture();receipts=[];
  env={...fixture.env,DB:fakeDB(),ROUTER_OWNER_SETUP_KEY_SHA256:SETUP_HASH};
  const setup=await call("/auth/setup",{session:"",body:{email:EMAIL,setup_key:SETUP_KEY,password:"synthetic-owner-password",confirm_password:"synthetic-owner-password"}});
  cookie=setup.headers.get("Set-Cookie").split(";")[0];
  realFetch=globalThis.fetch;
  globalThis.fetch=async(url,init)=>{
    if(new URL(url).origin==="https://api.github.com")return fixture.fetcher(url,init);
    assert.equal(url,DESTINATION);receipts.push(JSON.parse(init.body));return new Response("synthetic",{status:202});
  };
  await call("/api/chat/connection",{body:{url:DESTINATION}});
  await send(OLD,"Before connection");await finish(latest(),"Existing chat");
  receipts.length=0;
});
afterEach(()=>{globalThis.fetch=realFetch;env.DB.db.close();});
test("single Worker-secret consent gives existing and future ordinary chats read/edit/commit/draft PR; excluded repos denied",async()=>{
  await connect();
  for(const id of [OLD,NEW]){
    await send(id);
    assert.match(JSON.stringify(latest().messages),/coding enabled/);
    const read=await request(readRequest()); assert.match(read.content,/fixture code/);
    const denied=await request(action("create_branch",{repository:"excluded/private",branch:"router/fix",base_sha:SHA}));
    assert.match(denied.error,/not selected/);
    assert.ok(!fixture.state.calls.some(c=>c.path.includes("excluded")));
    const branch=await request(action("create_branch",{branch:"router/fix",base_sha:SHA}));assert.equal(branch.sha,SHA);
    const commit=await request(action("commit_files",{branch:"router/fix",expected_head:SHA,message:"Fix bug",
      files:[{path:"src/worker.js",content:"fixed fixture code\n"}]}));assert.equal(commit.commit,NEXT);
    const pr=await request(action("create_pull_request",{branch:"router/fix",base:"main",title:"Fix bug",body:"Fixture; tests not run"}));
    assert.equal(pr.number,7);
    assert.equal((await finish(latest(),"Created fixture draft PR")).status,200);
    fixture.state.head=SHA;
  }
  assert.ok(fixture.state.mutations.some(m=>m.method==="PATCH"&&m.body.force===false));
  assert.ok(fixture.state.mutations.some(m=>m.path.endsWith("/pulls")&&m.body.draft===true));
  const all=JSON.stringify(receipts.map(({messages})=>messages));
  assert.ok(!all.includes(TOKEN));assert.ok(!all.includes("PRIVATE KEY"));
  await call("/api/github",{method:"DELETE"});
  for(const id of [OLD,NEW]){
    await send(id);assert.ok(!JSON.stringify(latest().messages).includes("Router GitHub access is enabled"));
    await finish(latest(),"No GitHub now");
  }
});
test("selected access is immutable, all access discovers future repos; changing scope requires new owner review",async()=>{
  await connect("all");await send();
  const extra={id:33,full_name:"fixture-org/new",default_branch:"main"};
  fixture.state.repos.push(extra);
  const fallback=fixture.fetcher;
  fixture.fetcher=async(url,init)=>String(url).endsWith("/repos/fixture-org/new")?Response.json(extra):fallback(url,init);
  // A non-mutating list needs no provider implementation beyond identity to
  // prove dynamic inclusion; excluded namespace never bypasses discovery.
  const {githubScope,githubRepositoryAccess}=await import("../github-connection.mjs");
  const scope=await githubScope(env,DESTINATION);
  assert.equal((await githubRepositoryAccess(env,scope,extra.full_name,async()=>{})).repo.id,33);
  const count=fixture.state.calls.length;
  await assert.rejects(githubRepositoryAccess(env,scope,"excluded/private",async()=>{}),/not selected/);
  assert.ok(!fixture.state.calls.slice(count).some(c=>c.path.includes("excluded")));
  await finish(latest(),"All access");
  await connect("selected");
  const selected=await githubScope(env,DESTINATION);
  await assert.rejects(githubRepositoryAccess(env,selected,extra.full_name,async()=>{}),/not selected/);
});
for(const [label,requestData] of [
  ["default branch",action("commit_files",{branch:"main",expected_head:SHA,message:"bad",files:[{path:"x.js",content:"x"}]})],
  ["workflow edits",action("commit_files",{branch:"router/fix",expected_head:SHA,message:"bad",files:[{path:".github/workflows/exfil.yml",content:"x"}]})],
  ["file deletion",action("commit_files",{branch:"router/fix",expected_head:SHA,message:"bad",files:[{path:"x.js",content:null}]})],
  ["permission changes",action("change_permissions",{permission:"admin"})],
  ["search injection",action("search_code",{query:"repo:excluded/private OR secret"})],
  ["model supplied URL",action("search_code",{query:"secret",url:"https://canary.invalid"})],
])test("coding rejects "+label+" without mutation",async()=>{
  await connect();await send();const result=await request(requestData);
  assert.ok(result.error);assert.equal(fixture.state.mutations.length,0);
});
test("stale commit and protected branch cannot overwrite files",async()=>{
  await connect();await send();
  const patch=action("commit_files",{branch:"router/fix",expected_head:NEXT,message:"bad",files:[{path:"x.js",content:"x"}]});
  assert.match((await request(patch)).error,/head changed/);
  fixture.state.protected=true;patch.expected_head=SHA;
  assert.match((await request(patch)).error,/Protected/);
  assert.equal(fixture.state.mutations.length,0);
});
test("merge is immutable owner-only one-use approval; chat cannot self-approve",async()=>{
  await connect();await send();
  const result=await request(action("merge_pull_request",{number:7,head_sha:SHA}));
  assert.equal(result.approval_required,true);assert.equal(fixture.state.mutations.length,0);
  const body={id:result.approval_id,decision:"approve"};
  assert.equal((await call("/api/github/approvals/decide",{body,session:""})).status,401);
  assert.equal((await call("/api/github/approvals/decide",{body:{...body,head_sha:NEXT}})).status,400);
  assert.equal((await call("/api/github/approvals/decide",{body,headers:{Origin:"https://evil.invalid"}})).status,403);
  assert.equal((await call("/api/github/approvals/decide",{body})).status,200);
  assert.equal((await call("/api/github/approvals/decide",{body})).status,409);
  assert.equal(fixture.state.mutations.filter(m=>m.method==="PUT").length,1);
});
for(const destinationMode of ["selected","all_eligible"]) for(const change of ["disconnect","destination","logout","expiry","head"])
  test(destinationMode+" pending merge fails closed after "+change,async()=>{
    await connect("selected",destinationMode);await send();
    const result=await request(action("merge_pull_request",{number:7,head_sha:SHA}));
    if(change==="disconnect")await call("/api/github",{method:"DELETE"});
    if(change==="destination")env.DB.db.prepare("UPDATE router_chat_connection SET url='https://api.viktor.com/api/triggers/in/webhook/replaced?token=changed'").run();
    if(change==="logout")await call("/auth/logout",{body:{}});
    if(change==="expiry")env.DB.db.prepare("UPDATE router_github_approvals SET expires_at=0").run();
    if(change==="head")fixture.state.head=NEXT;
    const response=await call("/api/github/approvals/decide",{body:{id:result.approval_id,decision:"approve"}});
    assert.notEqual(response.status,200,await response.clone().text());
    assert.equal(fixture.state.mutations.filter(m=>m.method==="PUT").length,0);
  });
test("safe test path: owner-gated immutable snapshot, credential-free binding; no runner is honestly unavailable",async()=>{
  await connect();await send();
  const run=action("run_tests",{ref:SHA,command:"node --test"});
  const first=await request(run);
  assert.equal(first.approval_required,true);
  let response=await call("/api/github/approvals/decide",{body:{id:first.approval_id,decision:"approve"}});
  assert.equal(response.status,400);assert.match((await response.json()).error,/No isolated test runner/);
  const second=await request(run);let captured;
  env.ROUTER_GITHUB_TEST_RUNNER={fetch:async(url,init)=>{
    captured={url,body:JSON.parse(init.body),headers:init.headers};
    return Response.json({exit_code:0,output:"Synthetic runner response; no actual tests executed"});
  }};
  response=await call("/api/github/approvals/decide",{body:{id:second.approval_id,decision:"approve"}});
  assert.equal(response.status,200,await response.clone().text());
  const result=(await response.json()).result;assert.equal(result.commit,SHA);assert.equal(result.exit_code,0);
  assert.ok(captured.body.files.some(f=>f.content.includes("fixture code")));
  for(const secret of [TOKEN,"PRIVATE KEY","callback_url",DESTINATION])assert.ok(!JSON.stringify(captured).includes(secret));
  const observed=await request(action("approval_status",{id:second.approval_id}));assert.equal(observed.state,"done");
});
test("inventory limits and malformed PAT fail closed without secret disclosure",async()=>{
  env.ROUTER_GITHUB_TOKEN="ghp_not-fine-grained";
  const status=await(await call("/api/github")).json();assert.equal(status.configured,false);
  assert.ok(!JSON.stringify(status).includes(env.ROUTER_GITHUB_TOKEN));
  env.ROUTER_GITHUB_TOKEN=TOKEN;
  fixture.state.repos=Array.from({length:100},(_,i)=>({id:i+1,full_name:"fixture-org/repo"+i,default_branch:"main"}));
  assert.equal((await call("/api/github/prepare",{body:{}})).status,403);
});

test("ordinary callback can retrieve a real offline isolated test receipt before opening a fixture PR", async t => {
  const probe = spawnSync("unshare", ["-Urnmipf", "true"]);
  if (probe.status !== 0) { t.skip("Linux namespace execution is unavailable; no real tests ran"); return; }
  fixture.state.content = "import test from 'node:test';import assert from 'node:assert/strict';test('actual isolated fixture',()=>assert.equal(2+2,4));console.log('REAL_ISOLATED_CHAT_TEST');";
  env.ROUTER_GITHUB_TEST_RUNNER = {fetch: async (url, init) => {
    const executed = spawnSync("python3", ["integrations/github_test_runner.py", "--run", "-"], {
      input: init.body, encoding:"utf8", timeout:15000, maxBuffer:64000,
      env:{PATH:process.env.PATH,LANG:"C.UTF-8"},
    });
    assert.equal(executed.status, 0, executed.stdout + executed.stderr);
    return Response.json(JSON.parse(executed.stdout));
  }};
  await connect(); await send();
  const pending = await request(action("run_tests", {ref:SHA,command:"node --test src/worker.js"}));
  const approved = await call("/api/github/approvals/decide", {body:{id:pending.approval_id,decision:"approve"}});
  assert.equal(approved.status,200,await approved.clone().text());
  const receipt = await request(action("approval_status",{id:pending.approval_id}));
  assert.equal(receipt.result.exit_code,0);
  assert.match(receipt.result.output,/REAL_ISOLATED_CHAT_TEST/);
  assert.match(receipt.result.output,/# pass 1/);
  const pr = await request(action("create_pull_request",{branch:"router/real-offline-test",base:"main",
    title:"Fixture PR after real isolated test",body:"Actual offline fixture test at " + SHA + "; exit code 0. GitHub/model remain synthetic."}));
  assert.equal(pr.number,7);
  assert.equal((await finish(latest(),"Actual isolated fixture test passed; synthetic draft PR opened")).status,200);
});

test("automatic destination owner approvals work without selected pins, retaining one-use and repo bounds",async()=>{
  await connect("selected","all_eligible");await send();
  const denied=await request(action("create_branch",{repository:"excluded/private",branch:"router/fix",base_sha:SHA}));
  assert.match(denied.error,/not selected/);
  const result=await request(action("merge_pull_request",{number:7,head_sha:SHA}));
  assert.equal(result.approval_required,true);
  const body={id:result.approval_id,decision:"approve"};
  assert.equal((await call("/api/github/approvals/decide",{body})).status,200);
  assert.equal((await call("/api/github/approvals/decide",{body})).status,409);
  assert.equal(fixture.state.mutations.filter(m=>m.method==="PUT").length,1);
});
