// Browser contract checks against the real Worker with local webhook/callback fixtures.
// No paid agent, workspace skills or provider is contacted.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || "playwright");
const {spawn}=require("node:child_process");
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path");
const root=path.join(__dirname,".."),out=process.env.PROOF_DIR;
const password=require("node:crypto").randomBytes(18).toString("base64url"); // Ephemeral local fixture; never a real credential.
async function login(page){
  await page.goto("http://localhost:8799");
  await page.locator("#password").fill(password);
  if(await page.locator("#confirmPassword").isVisible())await page.locator("#confirmPassword").fill(password);
  await page.locator("#unlock").click(); // Sign-in is on the chat home page.
  await page.locator("#openModel").filter({hasText:"Claude Fable 5.2"}).waitFor();
}
async function shot(page,name){if(out){fs.mkdirSync(out,{recursive:true});await page.screenshot({path:path.join(out,name+".png")});}}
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
      await login(page);
      assert.equal(await page.locator('[data-chat-mode="basic"]').getAttribute("aria-pressed"),"true");
      assert.equal(await page.locator("#planning").isChecked(),false);
      await shot(page,"modes-default-"+device);
      await page.locator("#openModel").click();await page.locator("#modelDialog[open]").waitFor();await page.locator('[data-chat-mode="viktor"]').click();await page.locator("#planning").check();await page.locator("#closeModel").click();
      await page.reload();await page.locator("#openModel").filter({hasText:"Claude Fable 5.2"}).waitFor();
      assert.equal(await page.locator('[data-chat-mode="viktor"]').getAttribute("aria-pressed"),"true");
      assert.equal(await page.locator("#planning").isChecked(),true);
      assert.match(await page.locator("#chatModeHelp").innerText(),/No outside changes or spending/);
      // Presets remain model shortcuts: neither mode nor planning is changed.
      await page.locator("#openModel").click();
      await page.locator('[data-preset="balanced"]').click();await page.locator("#closeModel").click();
      assert.equal(await page.locator('[data-chat-mode="viktor"]').getAttribute("aria-pressed"),"true");
      assert.equal(await page.locator("#planning").isChecked(),true);
      const prefs=await page.evaluate(()=>JSON.parse(localStorage.getItem("viktor-router.chat-preferences")));
      assert.deepEqual(prefs,{mode:"viktor",planning:true});
      await shot(page,"modes-viktor-plan-"+device);
      // Both modes, with or without planning, use the chosen exact model pair.
      for(const mode of ["basic","viktor"])for(const planning of [false,true]){
        await page.locator("#openModel").click();await page.locator("#modelDialog[open]").waitFor();await page.locator(`[data-chat-mode="${mode}"]`).click();await page.locator("#planning").setChecked(planning);
        assert.equal(await page.locator("#planning").isEnabled(),true,"planning is offered in either mode");await page.locator("#closeModel").click();
        await page.locator("#prompt").fill("Help me plan a small launch.");
        const before=sends,request=page.waitForRequest(r=>r.url().endsWith("/api/chat/send")&&r.method()==="POST");
        const accepted=page.waitForResponse(r=>r.url().endsWith("/api/chat/send")&&r.request().method()==="POST");
        await page.locator("#send").click();
        const payload=(await request).postDataJSON();
        assert.equal((await accepted).status(),202);
        assert.equal(payload.mode,mode);assert.equal(payload.planning,planning);
        assert.equal(payload.model,"gpt-6.1-sol");assert.equal(payload.effort,"medium");
        await page.locator("#pending:not([hidden])").waitFor();
        assert.equal(await page.locator('[data-chat-mode="basic"]').isDisabled(),true);
        assert.equal(await page.locator('[data-chat-mode="viktor"]').isDisabled(),true);
        assert.equal(await page.locator("#planning").isDisabled(),true);
        assert.equal(await page.locator(".message-plan").count(),0,"no simulated live plan");
        if(mode==="basic"&&planning){
          await page.reload();await page.locator("#pending:not([hidden])").waitFor();
          assert.equal(await page.locator('[data-chat-mode="basic"]').getAttribute("aria-pressed"),"true");
          assert.equal(await page.locator("#planning").isChecked(),true);
        }
        await page.locator(".message.assistant").waitFor();
        assert.equal(sends,before+1,"reloading never resends a webhook");
        assert.equal(await page.locator(".message-plan").count(),planning?1:0);
        assert.match(await page.locator(".message.assistant .message-head").innerText(),mode==="viktor"?/^Viktor ·/:/^Basic AI ·/);
        if(planning){
          const plan=await page.locator(".message-plan pre").innerText();
          assert.match(plan,/## A small, reversible start\n1\. Clarify/);
          assert.match(plan,/no agent was called/);
          assert.equal(await page.locator(".message-plan").getAttribute("open"),"");
          await page.locator(".message-plan summary").click();
          assert.equal(await page.locator(".message-plan pre").isVisible(),false);
          await page.locator(".message-plan summary").click();
          await page.reload();await page.locator(".message-plan pre").waitFor();
          assert.equal(await page.locator(".message-plan pre").innerText(),plan,"saved plan survives reload");
          assert.equal(await page.locator(".answer-title").innerText(),"Answer");
          const positions=await page.evaluate(()=>[".message-plan",".answer-title"].map(s=>document.querySelector(s).getBoundingClientRect().top));
          assert.ok(positions[0]<positions[1],"the plan is shown above the answer");
          await shot(page,`plan-${mode}-${device}`);
        }
        await page.locator("#openHistory").click();await page.locator("#menuNew").click();await page.waitForFunction(()=>!document.querySelector("#historyDialog").open);
        // Reload resets the existing model picker to its default; reselect the same shortcut.
        await page.locator("#openModel").click();
        await page.locator('[data-preset="balanced"]').click();await page.locator("#closeModel").click();
      }
      // Corrupt or outdated preferences do not break chat.
      await page.evaluate(()=>localStorage.setItem("viktor-router.chat-preferences",JSON.stringify({mode:"unknown",planning:"true"})));
      await page.reload();await page.locator("#openModel").filter({hasText:"Claude Fable 5.2"}).waitFor();
      assert.equal(await page.locator('[data-chat-mode="basic"]').getAttribute("aria-pressed"),"true");
      assert.equal(await page.locator("#planning").isChecked(),false);
      for(const width of [320,375,600,768,1024]){
        await page.setViewportSize({width,height:900});
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,"overflow at "+width);
      }
      assert.deepEqual(errors,[]);
      console.log(`${device}: PASS defaults/persistence, independent presets, all four mode-planning combinations, queued reload, stored plan, disabled states and responsive layout`);
      await context.close();
    }
    const context=await browser.newContext();
    await context.addInitScript(()=>{if(location.pathname==="/")Object.defineProperty(window,"localStorage",{get(){throw Error("storage disabled fixture");}});});
    const page=await context.newPage();await login(page);
    await page.locator("#openModel").click();await page.locator("#modelDialog[open]").waitFor();await page.locator('[data-chat-mode="viktor"]').click();await page.locator("#planning").check();
    assert.equal(await page.locator('[data-chat-mode="viktor"]').getAttribute("aria-pressed"),"true");
    assert.equal(await page.locator("#planning").isChecked(),true);
    console.log("PASS blocked browser storage: choices remain usable; no real agent was called");
    await context.close();
  }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
