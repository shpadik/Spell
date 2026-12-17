const {fillOwnerCredentials}=require("./owner-fixture.cjs");
// Actual Chromium + local Worker fixture. This is not a real Brave Android install.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const { spawn } = require("node:child_process"), assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const base = "http://localhost:8813", out = process.env.PROOF_DIR;
(async () => {
  const server = spawn(process.execPath, ["test/dev-server.mjs"], { env: { ...process.env, PORT: "8813" }, stdio: ["ignore", "pipe", "pipe"] });
  let browser;
  try {
    await new Promise((resolve, reject) => { server.stdout.on("data", data => { if (String(data).includes("http://")) resolve(); }); server.on("error", reject); server.on("exit", code => reject(Error("Server exited " + code))); });
    browser = await chromium.launch({ args: ["--no-sandbox"] });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
    const page = await context.newPage(), violations = [];
    await page.addInitScript(() => {
      window.pwaViolations = [];
      document.addEventListener("securitypolicyviolation", event => window.pwaViolations.push(event.effectiveDirective));
    });
    page.on("pageerror", error => violations.push(String(error)));
    await page.goto(base);
    await page.locator("#unlock").waitFor();
    const registration = await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      return { scope: registration.scope, script: registration.active.scriptURL, state: registration.active.state };
    });
    assert.deepEqual(registration, { scope: base + "/", script: base + "/sw.js", state: "activated" });
    await page.reload();
    assert.equal(await page.evaluate(() => navigator.serviceWorker.controller.scriptURL), base + "/sw.js");
    const session = await context.newCDPSession(page);
    const manifest = await session.send("Page.getAppManifest"), installability = await session.send("Page.getInstallabilityErrors");
    assert.equal(manifest.url, base + "/manifest.webmanifest");
    assert.equal(manifest.errors.length, 0);
    assert.equal(JSON.parse(manifest.data).display, "standalone");
    assert.deepEqual(installability.installabilityErrors, []);
    const metadata = await (await page.request.get(base + "/manifest.webmanifest")).json();
    for (const size of [192, 512]) {
      const icon = metadata.icons.find(icon => icon.sizes === `${size}x${size}`);
      assert.deepEqual(await page.evaluate(async src => {
        const image = new Image(); image.src = src; await image.decode();
        return [image.naturalWidth, image.naturalHeight];
      }, icon.src), [size, size]);
    }
    if (out) {
      fs.mkdirSync(out, { recursive: true });
      await page.screenshot({ path: path.join(out, "after.png") });
    }
    const status = () => page.evaluate(async () => (await fetch("/api/chat/threads")).status);
    assert.equal(await status(), 401);
    // Actual setup control submits POST through the active network-only worker.
    const password = require("node:crypto").randomBytes(18).toString("base64url");
    await fillOwnerCredentials(page);await page.locator("#password").fill(password);
    await page.locator("#confirmPassword").fill(password);
    await page.locator("#unlock").click();
    await page.locator("#app:not([hidden]) #composer").waitFor();
    assert.equal(await status(), 200);
    await page.locator("#openHistory").click();
    await page.locator("#menuLock").click();
    await page.locator("#locked:not([hidden]) #unlock").waitFor();
    assert.equal(await status(), 401, "no cached authenticated API response after lock");
    assert.deepEqual(await page.evaluate(() => pwaViolations), []);
    assert.deepEqual(violations, []);
    assert.deepEqual(await page.evaluate(() => caches.keys()), [], "no Cache Storage");
    if (out) {
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, "after-pwa.json"), JSON.stringify({ browser: browser.version(), registration, manifest, installability, apiStatuses: [401, 200, 401], caches: [] }, null, 2));
    }
    await context.setOffline(true);
    assert.equal(await page.evaluate(async () => { try { await fetch("/api/chat/messages"); return false; } catch { return true; } }), true, "offline API fails, never falls back to cached content");
    console.log("PASS: parsed manifest; decoded 192/512 PNG; active root service worker; CSP clear; API 401→200→401; offline fails; no caches. Chromium " + browser.version() + ", not Brave Android.");
  } finally { if (browser) await browser.close(); server.kill(); }
})().catch(error => { console.error(error); process.exit(1); });
