const {fillOwnerCredentials}=require("./owner-fixture.cjs");
// Browser contract checks against the real Worker with local webhook/callback fixtures.
// Every chat runs as Viktor (skills and workspace files) with planning off; there is no Answer style switch.
// No paid agent, workspace skills or provider is contacted.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || "playwright");
const {spawn}=require("node:child_process");
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path");
const root=path.join(__dirname,".."),out=process.env.PROOF_DIR;
const password=require("node:crypto").randomBytes(18).toString("base64url"); // Ephemeral local fixture; never a real credential.
async function login(page){
  await page.goto("http://localhost:8799");
  await fillOwnerCredentials(page);await page.locator("#password").fill(password);
  if(await page.locator("#confirmPassword").isVisible())await page.locator("#confirmPassword").fill(password);
  await page.locator("#unlock").click(); // Sign-in is on the chat home page.
  await page.locator("#openModel").filter({hasText:"Claude Fable 5.2"}).waitFor();
}
async function shot(page,name){if(out){fs.mkdirSync(out,{recursive:true});await page.screenshot({path:path.join(out,name+".png")});}}
async function sendOnce(page,sends){
  await page.locator("#prompt").fill("Help me plan a small launch.");
  const before=sends(),request=page.waitForRequest(r=>r.url().endsWith("/api/chat/send")&&r.method()==="POST");
  const accepted=page.waitForResponse(r=>r.url().endsWith("/api/chat/send")&&r.request().method()==="POST");
  await page.locator("#send").click();
  const payload=(await request).postDataJSON();
  assert.equal((await accepted).status(),202);
  assert.equal(payload.mode,"viktor");assert.equal(payload.planning,false);
  await page.locator(".message.assistant").waitFor();
  assert.equal(sends(),before+1,"one send, one webhook");
  assert.equal(await page.locator(".message-plan").count(),0,"no plan step");
  return payload;
}
(async()=>{
  const server=spawn(process.execPath,["test/dev-server.mjs"],{cwd:root,env:{...process.env,PORT:"8799",PREVIEW_WORKSPACE:"1"},stdio:["ignore","pipe","pipe"]});
  let browser;
  try{
    await new Promise((resolve,reject)=>{server.stdout.on("data",b=>{if(String(b).includes("http://"))resolve();});server.on("error",reject);});
    browser=await chromium.launch({headless:true});
    for(const [device,viewport] of [["phone",{width:390,height:844}],["desktop",{width:1440,height:1000}]]){
      const context=await browser.newContext({viewport,deviceScaleFactor:2,reducedMotion:"reduce"});
      const page=await context.newPage(),errors=[];
      page.on("pageerror",e=>errors.push(String(e)));
      let sends=0;page.on("request",r=>{if(r.url().endsWith("/api/chat/send")&&r.method()==="POST")sends++;});
      // An old saved "Basic AI + Plan first" choice is ignored.
      await page.addInitScript(()=>localStorage.setItem("viktor-router.chat-preferences",JSON.stringify({mode:"basic",planning:true})));
      await login(page);
      await page.locator("#openModel").click();await page.locator("#modelDialog[open]").waitFor();
      assert.equal(await page.locator("[data-chat-mode], #planning, #chatModeHelp").count(),0,"no Answer style controls");
      assert.doesNotMatch(await page.locator("#modelDialog").innerText(),/Answer style|Plan first|Basic AI/);
      await shot(page,"model-sheet-"+device);
      await page.locator("#presetMode").click();await page.locator('[data-preset="balanced"]').click();await page.locator("#closeModel").click();
      const payload=await sendOnce(page,()=>sends);
      assert.equal(payload.model,"gpt-6.1-sol");assert.equal(payload.effort,"medium");
      await page.reload();await page.locator(".message.assistant").waitFor();
      assert.equal(sends,1,"reloading never resends a webhook");
      for(const width of [320,375,600,768,1024]){
        await page.setViewportSize({width,height:900});
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,"overflow at "+width);
      }
      assert.deepEqual(errors,[]);
      console.log(`${device}: PASS no Answer style controls, old saved choice ignored, sends mode=viktor planning=false, no resend on reload, responsive layout`);
      await context.close();
    }
    const context=await browser.newContext();
    await context.addInitScript(()=>{if(location.pathname==="/")Object.defineProperty(window,"localStorage",{get(){throw Error("storage disabled fixture");}});});
    const page=await context.newPage();let sends=0;page.on("request",r=>{if(r.url().endsWith("/api/chat/send")&&r.method()==="POST")sends++;});
    await login(page);await sendOnce(page,()=>sends);
    console.log("PASS blocked browser storage: chat still sends as Viktor; no real agent was called");
    await context.close();
  }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
