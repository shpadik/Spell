const {fillOwnerCredentials}=require("./owner-fixture.cjs");
// Local-only callback/recovery regression. No live webhook or model is contacted.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const { spawn } = require("node:child_process");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const root = path.join(__dirname, "..");
const out = process.env.PROOF_DIR || fs.mkdtempSync(path.join(os.tmpdir(), "router-poll-recovery-"));
fs.mkdirSync(out, { recursive: true });
(async () => {
  const server = spawn(process.execPath, ["test/dev-server.mjs"], {
    cwd: root, env: { ...process.env, PORT: "8796", PREVIEW_WORKSPACE: "1" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  let browser;
  try {
    await new Promise((resolve, reject) => {
      server.stdout.on("data", b => { if (String(b).includes("http://")) resolve(); });
      server.on("error", reject);
      server.on("exit", code => { if (code) reject(Error("Local fixture exited: " + code)); });
    });
    browser = await chromium.launch({ headless: true, args: ["--no-sandbox"],
      ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) });
    for (const [name, viewport] of [["desktop", { width: 1440, height: 1000 }], ["phone", { width: 390, height: 844 }]]) {
      const context = await browser.newContext({ viewport, reducedMotion: "reduce" });
      const page = await context.newPage();
      const errors = [];
      let sends = 0, failedPolls = 0;
      page.on("pageerror", e => errors.push(String(e)));
      page.on("request", r => { if (r.method() === "POST" && r.url().endsWith("/api/chat/send")) sends++; });
      await page.goto("http://localhost:8796/");
      await page.locator("#unlock:not([disabled])").waitFor();
      await fillOwnerCredentials(page);await page.locator("#password").fill("local-poll-recovery-fixture");
      if (await page.locator("#confirmPassword").isVisible())
        await page.locator("#confirmPassword").fill("local-poll-recovery-fixture");
      await page.locator("#unlock").click();
      // Sign-in is on the chat home page: no dashboard hop.
      await page.locator("#app:not([hidden])").waitFor();
      await page.locator("#prompt").fill("Local-only callback recovery check.");
      await page.route("**/api/chat/jobs/*", route => { failedPolls++; return route.abort(); }, { times: 1 });
      await page.locator("#send").click();
      await page.locator("#error").filter({ hasText: "Connection interrupted" }).waitFor({ timeout: 10000 });
      await page.locator(".message.assistant").waitFor({ timeout: 15000 });
      await page.screenshot({ path: path.join(out, `${name}-recovered.png`) });
      assert.equal(await page.locator("#pending").isVisible(), false);
      assert.match(await page.locator(".message.assistant .message-body").textContent(), /Local webhook fixture/);
      assert.equal(await page.locator("#error").textContent(), "", "successful poll must clear the stale interruption warning");
      assert.equal(failedPolls, 1);
      assert.equal(sends, 1, "recovery must not resend a webhook");
      assert.deepEqual(errors, []);
      await context.close();
      console.log(`${name}: PASS failed poll → visible warning → local callback → recovered answer, no stale warning, no resend`);
    }
  } finally {
    await browser?.close();
    server.kill();
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
