const {fillOwnerCredentials}=require("./owner-fixture.cjs");
// Real app controls, in-process Worker + SQLite, synthetic webhook callbacks.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const { fork } = require("node:child_process");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const out = process.env.PROOF_DIR || fs.mkdtempSync(path.join(os.tmpdir(), "router-live-chat-"));
fs.mkdirSync(out, { recursive: true });
const fixture = fork(path.join(__dirname, "honest-wait-fixture.mjs"), [], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
let serial = 0, browser;
const timings = [];
function event(name, id) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { fixture.off("message", listener); reject(Error("Fixture timeout: " + name)); }, 10000);
    function listener(m) {
      if (m.event !== name || (id !== undefined && m.id !== id)) return;
      clearTimeout(timer); fixture.off("message", listener);
      m.error ? reject(Error(m.error)) : resolve(m);
    }
    fixture.on("message", listener);
  });
}
async function command(command, extra = {}) {
  const id = ++serial, done = event("command", id);
  fixture.send({ command, id, ...extra }); return done;
}
(async () => {
  await event("ready");
  browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  for (const [name, viewport] of [["desktop", { width: 1280, height: 900 }], ["phone", { width: 390, height: 844 }]]) {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 2, reducedMotion: "reduce" });
    const page = await context.newPage(), errors = [];
    let sends = 0, cancellations = 0;
    page.on("pageerror", e => errors.push(e.message));
    page.on("request", r => {
      assert.match(r.url(), /^http:\/\/localhost:8797\//);
      if (r.url().endsWith("/api/chat/send")) sends++;
      if (r.url().endsWith("/cancel")) cancellations++;
    });
    await page.goto("http://localhost:8797/");
    await page.locator("#unlock:not([disabled])").waitFor();
    await fillOwnerCredentials(page);await page.locator("#password").fill("synthetic-honest-wait");
    if (await page.locator("#confirmPassword").isVisible()) await page.locator("#confirmPassword").fill("synthetic-honest-wait");
    await page.locator("#unlock").click();
    // Sign-in is on the chat home page: no dashboard hop.
    await page.locator("#app:not([hidden])").waitFor();
    const text = "Synthetic request: mirror public updates, then the complete reply.";
    await page.locator("#prompt").fill(text);
    // Hold the HTTP response independently of webhook delivery. A local echo
    // must be visible before the browser receives its saved job response.
    let releaseResponse, responseArrived;
    const heldResponse = new Promise(resolve => { responseArrived = resolve; });
    await page.route("**/api/chat/send", async route => {
      const response = await route.fetch();
      responseArrived();
      await new Promise(resolve => { releaseResponse = resolve; });
      await route.fulfill({ response });
    }, { times: 1 });
    // Measure the local echo in the browser, from the actual click to DOM insertion.
    // The old Node timer also included route.fetch(), held-response waits and tooling,
    // so a 502 ms CI network/scheduling delay falsely failed the 500 ms echo budget.
    await page.evaluate(() => {
      window.__localEchoMs = null;
      document.querySelector("#send").addEventListener("click", () => {
        const started = performance.now();
        const observer = new MutationObserver(() => {
          if (!document.querySelector(".message.user")) return;
          window.__localEchoMs = performance.now() - started;
          observer.disconnect();
        });
        observer.observe(document.body, { childList: true, subtree: true });
      }, { capture: true, once: true });
    });
    const receipt = event("receipt"), start = performance.now();
    await page.locator("#send").click();
    await heldResponse;
    let echoMs;
    if (process.env.EXPECT_BASE) {
      assert.equal(await page.locator(".message.user").count(), 0, "base has no immediate local echo");
      await page.screenshot({ path: path.join(out, `${name}-optimistic.png`) });
    } else {
      await page.locator(".message.user").waitFor();
      echoMs = await page.evaluate(() => window.__localEchoMs);
      assert.ok(Number.isFinite(echoMs), "browser observed the local echo before HTTP response release");
      assert.equal(await page.locator(".message.user .message-body").textContent(), text);
      await page.screenshot({ path: path.join(out, `${name}-optimistic.png`) });
    }
    const envelope = await receipt;
    const receiveMs = performance.now() - start;
    assert.deepEqual(envelope.messages, [{ role: "user", content: text }]);
    releaseResponse();
    await command("accept");
    await page.locator("#checkReply").waitFor();
    if (process.env.EXPECT_BASE) {
      const result = await command("progress", { seq: 1 });
      assert.equal(result.status, 400);
      await page.locator("#checkReply").click();
      await page.locator("#pendingTitle").filter({ hasText: "Webhook accepted" }).waitFor();
      await page.screenshot({ path: path.join(out, `${name}-progress.png`) });
      await command("reply"); await page.locator(".message.assistant").waitFor({ timeout: 10000 });
      await context.close(); continue;
    }
    const firstStart = performance.now();
    const ack = await command("progress", { seq: 1, answer: "Received your message. Preparing a public reply." });
    assert.equal(ack.status, 200); assert.deepEqual(ack.ack, { ok: true });
    await page.locator("#liveReplyBody").filter({ hasText: "Preparing a public reply" }).waitFor({ timeout: 3000 });
    const progressMs = performance.now() - firstStart;
    await page.screenshot({ path: path.join(out, `${name}-progress.png`) });
    const second = "Received your message. Preparing a public reply.\nCompared the public options; the final answer follows.";
    await command("progress", { seq: 3, answer: second });
    await page.locator("#liveReplyBody").filter({ hasText: "Compared the public options" }).waitFor({ timeout: 3000 });
    const duplicate = await command("progress", { seq: 2, answer: "Stale snapshot" });
    assert.deepEqual(duplicate.ack, { ok: true, duplicate: true });
    await page.reload();
    await page.locator("#liveReplyBody").filter({ hasText: "Compared the public options" }).waitFor();
    assert.equal(await page.locator("#liveReplyBody").textContent(), second);
    assert.equal(await page.locator(".message.user").count(), 1);
    assert.equal(await page.locator(".message.assistant:not(#liveReply)").count(), 0);
    const finalAnswer = "# Synthetic final reply\n\n" + "Full Unicode 🚀 and formatted lines.\n".repeat(200) + "FINAL-SENTINEL";
    const finalStart = performance.now();
    await command("reply", { answer: finalAnswer });
    await page.locator(".message.assistant:not(#liveReply)").waitFor({ timeout: 3000 });
    const finalMs = performance.now() - finalStart;
    assert.equal(await page.locator(".message.assistant:not(#liveReply) .message-body").textContent(), finalAnswer);
    assert.equal(await page.locator("#liveReply").isVisible(), false);
    assert.equal(await page.locator("#pending").isVisible(), false);
    await page.screenshot({ path: path.join(out, `${name}-final.png`) });
    await page.reload(); await page.locator(".message.assistant:not(#liveReply)").waitFor();
    assert.equal(await page.locator(".message.assistant:not(#liveReply) .message-body").textContent(), finalAnswer);
    const old = await command("progress", { seq: 4 });
    assert.deepEqual(old.ack, { ok: true, duplicate: true });
    // A second turn must include exactly the final answer, never progress text.
    await page.locator("#prompt").fill("Synthetic follow-up.");
    const next = event("receipt");
    await page.locator("#send").click();
    assert.deepEqual((await next).messages, [{ role: "user", content: text }, { role: "assistant", content: finalAnswer }, { role: "user", content: "Synthetic follow-up." }]);
    await command("accept");
    await command("progress", { seq: 1, answer: "Received follow-up." });
    await page.locator("#liveReplyBody").filter({ hasText: "Received follow-up." }).waitFor({ timeout: 3000 });
    await command("fail", { answer: "Synthetic failure: this request could not complete." });
    await page.locator("#error").filter({ hasText: "could not complete" }).waitFor({ timeout: 3000 });
    assert.equal(await page.locator("#liveReply").isVisible(), false);
    assert.equal(await page.locator("#pending").isVisible(), false);
    assert.equal(await page.locator(".message.assistant:not(#liveReply)").count(), 2);
    assert.equal(sends, 2); assert.equal(cancellations, 0);
    // A definite pre-save rejection rolls back only the local echo, not the draft.
    await page.route("**/api/chat/send", route => route.fulfill({ status: 400,
      contentType: "application/json", body: JSON.stringify({ error: "Synthetic rejected submit." }) }), { times: 1 });
    await page.locator("#prompt").fill("Keep this synthetic draft.");
    await page.locator("#send").click();
    await page.locator("#error").filter({ hasText: "Synthetic rejected submit." }).waitFor();
    assert.equal(await page.locator(".message.user").count(), 2);
    assert.equal(await page.locator("#prompt").inputValue(), "Keep this synthetic draft.");
    // A lost HTTP response after persistence finds the one saved run; no resend.
    await page.route("**/api/chat/send", async route => { await route.fetch(); await route.abort(); }, { times: 1 });
    const lostReceipt = event("receipt");
    await page.locator("#send").click(); await lostReceipt;
    await page.locator("#error").filter({ hasText: "saved run was found" }).waitFor();
    assert.equal(await page.locator(".message.user").count(), 3);
    assert.equal(await page.locator("#prompt").inputValue(), "");
    await command("accept"); await command("reply", { answer: "Recovered saved synthetic run." });
    await page.locator(".message.assistant .message-body").filter({ hasText: "Recovered saved synthetic run." }).waitFor({ timeout: 3000 });
    assert.equal(sends, 4); assert.equal(cancellations, 0);
    assert.deepEqual(errors, []);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    for (const [metric, value] of Object.entries({ echoMs, receiveMs, progressMs, finalMs }))
      assert.ok(value < (metric === "echoMs" ? 500 : 2500), `${metric} exceeded local fixture budget: ${value}`);
    timings.push({ viewport: name, echoMs, receiveMs, progressMs, finalMs });
    console.log(`${name}: PASS optimistic echo before HTTP response; fresh ACK, monotonic real progress, reload, full final answer/context, explicit failure, rejected draft rollback, lost-response recovery; send attempts=4 (one locally rejected), cancellations=0`);
    await context.close();
  }
  fs.writeFileSync(path.join(out, "timings.json"), JSON.stringify(timings, null, 2));
  console.log(JSON.stringify(timings));
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => { await browser?.close(); fixture.kill(); });
