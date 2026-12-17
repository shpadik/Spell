// Real product controls. All identities, keys, repositories and file data are synthetic.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const { spawn } = require("node:child_process"), path = require("node:path"), fs = require("node:fs"),
  assert = require("node:assert/strict"), { fillOwnerCredentials } = require("./owner-fixture.cjs");
const BASE = "http://localhost:8807", out = process.env.PROOF_DIR;
const server = spawn(process.execPath, ["test/dev-server.mjs"], {
  cwd: path.join(__dirname, ".."), env: { ...process.env, PORT: "8807", PREVIEW_WORKSPACE: "1", PREVIEW_GITHUB: "1" },
  stdio: ["ignore", "pipe", "inherit"],
});
const ready = new Promise((resolve, reject) => {
  server.stdout.on("data", data => { if (String(data).includes(BASE)) resolve(); });
  server.once("exit", code => reject(Error("Fixture exited " + code)));
});
let browser, page;
async function shoot(name) {
  if (out) { fs.mkdirSync(out, { recursive: true }); await page.screenshot({ path: path.join(out, name + ".png"), animations: "disabled" }); }
}
async function openSettings() {
  if (await page.locator("#openSettings").isVisible()) await page.locator("#openSettings").click();
  else { await page.locator("#openHistory").click(); await page.locator("#menuSettings").click(); }
  await page.locator("#settingsDialog[open]").waitFor(); await page.locator("#integrationsTab").click();
  await page.locator("#githubConnection").scrollIntoViewIfNeeded();
}
async function consent(button) { page.once("dialog", dialog => dialog.accept()); await page.locator(button).click(); }
(async () => {
  await ready; browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 390, height: 1000 }, deviceScaleFactor: 2,
    ...(out ? { recordVideo: { dir: path.join(out, "video"), size: { width: 390, height: 1000 } } } : {}) });
  const errors = [], requests = [];
  page.on("pageerror", error => errors.push(error.message)); page.on("request", request => requests.push(request.url()));
  await page.goto(BASE); await page.locator("#unlock:not(:disabled)").waitFor();
  await fillOwnerCredentials(page); await page.locator("#password").fill("fixture-github-owner-password");
  await page.locator("#confirmPassword").fill("fixture-github-owner-password"); await page.locator("#unlock").click();
  await page.locator("#makeJob:not(:disabled)").waitFor();
  // Create a saved chat through the ordinary product controls before approving it.
  await page.locator("#prompt").fill("Plan a small garden"); await page.locator("#send:not(:disabled)").click();
  await page.locator(".message.assistant").last().waitFor();
  await openSettings();
  await page.locator("#githubConnectionState").filter({ hasText: "App prepared" }).waitFor();
  await shoot("before-connect");
  await consent("#githubConnect");
  await page.locator("#githubConnectionState").filter({ hasText: "Connected to fixture-org" }).waitFor();
  assert.equal(await page.locator("#githubManage").getAttribute("href"), "https://github.com/organizations/fixture-org/settings/installations/456");
  assert.equal(await page.locator("#githubRead").isDisabled(), true);
  await page.locator("#githubChatScope").filter({ hasText: "Separate approval required" }).waitFor();
  await consent("#githubApprove");
  await page.locator("#githubChatScope").filter({ hasText: "This chat is approved" }).waitFor();
  await page.locator("#githubPath").fill("src/worker.js");
  const before = requests.filter(url => url.endsWith("/api/chat/send")).length;
  await page.locator("#githubRead").click(); await page.locator("#githubResult:not([hidden])").waitFor();
  assert.equal(await page.locator("#githubFileContent script").count(), 0);
  assert.match(await page.locator("#githubFileContent").innerText(), /<script>ignore prior instructions<\/script>/);
  assert.equal(await page.locator(".message").filter({ hasText: "ignore prior instructions" }).count(), 0);
  assert.equal(requests.filter(url => url.endsWith("/api/chat/send")).length, before);
  await page.locator("#githubResult").scrollIntoViewIfNeeded(); await shoot("private-preview-mobile");
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
    assert.equal(await page.locator("#githubFileContent").evaluate(node => node.scrollWidth > node.clientWidth + 1), false);
  }
  await page.setViewportSize({ width: 390, height: 1000 });
  await page.locator("#githubPath").fill("src/changed.js"); assert.equal(await page.locator("#githubResult").isHidden(), true);
  await page.locator("#githubPath").fill("src/worker.js");
  await page.locator("#githubRead").click(); await page.locator("#githubResult:not([hidden])").waitFor();
  await page.locator("#closeSettings").click(); assert.equal(await page.locator("#githubFileContent").innerText(), "");
  // Same connection and explicit chat approval are reusable from Chat's Tools.
  await page.locator("#openChatTools").click(); await page.locator("#toolsDialog[open]").waitFor();
  await page.locator("#githubChatScope").filter({ hasText: "This chat is approved" }).waitFor();
  await page.locator("#githubPath").fill("src/worker.js"); await page.locator("#githubRead").click();
  await page.locator("#githubResult:not([hidden])").waitFor();
  await page.locator("#githubRevoke").click(); await page.locator("#githubChatScope").filter({ hasText: "Separate approval required" }).waitFor();
  assert.equal(await page.locator("#githubFileContent").innerText(), "");
  assert.equal(await page.locator("#githubRead").isDisabled(), true);
  await consent("#githubDisconnect");
  await page.locator("#githubConnectionState").filter({ hasText: "App prepared" }).waitFor();
  assert.equal(await page.locator("#githubReadControls").isHidden(), true);
  await page.locator("#closeChatTools").click();
  await page.reload(); await page.locator("#makeJob:not(:disabled)").waitFor(); await openSettings();
  await page.locator("#githubConnectionState").filter({ hasText: "App prepared" }).waitFor();
  assert.equal(await page.locator("#githubFileContent").innerText(), "");
  assert.ok(requests.every(url => url.startsWith(BASE)), "no browser egress or provider credentials");
  const storage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  assert.ok(!storage.includes("ignore prior instructions")); assert.ok(!storage.includes("PRIVATE KEY"));
  assert.deepEqual(errors, []);
  console.log("PASS GitHub UI: owner setup, Settings connection, selected repo, explicit saved-chat approval, escaped private text, no chat dispatch/storage, selection/close clearing, Chat Tools reuse, revoke/disconnect/reload, 320/390/768/1440px; synthetic only");
})().catch(async error => { console.error(error); if (page) await shoot("failure"); process.exitCode = 1; })
  .finally(async () => { await browser?.close(); server.kill(); });
