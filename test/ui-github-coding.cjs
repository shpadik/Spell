// Real mobile product controls, deterministic GitHub/model/runner only.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const {spawn}=require("node:child_process"),path=require("node:path"),fs=require("node:fs"),assert=require("node:assert/strict");
const {fillOwnerCredentials}=require("./owner-fixture.cjs");
const BASE="http://localhost:8817",out=process.env.PROOF_DIR;
const server=spawn(process.execPath,["test/dev-server.mjs"],{cwd:path.join(__dirname,".."),
  env:{...process.env,PORT:"8817",PREVIEW_WORKSPACE:"1",PREVIEW_GITHUB_CODING:"1"},stdio:["ignore","pipe","inherit"]});
const ready=new Promise((resolve,reject)=>{server.stdout.on("data",d=>{if(String(d).includes(BASE))resolve()});server.once("exit",c=>reject(Error("Fixture exited "+c)))});
let browser,page;
async function shot(name){if(out){fs.mkdirSync(out,{recursive:true});await page.screenshot({path:path.join(out,name+".png"),animations:"disabled"})}}
async function settings(){
  if(await page.locator("#openSettings").isVisible())await page.locator("#openSettings").click();
  else{await page.locator("#openHistory").click();await page.locator("#menuSettings").click()}
  await page.locator("#settingsDialog[open]").waitFor();await page.locator("#integrationsTab").click();
  await page.locator("#githubConnection").scrollIntoViewIfNeeded();
}
async function ask(text,expected){const n=await page.locator(".message.assistant").count();await page.locator("#prompt").fill(text);
  await page.locator("#send:not(:disabled)").click();await page.waitForFunction(n=>document.querySelectorAll(".message.assistant").length>n,n);
  assert.match(await page.locator(".message.assistant").last().innerText(),expected);}
async function newChat(){await page.locator("#openHistory").click();await page.locator("#menuNew").click();
  await page.locator("#historyDialog[open]").waitFor({state:"hidden"});}
