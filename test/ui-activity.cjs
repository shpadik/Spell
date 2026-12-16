// IDE activity: the inline timeline shows only states Router observed (saved,
// webhook accepted, public progress), a Waiting/Working timer, and the chats
// drawer groups chats into job folders plus Recents. A waiting chat can be left
// and resumed without mixing messages. Synthetic held webhooks only.
// PLAYWRIGHT_MODULE=… [PROOF_DIR=…] node test/ui-activity.cjs  (EXPECT_BASE=1: screenshots only)
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const {spawn} = require("node:child_process");
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const port = 8831, base = "http://localhost:" + port, proof = process.env.PROOF_DIR, head = !process.env.EXPECT_BASE;
const password = require("node:crypto").randomBytes(18).toString("base64url");
const server = spawn(process.execPath,["test/dev-server.mjs"],{cwd:path.join(__dirname,".."),
  env:{...process.env,PORT:String(port),PREVIEW_WORKSPACE:"1",PREVIEW_HOLD_CHAT:"1"},stdio:["ignore","pipe","inherit"]});
let browser;
(async () => {
  await new Promise((resolve,reject) => { server.stdout.on("data",b => { if (String(b).includes("http://")) resolve(); }); server.on("exit",c => reject(Error("Fixture exited "+c))); });
  browser = await chromium.launch({headless:true,args:["--no-sandbox"]});
  for (const [label, viewport] of [["desktop",{width:1280,height:860}],["mobile",{width:390,height:844}]].filter(([name]) => !process.env.ONLY || name === process.env.ONLY)) {
    const context = await browser.newContext({viewport, deviceScaleFactor: label === "mobile" ? 2 : 1});
    await context.route("**/*",route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
    const page = await context.newPage(), errors = [];
    page.on("pageerror",e => errors.push(e.message));
    const at = id => page.locator("#"+id);
    const shot = async name => { if (proof) { fs.mkdirSync(proof,{recursive:true}); await page.screenshot({path:path.join(proof,label+"-"+name+".png")}); } };
    const body = async r => { assert.ok(r.ok(),await r.text()); return r.json(); };
    const answer = async data => assert.equal((await context.request.post(base+"/__fixture/answer",{data})).status(),200);
    const send = async text => {
      await at("prompt").fill(text);
      const done = page.waitForResponse(r => r.request().method()==="POST" && r.url().endsWith("/api/chat/send"));
      await at("send").click(); assert.equal((await done).status(),202);
    };
    await page.goto(base); await page.waitForFunction(() => !document.getElementById("unlock").disabled);
    await at("password").fill(password);
    if (await at("confirmPassword").isVisible()) await at("confirmPassword").fill(password);
    await at("unlock").click(); await at("makeJob").waitFor();
    await page.waitForFunction(() => !document.getElementById("activeProject").disabled);
    const jobName = label === "desktop" ? "Pong table" : "Pong mobile";
    const job = (await body(await context.request.post(base+"/api/projects",{data:{name:jobName}}))).project;
    const empty = (await body(await context.request.post(base+"/api/projects",{data:{name:label === "desktop" ? "Boardman" : "Boardman mobile"}}))).project;
    await page.reload(); await at("makeJob").waitFor();
    await page.waitForFunction(n => document.querySelector("#activeProject").options.length >= n, 4);

    // A finished plain chat, then a job-bound chat that keeps waiting.
    await send("Plain fixture question for "+label);
    await answer({status:"done",answer:"Plain fixture answer.",reasoning:"Fixture summary: one short public note."});
    await page.locator(".message.assistant").waitFor();
    await at("openHistory").click(); await at("menuNew").click();
    await page.waitForFunction(() => !document.querySelector("#historyDialog").open);
    await at("activeProject").selectOption(job.id);
    await send("Model a ping pong table for "+label);
    await at("pending").waitFor();
    if (head) {
      await page.locator("#activitySteps li").filter({hasText:"Webhook accepted it"}).waitFor();
      await at("workingPill").filter({hasText:"Waiting"}).waitFor();
      assert.match(await at("workingTime").textContent(), /^\d+s$/);
    }
    await shot("1-waiting");
    await answer({status:"progress",seq:1,answer:"Public update: comparing the table reference against the room layout."});
    await at("liveReplyBody").filter({hasText:"comparing the table"}).waitFor();
    await answer({status:"progress",seq:2,answer:"Public update: checking the net height and paddle scale before the final answer."});
    await at("liveReplyBody").filter({hasText:"net height"}).waitFor();
    if (head) {
      await page.locator("#activitySteps li").filter({hasText:"Public update 2 received"}).waitFor();
      await at("workingPill").filter({hasText:"Working"}).waitFor();
      // Never invented: no file, tool or agent rows; only observed states.
      assert.deepEqual(await page.locator("#activitySteps li").allTextContents(), ["Message saved","Webhook accepted it","Public update 2 received"]);
    }
    await page.waitForTimeout(1100); await shot("2-public-update");

    // Leave the waiting chat, open the finished one, then come back.
    await at("openHistory").click(); await page.locator("#historyDialog[open]").waitFor();
    if (head) {
      const folder = page.locator(`#history details.folder[data-project="${job.id}"]`);
      await folder.waitFor(); assert.equal(await folder.evaluate(d => d.open), true, "current chat's folder opens");
      assert.equal(await folder.locator(".chat-row").count(), 1);
      assert.equal(await folder.locator(".spinner").count(), 1, "waiting chat shows a spinner");
      await page.locator(`#history details.folder[data-project="${empty.id}"]`).locator("summary").click();
      await page.locator(`#history details.folder[data-project="${empty.id}"] .folder-empty`).waitFor();
      for (const title of ["Plain fixture question for "+label, "Model a ping pong table for "+label])
        assert.equal(await page.locator('#history [data-section="recents"] .chat-row').filter({hasText:title}).count(), 1);
      await page.waitForTimeout(400);
    }
    await shot("3-drawer");
    if (head) {
      await page.locator('#history [data-section="recents"] .chat-row').filter({hasText:"Plain fixture question for "+label}).click();
      await page.waitForFunction(() => !document.querySelector("#historyDialog").open);
      await page.locator(".message.assistant .message-body").filter({hasText:"Plain fixture answer."}).waitFor();
      assert.equal(await at("pending").isVisible(), false, "the finished chat is not busy");
      assert.equal(await at("workingPill").isVisible(), false);
      assert.equal(await page.locator(".message.user").count(), 1, "no cross-chat mixing");
      // Folder state persists across reloads.
      await page.reload(); await at("makeJob").waitFor();
      await at("openHistory").click(); await page.locator("#historyDialog[open]").waitFor();
      await page.locator(`#history details.folder[data-project="${empty.id}"]`).locator(".folder-empty").waitFor();
      const jobFolder = page.locator(`#history details.folder[data-project="${job.id}"]`);
      assert.equal(await jobFolder.evaluate(d => d.open), false, "auto-opened folder is not persisted as opened");
      await jobFolder.locator("summary").click();
      await jobFolder.locator(".chat-row").click();
      await page.waitForFunction(() => !document.querySelector("#historyDialog").open);
      await at("liveReplyBody").filter({hasText:"net height"}).waitFor();
      await at("workingPill").filter({hasText:"Working"}).waitFor();
      assert.equal(await page.locator(".message.user").count(), 1);
      await answer({status:"done",answer:"The table model is ready for review.",reasoning:"Fixture summary: public notes only."});
      await page.locator(".message.assistant .message-body").filter({hasText:"ready for review"}).waitFor();
      assert.equal(await at("workingPill").isVisible(), false);
      assert.equal(await at("pending").isVisible(), false);
      await page.locator(".message.assistant .disclosure-pill summary").first().click();
      await shot("4-done");
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(wide <= 1, label+": no horizontal overflow");
    }
    assert.deepEqual(errors, []);
    console.log(label+": PASS activity timeline, timer, folders/recents, leave and resume");
    await context.close();
  }
})().then(() => { browser?.close(); server.kill(); }, e => { console.error(e); browser?.close(); server.kill(); process.exit(1); });
