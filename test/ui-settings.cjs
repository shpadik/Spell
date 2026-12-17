const {fillOwnerCredentials}=require("./owner-fixture.cjs");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const openSettingsVia=async page=>{if(await page.locator("#openSettings").isVisible())return page.locator("#openSettings").click();await page.locator("#openHistory").click();await page.locator("#menuSettings").click();await page.locator("#settingsDialog[open]").waitFor();};
const {spawn} = require("node:child_process"), fs=require("node:fs"), path=require("node:path"), assert=require("node:assert/strict");
// node test/ui-settings.cjs <head-root> <output-dir>, or <head-root> <old-base-root> <output-dir> to also drive the pre-fix base.
const args=process.argv.slice(2), [head,base,out]=args.length>2?args:[args[0],null,args[1]], children=[];
// Generated local fixture values, never real owner credentials.
const generated=()=>require("node:crypto").randomBytes(11).toString("base64url");
const PASSWORD=generated(), NEXT=generated();
fs.mkdirSync(out,{recursive:true});
// Signed in and usable: the page keeps #app hidden until the session is confirmed.
const appReady=page=>page.waitForFunction(()=>{const app=document.querySelector("#app");return !!app&&!app.hidden&&!app.inert;});
async function serve(root,port) {
 const child=spawn(process.execPath,["test/dev-server.mjs"],{cwd:root,env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"]});children.push(child);
 await new Promise((resolve,reject)=>{child.stdout.on("data",b=>{if(String(b).includes("http://"))resolve()});child.on("error",reject)});
}
(async()=>{
 let browser;
 try{
 await Promise.all([serve(head,8804),...(base?[serve(base,8805)]:[])]);
 browser=await chromium.launch({headless:true,args:["--no-sandbox"]});
 const results={};
 for(const [label,port] of [...(base?[["before",8805]]:[]),["after",8804]]){
  const url=`http://localhost:${port}`, context=await browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:2,reducedMotion:"reduce"});
  const page=await context.newPage(),errors=[];page.on("pageerror",e=>{errors.push(String(e));console.log(label,"PAGE ERROR",String(e))});
  page.on("response",async r=>{if(r.status()>=400)console.log(label,"HTTP",r.status(),r.url(),await r.text())});
  await page.goto(url+"/#settings");await page.locator("#unlock:not([disabled])").waitFor();
  // The gate schedules initial autofocus: let it finish before confirmation typing.
  await page.waitForFunction(()=>document.activeElement===document.getElementById("ownerEmail"));
  await fillOwnerCredentials(page);await page.locator("#password").fill(PASSWORD);await page.locator("#confirmPassword").fill(PASSWORD);
  await page.locator("#unlock").click();
  // Sign-in and Settings share the one page; a Settings link survives the sign-in and opens the sheet.
  if(label==="after")await page.waitForURL(url+"/#settings");
  await appReady(page).catch(async e=>{await page.screenshot({path:path.join(out,`error-${label}.png`)});console.log(await page.locator("body").innerText());throw e});
  await page.waitForTimeout(150);
  results[label]={deepLinkOpened:await page.locator("#settingsDialog").evaluate(el=>el.open)};
  await page.screenshot({path:path.join(out,`link-${label}-phone.png`)});
  if(!results[label].deepLinkOpened)await openSettingsVia(page);
  if(label==="after")await page.locator("#diagnosticsTab").click();
  await page.locator("#sessionCount").filter({hasText:/1/}).waitFor();
  results[label].phone=await page.evaluate(()=>{
   const drawer=document.querySelector("#settingsDialog"),scroll=document.querySelector("#settingsScroll");
   return {drawerWidth:drawer.clientWidth,scrollWidth:scroll.scrollWidth,scrollClient:scroll.clientWidth,sheetBottom:drawer.getBoundingClientRect().bottom,viewport:innerHeight};
  });
  await page.screenshot({path:path.join(out,`settings-${label}-phone.png`)});
  // A different site represents tapping a link from an app, without touching live accounts.
  const linkPage=await context.newPage();
  await linkPage.route("http://127.0.0.1:8806/external",r=>r.fulfill({contentType:"text/html",body:`<a href="${url}/#settings">Open router</a>`}));
  await linkPage.goto("http://127.0.0.1:8806/external");
  const initial=linkPage.waitForRequest(r=>r.isNavigationRequest()&&r.url().startsWith(url+"/"));
  await linkPage.getByText("Open router").click();
  results[label].cookieOnCrossSiteLink=!!(await(await initial).allHeaders()).cookie;
  assert.equal(results[label].cookieOnCrossSiteLink,label==="after");
  await linkPage.close();
  // Use a real second browser cookie jar, with no fabricated session.
  const other=await browser.newContext(),op=await other.newPage();
  await op.goto(url);await op.locator("#unlock:not([disabled])").waitFor();
  await fillOwnerCredentials(op);await op.locator("#password").fill(PASSWORD);await op.locator("#unlock").click();
  await appReady(op).catch(async error=>{
    console.error("second browser fixture diagnostic",JSON.stringify({error:await op.locator("#gateErr").innerText(),email:await op.locator("#ownerEmail").inputValue(),valid:await op.locator("#gateForm").evaluate(el=>el.checkValidity()),state:await(await op.request.get(url+"/auth/status")).json()}));
    throw error;
  });
  results[label].firstStillSignedIn=(await (await context.request.get(url+"/auth/status")).json()).authenticated;
  if(label==="after"){
   assert.equal(results[label].deepLinkOpened,true);assert.equal(results[label].firstStillSignedIn,true);
   assert.ok(results[label].phone.scrollWidth<=results[label].phone.scrollClient);
   assert.ok(results[label].phone.sheetBottom<=845);
   await page.locator("#passwordSettings summary").click();
   await page.screenshot({path:path.join(out,"password-after-phone.png")});
   await page.locator("#currentPassword").fill(PASSWORD);
   await page.locator("#newPassword").fill(NEXT);await page.locator("#confirmNewPassword").fill(NEXT);
   assert.equal(await page.locator("#newPassword").getAttribute("autocomplete"),"new-password");
   await page.locator("#changePassword").click();
   await page.waitForURL(/#settings$/);
   await page.getByText("Password changed. This browser stayed signed in; other browsers were signed out.").waitFor();
   assert.equal((await(await context.request.get(url+"/auth/status")).json()).authenticated,true);
   assert.equal((await(await other.request.get(url+"/auth/status")).json()).authenticated,false);
   await page.locator("#closeSettings").click();
   await page.reload();await appReady(page);
   // Password changes still take effect immediately; Save is only for job defaults.
   await openSettingsVia(page);
   assert.equal(await page.locator("#settingsDialog .advanced, #backupList").count(),0);
   assert.equal(await page.locator("#saveSettings").isDisabled(),true);
   await page.locator("#closeSettings").click();
   assert.equal(await page.locator("#workspaceStrip #poolPill, #workspaceStrip .floor-comparison").count(),0,"pool detail is out of chat header");
   assert.equal(await page.locator("header b").textContent(),"","top center stays empty");
   await openSettingsVia(page);
   assert.deepEqual(await page.getByRole("tab").allTextContents(),["Credits","Jobs","Connections","Account"]);
   for(const [tab,ids] of [["pool",["protectTopup","wrapFloor"]],["agent",["persistentMode","planFirst","autoAttach"]],
     ["integrations",["poolFailover","jobTimeout","settingsConnection"]],["diagnostics",["passwordSettings","revokeAll"]]]) {
    await page.locator("#"+tab+"Tab").click();
    for(const id of ids)assert.equal(await page.locator("#"+id).isVisible(),true,id+" is in its group");
   }
   await page.locator("#agentTab").click();await page.locator("#persistentMode:not(:disabled)").waitFor();
   const persistent=await page.locator("#persistentMode").isChecked();
   await page.locator("#persistentMode").click();
   await page.locator("#integrationsTab").click();
   await page.locator("#refreshIntegrations").click();
   await page.locator("#agentTab").click();
   assert.equal(await page.locator("#persistentMode").isChecked(),!persistent,"immediate refresh preserves job draft");
   assert.equal(await page.locator("#agentTab").getAttribute("data-dirty"),"true");
   page.once("dialog",dialog=>dialog.dismiss());await page.locator("#closeSettings").click();
   assert.equal(await page.locator("#settingsDialog").evaluate(el=>el.open),true,"close confirms unsaved draft");
   await page.locator("#discardSettings").click();
   assert.equal(await page.locator("#persistentMode").isChecked(),persistent);
   await page.locator("#poolTab").focus();await page.keyboard.press("End");
   assert.equal(await page.locator("#diagnosticsTab").getAttribute("aria-selected"),"true");
   await page.keyboard.press("Home");
   assert.equal(await page.locator("#poolTab").getAttribute("aria-selected"),"true");
   await page.locator("#poolDetails summary").click();
   assert.equal(await page.locator("#syncPool").isVisible(),true,"pool sync is reachable");
   await page.locator("#closeSettings").click();
   const pool=await (await context.request.get(url+"/api/pool/status")).json();
   for(const state of ["low_credit","topup_protected","ok"]) {
    await page.route("**/api/pool/status",r=>r.fulfill({json:{...pool,guardrail:{...pool.guardrail,state}}}));
    await page.reload();await appReady(page);
    if(state==="ok")await page.locator("#workspaceWarning").waitFor({state:"hidden"});
    else await page.locator("#workspaceWarning").filter({hasText:state==="low_credit"?"below your floor":"Top-up is protected"}).waitFor();
    await page.unroute("**/api/pool/status");
   }
   await page.route("**/api/pool/status",r=>r.fulfill({json:{...pool,
    credits:{...pool.credits,source:"bridge",stale:true,age_ms:360000,pools:{billing:{value:10,status:"stale",updated_at:new Date().toISOString()}}},
    guardrail:{...pool.guardrail,state:"topup_protected"}}}));
   await page.reload();await appReady(page);
   await page.locator("#workspaceWarning").filter({hasText:/stale.*Top-up is protected/}).waitFor();
   await page.unroute("**/api/pool/status");
   for(const width of [320,375,430,768,1440]){
    await page.setViewportSize({width,height:844});await openSettingsVia(page);
    for (const tab of ["pool","agent","integrations","diagnostics"]) {
     await page.locator("#"+tab+"Tab").click();
     assert.ok(await page.locator(".settings-scroll").evaluate(el=>el.scrollWidth<=el.clientWidth),`overflow ${tab} ${width}`);
    }
    await page.locator("#closeSettings").click();
   }
   // Signed-out #settings survives the successful login navigation.
   await openSettingsVia(page);await page.locator("#diagnosticsTab").click();await page.locator("#lock").click();await page.locator("#locked").waitFor({state:"visible"});
   await page.goto(url+"/#settings");await page.locator("#unlock:not([disabled])").waitFor();
   await fillOwnerCredentials(page);await page.locator("#password").fill(NEXT);await page.locator("#unlock").click();
   await page.locator("#settingsDialog[open]").waitFor();
   assert.equal(new URL(page.url()).pathname,"/");
   await page.locator("#closeSettings").click();await openSettingsVia(page);
  } else {
   assert.equal(results[label].deepLinkOpened,false);assert.equal(results[label].firstStillSignedIn,false);
  }
  assert.deepEqual(errors,[]);
  await other.close();await context.close();
 }
 fs.writeFileSync(path.join(out,"results.json"),JSON.stringify(results,null,2));
 console.log(JSON.stringify(results,null,2));console.log("PASS phone Settings / two browsers / password change / persistence / deep link / widths");
 }finally{if(browser)await browser.close();for(const child of children)child.kill()}
})().catch(e=>{console.error(e);process.exitCode=1});
