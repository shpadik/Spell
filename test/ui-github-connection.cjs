// Real product controls; all identities, credentials, repos and AI are synthetic.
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
async function ask(prompt, expected) {
  const count = await page.locator(".message.assistant").count();
  await page.locator("#prompt").fill(prompt); await page.locator("#send:not(:disabled)").click();
  await page.waitForFunction(n => document.querySelectorAll(".message.assistant").length > n, count);
  if (expected) assert.match(await page.locator(".message.assistant").last().innerText(), expected);
}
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
  await ask("Plan a small garden", /Start small/); // Existing chat, before connection.
  await openSettings(); await page.locator("#githubConnect:not(:disabled)").waitFor(); await shoot("before-connect");
  await page.locator("#githubConnect").click(); await page.locator("#githubStart").click();
  await page.locator("#githubContinue:not([hidden])").waitFor();
  const link = new URL(await page.locator("#githubContinue").getAttribute("href"));
  assert.equal(link.origin, "https://github.com"); assert.match(link.pathname, /^\/apps\/.+\/installations\/new$/);
  // Simulate GitHub's return to the real callback, not a real install or egress.
  await page.goto(BASE + "/api/github/setup?installation_id=456&state=" + link.searchParams.get("state"));
  await page.locator("#githubReview:not([hidden])").waitFor();
  assert.equal(await page.locator("#githubRepositoryChoices input:checked").count(), 0);
  assert.equal(await page.locator("#githubDestinationChoices input:checked").count(), 0);
  assert.equal(await page.locator("#githubAllDestinations").isChecked(), false);
  assert.equal(await page.locator("#githubConsent").isChecked(), false);
  assert.equal(await page.locator("#githubConfirm").isDisabled(), true);
  await page.locator("#githubRepositoryChoices input").first().check();
  await page.locator("#githubAllDestinations").check();
  assert.equal(await page.locator("#githubConsent").isChecked(), false);
  assert.equal(await page.locator("#githubDestinationChoices").isHidden(), true);
  assert.match(await page.locator("#githubConsentText").innerText(), /ALL current and future/);
  await page.locator("#githubConsent").check();
  await page.locator("#githubAllDestinations").uncheck();
  assert.equal(await page.locator("#githubConsent").isChecked(), false, "changing scope requires renewed model consent");
  await page.locator("#githubDestinationChoices input:not(:disabled)").first().check();
  assert.equal(await page.locator("#githubConfirm").isDisabled(), true);
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
    await shoot("review-" + width);
  }
  await page.setViewportSize({ width: 390, height: 1000 });
  await page.locator("#githubAllDestinations").check();
  await page.locator("#githubAllDestinations").scrollIntoViewIfNeeded(); await shoot("automatic-option");
  await page.locator("#githubConsent").check();
  await page.locator("#githubConsent").scrollIntoViewIfNeeded(); await shoot("explicit-scope-review");
  await page.locator("#githubConfirm").click();
  await page.locator("#githubConnectionState").filter({ hasText: "Connected to fixture-org" }).waitFor();
  const saved = await (await page.request.get(BASE + "/api/github")).json();
  assert.equal(saved.destination_mode, "all_eligible");
  assert.equal(saved.repository_mode, "selected", "automatic destinations must not widen repositories");
  await shoot("connected-all-chats");
  assert.equal(await page.locator("#githubManage").getAttribute("href"), "https://github.com/organizations/fixture-org/settings/installations/456");
  assert.equal(await page.locator("#githubApprove").count(), 0); // No per-chat step.
  await page.locator("#closeSettings").click();
  // GitHub returns to Settings, not to a particular thread. Re-open the chat
  // saved BEFORE connection through the actual history control.
  await page.locator("#openHistory").click();
  await page.locator("#historyDialog .chat-row").filter({ hasText: "Plan a small garden" }).first().click();
  await page.locator("#historyDialog[open]").waitFor({ state: "hidden" });
  assert.equal(await page.locator(".message.assistant").count(), 1);
  await ask("What is in src/worker.js in fixture-org/router?", /fixture code/);
  await shoot("existing-chat-context");
  let receipts = await (await page.request.get(BASE + "/__fixture/github")).json();
  assert.equal(receipts.model_messages.length, 2);
  assert.ok(receipts.model_messages[0].messages.some(message => message.content === "Plan a small garden"),
    "actual pre-connection saved chat, not a fresh thread after callback return");
  assert.ok(receipts.model_messages[1].messages.some(message => message.content.includes("Router-fetched GitHub context") && message.content.includes("fixture code")));
  assert.ok(!JSON.stringify(receipts.model_messages).includes("synthetic-installation-token"));
  await page.locator("#openHistory").click(); await page.locator("#menuNew").click();
  await page.locator("#historyDialog[open]").waitFor({ state: "hidden" });
  await ask("Explain src/worker.js in fixture-org/router", /fixture code/);
  await shoot("new-chat-context");
  receipts = await (await page.request.get(BASE + "/__fixture/github")).json();
  assert.equal(receipts.model_messages.length, 4);
  if (out) fs.writeFileSync(path.join(out, "model-visible-context.json"), JSON.stringify(receipts, null, 2));
  await openSettings(); page.once("dialog", dialog => dialog.accept()); await page.locator("#githubDisconnect").click();
  await page.locator("#githubDisconnect:not([hidden])").waitFor({ state: "hidden" });
  await page.locator("#closeSettings").click();
  await ask("Read src/worker.js again", /Start small/);
  receipts = await (await page.request.get(BASE + "/__fixture/github")).json();
  assert.equal(receipts.model_messages.length, 4, "disconnect stops future GitHub requests");
  assert.ok(requests.every(url => url.startsWith(BASE)), "no browser egress");
  const storage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  assert.ok(!storage.includes("PRIVATE KEY")); assert.deepEqual(errors, []);
  await page.request.post(BASE + "/__fixture/github-unconfigured");
  await page.reload(); await page.locator("#makeJob:not(:disabled)").waitFor(); await openSettings();
  assert.ok(await page.locator("#githubConnection").evaluate(node =>
    !!(node.compareDocumentPosition(document.querySelector("#endpointsTitle")) & Node.DOCUMENT_POSITION_FOLLOWING)),
  "direct GitHub setup comes before webhook/pool and legacy cards");
  await page.locator("#githubConnection").scrollIntoViewIfNeeded(); await shoot("unconfigured-prominent");
  await page.locator("#githubConnect").click();
  await page.locator("#githubOperatorSetup:not([hidden])").waitFor();
  assert.equal(await page.locator("#githubPrepare").isHidden(), true);
  assert.equal(await page.locator("#githubSetupUrl").textContent(), BASE + "/api/github/setup");
  for (const setting of ["ROUTER_GITHUB_APP_ID", "ROUTER_GITHUB_PRIVATE_KEY", "ROUTER_GITHUB_APP_SLUG"])
    assert.ok((await page.locator("#githubOperatorSetup").innerText()).includes(setting));
  assert.equal(await page.locator("#githubOperatorSetup input").count(), 0, "no pasted token or secret input");
  await page.locator("#githubOperatorSetup").scrollIntoViewIfNeeded(); await shoot("operator-setup-mobile");
  console.log("PASS GitHub UI: Connections install-state return, explicit unchecked repo+destination+model consent, one setup inherited by existing/new chat, actual model-visible context, revoke, 320/390/768/1440px; synthetic only");
})().catch(async error => { console.error(error); if (page) await shoot("failure"); process.exitCode = 1; })
  .finally(async () => { await browser?.close(); server.kill(); });
