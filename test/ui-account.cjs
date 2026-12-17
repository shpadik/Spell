const {fillOwnerCredentials}=require("./owner-fixture.cjs");
// Account footer (Settings/Usage), read-only Files button and the credits connection reason. Local fixture only.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||"playwright");
const {spawn}=require("node:child_process"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const root=path.join(__dirname,".."),out=process.env.PROOF_DIR,password=require("node:crypto").randomBytes(18).toString("base64url");
async function shot(page,name){if(out){fs.mkdirSync(out,{recursive:true});await page.screenshot({path:path.join(out,name+".png")});}}
(async()=>{
 const server=spawn(process.execPath,["test/dev-server.mjs"],{cwd:root,env:{...process.env,PORT:"8811",PREVIEW_WORKSPACE:"1"},stdio:["ignore","pipe","pipe"]});
 let browser;
 try{
  await new Promise((resolve,reject)=>{server.stdout.on("data",b=>{if(String(b).includes("http://"))resolve();});server.on("error",reject);});
  browser=await chromium.launch({headless:true});
  for(const [name,width,height] of [["desktop",1440,900],["mobile",390,844]]){
   const context=await browser.newContext({viewport:{width,height},deviceScaleFactor:2,reducedMotion:"reduce"});
   const page=await context.newPage(),errors=[],writes=[];
   // Simulate a saved Chat link that is not the approved billing webhook.
   await page.route(/\/credits(\?|$)/,async route=>{const r=await route.fetch(),j=await r.json();j.bridge={...(j.bridge||{}),available:false,enabled:false,api_available:false};await route.fulfill({response:r,json:j});});
   page.on("pageerror",e=>errors.push(String(e)));
   page.on("request",r=>{const u=r.url();if((r.method()!=="GET"&&/\/api\/(jobs|projects|orchestrator)/.test(u)))writes.push(r.method()+" "+u);});
   await page.goto("http://localhost:8811");await fillOwnerCredentials(page);await page.locator("#password").fill(password);
   if(await page.locator("#confirmPassword").isVisible())await page.locator("#confirmPassword").fill(password);
   await page.locator("#unlock").click();await page.locator("#openModel").waitFor();
   // Header: Files on the right, no Settings gear duplicated there.
   assert.equal(await page.locator("header.top #openSettings").count(),0);
   assert.equal((await page.locator("#openCode").innerText()).trim(),"Files");
   await page.waitForTimeout(300);await shot(page,name+"-1-home");
   // Files with no job selected never creates one.
   await page.locator("#openCode").click();await page.locator("#codeDrawer").waitFor();
   assert.match(await page.locator("#codeDrawer").innerText(),/opening Files never creates one/);
   await page.waitForTimeout(250);await shot(page,name+"-2-files");
   await page.locator("#codeClose").click();
   assert.deepEqual(writes,[],"Files must not create jobs");
   // Account: Usage opens the Credits tab with an actionable reason.
   if(width>=1180){await page.locator("#chatRail .account-foot").waitFor();await page.locator("#railUsage").click();}
   else{await page.locator("#openHistory").click();await page.locator("#historyDialog .account-foot").waitFor();await page.waitForTimeout(400);await shot(page,name+"-3-account");await page.locator("#menuUsage").click();}
   await page.locator("#settingsDialog[open]").waitFor();
   assert.equal(await page.locator("#poolTab").getAttribute("aria-selected"),"true");
   await page.locator("#creditsFixConnection").waitFor();
   assert.equal(await page.locator("#connectCredits").isDisabled(),true,"billing allow-list unchanged");
   assert.match(await page.locator("#creditConnection").innerText(),/Chat can work without billing.*owner must approve this exact source.*enable its billing handler/i);
   await page.waitForTimeout(300);await shot(page,name+"-4-usage");
   await page.locator("#creditsFixConnection").click();await page.locator("#connectionDialog[open]").waitFor();
   assert.deepEqual(errors,[]);
   await context.close();
  }
  console.log("PASS ui-account: account footer Settings/Usage, read-only Files, credits connection reason (desktop + phone)");
 }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exit(1);});
