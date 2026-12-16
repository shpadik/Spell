import { test } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { inflateSync } from "node:zlib";
import { loadWorker, fakeDB, executionContext } from "./harness.mjs";

const worker = await loadWorker();
const call = (path, method = "GET") => worker.fetch(new Request("https://router.example" + path, { method }), {}, {});

test("install metadata and PNG icons are public Worker responses, without DB", async () => {
  const response = await call("/manifest.webmanifest");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Type"), "application/manifest+json");
  const manifest = await response.json();
  for (const [key, value] of Object.entries({
    name: "Viktor Router", short_name: "Viktor", start_url: "/", display: "standalone",
    background_color: "#f6f5f9", theme_color: "#f6f5f9",
  })) assert.equal(manifest[key], value);
  assert.equal(manifest.icons.length, 2);
  for (const size of [192, 512]) {
    const icon = manifest.icons.find(icon => icon.sizes === `${size}x${size}`);
    assert.equal(icon.type, "image/png");
    const response = await call(icon.src);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), "image/png");
    const png = Buffer.from(await response.arrayBuffer());
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
    const data = [];
    for (let offset = 8; offset < png.length;) {
      const length = png.readUInt32BE(offset), type = png.toString("ascii", offset + 4, offset + 8);
      if (type === "IDAT") data.push(png.subarray(offset + 8, offset + 8 + length));
      offset += 12 + length;
    }
    assert.ok(inflateSync(Buffer.concat(data)).length > size * size * 3);
  }
});

test("service worker leaves GET/POST/API/chat and offline requests to native network handling", async () => {
  const response = await call("/sw.js");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Type"), "application/javascript");
  assert.equal(response.headers.get("Service-Worker-Allowed"), "/");
  assert.equal(response.headers.get("Cache-Control"), "no-cache");
  const source = await response.text(), listeners = {};
  runInNewContext(source, {
    self: { addEventListener: (type, handler) => { listeners[type] = handler; } },
    fetch: () => { throw new Error("SW must leave the browser's native network handling untouched"); },
  });
  assert.deepEqual(Object.keys(listeners), ["fetch"]);
  for (const [path, method] of [["/", "GET"], ["/api/chat/messages", "GET"], ["/api/chat/send", "POST"], ["/auth/logout", "POST"], ["/offline", "GET"]]) {
    const request = new Request("https://router.example" + path, { method });
    listeners.fetch({ request, respondWith: () => { throw new Error("Do not intercept or cache network requests"); } });
  }
});

test("home declares installability with narrow CSP allowances; API stays private", async () => {
  const response = await call("/");
  const html = await response.text(), csp = response.headers.get("Content-Security-Policy");
  assert.match(html, /<link rel="manifest" href="\/manifest.webmanifest">/);
  assert.match(html, /<meta name="theme-color" content="#f6f5f9">/);
  assert.match(html, /navigator\.serviceWorker\.register\("\/sw\.js", \{ scope: "\/" \}\)\.catch/);
  for (const directive of ["manifest-src 'self'", "worker-src 'self'", "img-src 'self' data:", "connect-src 'self'", "default-src 'none'"]) assert.ok(csp.includes(directive), directive);
  for (const path of ["/manifest.webmanifest", "/sw.js", "/icons/pearl-aura-192.png"]) assert.notEqual((await call(path, "POST")).status, 200);
  assert.equal((await worker.fetch(new Request("https://router.example/api/chat/messages"), { DB: fakeDB() }, executionContext())).status, 401);
});
