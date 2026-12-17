const {fillOwnerCredentials}=require("./owner-fixture.cjs");
// IDE activity: distinct public updates as an inline timeline, honest
// Waiting/Working timer, "Proposed changes" → "Edited" file rows with real paths
// and counts, a desktop folder/recents rail (drawer on phones), resumable chats,
// per-chat drafts and job selection that follows the opened chat.
// Synthetic held webhooks only; no external network.
// PLAYWRIGHT_MODULE=… [PROOF_DIR=…] node test/ui-activity.cjs  (EXPECT_BASE=1: screenshots only)
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const {spawn} = require("node:child_process");
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const port = 8831, base = "http://localhost:" + port, proof = process.env.PROOF_DIR, head = !process.env.EXPECT_BASE;
const password = require("node:crypto").randomBytes(18).toString("base64url");
const server = spawn(process.execPath,["test/dev-server.mjs"],{cwd:path.join(__dirname,".."),
  env:{...process.env,PORT:String(port),PREVIEW_WORKSPACE:"1",PREVIEW_HOLD_CHAT:"1"},stdio:["ignore","pipe","inherit"]});
const TABLE = 'export const table = {\n  length: 274,\n  width: 152.5,\n  height: 76,\n  net: 15.25,\n};\n';
const UPDATES = [
  "Reading table.js to check the current dimensions against the reference.",
  "The table length and width already match regulation size. The net height is stored in centimetres, so the paddle needs the same unit.",
  "Drafting a paddle model next to the table and adding the bounce height used by the physics step.",
];
let browser;
(async () => {
  await new Promise((resolve,reject) => { server.stdout.on("data",b => { if (String(b).includes("http://")) resolve(); }); server.on("exit",c => reject(Error("Fixture exited "+c))); });
  browser = await chromium.launch({headless:true,args:["--no-sandbox"]});
  const viewports = [["desktop",{width:1440,height:900}],["mobile",{width:390,height:844}]].filter(([name]) => !process.env.ONLY || name === process.env.ONLY);
  for (const [label, viewport] of viewports) {
    const wide = label === "desktop";
    const context = await browser.newContext({viewport, deviceScaleFactor: wide ? 1 : 2});
    await context.route("**/*",route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
    const page = await context.newPage(), errors = [];
    page.on("pageerror",e => errors.push(e.message));
    const at = id => page.locator("#"+id);
    const shot = async name => { if (proof) { fs.mkdirSync(proof,{recursive:true}); await page.screenshot({path:path.join(proof,label+"-"+name+".png")}); } };
    const body = async r => { assert.ok(r.ok(),await r.text()); return r.json(); };
    const answer = async data => { const r = await context.request.post(base+"/__fixture/answer",{data}); assert.equal(r.status(),200,await r.text()); };
    const send = async text => {
      await at("prompt").fill(text);
      const done = page.waitForResponse(r => r.request().method()==="POST" && r.url().endsWith("/api/chat/send"));
      await at("send").click(); assert.equal((await done).status(),202);
    };
    // Phones use the ☰ drawer; wide desktops show the rail without opening anything.
    const nav = async () => {
      if (wide && head) return page.locator("#railNav");
      await page.waitForFunction(() => !document.querySelector("#historyDialog").classList.contains("closing"));
      if (!await page.locator("#historyDialog[open]").count()) { await at("openHistory").click(); await page.locator("#historyDialog[open]").waitFor(); }
      await page.waitForTimeout(450); // let the slide-in settle before a screenshot
      return page.locator("#history");
    };
    const folderRow = async (root, id) => {
      // The list re-renders after each chat switch; retry until the row is shown.
      const folder = root.locator(`details.folder[data-project="${id}"]`), row = folder.locator(".chat-row");
      for (let i = 0; i < 8; i++) {
        if (!await folder.evaluate(d => d.open)) await folder.locator("summary").click();
        try { await row.waitFor({state:"visible",timeout:750}); return row; } catch { /* retry */ }
      }
      return row;
    };
    await page.goto(base); await page.waitForFunction(() => !document.getElementById("unlock").disabled);
    await fillOwnerCredentials(page);await at("password").fill(password);
    if (await at("confirmPassword").isVisible()) await at("confirmPassword").fill(password);
    await at("unlock").click(); await at("makeJob").waitFor();
    await page.waitForFunction(() => !document.getElementById("activeProject").disabled);
    const job = (await body(await context.request.post(base+"/api/projects",{data:{name:wide ? "Pong table" : "Pong phone"}}))).project;
    const empty = (await body(await context.request.post(base+"/api/projects",{data:{name:wide ? "Boardman" : "Boardman phone"}}))).project;
    await body(await context.request.put(base+"/api/projects/"+job.id+"/files",{data:{path:"table.js",content:TABLE}}));
    await page.reload(); await at("makeJob").waitFor();
    await page.waitForFunction(n => document.querySelector("#activeProject").options.length >= n, 4);

    if (head) {
      // Folders exist before any chat, and an empty folder can start a chat in its job.
      const root = await nav();
      const folder = root.locator(`details.folder[data-project="${empty.id}"]`);
      await folder.locator("summary").click();
      await folder.locator(".folder-empty").waitFor();
      assert.equal(await folder.locator(".folder-new").isVisible(), true);
      if (!wide) { await page.keyboard.press("Escape"); await page.waitForFunction(() => !document.querySelector("#historyDialog").open); }
      if (wide) {
        const rail = await at("chatRail").boundingBox(), app = await at("app").boundingBox();
        assert.ok(rail.x + rail.width <= app.x, "rail never overlaps the thread/composer");
      } else assert.equal(await at("chatRail").isVisible(), false, "no rail on phones");
    }

    // A finished plain chat.
    await send("Plain fixture question for "+label);
    await answer({status:"done",answer:"Plain fixture answer.",reasoning:"Fixture summary: one short public note."});
    await page.locator(".message.assistant").waitFor();
    // A chat in the Pong job.
    if (head) {
      const root = await nav();
      const folder = root.locator(`details.folder[data-project="${job.id}"]`);
      if (!await folder.evaluate(d => d.open)) await folder.locator("summary").click();
      await folder.locator(".folder-new").click();
      if (!wide) await page.waitForFunction(() => !document.querySelector("#historyDialog").open);
      assert.equal(await at("activeProject").inputValue(), job.id, "new chat in a folder selects its job");
    } else {
      await at("openHistory").click(); await at("menuNew").click();
      await page.waitForFunction(() => !document.querySelector("#historyDialog").open);
      await at("activeProject").selectOption(job.id);
    }
    await send("Model a regulation ping pong table and paddle for "+label);
    await at("pending").waitFor();
    if (head) {
      await at("workingPill").filter({hasText:"Waiting"}).waitFor();
      assert.equal(await page.locator("#activityLog li").count(), 0, "no invented steps before any update");
    }
    await shot("1-waiting");
    for (const [i, text] of UPDATES.entries()) {
      await answer({status:"progress",seq:i+1,answer:text});
      await at("liveReplyBody").filter({hasText:text.slice(0,30)}).waitFor();
    }
    await answer({status:"progress",seq:4,answer:UPDATES[2]}); // same text again: not repeated
    await page.waitForTimeout(1600);
    if (head) {
      assert.deepEqual(await page.locator("#activityLog li").allTextContents(), UPDATES.slice(0,2), "earlier distinct updates, in order");
      assert.equal(await at("liveReplyBody").textContent(), UPDATES[2]);
      await at("workingPill").filter({hasText:"Working"}).waitFor();
      assert.match(await at("workingTime").textContent(), /^\d+s$/);
      assert.equal(await page.locator("#pending").evaluate(n => n.classList.contains("calm")), true, "routine status is not repeated visually");
    }
    await shot("2-updates");
    if (!head) { await nav(); await shot("3-nav"); await page.keyboard.press("Escape"); await page.waitForTimeout(400); }
    if (head) {
      // Leave the waiting chat: the plain chat selects No job and keeps its own draft.
      const root = await nav();
      const waitingRow = await folderRow(root, job.id);
      assert.equal(await waitingRow.locator(".spinner").count(), 1, "waiting chat shows a spinner");
      await shot("3-nav");
      await root.locator('[data-section="recents"] .chat-row').filter({hasText:"Plain fixture question for "+label}).click();
      await page.locator(".message.assistant .message-body").filter({hasText:"Plain fixture answer."}).waitFor();
      assert.equal(await at("activeProject").inputValue(), "", "plain chat selects No job");
      assert.equal(await at("pending").isVisible(), false);
      assert.equal(await at("workingPill").isVisible(), false);
      await page.waitForFunction(() => !document.querySelector("#historyDialog").open);
      await at("prompt").fill("Draft kept for the plain chat");
      assert.equal(await at("prompt").inputValue(), "Draft kept for the plain chat");
      const again = await nav();
      await (await folderRow(again, job.id)).click();
      await at("liveReplyBody").filter({hasText:"Drafting a paddle"}).waitFor();
      assert.equal(await at("activeProject").inputValue(), job.id, "job chat selects its job again");
      assert.equal(await at("prompt").inputValue(), "", "draft stays with its chat");
      assert.deepEqual(await page.locator("#activityLog li").allTextContents(), UPDATES.slice(0,2), "updates resume with the chat");
      assert.equal(await page.locator(".message.user").count(), 1, "no cross-chat mixing");
    }
    // Final reply with two real file proposals against the job's files.
    await answer({status:"done",answer:"The table and paddle are ready. Review the two file changes below.",
      reasoning:"Public summary: matched regulation sizes and added a paddle.",
      edits:[{path:"table.js",action:"upsert",content:TABLE.replace("  net: 15.25,\n","  net: 15.25,\n  bounce: 23,\n")},
        {path:"paddle.js",action:"upsert",content:"export const paddle = {\n  blade: 15,\n  handle: 10,\n};\n"}]});
    await page.locator(".message.assistant .message-body").filter({hasText:"ready"}).waitFor();
    if (head) {
      const summary = page.locator(".message.assistant .file-activity > summary").last();
      await summary.filter({hasText:/Proposed changes to 2 files \+5 -0/}).waitFor();
      await page.locator('.message.assistant .edit-one[aria-label="Apply table.js"]').click();
      await summary.filter({hasText:/Edited 1 of 2 files \+1 -0/}).waitFor(); // only the applied file's lines
      assert.equal(await at("workingPill").isVisible(), false);
      assert.equal(await at("pending").isVisible(), false);
      if (wide) {
        await at("openCode").click(); await page.locator("#codeDrawer:not([hidden])").waitFor();
        assert.equal(await at("chatRail").isVisible(), false, "Code split-screen hides the rail");
        await page.waitForTimeout(400); await shot("5-code");
        await at("openCode").click(); await page.locator("#codeDrawer[hidden]").waitFor({state:"attached"});
        assert.equal(await at("chatRail").isVisible(), true);
        await at("prompt").fill("");
      }
      // Back to the plain chat: its draft is restored.
      const root = await nav();
      await root.locator('[data-section="recents"] .chat-row').filter({hasText:"Plain fixture question for "+label}).click();
      await page.locator(".message.assistant .message-body").filter({hasText:"Plain fixture answer."}).waitFor();
      assert.equal(await at("prompt").inputValue(), "Draft kept for the plain chat");
      const back = await nav();
      await (await folderRow(back, job.id)).click();
      await page.locator(".message.assistant .file-activity").waitFor();
      await page.waitForTimeout(500); await shot("4-files");
      // Two chats waiting at once, both past seq 2: each shows only its own updates.
      const runs = {B:["B run: opening the score board file.", "B run: checking the serve rules.", "B run: drafting the rally counter."],
        C:["C run: reading the lighting notes.", "C run: comparing lamp heights.", "C run: drafting the light rig."]};
      for (const name of ["B","C"]) {
        const box = (await nav()).locator(`details.folder[data-project="${empty.id}"]`);
        if (!await box.evaluate(d => d.open)) await box.locator("summary").click();
        await box.locator(".folder-new").click();
        if (!wide) await page.waitForFunction(() => !document.querySelector("#historyDialog").open);
        await send(name+" waiting chat for "+label);
        for (const [i, text] of runs[name].entries()) { await answer({status:"progress",seq:i+1,answer:text}); await at("liveReplyBody").filter({hasText:text.slice(0,20)}).waitFor(); }
        await page.waitForTimeout(1200);
        assert.deepEqual(await page.locator("#activityLog li").allTextContents(), runs[name].slice(0,2), name+" shows its own earlier updates");
      }
      await (await nav()).locator('[data-section="recents"] .chat-row').filter({hasText:"B waiting chat for "+label}).click();
      await at("liveReplyBody").filter({hasText:"B run: drafting"}).waitFor(); await page.waitForTimeout(1200);
      assert.deepEqual(await page.locator("#activityLog li").allTextContents(), runs.B.slice(0,2), "switching never keeps the other run's rows");
      // A stale snapshot (no update for over a minute) is "Waiting", never "Working".
      await page.evaluate(() => { const real = Date.now; Date.now = () => real() + 61000; });
      await at("workingPill").filter({hasText:"Waiting"}).waitFor();
      assert.equal(await at("thinkLabel").textContent(), "Waiting for Viktor");
      assert.equal(await page.locator("#pending").evaluate(n => n.classList.contains("calm")), false, "stale warning is visible");
      await page.reload(); await at("makeJob").waitFor();
      // Leave the shared fixture idle for the next viewport: stop waiting on both runs.
      page.on("dialog", d => d.accept());
      for (const name of ["B","C"]) {
        await (await nav()).locator('[data-section="recents"] .chat-row').filter({hasText:name+" waiting chat for "+label}).click();
        await at("stop").click(); await at("pending").waitFor({state:"hidden"});
      }
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(overflow <= 1, label+": no horizontal overflow");
    }
    if (!head) { await page.waitForTimeout(500); await shot("4-files"); }
    assert.deepEqual(errors, []);
    console.log(label+": PASS distinct updates, honest timer, file rows, rail/drawer, drafts, job selection, leave and resume");
    await context.close();
  }
})().then(() => { browser?.close(); server.kill(); }, e => { console.error(e); browser?.close(); server.kill(); process.exit(1); });
