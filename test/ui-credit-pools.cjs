const {fillOwnerCredentials}=require("./owner-fixture.cjs");
// Invented fixtures only; never copy real balances or production credentials here.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || "playwright");
const {spawn}=require("node:child_process"),fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
const root=process.env.ROOT || path.resolve(__dirname,".."),label=process.env.LABEL || "after";
const out=process.env.OUT || fs.mkdtempSync(path.join(require("node:os").tmpdir(),"router-pool-proof-"));
// Signed in and usable: the page keeps #app hidden until the session is confirmed.
const appReady=page=>page.waitForFunction(()=>{const app=document.querySelector("#app");return !!app&&!app.hidden&&!app.inert;});
// One page: credits live in the Settings sheet (⚙), which reopens itself after a reload at /#settings.
async function openDashboard(page){
 if(!await page.locator("#settingsDialog[open]").count())await page.locator("#openSettings").click();
 await page.locator("#settingsDialog[open]").waitFor();
}
(async()=>{
 fs.mkdirSync(out,{recursive:true});let browser;
 const server=spawn(process.execPath,["test/dev-server.mjs"],{cwd:root,env:{...process.env,PORT:"8818",PREVIEW_WEBHOOKS:"1",PREVIEW_WORKSPACE:"1"},stdio:["ignore","pipe","pipe"]});
 try{
  await new Promise((resolve,reject)=>{server.stdout.on("data",b=>{if(String(b).includes("http://"))resolve()});server.on("error",reject);server.on("exit",c=>reject(Error("Fixture server exited "+c)))});
  browser=await chromium.launch({headless:true,args:["--no-sandbox"]});
  const context=await browser.newContext({viewport:{width:1440,height:1100},deviceScaleFactor:2,reducedMotion:"reduce"});
  const page=await context.newPage(),errors=[];page.on("pageerror",e=>errors.push(String(e)));
  const password=require("node:crypto").randomBytes(18).toString("base64url");
  await page.goto("http://localhost:8818");await page.locator("#unlock:not([disabled])").waitFor();
  await fillOwnerCredentials(page);await page.locator("#password").fill(password);await page.locator("#confirmPassword").fill(password);await page.locator("#unlock").click();
  await appReady(page);await openDashboard(page);
  const metric=(value,status="current")=>({value,status,label:"Billing credits remaining",scope:"provider_workspace",
   source:"Local pool fixture (not live)",updated_at:"2026-12-14T12:00:00Z"});
  let fixture={balance:metric(0),pools:{reward:metric(2468),top_up:metric(0)}};
  await page.route("**/credits",route=>route.fulfill({json:fixture}));
  for(const state of ["rewards","stale","partial","all-zero","unavailable","large","legacy"]){
   const status=state==="stale"?"stale":"current",unknown=state==="unavailable";
   fixture={balance:metric(unknown || state==="partial"?null:state==="large"?9876543210:0,status),
    pools:{reward:metric(unknown?null:state==="all-zero"?0:state==="large"?123456789012:2468,status),
     top_up:metric(unknown || state==="partial"?null:0,status)},
    usage:{...metric(unknown?null:500,status),period:"this_month"},
    bridge:{available:true,enabled:true,status:unknown?"error":state==="partial"?"partial":"connected",
     error:unknown?"Workspace account snapshot is unavailable.":state==="partial"?"Workspace snapshot is incomplete; unavailable fields are not zero.":""}};
   if(state==="legacy")delete fixture.pools;
   await page.reload();await appReady(page);await openDashboard(page);
   if(label==="after" && state!=="legacy"){
    await page.locator("#remaining").filter({hasText:"Credit pools"}).waitFor();
    assert.equal(await page.locator("#rewardPool").innerText(),unknown?"—":state==="all-zero"?"0":state==="large"?"123,456,789,012":"2,468");
    assert.equal(await page.locator("#billingPool").innerText(),unknown || state==="partial"?"—":state==="large"?"9,876,543,210":"0");
    assert.match(await page.locator("#creditPoolHelp").innerText(),/payer.*not a combined spendable total/s);
    if(state==="stale")for(const id of ["reward","billing","topUp"])assert.match(await page.locator("#"+id+"PoolStatus").innerText(),/Stale/);
   }else if(state==="rewards" || state==="legacy"){
    await page.locator("#remaining").filter({hasText:"0"}).waitFor();
   }
   for(const width of [1440,768,390,320]){
    await page.setViewportSize({width,height:1100});await page.evaluate(()=>scrollTo(0,0));
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,"overflow "+state+" "+width);
    if(label==="after" && state!=="legacy"){
     const sizes=await page.locator(".credit-pool strong").evaluateAll(nodes=>nodes.map(n=>getComputedStyle(n).fontSize));
     assert.equal(new Set(sizes).size,1,"every pool equally prominent");
     if(width<=480)assert.equal(await page.locator("#creditPools").evaluate(el=>getComputedStyle(el).gridTemplateColumns.split(" ").length),1);
    }
    await page.screenshot({path:path.join(out,`${label}-${state}-${width}.png`),fullPage:true});
   }
  }
  if(label==="after"){
   // Lock (in Settings) shows the sign-in on the same page; signing in again must still render the pools.
   fixture={balance:metric(0),pools:{reward:metric(2468),top_up:metric(0)},bridge:{available:true,enabled:true,status:"connected"}};
   await page.reload();await appReady(page);await openDashboard(page);await page.locator("#rewardPool").filter({hasText:"2,468"}).waitFor();
   await page.locator("#diagnosticsTab").click();await page.locator("#lock").click();await page.locator("#locked #unlock:not([disabled])").waitFor();
   assert.equal(await page.locator("#rewardPool:visible").count(),0,"no credit figures on the sign-in screen");
   assert.equal(await page.locator("#rewardPool").innerText(),"—","figures are cleared, not just hidden");
   await fillOwnerCredentials(page);await page.locator("#password").fill(password);await page.locator("#unlock").click();
   await appReady(page);await openDashboard(page);
   await page.locator("#rewardPool").filter({hasText:"2,468"}).waitFor();
  }
  assert.deepEqual(errors,[]);await context.close();
  fs.writeFileSync(path.join(out,label+"-results.json"),JSON.stringify({passed:true,fixtures_only:true,states:7,widths:[1440,768,390,320],errors},null,2));
  console.log("PASS "+label+" prominent reward/billing/top-up pools, zero/null/stale/large/API states, responsive and lock/relogin");
 }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e.stack);process.exitCode=1});
