// Public PWA assets in the actual Cloudflare runtime, with no database binding.
const assert = require("node:assert/strict"), path = require("node:path");
const { createRequire } = require("node:module");
const deps = process.env.WORKERD_TEST_MODULES ? createRequire(path.resolve(process.env.WORKERD_TEST_MODULES, "package.json")) : require;
const { Miniflare, convertV4MiniflareOptions } = deps("miniflare"), { build } = deps("esbuild");
(async () => {
  const bundle = await build({ entryPoints: [path.join(__dirname, "../worker.js")], bundle: true, write: false, format: "esm", platform: "neutral", loader: { ".html": "text" } });
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: bundle.outputFiles[0].text, compatibilityDate: "2026-12-13" }));
  try {
    const get = route => mf.dispatchFetch("https://router.example" + route);
    const response = await get("/manifest.webmanifest");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), "application/manifest+json");
    const manifest = await response.json();
    for (const icon of manifest.icons) {
      const response = await get(icon.src);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("Content-Type"), "image/png");
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      assert.equal(`${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`, icon.sizes);
    }
    const sw = await get("/sw.js");
    assert.equal(sw.status, 200);
    assert.equal(sw.headers.get("Content-Type"), "application/javascript");
    assert.equal(sw.headers.get("Service-Worker-Allowed"), "/");
    console.log("PASS workerd: public manifest, 192/512 PNGs and root-scoped JS; no DB or external asset host.");
  } finally { await mf.dispose(); }
})().catch(error => { console.error(error); process.exit(1); });
