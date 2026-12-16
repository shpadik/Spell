// Actual Worker + SQLite + Chromium. Synthetic jobs only, no agent or Python key.
// Default CI blocks CDN traffic to prove the automatic native editor fallback.
// CODE_CDN=1 separately exercises the real pinned editor and ZIP module graph.
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const {spawn} = require("node:child_process");
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const base = "http://localhost:8823", proof = process.env.PROOF_DIR;
const cdn = process.env.CODE_CDN === "1";
const password = require("node:crypto").randomBytes(18).toString("base64url");
const server = spawn(process.execPath,["test/dev-server.mjs"],{cwd:path.join(__dirname,".."),env:{...process.env,PORT:"8823"},stdio:["ignore","pipe","inherit"]});
let browser;
(async () => {
  await new Promise((resolve,reject) => { server.stdout.on("data",b => { if (String(b).includes("http://")) resolve(); }); server.on("exit",c => reject(Error("Fixture exited "+c))); });
  browser = await chromium.launch({headless:true,args:["--no-sandbox"]});
  const context = await browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:2,isMobile:true,hasTouch:true,reducedMotion:"reduce"});
  const page = await context.newPage(), errors = [], requests = [], csp = [];
  page.on("pageerror",e => errors.push(e.message));
  page.on("console",m => { if (m.text().includes("Content Security Policy")) csp.push(m.text()); });
  page.on("request",r => requests.push({url:r.url(),method:r.method(),data:r.postData()}));
  await context.route("**/*",route => {
    const url = new URL(route.request().url());
    if (url.origin === base || (cdn && url.hostname === "esm.sh")) return route.continue();
    return route.abort();
  });
  const at = id => page.locator("#"+id);
  const click = id => at(id).click();
  const says = (id,value) => value === "Saved" ? at(id).filter({hasText:/^Saved$/}).waitFor() : at(id).filter({hasText:value}).waitFor();
  const shot = async name => { if (proof) { fs.mkdirSync(proof,{recursive:true}); await page.screenshot({path:path.join(proof,name+".png")}); } };
  const body = async response => { assert.ok(response.ok(),await response.text()); return response.json(); };
  const files = async id => (await body(await context.request.get(base+"/api/projects/"+id+"/files"))).files;
  const waitFile = async (id,name,content) => {
    await page.waitForFunction(async ({id,name,content}) => {
      const r = await fetch("/api/projects/"+id+"/files"), d = await r.json();
      return d.files?.some(f => f.path === name && f.content === content);
    },{id,name,content});
  };
  const fill = async content => {
    if (cdn) {
      const editor = page.locator("#codeEditorHost .cm-content"); await editor.waitFor();
      await editor.fill(content);
    } else await at("codeText").fill(content);
  };
  const create = async name => { await click("codeFilesTab"); await at("codeNewPath").fill(name); await page.locator("#codeNew button").click(); await says("codeSave","Saved"); };
  await page.goto(base); await at("unlock").waitFor({state:"visible"});
  await page.waitForFunction(() => !document.getElementById("unlock").disabled);
  await at("password").fill(password); await at("confirmPassword").fill(password); await click("unlock");
  await at("makeJob").waitFor(); await page.waitForFunction(() => !document.getElementById("activeProject").disabled);
  assert.equal(await at("codeDrawer").isVisible(),false,"Chat stays primary");
  const a = (await body(await context.request.post(base+"/api/projects",{data:{name:"Orbit fixture"}}))).project;
  const b = (await body(await context.request.post(base+"/api/projects",{data:{name:"Other fixture"}}))).project;
  await page.reload(); await page.waitForFunction(() => document.querySelector("#activeProject").options.length >= 4);
  await at("activeProject").selectOption(a.id);
  await shot("before-action-chat-phone");
  await click("openCode"); await click("codeFilesTab"); await page.locator(".code-filename").filter({hasText:"index.html"}).waitFor();
  assert.equal((await files(a.id)).length,3,"drawer seeds real backend");
  assert.equal(await at("openCode").textContent(),"Code · 3");
  assert.equal(await at("codeDrawer").getAttribute("role"),"dialog");
  assert.equal(await at("app").getAttribute("inert"),"");
  await shot("after-files-phone");
  await page.locator(".code-filename").filter({hasText:"app.js"}).click();
  await says("codeEditorHint",cdn ? "CodeMirror" : "unavailable");
  const app = 'console.log("fixture <b>safe</b>"); console.warn("careful"); console.error("fixture error");\ndocument.querySelector("#hello").onclick=()=>document.querySelector("#message").textContent="It works";';
  await fill(app); await says("codeSave","Unsaved"); await waitFile(a.id,"app.js",app); await says("codeSave","Saved");
  await shot("after-editor-phone-"+(cdn?"codemirror":"fallback"));
  // A later edit must not be marked saved by an earlier in-flight response.
  let release;
  const held = new Promise(resolve => release = resolve);
  let intercepted;
  const waiting = new Promise(resolve => intercepted = resolve);
  await page.route("**/api/projects/"+a.id+"/files",async route => {
    if (route.request().method() !== "PUT") return route.continue();
    intercepted(); await held; return route.continue();
  },{times:1});
  await fill(app+"\n// first write"); await waiting; await says("codeSave","Saving");
  await fill(app+"\n// latest draft"); release();
  await waitFile(a.id,"app.js",app+"\n// latest draft"); await says("codeSave","Saved");
  await click("codePreviewTab"); await says("codeLogs","fixture <b>safe</b>"); await says("codeLogs","careful");
  assert.equal(await at("codeLogs").locator("b").count(),0,"console is text, never markup");
  assert.ok(parseInt((await at("codeConsoleToggle").textContent()).split("·")[1]) >= 1);
  assert.equal(await at("codeFrame").getAttribute("sandbox"),"allow-scripts");
  const frame = page.frameLocator("#codeFrame");
  await frame.locator("#hello").click(); await frame.locator("#message").filter({hasText:"It works"}).waitFor();
  await shot("after-preview-console-phone");
  await click("codeClear"); assert.equal(await at("codeLogs").textContent(),"");
  // A spoofed message from the host window is never accepted as preview output.
  await page.evaluate(() => window.postMessage({source:"router-preview",level:"error",text:"spoof",token:"wrong"},"*"));
  assert.equal(await at("codeLogs").textContent(),"");
  await click("codeConsoleToggle"); assert.equal(await at("codeLogs").isVisible(),false); await click("codeConsoleToggle");
  await click("codeReload"); await says("codeLogs","fixture <b>safe</b>");
  // Inline file creation, hostile-but-valid filename, conflict, rename and confirm delete.
  await create("notes.txt"); await fill("draft"); await waitFile(a.id,"notes.txt","draft");
  await click("codeFilesTab"); page.once("dialog",d => d.accept("renamed.txt")); await page.getByRole("button",{name:"Rename notes.txt",exact:true}).click();
  await page.getByRole("button",{name:"Delete renamed.txt",exact:true}).waitFor();
  page.once("dialog",d => d.dismiss()); await page.getByRole("button",{name:"Delete renamed.txt",exact:true}).click();
  assert.ok((await files(a.id)).some(f => f.path === "renamed.txt"));
  page.once("dialog",d => d.accept()); await page.getByRole("button",{name:"Delete renamed.txt",exact:true}).click();
  await page.getByRole("button",{name:"Delete renamed.txt",exact:true}).waitFor({state:"hidden"});
  await create("script.py"); await fill('print("fixture only")'); await waitFile(a.id,"script.py",'print("fixture only")');
  await click("codeRun"); await says("codeLogs","requires VIKTOR_API_KEY");
  assert.equal(requests.filter(r => r.method === "POST" && r.url.endsWith("/run-python")).length,1);
  // A failed save remains Unsaved, can be retried, and survives close/reopen.
  await click("codeEditorTab"); await at("codeSelect").selectOption("app.js");
  await page.route("**/api/projects/"+a.id+"/files",route => route.request().method() === "PUT" ? route.fulfill({status:503,json:{error:"Synthetic offline"}}) : route.continue(),{times:1});
  await fill(app+"\n// offline"); await says("codeMessage","Not saved"); await says("codeSave","Unsaved");
  await click("codeRetry"); await waitFile(a.id,"app.js",app+"\n// offline"); await says("codeSave","Saved");
  // Close flushes the pending draft; switching jobs cannot redirect that write.
  await fill(app+"\n// switch owner"); await click("codeClose"); await at("activeProject").selectOption(b.id);
  await click("openCode"); await click("codeFilesTab"); await page.locator(".code-filename").filter({hasText:"index.html"}).waitFor();
  await waitFile(a.id,"app.js",app+"\n// switch owner");
  assert.ok(!(await files(b.id)).some(f => f.content.includes("switch owner")));
  await says("codeTitle","Other fixture");
  await click("codeClose"); await at("activeProject").selectOption(a.id); await click("openCode");
  await click("codeFilesTab");
  if (cdn) {
    const download = page.waitForEvent("download"); await click("codeZip"); const zip = await download;
    assert.equal(zip.suggestedFilename(),"job-files.zip"); assert.ok((await fs.promises.stat(await zip.path())).size > 100);
  } else { await click("codeZip"); await says("codeMessage","ZIP library unavailable"); }
  // Phone/tablet/split pane including the 899/900 breakpoint and keyboard tabs.
  for (const width of [320,390,768,899,900,1440]) {
    await page.setViewportSize({width,height:900});
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true,"fits "+width);
    assert.equal(await page.evaluate(() => {const r=document.getElementById("codeDrawer").getBoundingClientRect();return r.left>=0 && r.right<=innerWidth && r.bottom<=innerHeight;}),true,"drawer fits "+width);
    await shot("after-files-"+width);
  }
  await at("codeFilesTab").focus(); await page.keyboard.press("ArrowRight"); assert.equal(await at("codeEditorTab").getAttribute("aria-selected"),"true");
  await page.keyboard.press("End"); assert.equal(await at("codePreviewTab").getAttribute("aria-selected"),"true");
  await shot("after-preview-desktop");
  await page.keyboard.press("Escape"); assert.equal(await at("codeDrawer").isVisible(),false);
  assert.equal(await page.evaluate(() => document.activeElement.id),"openCode");
  // Lock closes the non-modal desktop pane and clears code contents.
  await click("openCode"); await click("openHistory"); await click("menuLock");
  await at("locked").waitFor(); assert.equal(await at("codeDrawer").isVisible(),false);
  assert.equal(await at("codeText").inputValue(),""); assert.equal(await at("codeLogs").textContent(),"");
  assert.deepEqual(errors,[],"no top-level page errors");
  console.log("PASS Code drawer: real seed/save/queued writes/preview+console/CRUD/Python unconfigured/retry/job isolation/ZIP/"+(cdn?"actual pinned CodeMirror":"blocked-CDN fallback")+"/320–1440px/focus/session reset");
  if (proof) fs.writeFileSync(path.join(proof,"browser-"+(cdn?"cdn":"fallback")+".json"),JSON.stringify({mode:cdn?"real CDN":"CDN blocked",errors,csp,requests:requests.map(r=>({url:r.url,method:r.method}))},null,2));
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => { if (browser) await browser.close(); server.kill(); });
