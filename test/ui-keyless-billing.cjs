const {fillOwnerCredentials}=require("./owner-fixture.cjs");
// All browser/account data is invented. No production requests or credentials.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || "playwright");
const openSettingsVia=async page=>{if(await page.locator("#openSettings").isVisible())return page.locator("#openSettings").click();await page.locator("#openHistory").click();await page.locator("#menuSettings").click();await page.locator("#settingsDialog[open]").waitFor();};
const {spawn}=require("node:child_process"),fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
const root=process.env.ROOT || path.resolve(__dirname,".."),label=process.env.LABEL || "after",
 out=process.env.OUT || fs.mkdtempSync(path.join(require("node:os").tmpdir(),"router-keyless-ui-"));
// Signed in and usable: the page keeps #app hidden until the session is confirmed.
const appReady=page=>page.waitForFunction(()=>{const app=document.querySelector("#app");return !!app&&!app.hidden&&!app.inert;});
// One page: credits live in the Settings sheet (⚙), which reopens itself after a reload at /#settings.
async function openDashboard(page){
 if(!await page.locator("#settingsDialog[open]").count())await openSettingsVia(page);
 await page.locator("#settingsDialog[open]").waitFor();
}
(async()=>{
 fs.mkdirSync(out,{recursive:true});
 const server=spawn(process.execPath,["test/dev-server.mjs"],{cwd:root,env:{...process.env,PORT:"8818",PREVIEW_WEBHOOKS:"1",PREVIEW_WORKSPACE:"1"},stdio:["ignore","pipe","pipe"]});
 let browser;
 try{
  await new Promise((resolve,reject)=>{server.stdout.on("data",b=>{if(String(b).includes("http://"))resolve()});server.on("error",reject);server.on("exit",c=>reject(Error("Fixture server exited "+c)))});
  browser=await chromium.launch({headless:true,args:["--no-sandbox"]});
  const context=await browser.newContext({viewport:{width:1440,height:1100},deviceScaleFactor:2,reducedMotion:"reduce",recordVideo:{dir:path.join(out,"flow-"+label),size:{width:1440,height:1100}}});
  const page=await context.newPage(),errors=[];page.on("pageerror",e=>errors.push(String(e)));
  await page.goto("http://localhost:8818");await page.locator("#unlock:not([disabled])").waitFor();
  const password=require("node:crypto").randomBytes(18).toString("base64url");
  await fillOwnerCredentials(page);await page.locator("#password").fill(password);await page.locator("#confirmPassword").fill(password);await page.locator("#unlock").click();
  await appReady(page);await openDashboard(page);
  async function shots(state){
   for(const width of [1440,768,390,320]){
    await page.setViewportSize({width,height:1100});await page.evaluate(()=>scrollTo(0,0));
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,state+" overflow "+width);
    await page.screenshot({path:path.join(out,`${label}-${state}-${width}.png`),fullPage:true});
   }
  }
  await shots("disconnected");
  if(label==="after"){
   await page.locator("#connectCredits:not([disabled])").click();
   // Observe actual local script-shaped request -> capability callback -> cache.
   await page.waitForTimeout(450);await page.reload();await appReady(page);await openDashboard(page);
   await page.locator("#billingPool").filter({hasText:"4,200"}).waitFor();
   assert.equal(await page.locator("#remaining").innerText(),"Credit pools");
   assert.equal(await page.locator("#rewardPool").innerText(),"80");
   assert.equal(await page.locator("#topUpPool").innerText(),"300");
   assert.match(await page.locator("#creditPoolHelp").innerText(),/not a combined spendable total/);
   assert.match(await page.locator("#jobs").innerText(),/600.*This month/);
   assert.match(await page.locator("#creditSource").innerText(),/Viktor account SDK/);
   await shots("connected");
   // Explicit refresh goes through the product action; cooldown is visible.
   await page.locator("#refreshCredits").click();await page.locator("#creditMessage").filter({hasText:/pending|recently/}).waitFor();
   await shots("coalesced");
   await page.locator("#disconnectCredits").click();
   await page.locator("#creditMessage").filter({hasText:/disconnected/}).waitFor();
   await page.locator("#remaining").filter({hasText:"—"}).waitFor();
   assert.equal(await page.locator("#connectCredits").isEnabled(),true);
   await shots("revoked");
   // Render honest zero/stale/error/partial states using response fixtures only.
   const metric=(value,status="current")=>({value,status,label:"Billing credits remaining",scope:"provider_workspace",source:"Local billing fixture (not live)",updated_at:"2026-12-14T17:00:00Z"});
   let fixture;
   await page.route("**/credits",r=>r.fulfill({json:fixture}));
   for(const state of ["zero","stale","error","partial"]){
    fixture={balance:metric(state==="zero"?0:state==="stale"?123:null,state==="stale"?"stale":"current"),
     usage:{...metric(state==="error"?null:42),period:"this_month"},
     pools:{top_up:metric(12),reward:metric(null)},
     bridge:{available:true,enabled:true,status:state==="error"?"error":state==="partial"?"partial":"connected",error:state==="error"?"No snapshot received before expiry.":state==="partial"?"Workspace snapshot is incomplete; unavailable fields are not zero.":""}};
    await page.reload();await appReady(page);await openDashboard(page);
    await page.locator("#billingPool").filter({hasText:state==="zero"?"0":state==="stale"?"123":"—"}).waitFor();
    assert.equal(await page.locator("#remaining").innerText(),"Credit pools");
    assert.equal(await page.locator("#rewardPool").innerText(),"—");
    await shots(state);
   }
   await page.unroute("**/credits");
   // Settings closes back to Chat on the same page, reopens from ⚙, and Chat still works.
   await page.locator("#closeSettings").click();await page.locator("#settingsDialog[open]").waitFor({state:"detached"});
   await openSettingsVia(page);await page.locator("#settingsDialog[open]").waitFor();
   await page.screenshot({path:path.join(out,"after-settings-320.png"),fullPage:true});
   await page.locator("#closeSettings").click();
   await page.locator("#prompt").fill("Keyless billing regression fixture");await page.locator("#send").click();
   await page.locator(".message.assistant").waitFor({timeout:15000});
   assert.match(await page.locator(".message.assistant").innerText(),/Local webhook fixture/);
  }
  assert.deepEqual(errors,[]);
  fs.writeFileSync(path.join(out,label+"-results.json"),JSON.stringify({passed:true,widths:[1440,768,390,320],errors,fixture_only:true},null,2));
  await context.close();console.log("PASS "+label+" authenticated keyless workflow + responsive proof (fixtures only)");
 }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e.stack);process.exitCode=1});
