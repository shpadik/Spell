const {fillOwnerCredentials}=require("./owner-fixture.cjs");
// Synthetic local webhooks only. Run with PLAYWRIGHT_MODULE=… node test/ui-chat-controls.cjs.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || "playwright");
const {spawn}=require("node:child_process");
const assert=require("node:assert/strict"), fs=require("node:fs"), path=require("node:path");
const port=8847, base="http://localhost:"+port, proof=process.env.PROOF_DIR, head=!process.env.EXPECT_BASE;
const server=spawn(process.execPath,["test/dev-server.mjs"],{cwd:process.env.APP_ROOT || path.join(__dirname,".."),
  env:{...process.env,PORT:String(port),PREVIEW_WORKSPACE:"1",PREVIEW_HOLD_CHAT:"1"},stdio:["ignore","pipe","inherit"]});
let browser;
(async()=>{
  await new Promise((resolve,reject)=>{server.stdout.on("data",b=>{if(String(b).includes("http://"))resolve();});server.on("exit",c=>reject(Error("Fixture exited "+c)));});
  browser=await chromium.launch({headless:true,args:["--no-sandbox"]});
  for(const [label,viewport] of [["mobile",{width:390,height:844}],["desktop",{width:1440,height:900}]]) {
    const context=await browser.newContext({viewport,deviceScaleFactor:2,hasTouch:label==="mobile"});
    await context.route("**/*",r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
    const page=await context.newPage(),errors=[], deletes=[];
    page.on("pageerror",e=>errors.push(e.message));
    page.on("request",r=>{if(r.method()==="DELETE")deletes.push(r.url());});
    const at=id=>page.locator("#"+id);
    const shot=async name=>{if(proof){fs.mkdirSync(proof,{recursive:true});await page.screenshot({path:path.join(proof,label+"-"+name+".png")});}};
    const answer=async data=>assert.equal((await context.request.post(base+"/__fixture/answer",{data})).status(),200);
    const send=async text=>{
      await at("prompt").fill(text); await page.waitForFunction(()=>!document.querySelector("#send").disabled);
      const response=page.waitForResponse(r=>r.request().method()==="POST"&&r.url().endsWith("/api/chat/send"));
      await at("send").click(); assert.equal((await response).status(),202);
    };
    const nav=async()=>{
      if(label==="desktop")return at("railNav");
      if(!await page.locator("#historyDialog[open]").count())await at("openHistory").click();
      await page.waitForTimeout(350); return at("history");
    };
    const closeNav=async()=>{if(await page.locator("#historyDialog[open]").count()){await page.keyboard.press("Escape");await page.waitForFunction(()=>!document.querySelector("#historyDialog").open);}};
    await page.goto(base);await page.waitForFunction(()=>!document.querySelector("#unlock").disabled);
    const password="fixture-"+require("node:crypto").randomBytes(16).toString("hex");
    await fillOwnerCredentials(page);await at("password").fill(password);
    if(await at("confirmPassword").isVisible())await at("confirmPassword").fill(password);
    // Each viewport has a fresh cookie jar but shares the fixture's owner.
    if(label==="desktop") {
      // Sign in using the fixture password saved from the first viewport.
      await fillOwnerCredentials(page);await at("password").fill(global.fixturePassword);
    } else global.fixturePassword=password;
    await at("unlock").click();await at("makeJob").waitFor();
    if(label==="desktop") {await page.waitForFunction(()=>!document.querySelector("#railNew").disabled);await at("railNew").click();}
    await send("Plan a small garden");
    await page.waitForTimeout(1100);await answer({status:"done",answer:"Start with herbs in two pots. Add more after the first harvest."});
    await page.locator(".message.assistant").last().waitFor();
    const current=new URL(page.url()).hash.slice(1);
    if(head) {
      const worked=page.locator(".message.assistant .worked-time").last();
      await worked.waitFor();assert.match(await worked.textContent(),/^Worked for \d+s$/);
      const saved=await worked.textContent();await page.reload();await worked.waitFor();assert.equal(await worked.textContent(),saved);
      assert.equal(await page.locator(".message.user .worked-time").count(),0);
    }
    await shot("reply");
    let root=await nav();
    await root.locator(".chat-row").first().waitFor();
    if(head) {
      const first=root.locator(".chat-entry").first(), bounds=await first.boundingBox();
      const button=await first.locator(".chat-delete").boundingBox(), title=await first.locator(".chat-row").boundingBox();
      assert.equal(button.width,44);assert.ok(title.width>=bounds.width-48,"chat title keeps the space beside the 44px action");
    }
    await shot("chats");
    if(!head){await context.close();continue;}
    const entry=()=>root.locator(`.chat-entry[data-chat="${current}"]`);
    const row=()=>entry().locator(".chat-row");
    const hold=async event=>{
      await row().dispatchEvent("pointerdown",{pointerId:1,pointerType:"touch",isPrimary:true,button:0,clientX:80,clientY:180});
      if(event)await row().dispatchEvent(event,event==="pointermove"?{pointerId:1,clientX:80,clientY:230}:{pointerId:1});
      await page.waitForTimeout(650);
    };
    for(const event of ["pointermove","pointercancel","pointerleave"]) {
      await hold(event);assert.equal(await at("deleteChatDialog").evaluate(d=>d.open),false,event+" cancels hold");
    }
    await hold();await page.locator("#deleteChatDialog[open]").waitFor();
    assert.equal(deletes.length,0);assert.equal(await at("cancelDeleteChat").evaluate(b=>b===document.activeElement),true);
    await shot("confirm");await page.keyboard.press("Escape");
    assert.equal(deletes.length,0);
    // The release click following a hold must not navigate.
    await row().dispatchEvent("pointerup",{pointerId:1});await row().dispatchEvent("click");
    assert.equal(await at("deleteChatDialog").evaluate(d=>d.open),false);
    if(label==="mobile")assert.equal(await at("historyDialog").evaluate(d=>d.open),true);
    await row().focus();await page.keyboard.press("Shift+F10");await page.locator("#deleteChatDialog[open]").waitFor();
    await at("cancelDeleteChat").click();assert.equal(deletes.length,0);
    await entry().locator(".chat-delete").click();await page.locator("#deleteChatDialog[open]").waitFor();
    // A network failure keeps the confirmation open and the chat/draft intact.
    await page.route("**/api/chat/threads/"+current,r=>r.request().method()==="DELETE"?r.fulfill({status:503,contentType:"application/json",body:'{"error":"Fixture: deletion unavailable"}'}):r.continue());
    await at("confirmDeleteChat").click();await at("deleteChatError").getByText("Fixture: deletion unavailable").waitFor();
    assert.equal(await at("deleteChatDialog").evaluate(d=>d.open),true);assert.equal(await entry().count(),1);
    await page.unroute("**/api/chat/threads/"+current);
    await at("confirmDeleteChat").click();await page.waitForFunction(()=>!document.querySelector("#deleteChatDialog").open);
    assert.equal(await entry().count(),0);assert.equal(await page.locator("#messages .message").count(),0);
    await closeNav();
    // No Router text cap; the actual fixture transport receives the whole draft.
    await send("x".repeat(260000));
    await answer({status:"done",answer:"The complete long draft arrived."});await page.locator(".message.assistant").waitFor();
    const kept=new URL(page.url()).hash.slice(1);
    await at("prompt").fill("Keep this draft");
    // Populate enough local synthetic chats to exercise the second page.
    const first=await (await context.request.get(base+"/api/chat/threads/"+kept)).json();
    for(let i=0;i<52;i++)assert.equal((await context.request.post(base+"/api/chat/send",{data:{
      id:require("node:crypto").randomUUID(),text:"Older navigation fixture "+i,model:"claude-fable-5-2",effort:"high",attachments:[]
    }})).status(),202);
    root=await nav();
    // Desktop list refreshes through the same drawer-open control.
    if(label==="desktop"){await at("openHistory").click();await closeNav();root=at("railNav");}
    await root.locator(".history-more").waitFor();await root.locator(".history-more").click();
    await root.locator(`.chat-entry[data-chat="${kept}"]`).waitFor();
    assert.ok(await root.locator('[data-section="recents"] .chat-row').count()>50);
    // Deleting a different chat preserves the current reply and unsent draft.
    await root.locator(".chat-delete").first().click();await at("confirmDeleteChat").click();
    await page.waitForFunction(()=>!document.querySelector("#deleteChatDialog").open);
    await closeNav();
    assert.equal(await at("prompt").inputValue(),"Keep this draft");assert.equal(new URL(page.url()).hash.slice(1),kept);
    assert.ok(first.messages.length===2);
    assert.deepEqual(errors,[]);
    console.log(label+": measured timing/reload, long press/cancel/scroll, keyboard/button, failure/retry, active+other delete, long text and older chats passed");
    await context.close();
  }
})().then(async()=>{await browser?.close();server.kill();}).catch(async e=>{console.error(e);await browser?.close();server.kill();process.exitCode=1;});
