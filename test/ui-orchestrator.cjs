const {fillOwnerCredentials}=require("./owner-fixture.cjs");
// End-to-end UI against the real Worker/SQLite fixture. Never sends live webhooks.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||"playwright");
const openSettingsVia=async page=>{if(await page.locator("#openSettings").isVisible())return page.locator("#openSettings").click();await page.locator("#openHistory").click();await page.locator("#menuSettings").click();await page.locator("#settingsDialog[open]").waitFor();};
const {fork}=require("node:child_process"), path=require("node:path"), fs=require("node:fs");
const assert=require("node:assert/strict");
const origin="http://localhost:8798", out=process.env.PROOF_DIR||fs.mkdtempSync(path.join(require("node:os").tmpdir(),"router-coding-proof-"));
const fixture=fork(path.join(__dirname,"honest-wait-fixture.mjs"),[],{env:{...process.env,PREVIEW_JOBS:"1"},stdio:["ignore","inherit","inherit","ipc"]});
function wait(event,id) {return new Promise((resolve,reject)=>{
 const listener=m=>{if(m.event!==event||(id&&m.id!==id))return;clearTimeout(timer);fixture.off("message",listener);m.error?reject(Error(m.error)):resolve(m);};
 const timer=setTimeout(()=>{fixture.off("message",listener);reject(Error("Missing "+event));},15000);fixture.on("message",listener);
});}
let serial=0;
async function command(command,answer){const id=++serial,p=wait("command",id);fixture.send({command,answer,id});await p;}
let browser;
(async()=>{
 await wait("ready");browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:390,height:844},recordVideo:process.env.PROOF_DIR?{dir:path.join(out,"video")}:undefined});
 const errors=[];page.on("pageerror",e=>errors.push(e.message));
 const at=id=>page.locator("#"+id), click=id=>at(id).click(), text=(id,t)=>at(id).filter({hasText:t}).waitFor();
 const shot=async name=>{await page.waitForTimeout(400);fs.mkdirSync(out,{recursive:true});await page.screenshot({path:path.join(out,name+".png")});};
 await page.goto(origin);await at("unlock").waitFor();await page.waitForTimeout(60);
 await fillOwnerCredentials(page);await at("password").fill("offline phone fixture password");await at("confirmPassword").fill("offline phone fixture password");await click("unlock");
 await at("makeJob").waitFor({state:"visible"});await page.locator("#makeJob:not(:disabled)").waitFor();
 assert.equal(await page.locator("header b").textContent(),"","unbranded top center");
 assert.equal(await at("workspaceStrip").locator("#poolPill, .floor-comparison").count(),0);await shot("home-phone");
 await click("openProjects");await at("projectName").fill("Coding workspace");await at("projectObjective").fill("Implement and verify the change.");await click("saveProject");
 await text("projectMessage","created");await click("closeProjects");
 await openSettingsVia(page);await click("connectCredits");await text("billingPool","4,200");
 await at("wrapFloor").fill("700");await click("saveSettings");await text("settingsMessage","saved");
 await click("closeSettings");await page.reload();await page.locator("#makeJob:not(:disabled)").waitFor();
 await openSettingsVia(page);await click("poolDetails summary");await text("floorCaption","Wrap-up floor 700");await text("floorValue","4,280");
 assert.equal(await at("floorMeter").isVisible(),true);await shot("workspace-threshold-phone");
 await page.locator("#wrapFloor:not(:disabled)").waitFor();assert.equal(await at("wrapFloor").inputValue(),"700");
 await click("integrationsTab");await text("endpoints","Priority 0");await text("endpoints","Latency unavailable");await at("endpoints").scrollIntoViewIfNeeded();await shot("unified-endpoints-phone");await click("closeSettings");
 await click("makeJob");await page.locator("#jobFields:not(:disabled)").waitFor();await at("jobMode").selectOption("swarm");
 assert.equal(await at("jobLimit").isDisabled(),true);await shot("swarm-launcher-phone");
 await at("jobMode").selectOption("orchestrator");await click("jobFailover");
 await at("jobPrompt").fill("Implement the coding launch experience safely.");await shot("launcher-phone");
 const request=page.waitForRequest(r=>r.method()==="POST"&&r.url().endsWith("/api/orchestrator"));
 await click("dispatchJob");assert.equal((await request).postDataJSON().failover_enabled,false);await at("runDialog").waitFor({state:"visible"});
 let receipt=wait("receipt");await click("refreshRun");await receipt;await command("accept");
 await text("runTasks","launched");await shot("run-phone");
 await command("reply",JSON.stringify({complete:false,files_touched:["worker.js","chat.html"],current_state:"Implementation stabilized.",
   key_decisions:["Single workspace only."],exact_next_step:"Run the mobile verification suite."}));
 await click("refreshRun");await text("runCache","Run the mobile verification suite.");
 await shot("handoff-phone");
 for(const width of [320,768,1440,390]) {
   await page.setViewportSize({width,height:844});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,"no page overflow "+width);
   await shot("handoff-"+width);
 }
 await click("pauseRun");await text("runSummary","paused manual");
 await click("closeRun");await click("openHistory");await click("showRuns");await text("runSummary","paused manual");
 await page.reload();await page.locator("#makeJob:not(:disabled)").waitFor();await click("openHistory");await click("showRuns");await text("runCache","Run the mobile verification suite.");
 page.once("dialog",d=>d.accept());await click("stopRun");await text("runSummary","stopped");
 assert.doesNotMatch(await at("runDialog").textContent(),/local-fixture|callback_hash|token=/);
 await click("newCodingRun");await page.locator("#jobFields:not(:disabled)").waitFor();
 assert.equal(await at("jobMode").inputValue(),"agent");
 assert.deepEqual(await at("jobMode").locator("option").allTextContents(),["Agent","Orchestrator","Swarm"]);
 await at("jobPrompt").fill("One focused tracked agent task.");await click("dispatchJob");
 receipt=wait("receipt");await click("refreshRun");await receipt;await command("accept");
 await command("reply",'{"complete":true,"files_touched":[],"current_state":"Focused task complete","exact_next_step":"None"}');
 await click("refreshRun");await text("runSummary","completed");
 assert.deepEqual(errors,[]);
 console.log("PASS mobile sign-in → saved job → mode/persistent launcher → real fixture dispatch → structured handoff → pause/reopen/reload/stop; 320/390/768/1440 fit; blank top center.");
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{await browser?.close();fixture.kill();});
