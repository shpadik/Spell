const {fillOwnerCredentials}=require("./owner-fixture.cjs");
// Local app controls + synthetic webhook/callback only.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const { fork } = require("node:child_process");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const out = process.env.PROOF_DIR || fs.mkdtempSync(path.join(os.tmpdir(), "router-honest-wait-"));
fs.mkdirSync(out, { recursive: true });
const fixture = fork(path.join(__dirname, "honest-wait-fixture.mjs"), [], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
let serial = 0;
function event(name, id) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { fixture.off("message", listener); reject(Error("Fixture timeout: " + name)); }, 10000);
    function listener(m) {
      if (m.event !== name || (id !== undefined && m.id !== id)) return;
      clearTimeout(timeout); fixture.off("message", listener);
      m.error ? reject(Error(m.error)) : resolve(m);
    }
    fixture.on("message", listener);
  });
}
async function command(command) { const id = ++serial, done = event("command", id); fixture.send({ command, id }); await done; }
let browser;
(async () => {
  await event("ready");
  browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  for (const [name, viewport] of [["desktop", { width: 1280, height: 900 }], ["phone", { width: 390, height: 844 }]]) {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 2, reducedMotion: "reduce" });
    const page = await context.newPage(), errors = [];
    let sends = 0, cancels = 0;
    page.on("pageerror", e => errors.push(e.message));
    page.on("request", r => {
      assert.match(r.url(), /^http:\/\/localhost:8797\//, "no browser external requests");
      if (r.url().endsWith("/api/chat/send")) sends++;
      if (r.url().endsWith("/cancel")) cancels++;
    });
    await page.clock.install();
    await page.goto("http://localhost:8797/");
    await page.locator("#unlock:not([disabled])").waitFor();
    await fillOwnerCredentials(page);await page.locator("#password").fill("synthetic-honest-wait");
    if (await page.locator("#confirmPassword").isVisible()) await page.locator("#confirmPassword").fill("synthetic-honest-wait");
    await page.locator("#unlock").click();
    // Sign-in is on the chat home page: no dashboard hop.
    await page.locator("#app:not([hidden])").waitFor();
    await page.locator("#prompt").fill("Synthetic delayed reply check.");
    const receipt = event("receipt");
    await page.locator("#send").click(); await receipt;
    await page.locator("#pending").waitFor();
    await page.screenshot({ path: path.join(out, `${name}-sending.png`) });
    if (!process.env.EXPECT_BASE) assert.match(await page.locator("#pending").textContent(), /Sending to webhook/);
    await command("accept");
    if (!process.env.EXPECT_BASE) await page.locator("#pendingTitle").filter({ hasText: "Webhook accepted" }).waitFor();
    await command("age");
    // Reload must use persisted creation time, not restart the warning countdown.
    await page.reload();
    await page.locator("#pending").waitFor();
    await page.screenshot({ path: path.join(out, `${name}-delayed.png`) });
    if (process.env.EXPECT_BASE) {
      assert.match(await page.locator("#pending").textContent(), /Viktor is working/);
      await command("reply"); await page.locator(".message.assistant").waitFor({ timeout: 10000 });
      await context.close(); continue;
    }
    assert.match(await page.locator("#pending").textContent(), /No reply yet/);
    assert.match(await page.locator("#pending").textContent(), /Do not resend/);
    assert.equal(await page.getByRole("button", { name: "Stop waiting", exact: true }).count(), 1);
    await page.locator("#checkReply").click();
    assert.equal(await page.locator("#pending").isVisible(), true);
    page.once("dialog", async dialog => {
      assert.match(dialog.message(), /Late replies will not be saved/);
      await dialog.dismiss();
    });
    await page.locator("#stop").click();
    assert.equal(await page.locator("#prompt").isDisabled(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await command("reply");
    await page.locator(".message.assistant").waitFor({ timeout: 10000 });
    assert.equal(await page.locator("#pending").isVisible(), false);
    assert.equal(await page.locator(".message.assistant .message-body").textContent(), "Late synthetic reply.\nAll lines are preserved.");
    await page.reload(); await page.locator(".message.assistant").waitFor();
    assert.equal(await page.locator("#pending").isVisible(), false);
    await page.screenshot({ path: path.join(out, `${name}-late-reply.png`) });
    assert.equal(sends, 1); assert.equal(cancels, 0); assert.deepEqual(errors, []);
    console.log(`${name}: PASS held send → accepted → delayed after reload → read-only check → late callback → persisted reply; one send, zero cancellations`);
    // Start a fresh turn and cross the threshold without a server response.
    await page.locator("#prompt").fill("Synthetic uncertainty.");
    const nextReceipt = event("receipt");
    await page.locator("#send").click(); await nextReceipt;
    await command("uncertain");
    await page.locator("#pendingTitle").filter({ hasText: "Delivery not confirmed" }).waitFor({ timeout: 10000 });
    await page.clock.fastForward(61000);
    assert.match(await page.locator("#pending").textContent(), /No reply yet/);
    assert.match(await page.locator("#pending").textContent(), /Delivery is not confirmed/);
    // Freeze background polling so the next injected failure belongs to the
    // manual check, not a heartbeat racing the click.
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 100)));
    await page.locator("#checkReply:not([disabled])").waitFor();
    // A failed read-only check must keep the saved run and recover, never retry it.
    await page.route("**/api/chat/jobs/*", r => r.abort(), { times: 1 });
    await page.locator("#checkReply").click();
    await page.locator("#error").filter({ hasText: "Could not check" }).waitFor();
    await command("reply"); await page.locator("#checkReply").click();
    await page.waitForFunction(() => document.querySelectorAll(".message.assistant").length === 2);
    assert.equal(await page.locator("#error").textContent(), "");
    assert.equal(sends, 2); assert.equal(cancels, 0);
    // Terminal delivery failures must not retain a waiting notice.
    await page.locator("#prompt").fill("Synthetic refused delivery.");
    const refusedReceipt = event("receipt");
    await page.locator("#send").click(); await refusedReceipt; await command("refuse");
    await page.locator("#checkReply").click();
    await page.locator("#error").filter({ hasText: "refused its token" }).waitFor();
    assert.equal(await page.locator("#pending").isVisible(), false);
    assert.equal(sends, 3); assert.equal(cancels, 0); assert.deepEqual(errors, []);
    console.log(`${name}: PASS uncertain delivery → timer threshold without poll → failed check → late callback; refusal clears pending`);
    await context.close();
  }
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => { await browser?.close(); fixture.kill(); });
