const {fillOwnerCredentials}=require("./owner-fixture.cjs");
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
  page.on("pageerror",e => { if (e.message !== "fixture runtime") errors.push(e.message); });
  page.on("console",m => { if (m.text().includes("Content Security Policy")) csp.push(m.text()); });
  page.on("request",r => requests.push({url:r.url(),method:r.method(),data:r.postData()}));
  // Page-level test handlers can settle a request first (fetch/fulfill/continue);
  // the context guard must not fail the suite when it sees that already-handled route.
  const settled = p => p.catch(e => { if (!/already handled/i.test(e.message)) throw e; });
  await context.route("**/*",route => {
    const url = new URL(route.request().url());
    if (url.origin === base || (cdn && url.hostname === "esm.sh")) return settled(route.continue());
    return settled(route.abort());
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
  await fillOwnerCredentials(page);await at("password").fill(password); await at("confirmPassword").fill(password); await click("unlock");
  await at("makeJob").waitFor(); await page.waitForFunction(() => !document.getElementById("activeProject").disabled);
  assert.equal(await at("codeDrawer").isVisible(),false,"Chat stays primary");
  const a = (await body(await context.request.post(base+"/api/projects",{data:{name:"Orbit fixture"}}))).project;
  const b = (await body(await context.request.post(base+"/api/projects",{data:{name:"Other fixture"}}))).project;
  await page.reload(); await page.waitForFunction(() => document.querySelector("#activeProject").options.length >= 4);
  await at("activeProject").selectOption(a.id);
  await shot("before-action-chat-phone");
  await click("openCode"); await click("codeFilesTab"); await page.locator(".code-filename").filter({hasText:"index.html"}).waitFor();
  assert.equal((await files(a.id)).length,3,"drawer seeds real backend");
  assert.equal(await at("openCode").textContent(),"Files · 3");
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
  assert.equal(await at("codeLogs").locator("div").count(),3,"one preview execution, not duplicate logs");
  assert.equal(await at("codeLogs").locator("b").count(),0,"console is text, never markup");
  assert.ok(Number.parseInt(await at("codeErrors").textContent(),10) >= 1);
  assert.equal(await at("codeFrame").getAttribute("sandbox"),"allow-scripts");
  const frame = page.frameLocator("#codeFrame");
  await frame.locator("#hello").click(); await frame.locator("#message").filter({hasText:"It works"}).waitFor();
  await shot("after-preview-console-phone");
  await frame.locator("body").evaluate(() => setTimeout(() => { throw Error("fixture runtime"); },0));
  await says("codeLogs","fixture runtime");
  await click("codeClear"); assert.equal(await at("codeLogs").textContent(),"");
  // A spoofed message from the host window is never accepted as preview output.
  await page.evaluate(() => window.postMessage({source:"router-preview",level:"error",text:"spoof",token:"wrong"},location.origin));
  assert.equal(await at("codeLogs").textContent(),"");
  await click("codeConsoleToggle"); assert.equal(await at("codeLogs").isVisible(),false); await click("codeConsoleToggle");
  await click("codeReload"); await says("codeLogs","fixture <b>safe</b>");
  // Aliases must never turn New File's PUT into an accidental overwrite.
  await click("codeFilesTab");
  const preserved = (await files(a.id)).find(f => f.path === "app.js").content;
  for (const alias of ["./app.js","/app.js","\\\\app.js"]) {
    await at("codeNewPath").fill(alias); await page.locator("#codeNew button").click();
    await says("codeMessage","already exists");
    assert.equal((await files(a.id)).find(f => f.path === "app.js").content,preserved);
  }
  // A slow refresh must not discard typing or a newer completed autosave.
  let releaseGet, gotGet;
  const getHeld = new Promise(resolve => releaseGet = resolve), getWaiting = new Promise(resolve => gotGet = resolve);
  await page.route("**/api/projects/"+a.id+"/files",async route => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch(); gotGet(); await getHeld; await route.fulfill({response});
  },{times:1});
  await click("codeRefresh"); await getWaiting;
  assert.equal(await at("codeNewPath").isDisabled(),true,"no creates while loading");
  await click("codeEditorTab"); await at("codeSelect").selectOption("app.js");
  const newer = app+"\n// keep newer draft";
  await fill(newer); await waitFile(a.id,"app.js",newer); releaseGet();
  await says("codeMessage","Kept your newer draft");
  if (cdn) assert.ok((await page.locator("#codeEditorHost .cm-content").textContent()).includes("keep newer draft"));
  else assert.equal(await at("codeText").inputValue(),newer);
  // Refresh captures the edit version BEFORE awaiting its own flushing PUT.
  let releasePut, gotPut;
  const putHeld = new Promise(resolve => releasePut = resolve), putWaiting = new Promise(resolve => gotPut = resolve);
  await page.route("**/api/projects/"+a.id+"/files",async route => {
    if (route.request().method() !== "PUT") return route.fallback();
    const response = await route.fetch(); gotPut(); await putHeld; await route.fulfill({response});
  },{times:1});
  await fill(app+"\\n// flushing first draft");
  await click("codeFilesTab"); await click("codeRefresh"); await putWaiting;
  await click("codeEditorTab"); await fill(app+"\\n// typed during flushing PUT"); releasePut();
  await waitFile(a.id,"app.js",app+"\\n// typed during flushing PUT");
  if (cdn) assert.ok((await page.locator("#codeEditorHost .cm-content").textContent()).includes("typed during flushing PUT"));
  else assert.ok((await at("codeText").inputValue()).includes("typed during flushing PUT"));
  // A fresh open re-fetches seed=1, and does not show stale cached saved text.
  await click("codeClose");
  await body(await context.request.put(base+"/api/projects/"+a.id+"/files",{data:{path:"app.js",content:newer+"\n// external update"}}));
  const reopened = page.waitForResponse(r => r.request().method() === "GET" && r.url().endsWith("/files?seed=1"));
  await click("openCode"); await reopened;
  await page.waitForFunction(() => !document.getElementById("codeRefresh").disabled);
  await at("codeSelect").selectOption("app.js");
  if (cdn) assert.ok((await page.locator("#codeEditorHost .cm-content").textContent()).includes("external update"));
  else assert.ok((await at("codeText").inputValue()).includes("external update"));
  // A failed refresh disables creation until successfully reloaded.
  await click("codeFilesTab");
  await page.route("**/api/projects/"+a.id+"/files",route => route.fulfill({status:503,json:{error:"Synthetic load error"}}),{times:1});
  await click("codeRefresh"); await says("codeMessage","Could not load files");
  assert.equal(await at("codeNewPath").isDisabled(),true);
  await click("codeRefresh"); await page.waitForFunction(() => !document.getElementById("codeNewPath").disabled);
  // Inline file creation, rename and confirm delete.
  await create("notes.txt"); await fill("draft"); await waitFile(a.id,"notes.txt","draft");
  await click("codeFilesTab"); page.once("dialog",d => d.accept("renamed.txt")); await page.getByRole("button",{name:"Rename notes.txt",exact:true}).click();
  await page.getByRole("button",{name:"Delete renamed.txt",exact:true}).waitFor();
  // Rename locks editor/selector from before flush until its reload completes.
  let releaseMove, gotMove;
  const moveHeld = new Promise(resolve => releaseMove = resolve), moveWaiting = new Promise(resolve => gotMove = resolve);
  await page.route("**/files/move",async route => {
    const response = await route.fetch(); gotMove(); await moveHeld; await route.fulfill({response});
  },{times:1});
  page.once("dialog",d => d.accept("locked.txt")); await page.getByRole("button",{name:"Rename renamed.txt",exact:true}).click();
  await moveWaiting; await click("codeEditorTab");
  assert.equal(await at("codeSelect").isDisabled(),true);
  assert.equal(await at("codeEditorPanel").evaluate(n => n.inert),true);
  assert.equal(await at("codeText").evaluate(n => n.readOnly),true);
  releaseMove(); await click("codeFilesTab"); await page.getByRole("button",{name:"Delete locked.txt",exact:true}).waitFor();
  assert.ok(!(await files(a.id)).some(f => f.path === "renamed.txt"),"rename cannot recreate the old path");
  assert.equal((await files(a.id)).find(f => f.path === "locked.txt").content,"draft");
  page.once("dialog",d => d.accept("renamed.txt")); await page.getByRole("button",{name:"Rename locked.txt",exact:true}).click();
  await page.getByRole("button",{name:"Delete renamed.txt",exact:true}).waitFor();
  page.once("dialog",d => d.dismiss()); await page.getByRole("button",{name:"Delete renamed.txt",exact:true}).click();
  assert.ok((await files(a.id)).some(f => f.path === "renamed.txt"));
  page.once("dialog",d => d.accept()); await page.getByRole("button",{name:"Delete renamed.txt",exact:true}).click();
  await page.getByRole("button",{name:"Delete renamed.txt",exact:true}).waitFor({state:"hidden"});
  await create("odd-<b>.txt"); await click("codeFilesTab");
  assert.equal(await page.locator("#codeFiles b").count(),0,"filenames are text, never markup");
  page.once("dialog",d => d.accept("style.css")); await page.getByRole("button",{name:"Rename odd-<b>.txt",exact:true}).click();
  await says("codeMessage","already exists");
  assert.ok((await files(a.id)).some(f => f.path === "odd-<b>.txt"),"rename collision keeps original");
  await create("script.py"); await fill('print("fixture only")'); await waitFile(a.id,"script.py",'print("fixture only")');
  await click("codeRun"); await says("codeLogs","requires VIKTOR_API_KEY");
  assert.equal(requests.filter(r => r.method === "POST" && r.url.endsWith("/run-python")).length,1);
  // Python fixture responses only: no secret and no external Python calls.
  // Printing a result always opens the console, and a queued result is not "finished".
  for (const result of [
    {ok:true,status:"completed",stdout:"fixture stdout",stderr:"fixture stderr",exit_code:1},
    {ok:true,status:"queued",stdout:null,stderr:null},
    {ok:true,status:"failed",stdout:null,stderr:null}
  ]) {
    await click("codeConsoleToggle"); assert.equal(await at("codeLogs").isVisible(),false);
    await click("codeEditorTab"); await at("codeSelect").selectOption("script.py");
    let releasePython, startedPython;
    const pythonHeld = new Promise(resolve => releasePython = resolve), pythonWaiting = new Promise(resolve => startedPython = resolve);
    await page.route("**/run-python",async route => { startedPython(); await pythonHeld; await route.fulfill({json:result}); },{times:1});
    await click("codeRun"); await pythonWaiting;
    await click("codeEditorTab"); assert.equal(await at("codeRun").isDisabled(),true,"one pending Python request");
    releasePython();
    await page.waitForFunction(() => !document.getElementById("codeRun").disabled);
    await click("codePreviewTab");
    await says("codeLogs",result.status === "completed" ? "fixture stderr" : result.status === "queued" ? "Python is queued" : "Python failed");
    assert.equal(await at("codeLogs").isVisible(),true);
    if (result.status === "completed") await says("codeLogs","fixture stdout");
    if (result.status === "queued") assert.doesNotMatch(await at("codeLogs").textContent(),/Python (finished|completed)/);
    await page.waitForFunction(() => !document.getElementById("codeRun").disabled);
  }
  // A failed save remains Unsaved, can be retried, and survives close/reopen.
  await click("codeEditorTab"); await at("codeSelect").selectOption("app.js");
  await page.route("**/api/projects/"+a.id+"/files",route => route.request().method() === "PUT" ? route.fulfill({status:503,json:{error:"Synthetic offline"}}) : route.continue(),{times:1});
  await fill(app+"\n// offline"); await says("codeMessage","Not saved"); await says("codeSave","Unsaved");
  await click("codeRetry"); await waitFile(a.id,"app.js",app+"\n// offline"); await says("codeSave","Saved");
  await create("unicode/こんにちは-🧪.txt"); await fill("Unicode fixture: café, Ελληνικά, 🧪\n"); await waitFile(a.id,"unicode/こんにちは-🧪.txt","Unicode fixture: café, Ελληνικά, 🧪\n");
  await at("codeSelect").selectOption("app.js");
  // Close flushes the pending draft; switching jobs cannot redirect that write.
  await fill(app+"\n// switch owner"); await click("codeClose");
  assert.equal(await at("codeFrame").getAttribute("srcdoc"),"","closed drawer stops its app"); await at("activeProject").selectOption(b.id);
  await click("openCode"); await click("codeFilesTab"); await page.locator(".code-filename").filter({hasText:"index.html"}).waitFor();
  await waitFile(a.id,"app.js",app+"\n// switch owner");
  assert.ok(!(await files(b.id)).some(f => f.content.includes("switch owner")));
  await says("codeTitle","Other fixture");
  await click("codeClose"); await at("activeProject").selectOption(a.id); await click("openCode");
  await click("codeFilesTab");
  // A delayed ZIP import belongs only to the job/visibility that requested it.
  let releaseZip, startedZip, downloads = 0;
  const zipHeld = new Promise(resolve => releaseZip = resolve), zipWaiting = new Promise(resolve => startedZip = resolve);
  page.on("download",() => downloads++);
  await page.route("https://esm.sh/fflate@0.8.2",async route => { startedZip(); await zipHeld; cdn ? await route.continue() : await route.abort(); },{times:1});
  await click("codeZip"); await zipWaiting; await click("codeClose"); await at("activeProject").selectOption(b.id); await click("openCode"); releaseZip();
  await page.waitForFunction(() => !document.getElementById("codeRefresh").disabled);
  // Ensure the late async callback has returned before checking ownership.
  await page.waitForTimeout(cdn ? 1500 : 100);
  assert.equal(downloads,0,"no old job ZIP downloaded on a late module reply");
  assert.doesNotMatch(await at("codeMessage").textContent(),/ZIP (downloaded|library unavailable)/);
  await click("codeClose"); await at("activeProject").selectOption(a.id); await click("openCode");
  await page.waitForFunction(() => !document.getElementById("codeRefresh").disabled);
  const download = page.waitForEvent("download"); await click("codeZip"); const zip = await download;
  if (proof) await zip.saveAs(path.join(proof,"fixture-export.zip"));
  assert.equal(zip.suggestedFilename(),"job-files.zip"); assert.ok((await fs.promises.stat(await zip.path())).size > 100);
  if (!cdn) await says("codeMessage","built-in fallback");
  // Read ZIP central/local records, inflate when needed, compare every file.
  const bytes = await fs.promises.readFile(await zip.path()), archive = new Map();
  const end = bytes.length-22, entries = bytes.readUInt16LE(end+10);
  assert.equal(bytes.readUInt32LE(end),0x06054b50);
  let pos = bytes.readUInt32LE(end+16);
  for (let i=0;i<entries;i++) {
    assert.equal(bytes.readUInt32LE(pos),0x02014b50);
    const method=bytes.readUInt16LE(pos+10), size=bytes.readUInt32LE(pos+20), length=bytes.readUInt16LE(pos+28), local=bytes.readUInt32LE(pos+42);
    const name=bytes.subarray(pos+46,pos+46+length).toString("utf8");
    const start=local+30+bytes.readUInt16LE(local+26)+bytes.readUInt16LE(local+28), data=bytes.subarray(start,start+size);
    archive.set(name,(method===0?data:require("node:zlib").inflateRawSync(data)).toString("utf8"));
    pos+=46+length+bytes.readUInt16LE(pos+30)+bytes.readUInt16LE(pos+32);
  }
  for (const f of await files(a.id)) assert.equal(archive.get(f.path),f.content,"ZIP preserves "+f.path);
  // Phone/tablet/split pane including the 899/900 breakpoint and keyboard tabs.
  for (const width of [320,390,768,899,900,1440]) {
    await page.setViewportSize({width,height:900});
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true,"fits "+width);
    assert.equal(await page.evaluate(() => {const r=document.getElementById("codeDrawer").getBoundingClientRect();return r.left>=0 && r.right<=innerWidth && r.bottom<=innerHeight;}),true,"drawer fits "+width);
    await shot("after-files-"+width);
  }
  // A long title cannot push editing controls under a keyboard-sized viewport.
  await page.evaluate(() => { document.querySelector("#activeProject").selectedOptions[0].textContent = "A very long fixture job title with enough words to wrap across many lines"; window.dispatchEvent(new Event("router-project-change")); });
  await page.setViewportSize({width:360,height:405}); await click("codeEditorTab");
  assert.equal(await page.evaluate(() => document.getElementById("codeSymbols").getBoundingClientRect().bottom <= visualViewport.height + visualViewport.offsetTop),true,"symbol strip fits a short keyboard-sized viewport");
  await page.setViewportSize({width:1440,height:900});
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
