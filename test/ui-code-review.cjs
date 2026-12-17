const {fillOwnerCredentials}=require("./owner-fixture.cjs");
// Frontend B1: ide_context on send, Plan/Reasoning disclosures and Codex-style
// file change cards with Apply/Revert. Actual Worker + SQLite + Chromium.
// Chat webhooks are held by the local fixture and answered by synthetic
// callbacks the fixture dispatches in-process. CI blocks the CDN (native
// editor fallback); CODE_CDN=1 runs the same checks with the real CodeMirror.
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const {spawn} = require("node:child_process");
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const port = 8824, base = "http://localhost:" + port, proof = process.env.PROOF_DIR;
const cdn = process.env.CODE_CDN === "1";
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
  const page = await context.newPage(), errors = [], sends = [], patches = [], writes = [];
  page.on("pageerror",e => errors.push(e.message));
  let expectDialog = null, seeds = [];
  page.on("dialog",d => { if (expectDialog !== null) { const value = expectDialog; expectDialog = null; d.accept(value); } else { errors.push("unexpected dialog: "+d.message()); d.dismiss(); } });
  page.on("request",r => {
    const url = new URL(r.url());
    if (r.method() === "POST" && url.pathname === "/api/chat/send") sends.push(JSON.parse(r.postData()));
    if (r.method() === "POST" && /\/(apply|revert)-edits$/.test(url.pathname)) patches.push({kind:url.pathname.split("/").pop(),body:JSON.parse(r.postData())});
    if (/\/api\/projects\/[^/]+\/(files|apply-edits|revert-edits)/.test(url.pathname) && r.method() !== "GET") writes.push(r.method()+" "+url.pathname);
    if (url.searchParams.get("seed") === "1") seeds.push(url.pathname);
  });
  await context.route("**/*",route => {
    const url = new URL(route.request().url());
    return url.origin === base || (cdn && url.hostname === "esm.sh") ? route.continue() : route.abort();
  });
  const at = id => page.locator("#"+id);
  const shot = async name => { if (proof) { fs.mkdirSync(proof,{recursive:true}); await page.screenshot({path:path.join(proof,name+".png")}); } };
  const body = async response => { assert.ok(response.ok(),await response.text()); return response.json(); };
  const files = async id => (await body(await context.request.get(base+"/api/projects/"+id+"/files"))).files;
  const held = async () => (await body(await context.request.get(base+"/__fixture/webhooks")));
  const assistants = () => page.locator(".message.assistant");
  const trim = value => { let end = value.length; while (end && value[end - 1] === "\n") end--; return value.slice(0, end); };
  // Editor helpers: native textarea in CI, CodeMirror with CODE_CDN=1.
  async function editorReady() { if (cdn) await at("codeEditorHint").filter({hasText:"CodeMirror"}).waitFor(); }
  async function fill(content) {
    await editorReady();
    if (cdn) { const editor = page.locator("#codeEditorHost .cm-content"); await editor.waitFor(); await editor.fill(content); }
    else await at("codeText").fill(content);
  }
  async function editorValue() {
    await editorReady();
    return trim(cdn ? await page.locator("#codeEditorHost .cm-content").innerText() : await at("codeText").inputValue());
  }
  async function send(text) {
    const before = sends.length;
    await at("prompt").fill(text);
    const response = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/api/chat/send"));
    await at("send").click();
    const result = await response;
    assert.equal(sends.length, before + 1, "exactly one send request");
    return {request:sends.at(-1), status:result.status(), raw:result.request().postData()};
  }
  async function refused(text, pattern) {
    const before = sends.length;
    await at("prompt").fill(text); await at("send").click();
    await at("error").filter({hasText:pattern}).waitFor();
    await page.waitForTimeout(500);
    assert.equal(sends.length,before,"nothing sent");
    assert.equal(await at("prompt").inputValue(),text,"draft kept");
    await at("prompt").fill("");
  }
  async function answer(extra = {}) {
    const payload = (await held()).at(-1), count = await assistants().count();
    // The fixture answers its own held webhook in-process; no URL leaves this test.
    const response = await context.request.post(base+"/__fixture/answer",{data:{status:"done",answer:"Fixture answer.",reasoning:"",...extra}});
    assert.equal(response.status(),200,await response.text());
    await page.waitForFunction(n => document.querySelectorAll(".message.assistant").length > n && !document.getElementById("send").hidden,count);
    return payload;
  }
  const noOverflow = async label => {
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(wide <= 1,label+": no horizontal overflow ("+wide+"px)");
  };
  const waitSaved = () => page.waitForFunction(() => document.getElementById("codeSave").textContent === "Saved");

  // ---- Sign in, two jobs, Chat first.
  await page.goto(base); await at("unlock").waitFor({state:"visible"});
  await page.waitForFunction(() => !document.getElementById("unlock").disabled);
  await fillOwnerCredentials(page);await at("password").fill(password); await at("confirmPassword").fill(password); await at("unlock").click();
  await at("makeJob").waitFor(); await page.waitForFunction(() => !document.getElementById("activeProject").disabled);
  const a = (await body(await context.request.post(base+"/api/projects",{data:{name:"Orbit fixture"}}))).project;
  const b = (await body(await context.request.post(base+"/api/projects",{data:{name:"Empty fixture"}}))).project;
  await page.reload(); await page.waitForFunction(() => document.querySelector("#activeProject").options.length >= 4);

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

  // ---- Job with files: an auto-selected file is not "open"; a picked one is.
  await at("activeProject").selectOption(a.id);
  await at("openCode").click(); await page.locator(".code-filename").filter({hasText:"app.js"}).waitFor();
  await at("codeContextBar").waitFor();
  assert.equal(await at("codeContextLabel").textContent(),"3 files","auto-selected first file is not attached as active");
  // Keyboard selection of the Editor tab opens the shown file on purpose.
  await at("codeFilesTab").focus(); await page.keyboard.press("ArrowRight");
  await page.waitForFunction(() => document.getElementById("codeEditorTab").getAttribute("aria-selected") === "true");
  await at("codeContextLabel").filter({hasText:/^app\.js \+ 2 files$/}).waitFor();
  await at("codeFilesTab").click();
  await page.locator(".code-filename").filter({hasText:"app.js"}).click();
  await waitSaved();
  assert.equal(await at("codeContextLabel").textContent(),"app.js + 2 files");
  const draft = 'document.querySelector("#message").textContent = "draft ✓";\n';
  await fill(draft);
  assert.equal(await at("codeContext").getAttribute("aria-pressed"),"true");
  await shot("after-context-pill-desktop");
  sent = await send("Add a greeting");
  assert.equal(sent.status,202);
  const ide = sent.request.ide_context, live = await files(a.id);
  assert.equal(ide.project_id,a.id); assert.equal(sent.request.project_id,a.id);
  assert.equal(ide.active_file.path,"app.js"); assert.equal(trim(ide.active_file.content),trim(draft),"active editor draft attached");
  assert.deepEqual(ide.file_tree.map(f => f.path).sort(),live.map(f => f.path).sort(),"full file tree");
  for (const f of ide.file_tree) assert.equal(f.size, f.path === "app.js" ? bytes(ide.active_file.content) : bytes(live.find(l => l.path === f.path).content),"UTF-8 byte size for "+f.path);
  assert.ok(bytes(sent.raw) < LIMIT,"request under 240 KiB");
  const webhook = (await held()).at(-1);
  assert.deepEqual(webhook.ide_context.files,[ide.active_file],"webhook carries canonical active content once");
  assert.equal(webhook.ide_context.active_path,"app.js");
  assert.ok(bytes(JSON.stringify(webhook)) < LIMIT,"webhook under 240 KiB");
  await answer();
  await waitSaved();
  const savedDraft = (await files(a.id)).find(f => f.path === "app.js").content;
  assert.equal(trim(savedDraft),trim(draft));

  // ---- Toggle off: project stays bound, code is not attached; raw size still guarded.
  await at("codeContext").click();
  assert.equal(await at("codeContext").getAttribute("aria-pressed"),"false");
  assert.equal(await at("codeContextState").textContent(),"Off");
  sent = await send("No code this time");
  assert.equal(sent.request.ide_context,undefined); assert.equal(sent.request.project_id,a.id);
  await answer();
  await refused("x".repeat(246000),"over the 240 KB limit");
  await at("codeContext").click(); assert.equal(await at("codeContext").getAttribute("aria-pressed"),"true");

  // ---- Over budget: the active file is dropped (tree kept), still under 240 KiB.
  if (!cdn) {
    await at("codeText").fill("// " + "é".repeat(80000) + "\n");
    await page.setInputFiles("#filePicker",{name:"notes.txt",mimeType:"text/plain",buffer:Buffer.from("n".repeat(90000))});
    await at("attachmentStatus").filter({hasText:"File ready"}).waitFor();
    sent = await send("Large context");
    assert.equal(sent.status,202);
    assert.equal(sent.request.ide_context.active_file,null,"oversized active file is not attached");
    assert.equal(sent.request.ide_context.file_tree.length,3,"file list still attached");
    assert.ok(bytes(sent.raw) < LIMIT);
    await at("codeContextNote").filter({hasText:"file list only"}).waitFor();
    await answer();
    await at("codeText").fill(savedDraft); await waitSaved();
  }

  // ---- A server 413 keeps the draft and is never resent.
  await page.route("**/api/chat/send",route => route.fulfill({status:413,json:{error:"IDE webhook including history must be less than 240 KiB."}}),{times:1});
  const before413 = sends.length;
  await at("prompt").fill("Keep this draft"); await at("send").click();
  await at("error").filter({hasText:"less than 240 KiB"}).waitFor();
  assert.equal(await at("prompt").inputValue(),"Keep this draft");
  await page.waitForTimeout(800); assert.equal(sends.length,before413+1,"no automatic resend");
  await at("prompt").fill("");

  // ---- Assistant reply with plan, reasoning and edits.
  const index = live.find(f => f.path === "index.html").content, style = live.find(f => f.path === "style.css").content;
  const hostile = '<img src=x onerror="window.__xss=1">Plan **step** & <script>window.__xss=2</script>';
  const edits = [
    {path:"index.html",action:"upsert",content:index.replace("</body>",'<p id="b1">B1 applied</p>\n</body>')},
    {path:"app.js",action:"upsert",content:'document.querySelector("#message").textContent = "B1 ✓";\nconsole.log("applied");\n'},
    {path:"notes/<b>escaped</b>.md",action:"upsert",content:"# Notes\nline two\n"},
    {path:"style.css",action:"delete"},
  ];
  sent = await send("Make the B1 change");
  await answer({answer:"Here is the change.",plan:hostile,reasoning:"Reasoning <b>bold?</b>\nSecond line.",edits});
  const reply = assistants().nth(await assistants().count() - 1);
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
  await row("app.js").locator(".edit-toggle").click();
  assert.equal(await row("app.js").locator(".edit-toggle").getAttribute("aria-expanded"),"true");
  assert.deepEqual(await row("app.js").locator(".diff-line.del").allTextContents(),["-"+trim(savedDraft)]);
  assert.deepEqual(await row("app.js").locator(".diff-line.add").allTextContents(),['+document.querySelector("#message").textContent = "B1 ✓";','+console.log("applied");']);
  await row("index.html").locator(".edit-toggle").click();
  assert.equal(await row("index.html").locator(".diff-line.add").allTextContents().then(l => l.join("\n")),'+<p id="b1">B1 applied</p>');
  assert.ok(await row("index.html").locator(".diff-gap").count() >= 1,"unchanged runs collapse");
  await shot("after-diff-card-desktop");

  // ---- Open on a proposed-only path: honest read-only preview, no writes.
  let writesBefore = writes.length;
  await row("escaped").locator(".edit-open").click();
  await at("codeProposal").waitFor();
  assert.match(await at("codeProposalNote").textContent(),/not created yet/);
  assert.equal(await at("codeProposalText").textContent(),edits[2].content);
  assert.equal(await at("codeEditorHost").isVisible(),false,"no editable buffer for a proposal");
  await page.waitForTimeout(1200);
  assert.equal(writes.length,writesBefore,"viewing a proposal never writes");
  assert.equal((await files(a.id)).length,3);
  // Apply straight from the read-only view: it becomes the real, editable file.
  await row("escaped").locator(".edit-one").click();
  await row("escaped").locator(".edit-one",{hasText:"Revert"}).waitFor();
  await at("codeProposal").waitFor({state:"hidden"});
  await page.waitForFunction(() => document.getElementById("codeSelect").value === "notes/<b>escaped</b>.md");
  assert.equal(await editorValue(),trim(edits[2].content),"applied file replaces the stale read-only preview");

  // ---- Apply one: exact proposal body, files, editor and preview update.
  await page.locator("#codePreviewTab").click();
  await page.frameLocator("#codeFrame").locator("#hello").waitFor();
  assert.equal(await page.frameLocator("#codeFrame").locator("#b1").count(),0);
  const messageId = () => page.evaluate(async id => { const t = await (await fetch("/api/chat/threads/"+id)).json(); return t.messages.at(-1).id; }, sent.request.id);
  const id = await messageId();
  await row("index.html").locator(".edit-one").click();
  await row("index.html").locator(".edit-one",{hasText:"Revert"}).waitFor();
  assert.deepEqual(patches.at(-1),{kind:"apply-edits",body:{messageId:id,edits:[edits[0]]}});
  await page.frameLocator("#codeFrame").locator("#b1").filter({hasText:"B1 applied"}).waitFor();
  assert.equal((await files(a.id)).find(f => f.path === "index.html").content,edits[0].content);
  assert.equal(await row("index.html").locator(".edit-counts").textContent(),"+1 -0","diff stays stable after Apply");
  assert.equal(await card.locator(".edit-all").textContent(),"Apply All");

  // ---- Apply All: only pending proposals.
  await card.locator(".edit-all").click();
  await card.locator(".edit-all",{hasText:"Revert All"}).waitFor();
  assert.deepEqual(patches.at(-1),{kind:"apply-edits",body:{messageId:id,edits:[edits[1],edits[3]]}});
  const applied = ["app.js","index.html","notes/<b>escaped</b>.md"];
  assert.deepEqual((await files(a.id)).map(f => f.path),applied);
  await page.locator("#codeFilesTab").click();
  assert.deepEqual(await page.locator(".code-filename .code-file-icon + span").allTextContents(),applied);
  await page.locator("#codeEditorTab").click(); await at("codeSelect").selectOption("app.js");
  assert.equal(await editorValue(),trim(edits[1].content),"editor buffer shows applied content");
  assert.equal(await card.locator(".edit-total").textContent(),total,"summary counts unchanged after Apply");
  await shot("after-applied-desktop");
  // A deleted file opens as its read-only pre-Apply snapshot.
  writesBefore = writes.length;
  await row("style.css").locator(".edit-open").click();
  await at("codeProposal").waitFor();
  assert.match(await at("codeProposalNote").textContent(),/deleted by this change/);
  assert.equal(await at("codeProposalText").textContent(),style);
  await page.waitForTimeout(500); assert.equal(writes.length,writesBefore,"snapshot view never writes");
  // Revert straight from the snapshot view: the restored file opens for editing.
  await row("style.css").locator(".edit-one").click();
  await row("style.css").locator(".edit-one",{hasText:"Apply"}).waitFor();
  await at("codeProposal").waitFor({state:"hidden"});
  await page.waitForFunction(() => document.getElementById("codeSelect").value === "style.css");
  assert.equal(await editorValue(),trim(style),"restored file replaces the snapshot view");
  await row("style.css").locator(".edit-one").click();
  await row("style.css").locator(".edit-one",{hasText:"Revert"}).waitFor();
  assert.deepEqual(patches.at(-1).body,{messageId:id,edits:[edits[3]],reapply:true});

  // ---- Reload: status and baselines persist (snapshot baselines, not live files).
  await page.reload(); await assistants().last().locator(".edit-card .edit-total").filter({hasText:/\+\d+ -\d+/}).waitFor();
  const card2 = assistants().nth(await assistants().count() - 1).locator(".edit-card");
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
  assert.equal((await files(a.id)).find(f => f.path === "app.js").content,savedDraft,"previous state restored in storage");
  assert.equal(await card2.locator(".edit-all").textContent(),"Apply All");
  await row2("app.js").locator(".edit-one").click();
  await row2("app.js").locator(".edit-one",{hasText:"Revert"}).waitFor();
  assert.deepEqual(patches.at(-1),{kind:"apply-edits",body:{messageId:id,edits:[edits[1]],reapply:true}});

  // ---- Open an existing file switches the drawer to it in the Editor.
  await row2("escaped").locator(".edit-open").click();
  await page.waitForFunction(() => document.getElementById("codeSelect").value === "notes/<b>escaped</b>.md" && !document.getElementById("codeEditorPanel").hidden);
  assert.equal(await editorValue(),trim(edits[2].content));

  // ---- Successful Revert All restores storage, list, editor and preview.
  await page.locator("#codePreviewTab").click();
  await page.frameLocator("#codeFrame").locator("#b1").waitFor();
  await card2.locator(".edit-all").click();
  await card2.locator(".edit-all",{hasText:"Apply All"}).waitFor();
  assert.deepEqual(patches.at(-1).body,{messageId:id,paths:edits.map(e => e.path)});
  assert.deepEqual((await files(a.id)).map(f => [f.path,f.content]),[["app.js",savedDraft],["index.html",index],["style.css",style]]);
  await page.frameLocator("#codeFrame").locator("#hello").waitFor();
  assert.equal(await page.frameLocator("#codeFrame").locator("#b1").count(),0,"preview restored");
  await page.locator("#codeFilesTab").click();
  assert.deepEqual(await page.locator(".code-filename .code-file-icon + span").allTextContents(),["app.js","index.html","style.css"]);
  await page.locator("#codeEditorTab").click(); await at("codeSelect").selectOption("app.js");
  assert.equal(await editorValue(),trim(savedDraft),"editor restored");
  assert.equal(await row2("escaped").locator(".edit-open").isDisabled(),false,"reverted creation still viewable read-only");
  await shot("after-revert-all-desktop");

  // ---- Two overlapping proposals: the second recompares after the first applies.
  sent = await send("Second take on app.js");
  await answer({answer:"Another version.",edits:[{path:"app.js",action:"upsert",content:'document.querySelector("#message").textContent = "B1 ✓";\nconsole.log("second");\n'},
    {path:"x.js",action:"upsert",content:"export const second = 2;\n"}]});
  const cardB = assistants().nth(await assistants().count() - 1).locator(".edit-card");
  const rowB = name => cardB.locator(".edit-file").filter({has:page.locator(".edit-path",{hasText:name})});
  await cardB.locator(".edit-total").filter({hasText:/\+\d+ -\d+/}).waitFor();
  assert.equal(await rowB("app.js").locator(".edit-counts").textContent(),"+2 -1","compared with the current draft");
  assert.equal(await rowB("x.js").locator(".edit-badge").textContent(),"Created");
  // Apply card 1's app.js again (scroll up) and watch card 2 recompare.
  await row2("app.js").locator(".edit-one").click();
  await row2("app.js").locator(".edit-one",{hasText:"Revert"}).waitFor();
  await rowB("app.js").locator(".edit-counts",{hasText:"+1 -1"}).waitFor();
  // A Code save also refreshes other cards' baselines.
  await at("codeSelect").selectOption("index.html");
  await fill(index + "<!-- x -->\n"); await waitSaved();
  await body(await context.request.put(base+"/api/projects/"+a.id+"/files",{data:{path:"x.js",content:"export const first = 1;\n"}}));
  await page.locator("#codeFilesTab").click(); await page.locator("#codeRefresh").click();
  await rowB("x.js").locator(".edit-badge",{hasText:"Modified"}).waitFor();
  assert.equal(await rowB("x.js").locator(".edit-counts").textContent(),"+1 -1");
  assert.equal(await rowB("x.js").locator(".edit-open").isDisabled(),false);

  // ---- Later manual work makes Revert refuse; nothing toggles to success.
  await page.locator("#codeEditorTab").click(); await at("codeSelect").selectOption("app.js");
  await fill(trim(edits[1].content) + "\n// later work\n"); await waitSaved();
  await row2("app.js").locator(".edit-one").click();
  await card2.locator(".edit-note").filter({hasText:"Not reverted"}).waitFor();
  assert.equal(await row2("app.js").locator(".edit-one").textContent(),"Revert");
  assert.ok((await files(a.id)).find(f => f.path === "app.js").content.includes("later work"));

  // ---- Cold cross-job Open: the card's job loads first, then the requested non-first file opens.
  await page.reload(); await card2.locator(".edit-total").filter({hasText:/\+\d+ -\d+/}).waitFor();
  await at("activeProject").selectOption(b.id);
  await at("openCode").click(); await page.locator(".code-filename").first().waitFor();
  await row2("index.html").locator(".edit-open").click();
  await page.waitForFunction(id => document.getElementById("activeProject").value === id && document.getElementById("codeSelect").value === "index.html" && !document.getElementById("codeEditorPanel").hidden, a.id);
  assert.equal(await editorValue(),trim(index + "<!-- x -->\n"),"requested file, not the first sorted file");

  // ---- Rename keeps the opened file as the active file.
  await at("codeSelect").selectOption("x.js");
  await at("codeContextLabel").filter({hasText:/^x\.js \+/}).waitFor();
  await at("codeFilesTab").click();
  expectDialog = "lib/x.js";
  await page.getByRole("button",{name:"Rename x.js"}).click();
  await page.locator(".code-filename",{hasText:"lib/x.js"}).waitFor();
  assert.equal(await page.evaluate(() => window.routerCode.summary().active),"lib/x.js");

  // ---- Open from another job's card while Code is visible never seeds that job.
  const c = (await body(await context.request.post(base+"/api/projects",{data:{name:"Blank fixture"}}))).project;
  await page.reload(); await page.waitForFunction(id => [...document.querySelector("#activeProject").options].some(o => o.value === id), c.id);
  await at("activeProject").selectOption(c.id);
  sent = await send("Create a starter for this blank job");
  assert.equal(sent.request.project_id,c.id); assert.equal(sent.request.ide_context,undefined);
  await answer({answer:"Proposed a starter.",edits:[{path:"start.js",action:"upsert",content:"console.log(\"start\");\n"}]});
  const cardC = assistants().nth(await assistants().count() - 1).locator(".edit-card");
  await cardC.locator(".edit-total").filter({hasText:/\+1 -0/}).waitFor();
  await at("activeProject").selectOption(a.id);
  await at("openCode").click(); await page.locator(".code-filename").first().waitFor();
  const seedsBefore = seeds.length; writesBefore = writes.length;
  await cardC.locator(".edit-open").click();
  await at("codeProposal").waitFor();
  assert.equal(await at("activeProject").inputValue(),c.id);
  assert.equal(await at("codeProposalText").textContent(),'console.log("start");\n');
  await page.waitForTimeout(800);
  assert.deepEqual(seeds.slice(seedsBefore),[],"no seed request for the card's job");
  assert.equal(writes.length,writesBefore);
  assert.equal((await files(c.id)).length,0,"blank job stays blank");
  await at("activeProject").selectOption(a.id);

  // ---- No dispatch when even the no-context fallback is over the limit.
  sent = await send("Huge reply incoming");
  await answer({answer:"y".repeat(243000)});
  await refused("Small follow-up","even without project code");

  // ---- Phone layout: card, pills and composer pill fit at 390 and 320px.
  for (const width of [390,320]) {
    await page.setViewportSize({width,height:844});
    if (await at("codeDrawer").isVisible()) await at("codeClose").click();
    await card2.scrollIntoViewIfNeeded();
    await noOverflow(width+"px");
    await shot("after-card-phone-"+width);
  }
  assert.deepEqual(errors,[]);
  console.log("PASS"+(cdn?" (CodeMirror)":" (native editor)")+": ide_context (intent-only active file, tree sizes, toggle, budget fallbacks, raw/over-limit refusals, 413 draft), collapsed Plan/Reasoning, safe diff cards, read-only proposal/snapshot Open, Apply/Apply All/Revert/reapply/Revert All, overlapping cards recompare, reload persistence, editor + preview refresh, phone widths");
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => { await browser?.close(); server.kill(); });
