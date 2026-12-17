const {fillOwnerCredentials}=require("./owner-fixture.cjs");
// Real controls + deterministic local callbacks, never a paid agent or microphone.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||"playwright");
const openSettingsVia=async page=>{if(await page.locator("#openSettings").isVisible())return page.locator("#openSettings").click();await page.locator("#openHistory").click();await page.locator("#menuSettings").click();await page.locator("#settingsDialog[open]").waitFor();};
const {spawn}=require("node:child_process");
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path");
const root=path.join(__dirname,".."),out=process.env.PROOF_DIR;
const password=require("node:crypto").randomBytes(18).toString("base64url");
async function shot(page,name){if(out){fs.mkdirSync(out,{recursive:true});await page.screenshot({path:path.join(out,name+".png")});}}
(async()=>{
 const server=spawn(process.execPath,["test/dev-server.mjs"],{cwd:root,env:{...process.env,PORT:"8804",PREVIEW_WORKSPACE:"1"},stdio:["ignore","pipe","pipe"]});
 let browser;
 try{
  await new Promise((resolve,reject)=>{server.stdout.on("data",b=>{if(String(b).includes("http://"))resolve();});server.on("error",reject);});
  browser=await chromium.launch({headless:true});
  for(const width of [320,390,600,1440]){
   const context=await browser.newContext({viewport:{width,height:width>600?1000:844},deviceScaleFactor:2});
   const page=await context.newPage(),errors=[];page.on("pageerror",e=>errors.push(String(e)));
   await page.goto("http://localhost:8804");await fillOwnerCredentials(page);await page.locator("#password").fill(password);
   if(await page.locator("#confirmPassword").isVisible())await page.locator("#confirmPassword").fill(password);
   await page.locator("#unlock").click(); // Sign-in is on the chat home page.
   await page.locator("#openModel").filter({hasText:"Claude Fable 5.2"}).waitFor();
   // One page at every width: ☰ opens chats and places, ⚙ opens Settings.
   const height=width>600?1000:844;
   await page.locator("#openHistory").click();
   await page.waitForTimeout(380);
   assert.equal(await page.locator("#openHistory").getAttribute("aria-expanded"),"true");
   let box=await page.locator("#historyDialog").boundingBox();
   assert.ok(Math.abs(box.x)<1&&Math.abs(box.y)<1&&box.height===height&&box.width<width);
   assert.match(await page.locator("#menuSettings").innerText(),/Settings/);
   assert.equal(await page.locator('#historyDialog a[href^="/dashboard"]').count(),0,"no old dashboard links");
   assert.match(await page.locator("#history").innerText(),/fresh start|Navigation fixture/);
   for(let i=0;i<12;i++){
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(()=>document.querySelector("#historyDialog").contains(document.activeElement)),true,"focus stays in native modal");
   }
   await shot(page,"menu-open-"+width);
   await page.keyboard.press("Escape");await page.waitForFunction(()=>!document.querySelector("#historyDialog").open);
   assert.equal(await page.locator("#openHistory").getAttribute("aria-expanded"),"false");
   assert.equal(await page.locator("#openHistory").evaluate(el=>el===document.activeElement),true);
   await page.locator("#openHistory").click();await page.waitForTimeout(370);
   await page.mouse.click(width-3,430);await page.waitForFunction(()=>!document.querySelector("#historyDialog").open);
   await page.locator("#openHistory").click();await page.locator("#menuConnection").click();
   await page.locator("#connectionDialog[open]").waitFor();
   assert.equal(await page.locator("#historyDialog").evaluate(el=>el.open),false);
   assert.equal((await page.locator("#connectionDialog").innerText()).includes("\\n"),false,"no literal escape text in the sheet");
   await shot(page,"connection-settings-"+width);
   await page.locator("#closeConnection").click();
   // The side menu and the top-right gear open the same Settings sheet on this page.
   await page.locator("#openHistory").click();await page.locator("#menuSettings").click();
   await page.locator("#settingsDialog[open]").waitFor();assert.equal(new URL(page.url()).hash,"#settings");
   await page.locator("#closeSettings").click();
   await openSettingsVia(page);await page.locator("#settingsDialog[open]").waitFor();await page.locator("#closeSettings").click();
   await page.locator("#prompt").fill("Navigation fixture "+width);await page.locator("#send").click();
   await page.locator(".message.assistant").waitFor();
   const title=await page.locator(".message.user .message-body").innerText();
   await page.locator("#openHistory").click();await page.locator("#menuNew").click();
   await page.waitForFunction(()=>!document.querySelector("#historyDialog").open);
   assert.equal(await page.locator("#messages .message").count(),0);
   assert.equal(await page.locator("#prompt").evaluate(el=>el===document.activeElement),true);
   await page.locator("#openHistory").click();await page.locator("#history button").filter({hasText:title}).click();
   await page.waitForFunction(()=>!document.querySelector("#historyDialog").open);
   assert.equal(await page.locator(".message.user .message-body").innerText(),title);
   await page.locator("#openModel").click();
   await page.locator("#customMode").click();
   // Effort: the preview's still pearl on a nacre track, over a native range input.
   const range=page.locator("#effort"),pearl=page.locator("#energy .energy-liquid");
   await range.focus();await page.keyboard.press("Home");await page.waitForTimeout(600);
   const low=(await pearl.boundingBox()).x;
   await page.keyboard.press("End");await page.waitForTimeout(60);
   const moving=(await pearl.boundingBox()).x;
   await page.waitForTimeout(600);const high=(await pearl.boundingBox()).x;
   assert.ok(moving>low&&moving<high&&high-low>100,"the pearl glides instead of jumping");
   assert.equal(await range.getAttribute("aria-valuetext"),"max");
   assert.equal(await page.locator("#energy").evaluate(el=>el.style.getPropertyValue("--progress")),"1");
   await shot(page,"flowing-custom-"+width);
   // Presets: the 3-stop range takes arrow keys; the stops are buttons.
   await page.locator("#presetMode").click();await page.locator('[data-preset="balanced"]').click();
   assert.match(await page.locator("#presetSlider").getAttribute("aria-valuetext"),/^Balanced/);
   await page.locator("#presetSlider").focus();await page.keyboard.press("ArrowRight");await page.keyboard.press("ArrowRight");
   assert.match(await page.locator("#presetSlider").getAttribute("aria-valuetext"),/^Ultra/);
   assert.equal(await page.locator('[data-preset="ultra"]').getAttribute("aria-pressed"),"true");
   await page.emulateMedia({reducedMotion:"reduce"});
   assert.equal(await page.locator("#energy .energy-liquid").evaluate(el=>getComputedStyle(el).transitionDuration),"0s");
   assert.equal(await page.locator(".send").evaluate(el=>getComputedStyle(el,"::before").animationName),"none");
   await page.locator("#closeModel").click();
   await page.locator("#openHistory").click();await page.locator("#closeHistory").click();
   assert.equal(await page.locator("#historyDialog").evaluate(el=>el.open),false);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
   assert.deepEqual(errors,[]);
   console.log(width+": PASS drawer geometry/focus/close/navigation/history, connection and Settings sheets, pearl effort bar, preset range, reduced motion");
   if(width===600){
    await page.locator("#openHistory").click();await page.locator("#menuLock").click();await page.locator("#locked #unlock:not([disabled])").waitFor();
    assert.equal(await page.locator("#historyDialog").evaluate(el=>el.open),false);
   }
   await context.close();
  }
 }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1});
