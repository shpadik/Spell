// Frontend B1: ide_context on send, Plan/Reasoning disclosures and Codex-style
// file change cards with Apply/Revert. Actual Worker + SQLite + Chromium.
// Chat webhooks are held by the local fixture and answered by synthetic
// callbacks; no agent, webhook delivery or CDN request is made.
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const {spawn} = require("node:child_process");
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const port = 8824, base = "http://localhost:" + port, proof = process.env.PROOF_DIR;
const password = require("node:crypto").randomBytes(18).toString("base64url");
const server = spawn(process.execPath,["test/dev-server.mjs"],{cwd:path.join(__dirname,".."),
  env:{...process.env,PORT:String(port),PREVIEW_WORKSPACE:"1",PREVIEW_HOLD_CHAT:"1"},stdio:["ignore","pipe","inherit"]});
const LIMIT = 240 * 1024, bytes = value => Buffer.byteLength(value);
let browser;
(async () => {
  await new Promise((resolve,reject) => { server.stdout.on("data",b => { if (String(b).includes("http://")) resolve(); }); server.on("exit",c => reject(Error("Fixture exited "+c))); });
  // Static guard: the page never assigns raw HTML strings.
  const html = fs.readFileSync(path.join(__dirname,"..","chat.html"),"utf8");
  assert.doesNotMatch(html,/\.innerHTML|insertAdjacentHTML|\.outerHTML\s*=/,"no raw HTML assignment in chat.html");
  browser = await chromium.launch({headless:true,args:["--no-sandbox"]});
  const context = await browser.newContext({viewport:{width:1280,height:900},reducedMotion:"reduce"});
  const page = await context.newPage(), errors = [], sends = [], patches = [];
  page.on("pageerror",e => errors.push(e.message));
  page.on("dialog",d => errors.push("unexpected dialog: "+d.message()));
  page.on("request",r => {
    const url = new URL(r.url());
    if (r.method() === "POST" && url.pathname === "/api/chat/send") sends.push(JSON.parse(r.postData()));
    if (r.method() === "POST" && /\/(apply|revert)-edits$/.test(url.pathname)) patches.push({kind:url.pathname.split("/").pop(),body:JSON.parse(r.postData())});
  });
  await context.route("**/*",route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  const at = id => page.locator("#"+id);
  const shot = async name => { if (proof) { fs.mkdirSync(proof,{recursive:true}); await page.screenshot({path:path.join(proof,name+".png")}); } };
  const body = async response => { assert.ok(response.ok(),await response.text()); return response.json(); };
  const files = async id => (await body(await context.request.get(base+"/api/projects/"+id+"/files"))).files;
  const held = async () => (await fetch(base+"/__fixture/webhooks")).json();
  const assistants = () => page.locator(".message.assistant");
  async function send(text) {
    const before = sends.length;
    await at("prompt").fill(text);
    const response = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/api/chat/send"));
    await at("send").click();
    const result = await response;
    assert.equal(sends.length, before + 1, "exactly one send request");
    return {request:sends.at(-1), status:result.status(), raw:result.request().postData()};
  }
  async function answer(extra = {}) {
    const hooks = await held(), payload = hooks.at(-1), count = await assistants().count();
    const response = await fetch(payload.callback_url,{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({job_id:payload.job_id,status:"done",answer:"Fixture answer.",reasoning:"",...extra})});
    assert.equal(response.status,200,await response.text());
    await page.waitForFunction(n => document.querySelectorAll(".message.assistant").length > n && !document.getElementById("send").hidden,count);
    return payload;
  }
  const noOverflow = async label => {
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(wide <= 1,label+": no horizontal overflow ("+wide+"px)");
  };

  // ---- Sign in, two jobs, Chat first.
  await page.goto(base); await at("unlock").waitFor({state:"visible"});
  await page.waitForFunction(() => !document.getElementById("unlock").disabled);
  await at("password").fill(password); await at("confirmPassword").fill(password); await at("unlock").click();
  await at("makeJob").waitFor(); await page.waitForFunction(() => !document.getElementById("activeProject").disabled);
  const a = (await body(await context.request.post(base+"/api/projects",{data:{name:"Orbit fixture"}}))).project;
  const b = (await body(await context.request.post(base+"/api/projects",{data:{name:"Empty fixture"}}))).project;
  await page.reload(); await page.waitForFunction(() => document.querySelector("#activeProject").options.length >= 4);
  await page.waitForFunction(() => document.getElementById("send") && document.getElementById("prompt"));

  // ---- An empty job: no pill, no context, never seeded by Chat.
  await at("activeProject").selectOption(b.id);
  await page.waitForTimeout(300);
  assert.equal(await at("codeContextBar").isHidden(),true,"no pill without files");
  let sent = await send("Hello from an empty job");
  assert.equal(sent.status,202); assert.equal(sent.request.project_id,b.id,"binds the originating job");
  assert.equal(sent.request.ide_context,undefined,"no ide_context without files");
  assert.equal((await held()).at(-1).ide_context,undefined);
  await answer();
  assert.equal((await files(b.id)).length,0,"sending never seeds starter files");

  // ---- Job with files: the pill names the active file and counts the rest.
  await at("activeProject").selectOption(a.id);
  await at("openCode").click(); await page.locator(".code-filename").filter({hasText:"app.js"}).waitFor();
  await page.locator(".code-filename").filter({hasText:"app.js"}).click();
  await page.waitForFunction(() => document.getElementById("codeSave").textContent === "Saved");
  const draft = 'document.querySelector("#message").textContent = "draft ✓";\n';
  await at("codeText").fill(draft);
  await at("codeContextBar").waitFor();
  assert.equal(await at("codeContextLabel").textContent(),"app.js + 2 files");
  assert.equal(await at("codeContext").getAttribute("aria-pressed"),"true");
  await shot("after-context-pill-desktop");
  sent = await send("Add a greeting");
  assert.equal(sent.status,202);
  const ide = sent.request.ide_context, live = await files(a.id);
  assert.equal(ide.project_id,a.id); assert.equal(sent.request.project_id,a.id);
  assert.deepEqual(ide.active_file,{path:"app.js",content:draft},"active editor draft attached");
  assert.deepEqual(ide.file_tree.map(f => f.path).sort(),live.map(f => f.path).sort(),"full file tree");
  for (const f of ide.file_tree) assert.equal(f.size, f.path === "app.js" ? bytes(draft) : bytes(live.find(l => l.path === f.path).content),"UTF-8 byte size for "+f.path);
  assert.ok(bytes(sent.raw) < LIMIT,"request under 240 KiB");
  const webhook = (await held()).at(-1);
  assert.deepEqual(webhook.ide_context.files,[{path:"app.js",content:draft}],"webhook carries canonical active content once");
  assert.equal(webhook.ide_context.active_path,"app.js");
  assert.ok(bytes(JSON.stringify(webhook)) < LIMIT,"webhook under 240 KiB");
  await answer();

  // ---- Toggle off: project stays bound, code is not attached.
  await at("codeContext").click();
  assert.equal(await at("codeContext").getAttribute("aria-pressed"),"false");
  assert.equal(await at("codeContextState").textContent(),"Off");
  sent = await send("No code this time");
  assert.equal(sent.request.ide_context,undefined); assert.equal(sent.request.project_id,a.id);
  await answer();
  await at("codeContext").click(); assert.equal(await at("codeContext").getAttribute("aria-pressed"),"true");

  // ---- Over budget: the active file is dropped (tree kept), still under 240 KiB.
  const big = "// " + "é".repeat(80000) + "\n";
  await at("codeText").fill(big);
  await page.setInputFiles("#filePicker",{name:"notes.txt",mimeType:"text/plain",buffer:Buffer.from("n".repeat(90000))});
  await at("attachmentStatus").filter({hasText:"File ready"}).waitFor();
  sent = await send("Large context");
  assert.equal(sent.status,202);
  assert.equal(sent.request.ide_context.active_file,null,"oversized active file is not attached");
  assert.equal(sent.request.ide_context.file_tree.length,3,"file list still attached");
  assert.ok(bytes(sent.raw) < LIMIT);
  await at("codeContextNote").filter({hasText:"file list only"}).waitFor();
  await answer();
  await at("codeText").fill(draft);
  await page.waitForFunction(async id => { const d = await (await fetch("/api/projects/"+id+"/files")).json(); return d.files.find(f => f.path === "app.js").content.includes("draft ✓"); },a.id);

  // ---- A server 413 keeps the draft and is never resent.
  await page.route("**/api/chat/send",route => route.fulfill({status:413,json:{error:"IDE webhook including history must be less than 240 KiB."}}),{times:1});
  const before413 = sends.length;
  await at("prompt").fill("Keep this draft"); await at("send").click();
  await at("error").filter({hasText:"less than 240 KiB"}).waitFor();
  assert.equal(await at("prompt").inputValue(),"Keep this draft");
  await page.waitForTimeout(800); assert.equal(sends.length,before413+1,"no automatic resend");
  await at("prompt").fill("");

  // ---- Assistant reply with plan, reasoning and edits.
  const index = live.find(f => f.path === "index.html").content;
  const hostile = '<img src=x onerror="window.__xss=1">Plan **step** & <script>window.__xss=2</script>';
  const edits = [
    {path:"index.html",action:"upsert",content:index.replace("</body>",'<p id="b1">B1 applied</p>\n</body>')},
    {path:"app.js",action:"upsert",content:'document.querySelector("#message").textContent = "B1 ✓";\nconsole.log("applied");\n'},
    {path:"notes/<b>escaped</b>.md",action:"upsert",content:"# Notes\nline two\n"},
    {path:"style.css",action:"delete"},
  ];
  sent = await send("Make the B1 change");
  await answer({answer:"Here is the change.",plan:hostile,reasoning:"Reasoning <b>bold?</b>\nSecond line.",edits});
  const reply = assistants().last();
  const plan = reply.locator("details.message-plan"), thought = reply.locator("details.thought");
  assert.equal(await plan.evaluate(d => d.open),false,"Plan collapsed by default");
  assert.equal(await thought.evaluate(d => d.open),false,"Reasoning collapsed by default");
  assert.match(await plan.locator("summary").innerText(),/Plan/); assert.match(await thought.locator("summary").innerText(),/Reasoning summary/);
  await shot("after-collapsed-desktop");
  await plan.locator("summary").click();
  assert.equal(await plan.evaluate(d => d.open),true); assert.equal(await thought.evaluate(d => d.open),false,"independent");
  assert.equal(await plan.locator("pre").textContent(),hostile,"plan shown as literal text");
  await thought.locator("summary").click();
  assert.match(await thought.locator("pre").textContent(),/Reasoning <b>bold\?<\/b>/);
  assert.equal(await reply.locator("img,script,b").count(),0,"no markup from model text");
  assert.equal(await page.evaluate(() => window.__xss),undefined);

  // ---- Changes summary and per-file rows (before Apply).
  const card = reply.locator(".edit-card");
  await card.locator(".edit-total").filter({hasText:/\+\d+ -\d+/}).waitFor();
  const total = await card.locator(".edit-total").textContent();
  assert.match(total,/^4 files changed · \+\d+ -\d+$/);
  const row = name => card.locator(".edit-file").filter({has:page.locator(".edit-path",{hasText:name})});
  const badge = async name => row(name).locator(".edit-badge").textContent();
  assert.equal(await badge("index.html"),"Modified"); assert.equal(await badge("app.js"),"Modified");
  assert.equal(await badge("escaped"),"Created"); assert.equal(await badge("style.css"),"Deleted");
  assert.equal(await row("escaped").locator(".edit-path").textContent(),"notes/<b>escaped</b>.md","path rendered as text");
  assert.equal(await row("escaped").locator(".edit-counts").textContent(),"+2 -0");
  assert.equal(await row("app.js").locator(".edit-counts").textContent(),"+2 -1");
  assert.equal(await row("escaped").locator(".edit-open").isDisabled(),true,"cannot open a proposed-only file");
  await row("app.js").locator(".edit-toggle").click();
  assert.equal(await row("app.js").locator(".edit-toggle").getAttribute("aria-expanded"),"true");
  assert.deepEqual(await row("app.js").locator(".diff-line.del").allTextContents(),["-"+draft.trimEnd()]);
  assert.deepEqual(await row("app.js").locator(".diff-line.add").allTextContents(),['+document.querySelector("#message").textContent = "B1 ✓";','+console.log("applied");']);
  await row("index.html").locator(".edit-toggle").click();
  assert.equal(await row("index.html").locator(".diff-line.add").allTextContents().then(l => l.join("\n")),'+<p id="b1">B1 applied</p>');
  assert.ok(await row("index.html").locator(".diff-gap").count() >= 1,"unchanged runs collapse");
  await shot("after-diff-card-desktop");

  // ---- Apply one: exact proposal body, files, editor and preview update.
  await page.locator("#codePreviewTab").click();
  await page.frameLocator("#codeFrame").locator("#hello").waitFor();
  assert.equal(await page.frameLocator("#codeFrame").locator("#b1").count(),0);
  await row("index.html").locator(".edit-one").click();
  await row("index.html").locator(".edit-one",{hasText:"Revert"}).waitFor();
  assert.deepEqual(patches.at(-1),{kind:"apply-edits",body:{messageId:await messageId(),edits:[edits[0]]}});
  await page.frameLocator("#codeFrame").locator("#b1").filter({hasText:"B1 applied"}).waitFor();
  assert.equal((await files(a.id)).find(f => f.path === "index.html").content,edits[0].content);
  assert.equal(await row("index.html").locator(".edit-counts").textContent(),"+1 -0","diff stays stable after Apply");
  assert.equal(await card.locator(".edit-all").textContent(),"Apply All");
  async function messageId() { return page.evaluate(async id => { const t = await (await fetch("/api/chat/threads/"+id)).json(); return t.messages.at(-1).id; }, sent.request.id); }
  const id = await messageId();

  // ---- Apply All: only pending proposals, then Revert All.
  await card.locator(".edit-all").click();
  await card.locator(".edit-all",{hasText:"Revert All"}).waitFor();
  assert.deepEqual(patches.at(-1),{kind:"apply-edits",body:{messageId:id,edits:edits.slice(1)}});
  assert.deepEqual((await files(a.id)).map(f => f.path),["app.js","index.html","notes/<b>escaped</b>.md"]);
  await page.locator("#codeFilesTab").click();
  assert.deepEqual(await page.locator(".code-filename .code-file-icon + span").allTextContents(),["app.js","index.html","notes/<b>escaped</b>.md"]);
  await page.locator("#codeEditorTab").click(); await at("codeSelect").selectOption("app.js");
  assert.equal(await at("codeText").inputValue(),edits[1].content,"editor buffer shows applied content");
  assert.equal(await card.locator(".edit-total").textContent(),total,"summary counts unchanged after Apply");
  assert.equal(await row("style.css").locator(".edit-open").isDisabled(),true,"deleted file cannot be opened");
  await shot("after-applied-desktop");

  // ---- Reload: status and baselines persist (snapshot baselines, not live files).
  await page.reload(); await assistants().last().locator(".edit-card .edit-total").filter({hasText:/\+\d+ -\d+/}).waitFor();
  const card2 = assistants().last().locator(".edit-card");
  const row2 = name => card2.locator(".edit-file").filter({has:page.locator(".edit-path",{hasText:name})});
  assert.equal(await card2.locator(".edit-total").textContent(),total,"counts survive reload");
  assert.equal(await card2.locator(".edit-all").textContent(),"Revert All");
  assert.equal(await row2("escaped").locator(".edit-badge").textContent(),"Created");
  assert.equal(await row2("app.js").locator(".edit-badge").textContent(),"Modified");
  assert.equal(await row2("app.js").locator(".edit-counts").textContent(),"+2 -1");

  // ---- Revert one, then Apply again with reapply:true.
  await row2("app.js").locator(".edit-one").click();
  await row2("app.js").locator(".edit-one",{hasText:"Apply"}).waitFor();
  assert.deepEqual(patches.at(-1),{kind:"revert-edits",body:{messageId:id,paths:["app.js"]}});
  assert.equal((await files(a.id)).find(f => f.path === "app.js").content,draft,"previous state restored in storage");
  assert.equal(await card2.locator(".edit-all").textContent(),"Apply All");
  await row2("app.js").locator(".edit-one").click();
  await row2("app.js").locator(".edit-one",{hasText:"Revert"}).waitFor();
  assert.deepEqual(patches.at(-1),{kind:"apply-edits",body:{messageId:id,edits:[edits[1]],reapply:true}});

  // ---- Open switches the drawer to that file in the Editor.
  await row2("escaped").locator(".edit-open").click();
  await page.waitForFunction(() => document.getElementById("codeSelect").value === "notes/<b>escaped</b>.md" && !document.getElementById("codeEditorPanel").hidden);
  assert.equal(await at("codeText").inputValue(),edits[2].content);

  // ---- Later manual work makes Revert refuse; nothing toggles to success.
  await at("codeSelect").selectOption("index.html");
  await at("codeText").fill(edits[0].content + "<!-- later work -->\n");
  await page.waitForFunction(() => document.getElementById("codeSave").textContent === "Saved");
  await card2.locator(".edit-all").click();
  await card2.locator(".edit-note").filter({hasText:"Not reverted"}).waitFor();
  assert.equal(await card2.locator(".edit-all").textContent(),"Revert All");
  assert.ok((await files(a.id)).find(f => f.path === "index.html").content.includes("later work"));

  // ---- Revert All after undoing the conflicting edit restores the original job.
  await body(await context.request.put(base+"/api/projects/"+a.id+"/files",{data:{path:"index.html",content:edits[0].content}}));
  await page.locator("#codeFilesTab").click(); await page.locator("#codeRefresh").click();
  await page.waitForFunction(() => document.getElementById("codeRefresh").textContent === "Refresh" && !document.getElementById("codeRefresh").disabled);
  // A same-content rewrite still counts as later work (per-path versions).
  await card2.locator(".edit-all").click();
  await card2.locator(".edit-note").filter({hasText:"Not reverted"}).waitFor();
  await row2("app.js").locator(".edit-one").click();
  await row2("app.js").locator(".edit-one",{hasText:"Apply"}).waitFor();
  assert.deepEqual(patches.at(-1).body,{messageId:id,paths:["app.js"]});
  assert.equal((await files(a.id)).find(f => f.path === "app.js").content,draft);

  // ---- Phone layout: card, pills and composer pill fit at 390 and 320px.
  for (const width of [390,320]) {
    await page.setViewportSize({width,height:844});
    if (await at("codeDrawer").isVisible()) await at("codeClose").click();
    await assistants().last().scrollIntoViewIfNeeded();
    await noOverflow(width+"px");
    await shot("after-card-phone-"+width);
  }
  assert.deepEqual(errors,[]);
  console.log("PASS ide_context (tree sizes, active draft, toggle, budget, 413 draft), collapsed Plan/Reasoning summary, safe diff cards, Apply/Apply All/Revert/reapply, reload persistence, editor + preview refresh, phone widths");
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => { await browser?.close(); server.kill(); });
