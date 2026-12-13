// Optional browser verification. Install Playwright outside this dependency-free app:
// PLAYWRIGHT_MODULE=/path/to/playwright node test/ui-chat.cjs
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const assert = require("node:assert/strict");
const path = require("node:path");
const root = path.join(__dirname,".."), out = process.env.PROOF_DIR || fs.mkdtempSync(path.join(os.tmpdir(),"router-chat-proof-"));
fs.mkdirSync(out,{recursive:true,mode:0o700});
const servers = [];
function server(port, cwd, fixture=false) {
  const child = spawn(process.execPath,["test/dev-server.mjs"],{
    cwd,env:{...process.env,PORT:String(port),PREVIEW_PROVIDER:fixture?"1":"0"},stdio:["ignore","pipe","pipe"],
  });
  servers.push(child);
  return new Promise((resolve,reject) => { child.stdout.on("data", b => { if(String(b).includes("http://")) resolve(); }); child.stderr.on("data",b => process.stderr.write(b)); child.on("error",reject); child.on("exit",code => { if(code) reject(Error("Preview exited "+code)); }); });
}
async function login(page,url) {
  await page.goto(url);
  await page.locator("#unlock:not([disabled])").waitFor();
  await page.locator("#pin").fill("135790");
  if(await page.locator("#confirmPin").isVisible()) await page.locator("#confirmPin").fill("135790");
  await page.locator("#unlock").click();
  await page.waitForFunction(() => !document.querySelector("#app").inert);
}
(async() => {
  let browser;
  try {
    await Promise.all([server(8791,root),server(8792,root,true),...(process.env.BEFORE_ROOT?[server(8790,process.env.BEFORE_ROOT)]:[])]);
    browser = await chromium.launch({headless:true,args:["--no-sandbox"],...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE}:{})});
    const errors = [];
    for (const [name,viewport] of [["desktop",{width:1440,height:1000}],["phone",{width:390,height:844}]]) {
      const context = await browser.newContext({viewport,deviceScaleFactor:2,reducedMotion:"reduce"});
      const page = await context.newPage();
      page.on("pageerror",e=>errors.push(String(e)));
      page.on("console",msg=>{ if(msg.type()==="error") console.error("BROWSER",msg.text()); });
      page.on("response",async res=>{ if(res.status()>=400) console.error("HTTP",res.status(),res.url(),(await res.text()).slice(0,400)); });
      if(process.env.BEFORE_ROOT) {
        await login(page,"http://localhost:8790");
        await page.screenshot({path:path.join(out,`before-${name}.png`)});
      }
      await login(page,"http://localhost:8791");
      await page.getByRole("link",{name:"Chat ↗"}).click();
      await page.getByText("One connection away").waitFor();
      assert.match(await page.locator("#noticeText").innerText(),/OPENROUTER_API_KEY/);
      await page.locator("#prompt").fill("A no-key test");
      assert.equal(await page.locator("#send").isDisabled(),true);
      await page.locator("#prompt").fill("");
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth > innerWidth),false);
      await page.screenshot({path:path.join(out,`after-${name}.png`)});
      // Verify the full path with the opt-in server fixture. No paid model call.
      await login(page,"http://localhost:8792");
      await page.getByRole("link",{name:"Chat ↗"}).click();
      try { await page.locator("#openModel").filter({hasText:"Local fixture"}).waitFor({timeout:10000}); }
      catch(e) { console.error("UI STATE",await page.locator("body").innerText()); await page.screenshot({path:path.join(out,"failure.png")}); throw e; }
      await page.locator("#openModel").click();
      await page.locator("#modelDialog[open]").waitFor();
      assert.equal(await page.locator("#effort").inputValue(),"2"); // provider default high
      assert.equal(await page.locator("#recommended").isVisible(),true);
      assert.match(await page.locator("#effortLabels").innerText(),/Low[\s\S]*Max/);
      await page.screenshot({path:path.join(out,`models-${name}-fixture.png`)});
      await page.locator("#modelSearch").fill("text only");
      assert.equal(await page.locator("#energy").isVisible(),false);
      await page.locator("#modelSearch").fill("reasoning");
      await page.locator("#doneModel").click();
      await page.locator("#filePicker").setInputFiles({name:"notes.txt",mimeType:"text/plain",buffer:Buffer.from("A small launch is easier to reverse.")});
      await page.locator("#attachments button").waitFor();
      await page.locator("#prompt").fill("Help me turn a new idea into a practical first week.");
      await page.locator("#send").click();
      await page.locator(".message.assistant").waitFor();
      assert.equal(await page.locator("#attachments button").count(),0);
      await page.getByText("Provider-shared reasoning",{exact:true}).click();
      await page.screenshot({path:path.join(out,`conversation-${name}-fixture.png`)});
      const oldTitle = await page.locator(".message.user .message-body").innerText();
      await page.locator(name==="phone"?"#mobileNew":"#newChat").click();
      assert.equal(await page.locator(".message").count(),0);
      if(name==="phone") {
        await page.locator("#openHistory").click();
        await page.locator("#mobileHistory button").filter({hasText:"Help me turn"}).first().click();
      } else await page.locator("#history button").filter({hasText:"Help me turn"}).first().click();
      await page.locator(".message.assistant").waitFor();
      assert.equal(await page.locator(".message.user .message-body").innerText(),oldTitle);
      await page.reload();
      await page.locator("#openModel").filter({hasText:"Local fixture"}).waitFor();
      if(name==="phone") { await page.locator("#openHistory").click(); await page.locator("#mobileHistory button").filter({hasText:"Help me turn"}).first().click(); }
      else await page.locator("#history button").filter({hasText:"Help me turn"}).first().click();
      await page.locator(".message.assistant").waitFor();
      page.once("dialog",d=>d.accept());
      await page.locator("#deleteChat").click();
      await page.waitForFunction(()=>document.querySelectorAll(".message").length===0);
      await page.locator("#lock").click();
      await page.locator("#locked:not([hidden])").waitFor();
      assert.equal(await page.locator("#messages").innerText(),"");
      await context.close();
      console.log(`${name}: PASS sign-in → no-key → catalog → effort → attachment → response/reasoning → history/reload → delete → lock`);
    }
    // Intermediate widths and a narrow phone, without layout overflow.
    const context = await browser.newContext({reducedMotion:"reduce"});
    const page = await context.newPage();
    await login(page,"http://localhost:8791"); await page.getByRole("link",{name:"Chat ↗"}).click();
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
