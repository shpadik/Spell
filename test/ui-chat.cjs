const {fillOwnerCredentials}=require("./owner-fixture.cjs");
// Optional browser verification. Install Playwright outside this dependency-free app:
// PLAYWRIGHT_MODULE=/path/to/playwright node test/ui-chat.cjs
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const openSettingsVia=async page=>{if(await page.locator("#openSettings").isVisible())return page.locator("#openSettings").click();await page.locator("#openHistory").click();await page.locator("#menuSettings").click();await page.locator("#settingsDialog[open]").waitFor();};
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const assert = require("node:assert/strict");
const path = require("node:path");
const root = path.join(__dirname,".."), out = process.env.PROOF_DIR || fs.mkdtempSync(path.join(os.tmpdir(),"router-chat-proof-"));
fs.mkdirSync(out,{recursive:true,mode:0o700});
const servers = [];
function server(port, cwd, fixture=false, legacy=false) {
  const child = spawn(process.execPath,["test/dev-server.mjs"],{
    cwd,env:{...process.env,PORT:String(port),PREVIEW_WORKSPACE:fixture?"1":"0",PREVIEW_LEGACY_PIN:legacy?"1":"0"},stdio:["ignore","pipe","pipe"],
  });
  servers.push(child);
  return new Promise((resolve,reject) => { child.stdout.on("data", b => { if(String(b).includes("http://")) resolve(); }); child.stderr.on("data",b => process.stderr.write(b)); child.on("error",reject); child.on("exit",code => { if(code) reject(Error("Preview exited "+code)); }); });
}
const PASSWORD=require("node:crypto").randomBytes(11).toString("base64url"); // 15-character manager-shaped fixture; never a real credential.
// Signed in and usable: the page keeps #app hidden until the session is confirmed.
const appReady=page=>page.waitForFunction(()=>{const app=document.querySelector("#app");return !!app&&!app.hidden&&!app.inert;});
// One page: credits and Settings are the sheet behind ⚙.
async function openDashboard(page){
 if(!await page.locator("#settingsDialog[open]").count())await openSettingsVia(page);
 await page.locator("#settingsDialog[open]").waitFor();
}
async function phonePhotoFixture(page) {
  const data=await page.evaluate(()=>{
    const canvas=document.createElement("canvas");canvas.width=3200;canvas.height=2400;
    const ctx=canvas.getContext("2d"),sky=ctx.createLinearGradient(0,0,0,2400);
    sky.addColorStop(0,"#6c9dbb");sky.addColorStop(.58,"#d4ddd0");sky.addColorStop(.59,"#789c99");sky.addColorStop(1,"#284b51");
    ctx.fillStyle=sky;ctx.fillRect(0,0,3200,2400);
    ctx.fillStyle="#778f8b";ctx.beginPath();ctx.moveTo(0,1450);ctx.lineTo(600,720);ctx.lineTo(1340,1510);ctx.lineTo(2250,650);ctx.lineTo(3200,1450);ctx.fill();
    ctx.fillStyle="#354f51";ctx.beginPath();ctx.moveTo(0,1600);ctx.lineTo(850,1150);ctx.lineTo(1600,1620);ctx.lineTo(2600,1120);ctx.lineTo(3200,1650);ctx.fill();
    // Seeded fine grain makes a genuinely multi-MB camera-sized PNG, no external photo/data.
    const pixels=ctx.getImageData(0,0,3200,2400);let seed=173;
    for(let i=0;i<pixels.data.length;i+=4){seed=(Math.imul(seed,1664525)+1013904223)|0;const n=(seed>>>28)-8;for(let c=0;c<3;c++)pixels.data[i+c]=Math.max(0,Math.min(255,pixels.data[i+c]+n));}
    ctx.putImageData(pixels,0,0);return canvas.toDataURL("image/png").split(",")[1];
  });
  return Buffer.from(data,"base64");
}
async function login(page,url,capture) {
  await page.goto(url);
  await page.locator("#unlock:not([disabled])").waitFor();
  if(capture) await page.screenshot({path:path.join(out,capture)});
  if(await page.locator("#password").count()) {
    assert.equal(await page.locator("#gateForm").getAttribute("autocomplete"), "on");
    assert.equal(await page.locator("#gateForm [name=username]").inputValue(), "owner");
    assert.equal(await page.locator("#password").getAttribute("name"), "password");
    assert.equal(await page.locator("#password").getAttribute("minlength"), "8");
    assert.equal(await page.locator("#password").getAttribute("autocomplete"), await page.locator("#confirmPassword").isVisible() ? "new-password" : "current-password");
    await fillOwnerCredentials(page);await page.locator("#password").fill(PASSWORD);
    if(await page.locator("#confirmPassword").isVisible()) await page.locator("#confirmPassword").fill(PASSWORD);
  } else {
    await page.locator("#pin").fill("135790");
    if(await page.locator("#confirmPin").isVisible()) await page.locator("#confirmPin").fill("135790");
  }
  await page.locator("#unlock").click();
  await appReady(page);
}
(async() => {
  let browser;
  try {
    await Promise.all([server(8791,root),server(8792,root,true),server(8794,root,false,true),...(process.env.BEFORE_ROOT?[server(8790,process.env.BEFORE_ROOT)]:[])]);
    browser = await chromium.launch({headless:true,args:["--no-sandbox"],...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE}:{})});
    const errors = [];
    for (const [name,viewport] of [["desktop",{width:1440,height:1000}],["phone",{width:390,height:844}]]) {
      const context = await browser.newContext({viewport,deviceScaleFactor:2,reducedMotion:"reduce"});
      const page = await context.newPage();
      page.on("pageerror",e=>errors.push(String(e)));
      page.on("console",msg=>{ if(msg.type()==="error") console.error("BROWSER",msg.text()); });
      page.on("response",async res=>{ if(res.status()>=400) console.error("HTTP",res.status(),res.url(),(await res.text()).slice(0,400)); });
      if(process.env.BEFORE_ROOT) {
        await login(page,"http://localhost:8790",`signin-before-${name}.png`);
        await page.screenshot({path:path.join(out,`before-${name}.png`)});
        await openSettingsVia(page);
        await page.locator("#settingsDialog[open]").waitFor();
        await page.screenshot({path:path.join(out,`settings-before-${name}.png`)});
        await page.locator("#closeSettings").click();
      }
      await context.clearCookies();
      await login(page,"http://localhost:8791",`signin-after-${name}.png`);
      assert.equal(page.url(),"http://localhost:8791/","sign-in lands in chat, on the home address");
      assert.equal(await page.locator("#composer").isVisible(),true);
      await page.reload();
      await appReady(page);
      assert.equal(await page.locator("#locked").isVisible(),false,"device remembered without entering password twice");
      await openDashboard(page);
      await page.locator("#integrationsTab").click();
      assert.equal(await page.getByText("Every Chat message goes to this one link.").isVisible(),true);
      assert.equal(await page.locator("#pinForm").count(),0);
      await page.screenshot({path:path.join(out,`settings-after-${name}.png`)});
      // The one webhook form: the connection sheet, opened on top of Settings.
      await page.locator("#integrationsTab").click();await page.locator("#settingsConnection").click();await page.locator("#connectionDialog[open]").waitFor();
      await page.locator("#connectionUrl").fill("https://api.viktor.com/api/triggers/in/webhook/ui-fixture?token=WRITE-ONLY-UI-FIXTURE");
      await page.locator("#saveConnection").click();
      await page.locator("#connectionMessage").filter({hasText:"Saved."}).waitFor();
      assert.equal(await page.locator("#connectionUrl").inputValue(),"");
      await page.locator("#closeConnection").click();
      await page.locator("#chatWebhookState").filter({hasText:"connected for Chat"}).waitFor();
      assert.ok(!(await page.locator("#settingsDialog").innerText()).includes("WRITE-ONLY-UI-FIXTURE"));
      await page.locator("#integrationsTab").click();await page.locator("#settingsConnection").click();await page.locator("#connectionDialog[open]").waitFor();
      page.once("dialog",d=>d.accept());
      await page.locator("#disconnectChat").click();
      await page.locator("#connectionMessage").filter({hasText:"Disconnected."}).waitFor();
      await page.locator("#closeConnection").click();
      await page.locator("#chatWebhookState").filter({hasText:"Not connected"}).waitFor();
      await page.locator("#closeSettings").click();
      await page.getByText("Connect your workspace",{exact:true}).waitFor();
      assert.match(await page.locator("#noticeText").innerText(),/Paste your Viktor/);
      await page.locator("#prompt").fill("A no-key test");
      assert.equal(await page.locator("#send").isDisabled(),true);
      await page.locator("#prompt").fill("");
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth > innerWidth),false);
      await page.screenshot({path:path.join(out,`after-${name}.png`)});
      await page.locator("#openConnection").click();
      await page.locator("#connectionUrl").fill("https://api.viktor.com/api/triggers/in/webhook/ui-fixture?token=PRIVATE-UI-FIXTURE");
      await page.locator("#saveConnection").click();
      await page.locator("#connectionMessage").filter({hasText:"Saved."}).waitFor();
      assert.equal(await page.locator("#connectionUrl").inputValue(),"");
      assert.ok(!(await page.locator("body").innerText()).includes("PRIVATE-UI-FIXTURE"));
      page.once("dialog",d=>d.accept());
      await page.locator("#disconnectChat").click();
      await page.locator("#connectionMessage").filter({hasText:"Disconnected."}).waitFor();
      await page.locator("#closeConnection").click();
      // Verify asynchronous webhook delivery with a local fixture, not a live agent.
      await login(page,"http://localhost:8792");
      try { await page.locator("#openModel").filter({hasText:"Claude Fable 5.2"}).waitFor({timeout:10000}); }
      catch(e) { console.error("UI STATE",await page.locator("body").innerText()); await page.screenshot({path:path.join(out,"failure.png")}); throw e; }
      await page.locator("#openModel").click();
      await page.locator("#modelDialog[open]").waitFor();
      assert.equal(await page.locator("#effort").inputValue(),"2"); // documented recommended high
      assert.equal(await page.locator("#effortLabels .recommended-label").isVisible(),true);
      assert.match(await page.locator("#effortLabels").innerText(),/Low[\s\S]*Max/);
      await page.screenshot({path:path.join(out,`models-${name}-fixture.png`)});
      await page.locator("#modelRow").click();
      assert.equal(await page.locator(".model-option").count(),14);
      assert.deepEqual(await page.locator(".provider-heading").allTextContents(),["Anthropic","OpenAI","Google","xAI"]);
      // Provider marks are the page's inline symbols (the preview's own icons), never a fetched image.
      assert.equal(await page.locator(".model-option img").count(),0);
      for(const [id,provider] of [["claude-fable-5-2","anthropic"],["gpt-6-astra","openai"],["gemini-4-hydrogen","google"],["grok-4.7","xai"]]) {
        assert.equal(await page.locator(`[data-model="${id}"] svg.pi use`).getAttribute("href"),"#p-"+provider,id);
        assert.equal(await page.locator("#p-"+provider).count(),1);
      }
      assert.equal(await page.locator(".model-option .fast-mark").count(),8);
      await page.screenshot({path:path.join(out,`model-list-${name}-fixture.png`)});
      await page.locator("#modelSearch").fill("no-match-for-this");
      assert.equal(await page.locator("#modelEmpty").isVisible(),true);
      assert.equal(await page.locator("#selectedModelName").innerText(),"Claude Fable 5.2","search never changes the chosen model");
      await page.locator("#modelSearch").fill("gpt-6.3-astra");
      await page.locator('[data-model="gpt-6.3-astra"]').click();
      assert.equal(await page.locator("#effortLabels .recommended-label").count(),0);
      await page.locator("#modelRow").click();
      await page.locator("#modelSearch").fill("gemini-4-hydrogen");
      await page.locator('[data-model="gemini-4-hydrogen"]').click();
      assert.equal(await page.locator("#effort").getAttribute("max"),"3");
      assert.equal(await page.locator("#effortLabels .recommended-label").count(),0);
      // Native range keyboard semantics, and preserve a custom model/effort across presets.
      await page.locator("#effort").focus(); await page.keyboard.press("End");
      assert.equal(await page.locator("#effort").inputValue(),"3");
      // Model row slides to "Choose a model"; Back returns to the sheet.
      await page.locator("#modelRow").click();
      assert.equal(await page.locator("#modelMain").isVisible(),false);
      assert.equal(await page.locator("#pickerTitle").innerText(),"Choose a model");
      await page.locator("#modelBack").click();
      assert.equal(await page.locator("#modelMain").isVisible(),true);
      assert.equal(await page.locator("#modelOptions").isVisible(),false);
      // Two radio cards, one open at a time. Preset: 3-stop native range and its labelled stops.
      assert.equal(await page.locator("#presetContent").isVisible(),false);
      await page.locator("#presetMode").click();
      assert.equal(await page.locator("#presetMode").getAttribute("aria-checked"),"true");
      assert.equal(await page.locator("#customContent").isVisible(),false);
      await page.locator('[data-preset="ultra"]').click();
      assert.equal(await page.locator("#presetSlider").getAttribute("max"),"2");
      assert.match(await page.locator("#presetSlider").getAttribute("aria-valuetext"),/^Ultra/);
      await page.locator("#presetSlider").focus(); await page.keyboard.press("ArrowLeft");
      assert.match(await page.locator("#presetSlider").getAttribute("aria-valuetext"),/^Smart/);
      assert.equal(await page.locator("#chipName").innerText(),"Smart");
      const presetBoxes=await page.evaluate(()=>["presetDescription","presetModel","presetBar","stops"].map(id=>{const r=document.getElementById(id).getBoundingClientRect();return {id,y:r.y};}));
      assert.ok(presetBoxes[0].y<presetBoxes[1].y && presetBoxes[1].y<presetBoxes[2].y,"description and model/price precede the three-stop rail");
      await page.screenshot({path:path.join(out,`preset-smart-${name}-fixture.png`)});
      await page.locator("#customMode").click();
      assert.equal(await page.locator("#selectedModelName").innerText(),"Gemini 4 Hydrogen");
      assert.equal(await page.locator("#effort").inputValue(),"3");
      await page.locator("#modelRow").click();
      await page.locator("#modelSearch").fill("claude-fable-5-2");
      await page.locator('[data-model="claude-fable-5-2"]').click();
      await page.locator("#closeModel").click();
      await page.locator("#prompt").fill("Help me turn a new idea into a practical first week.");
      assert.equal(await page.locator("#voice").isDisabled(),await page.evaluate(()=>!(window.SpeechRecognition || window.webkitSpeechRecognition)));
      await page.screenshot({path:path.join(out,`composer-${name}-fixture.png`)});
      const photo=await phonePhotoFixture(page);assert.ok(photo.length>2000000,"normal multi-MB phone-sized source fixture");
      await page.locator("#filePicker").setInputFiles({name:"phone-landscape.png",mimeType:"image/png",buffer:photo});
      await page.locator("#attachments img").waitFor();
      await page.locator("#attachmentStatus").filter({hasText:"Photo ready"}).waitFor();
      const prepared=await page.locator("#attachments img").evaluate(async img=>{await img.decode();return{width:img.naturalWidth,height:img.naturalHeight,src:img.src};});
      assert.ok(Math.max(prepared.width,prepared.height)<=1280);
      assert.ok(prepared.src.startsWith("data:image/jpeg;base64,"));
      const encodedBytes=Buffer.from(prepared.src.split(",")[1],"base64").length;
      assert.ok(encodedBytes<=80000);
      fs.writeFileSync(path.join(out,`photo-metrics-${name}.json`),JSON.stringify({original_bytes:photo.length,encoded_bytes:encodedBytes,width:prepared.width,height:prepared.height}));
      console.log(`${name}: phone photo ${photo.length} bytes → JPEG ${encodedBytes} bytes (${prepared.width}×${prepared.height})`);
      assert.equal(await page.locator("#send").isEnabled(),true);
      await page.screenshot({path:path.join(out,`photo-attached-${name}-fixture.png`)});
      await page.locator("#filePicker").setInputFiles({name:"notes.txt",mimeType:"text/plain",buffer:Buffer.from("A small launch is easier to reverse.")});
      await page.locator("#attachments button").filter({hasText:"notes.txt"}).waitFor();
      await page.locator("#prompt").fill("Help me turn a new idea into a practical first week.");
      const submitted=page.waitForRequest(r=>r.url().endsWith("/api/chat/send")&&r.method()==="POST");
      await page.locator("#send").click();
      const delivered=(await submitted).postDataJSON();
      assert.equal(delivered.attachments.length,2);assert.equal(delivered.attachments[0].type,"image/jpeg");
      assert.ok(delivered.attachments.reduce((n,a)=>n+Buffer.from(a.data_base64,"base64").length,0)<=100000);
      await page.locator("#pending:not([hidden])").waitFor();
      await page.screenshot({path:path.join(out,`pending-${name}-fixture.png`)});
      // Reload while the agent fixture is still running; no second webhook send.
      await page.reload();
      await page.locator("#pending:not([hidden])").waitFor();
      await page.locator(".message.assistant").waitFor();
      assert.equal(await page.locator("#attachments button").count(),0);
      await page.locator(".thought summary").click(); assert.match(await page.locator(".thought pre").innerText(),/Local fixture summary/);
      await page.screenshot({path:path.join(out,`conversation-${name}-fixture.png`)});
      const oldTitle = await page.locator(".message.user .message-body").innerText();
      await page.locator("#openHistory").click();await page.locator("#menuNew").click();await page.waitForFunction(()=>!document.querySelector("#historyDialog").open);
      assert.equal(await page.locator("#messages .message").count(),0); // The public-progress row also carries .message.
      await page.locator("#openHistory").click();
      await page.locator("#history button").filter({hasText:"Help me turn"}).first().click();
      await page.locator(".message.assistant").waitFor();
      assert.equal(await page.locator(".message.user .message-body").innerText(),oldTitle);
      await page.reload();
      await page.locator("#openModel").filter({hasText:"Claude Fable 5.2"}).waitFor();
      await page.locator(".message.assistant").waitFor();
      assert.equal(await page.locator("#deleteChat").count(),0,"no delete button under messages");
      assert.equal(await page.locator(".message.assistant .message-head").isVisible(),false,"no model meta line");
      await page.locator("#openHistory").click();await page.locator("#menuNew").click();await page.waitForFunction(()=>!document.querySelector("#historyDialog").open);
      // Every preset is a real exact pair sent through the existing asynchronous path.
      for(const [key,model,effort] of [["balanced","gpt-6.1-sol","medium"],["smart","claude-opus-5-5","medium"],["ultra","claude-opus-5-5","high"]]) {
        await page.locator("#openModel").click(); await page.locator("#presetMode").click();
        await page.locator(`[data-preset="${key}"]`).click();
        assert.equal(await page.locator(`[data-preset="${key}"]`).getAttribute("aria-pressed"),"true");
        assert.equal(await page.locator("#customContent").isVisible(),false);
        await page.screenshot({path:path.join(out,`preset-${key}-${name}-fixture.png`)});
        await page.locator("#closeModel").click(); await page.locator("#prompt").fill("Local fixture preset "+key);
        const request=page.waitForRequest(r=>r.url().endsWith("/api/chat/send")&&r.method()==="POST");
        await page.locator("#send").click(); const payload=(await request).postDataJSON();
        assert.equal(payload.model,model); assert.equal(payload.effort,effort);
        await page.locator(".message.assistant").waitFor();
        await page.locator("#openHistory").click();await page.locator("#menuNew").click();await page.waitForFunction(()=>!document.querySelector("#historyDialog").open);
      }
      console.log(`${name}: PASS all three presets delivered exact model/effort pairs via local callback fixture`);
      await page.locator("#openHistory").click(); await page.locator("#menuLock").click();
      await page.locator("#locked:not([hidden])").waitFor();
      assert.equal(await page.locator("#messages").innerText(),"");
      await context.close();
      console.log(`${name}: PASS sign-in → missing webhook → exact catalog/efforts → attachment → queued message → reload/poll → callback/summary → history → delete → lock`);
    }
    // Real-control migration: the pre-existing lock is never anonymously reset.
    {
      const context=await browser.newContext({viewport:{width:390,height:844}});
      const page=await context.newPage();
      await page.goto("http://localhost:8794");
      await page.locator("#legacyPin:not([disabled])").waitFor();
      assert.equal(await page.locator("#passwordFields").isVisible(),false);
      await page.locator("#legacyPin").fill("135790");
      await page.locator("#unlock").click();
      await page.getByRole("heading",{name:"Upgrade your password"}).waitFor();
      assert.equal(await page.locator("#password").getAttribute("autocomplete"), "new-password");
      assert.equal(await page.locator("#gateForm").getAttribute("action"), "/auth/migrate");
      await fillOwnerCredentials(page);await page.locator("#password").fill(PASSWORD);
      await page.locator("#confirmPassword").fill(PASSWORD);
      assert.equal(await page.locator("#passwordCount").innerText(),PASSWORD.length+" characters · 8 minimum");
      await page.locator("#unlock").click();
      await appReady(page);
      await page.reload();
      await appReady(page);
      assert.equal(await page.locator("#locked").isVisible(),false);
      await context.close();
      console.log("PASS: old owner code → password upgrade → reload remembered");
    }
    // Intermediate widths and a narrow phone, without layout overflow.
    const context = await browser.newContext({reducedMotion:"reduce"});
    const page = await context.newPage();
    await login(page,"http://localhost:8791");
    for(const width of [320,375,600,768,1024]) {
      await page.setViewportSize({width,height:900});
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth > innerWidth),false,`overflow at ${width}`);
    }
    await context.close();
    assert.deepEqual(errors,[]);
    console.log("PASS: 320/375/600/768/1024 widths; no browser JS errors. Screenshots: "+out);
  } finally {
    await browser?.close();
    for(const child of servers) child.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