(async()=>{
  await ready;browser=await chromium.launch({headless:true});
  page=await browser.newPage({viewport:{width:390,height:1000},deviceScaleFactor:2,
    ...(out?{recordVideo:{dir:path.join(out,"video"),size:{width:390,height:1000}}}:{})});
  const errors=[],urls=[];page.on("pageerror",e=>errors.push(e.message));page.on("request",r=>urls.push(r.url()));
  await page.goto(BASE);await page.locator("#unlock:not(:disabled)").waitFor();await fillOwnerCredentials(page);
  await page.locator("#password").fill("fixture-coding-password");await page.locator("#confirmPassword").fill("fixture-coding-password");
  await page.locator("#unlock").click();await page.locator("#makeJob:not(:disabled)").waitFor();
  await ask("Plan a small garden",/Start small/);
  await settings();await page.locator("#githubConnect:not(:disabled)").waitFor();await shot("after-connections-mobile");
  await page.locator("#githubConnect").click();await page.locator("#githubPrepare").click();
  await page.locator("#githubReview:not([hidden])").waitFor();
  assert.equal(await page.locator("#githubAllRepositories").isChecked(),false);
  assert.equal(await page.locator("#githubConsent").isChecked(),false);
  await page.locator("#githubAllRepositories").check();
  assert.equal(await page.locator("#githubConsent").isChecked(),false);
  await shot("all-repositories-explicit-choice");
  await page.locator("#githubAllRepositories").uncheck();
  await page.locator("#githubRepositoryChoices input").first().check();await page.locator("#githubDestinationChoices input:not(:disabled)").first().check();
  for(const width of [320,390,768,1440]){
    await page.setViewportSize({width,height:1000});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false);
    await shot("selected-review-"+width);
  }
  await page.setViewportSize({width:390,height:1000});await page.locator("#githubConsent").check();await page.locator("#githubConfirm").click();
  await page.locator("#githubConnectionState").filter({hasText:"Connected to fixture-owner"}).waitFor();await shot("connected-selected");
  await page.locator("#closeSettings").click();
  // Same saved pre-connection chat, then a genuinely new one. Each can read,
  // branch/edit/commit, is denied excluded repo, and shares disconnect.
  for(const kind of ["existing","new"]){
    if(kind==="new")await newChat();
    await ask("Read src/worker.js in excluded/private",/Access denied.*not selected/s);
    await shot(kind+"-excluded-denied");
    await ask("Find and fix the bug in fixture-org/router, run tests, then open a PR",/Tests have NOT run yet/);
    await shot(kind+"-fix-committed-awaiting-approval");
    await settings();await page.locator("#githubApprovalRefresh").click();
    const approve=page.locator("#githubApprovalList button").filter({hasText:"Approve this exact request"});
    await approve.last().waitFor();await page.locator("#githubApprovals").scrollIntoViewIfNeeded();await shot(kind+"-owner-test-gate");
    page.once("dialog",d=>d.accept());await approve.last().click();
    await page.locator("#githubApprovalList").filter({hasText:"run_tests · done"}).waitFor();
    await page.locator("#closeSettings").click();
    await ask("Finish PR after the approved tests",/Opened draft PR #7/);await shot(kind+"-draft-pr");
  }
  let receipts=await(await page.request.get(BASE+"/__fixture/github")).json();
  const data=JSON.stringify(receipts);
  assert.ok(receipts.provider_mutations.some(m=>m.path.endsWith("/git/trees")&&m.body.tree.some(f=>f.content==="fixed fixture code\n")));
  assert.ok(receipts.provider_mutations.some(m=>m.path.endsWith("/pulls")&&m.body.draft===true));
  assert.ok(!data.includes("github_pat_"));assert.ok(!receipts.provider_paths.some(p=>p.includes("/repos/excluded")));
  if(out)fs.writeFileSync(path.join(out,"ordinary-chat-receipts.json"),JSON.stringify(receipts,null,2));
  // Exercise the real Confirm handler: an earlier independent review found
  // it sent current IDs but omitted all-mode, which backend-only tests missed.
  for (const mode of ["all", "selected"]) {
    await settings();
    await page.locator("#githubConnect").click();await page.locator("#githubPrepare").click();
    await page.locator("#githubReview:not([hidden])").waitFor();
    if (mode === "all") await page.locator("#githubAllRepositories").check();
    else await page.locator("#githubRepositoryChoices input").first().check();
    await page.locator("#githubDestinationChoices input:not(:disabled)").first().check();
    await page.locator("#githubConsent").check();await page.locator("#githubConfirm").click();
    await page.locator("#githubReview").waitFor({state:"hidden"});
    const status=await(await page.request.get(BASE+"/api/github")).json();
    assert.equal(status.repository_mode,mode,"actual UI Confirm must persist chosen repository mode");
    await page.locator("#githubConnection").scrollIntoViewIfNeeded();await shot("saved-"+mode+"-policy");
    await page.locator("#closeSettings").click();
  }
  await settings();page.once("dialog",d=>d.accept());await page.locator("#githubDisconnect").click();
  await page.locator("#githubDisconnect").waitFor({state:"hidden"});await page.locator("#closeSettings").click();
  await ask("Read fixture-org/router again",/Start small/);await shot("disconnected-access-stopped");
  const count=receipts.model_messages.length;receipts=await(await page.request.get(BASE+"/__fixture/github")).json();assert.equal(receipts.model_messages.length,count);
  await newChat();await ask("Read fixture-org/router in a new chat after disconnect",/Start small/);
  receipts=await(await page.request.get(BASE+"/__fixture/github")).json();assert.equal(receipts.model_messages.length,count);
  assert.ok(urls.every(url=>url.startsWith(BASE)),"no browser egress");assert.deepEqual(errors,[]);
  console.log("PASS mobile ordinary chat: existing/new repo denial, read/branch/edit/commit, explicit test approval, simulated runner receipt, draft PR, disconnect blocks both. Synthetic GitHub/model/runner only.");
})().catch(async error=>{console.error(error);if(page){await shot("failure");console.error(await page.locator("#githubApprovalList").innerText());}process.exitCode=1})
  .finally(async()=>{await browser?.close();server.kill()});
