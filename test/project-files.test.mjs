import { fixtureAuthBody } from "./owner-fixture.cjs";
// Offline HTTP integration: real SQLite queries/transactions and real session middleware.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { loadWorker, fakeDB, executionContext } from "./harness.mjs";
import { FILE_SCHEMA } from "../project-files.mjs";

const origin = "https://router.example", password = "fixture quartz lantern meadow ocean pebble river stone";
let worker, env, cookie, endpoint, project;
async function call(path = endpoint, { method = "GET", body, raw, session = cookie, headers = {} } = {}) {
  return worker.fetch(new Request(origin + path, { method,
    headers: { Cookie: session || "", "Content-Type": "application/json", ...headers },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(fixtureAuthBody(env,path,body))),
  }), env, executionContext());
}
const put = (path, content = "hello") => call(endpoint, { method: "PUT", body: { path, content } });
const move = (oldPath, newPath, overwrite) => call(endpoint + "/move",
  { method: "PATCH", body: { oldPath, newPath, ...(overwrite === undefined ? {} : { overwrite }) } });
const files = async () => (await (await call()).json()).files;
const history = () => env.DB.db.prepare("SELECT * FROM project_snapshots ORDER BY rowid").all();
beforeEach(async () => {
  worker = await loadWorker(); env = { DB: fakeDB() };
  const setup = await call("/auth/setup", { method: "POST", session: "", body: { password, confirm_password: password } });
  cookie = setup.headers.get("Set-Cookie").split(";")[0];
  const response = await call("/api/projects", { method: "POST", body: { name: "Fixture" } });
  project = (await response.json()).project.id;
  endpoint = `/api/projects/${project}/files`;
});

test("every File API method requires session and same-origin, writes require JSON", async () => {
  for (const [suffix, method, body] of [["", "GET"], ["?seed=1", "GET"],
    ["", "PUT", { path: "x", content: "" }], ["/move", "PATCH", { oldPath: "x", newPath: "y" }],
    ["", "DELETE", { path: "x" }]]) {
    assert.equal((await call(endpoint + suffix, { method, body, session: "" })).status, 401);
    assert.equal((await call(endpoint + suffix, { method, body, headers: { Origin: "https://evil.example" } })).status, 403);
    assert.equal((await call(endpoint + suffix, { method, body, headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
    if (body) assert.equal((await call(endpoint + suffix, { method, body, headers: { "Content-Type": "text/plain" } })).status, 403);
  }
  assert.equal(env.DB.db.prepare("SELECT name FROM sqlite_master WHERE name = 'project_files'").get(), undefined);
});

test("list is empty without seed; atomic idempotent seed produces linked live-preview starter", async () => {
  assert.deepEqual(await files(), []);
  const responses = await Promise.all(Array.from({ length: 4 }, () => call(endpoint + "?seed=1")));
  for (const response of responses) assert.equal(response.status, 200);
  const seeded = await files();
  assert.deepEqual(seeded.map(f => f.path), ["app.js", "index.html", "style.css"]);
  assert.match(seeded[1].content, /href="style.css"/);
  assert.match(seeded[1].content, /src="app.js"/);
  assert.match(seeded[0].content, /addEventListener/);
  for (const file of seeded) {
    assert.deepEqual(Object.keys(file), ["id", "path", "content", "language", "size_bytes", "updated_at"]);
    assert.equal(file.size_bytes, Buffer.byteLength(file.content));
  }
  assert.equal(history().length, 3);
  assert.equal(new Set(history().map(s => s.message_id)).size, 1);
  assert.ok(history().every(s => s.previous_content === null && typeof s.new_content === "string"));
  await put("custom.txt");
  await call(endpoint + "?seed=1");
  assert.equal((await files()).length, 4);
});

test("seed never fills or overwrites a nonempty job", async () => {
  await put("index.html", "custom");
  await call(endpoint + "?seed=1");
  assert.deepEqual((await files()).map(f => [f.path, f.content]), [["index.html", "custom"]]);
});

test("upsert normalizes, preserves identity, detects languages and captures before/after", async () => {
  let response = await put("/./src\\app.js", "first");
  assert.equal(response.status, 200);
  const original = (await response.json()).file;
  assert.equal(original.path, "src/app.js"); assert.equal(original.language, "javascript");
  response = await put("./src/app.js", "é😀");
  const updated = (await response.json()).file;
  assert.equal(updated.id, original.id); assert.equal(updated.size_bytes, 6);
  assert.ok(updated.updated_at >= original.updated_at);
  for (const [ext, lang] of Object.entries({ html: "html", css: "css", js: "javascript", ts: "typescript",
    json: "json", py: "python", md: "markdown", sql: "sql", txt: "plaintext", other: "plaintext",
    constructor: "plaintext", __defineGetter__: "plaintext" })) {
    assert.equal((await (await put("file." + ext.toUpperCase())).json()).file.language, lang);
  }
  assert.deepEqual(history().slice(0, 2).map(s => [s.previous_content, s.new_content]), [[null, "first"], ["first", "é😀"]]);
  assert.match(history()[0].message_id, /^file:/);
});

test("invalid paths rejected consistently for put, both move paths, and delete", async () => {
  for (const path of ["", "   ", "/", "./", "../bad", "src/../bad", "src\\..\\bad", "a..b", "a\0b",
    "a\nb", "a\u007fb", "a\u0085b", "x".repeat(241), "dir/", "a/./b", null, 42]) {
    assert.equal((await put(path)).status, 400, String(path));
    assert.equal((await move(path, "valid")).status, 400, String(path));
    assert.equal((await move("valid", path)).status, 400, String(path));
    assert.equal((await call(endpoint, { method: "DELETE", body: { path } })).status, 400, String(path));
  }
  assert.equal((await put("x".repeat(240))).status, 200);
  assert.equal((await put("😀".repeat(240))).status, 200);
  assert.equal((await put("😀".repeat(241))).status, 400);
});

test("extensionless names and dotfiles use plaintext even if the name is a known extension", async () => {
  for (const path of ["js", "dir/py", ".js", "dir.css/js"])
    assert.equal((await (await put(path)).json()).file.language, "plaintext");
});

test("content limits use UTF-8 bytes; invalid JSON/types and oversized raw bodies rejected", async () => {
  assert.equal((await put("max.txt", "a".repeat(204800))).status, 200);
  assert.equal((await put("large.txt", "a".repeat(204801))).status, 413);
  assert.equal((await put("utf.txt", "é".repeat(102401))).status, 413);
  assert.equal((await put("unicode.txt", "é".repeat(102400))).status, 200);
  for (const raw of ["{", "null", "[]", '"string"']) {
    assert.equal((await call(endpoint, { method: "PUT", raw })).status, 400);
  }
  assert.equal((await put("x", 1)).status, 400);
  assert.equal((await call(endpoint, { method: "PUT", raw: " ".repeat(204800 * 6 + 8193) })).status, 413);
});

test("100 file limit remains atomic for competing inserts; updates and moves allowed at cap", async () => {
  for (let n = 0; n < 99; n++) assert.equal((await put(`file${n}.txt`)).status, 200);
  const competing = await Promise.all([put("hundred.txt"), put("extra.txt")]);
  assert.deepEqual(competing.map(r => r.status).sort(), [200, 409]);
  assert.equal((await files()).length, 100); assert.equal(history().length, 100);
  assert.equal((await put("file0.txt", "edited")).status, 200);
  assert.equal((await move("file0.txt", "renamed.ts")).status, 200);
  assert.equal((await files()).length, 100);
});

test("move rejects collisions, supports overwrite, groups reversible path snapshots", async () => {
  await put("old.js", "source"); await put("target.py", "target");
  assert.equal((await move("old.js", "target.py")).status, 409);
  assert.equal(history().length, 2);
  assert.equal((await move("missing", "target.py", true)).status, 404);
  assert.equal((await move("old.js", "target.py", "true")).status, 400);
  const response = await move("old.js", "target.py", true);
  assert.equal(response.status, 200);
  const moved = (await response.json()).file;
  assert.equal(moved.language, "python"); assert.equal(moved.content, "source");
  const snapshots = history().slice(2);
  assert.equal(snapshots[0].message_id, snapshots[1].message_id);
  assert.deepEqual(snapshots.map(s => [s.path, s.previous_content, s.new_content]),
    [["old.js", "source", null], ["target.py", "target", "source"]]);
  assert.equal((await move("target.py", "./target.py")).status, 200);
  assert.equal(history().length, 4);
  assert.equal((await move("target.py", "new.txt")).status, 200);
  assert.deepEqual(history().slice(-2).map(s => [s.path, s.previous_content, s.new_content]),
    [["target.py", "source", null], ["new.txt", null, "source"]]);
});

test("delete snapshots and repeated delete is idempotent; projects are isolated", async () => {
  await put("old.js", "before");
  const other = (await (await call("/api/projects", { method: "POST", body: { name: "Other" } })).json()).project.id;
  const otherEndpoint = `/api/projects/${other}/files`;
  assert.deepEqual((await (await call(otherEndpoint)).json()).files, []);
  await call(otherEndpoint, { method: "DELETE", body: { path: "old.js" } });
  assert.equal((await files()).length, 1);
  const response = await call(endpoint, { method: "DELETE", body: { path: "old.js" } });
  assert.deepEqual(await response.json(), { ok: true, deleted: 1 });
  assert.deepEqual(await files(), []);
  assert.deepEqual([history()[1].previous_content, history()[1].new_content], ["before", null]);
  assert.equal((await (await call(endpoint, { method: "DELETE", body: { path: "old.js" } })).json()).deleted, 0);
  assert.equal(history().length, 2);
  assert.equal((await call(`/api/projects/${crypto.randomUUID()}/files?seed=1`)).status, 404);
});

test("D1 batch failure rolls back both history and mutation", async () => {
  await put("file.txt", "before");
  env.DB.db.exec(`CREATE TRIGGER fail_write BEFORE UPDATE ON project_files
    BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`);
  await assert.rejects(put("file.txt", "after"), /fixture failure/);
  assert.equal((await files())[0].content, "before");
  assert.equal(history().length, 1);
});

test("deleting a container cascades files and snapshots without changing its existing handler", async () => {
  await put("file.txt", "before");
  assert.equal((await call(`/api/projects/${project}`, { method: "DELETE", body: {} })).status, 200);
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) AS n FROM project_files").get().n, 0);
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) AS n FROM project_snapshots").get().n, 0);
});

test("session revoked during a file read is rejected by the post-handler session check", async () => {
  await put("private.txt", "private");
  const prepare = env.DB.prepare;
  env.DB.prepare = sql => {
    const stmt = prepare(sql);
    if (!sql.startsWith("SELECT id, path, content")) return stmt;
    const bind = stmt.bind;
    stmt.bind = (...args) => {
      const bound = bind(...args), all = bound.all;
      bound.all = async () => {
        const result = await all();
        env.DB.db.exec("UPDATE router_auth SET session_hash = NULL, expires_at = 0; DELETE FROM router_sessions");
        return result;
      };
      return bound;
    };
    return stmt;
  };
  const response = await call();
  assert.equal(response.status, 401);
  assert.equal((await response.text()).includes("private"), false);
});

test("standalone migration is idempotent and identical to runtime schema including indexes", () => {
  const a = new DatabaseSync(":memory:"), b = new DatabaseSync(":memory:");
  const migration = readFileSync(new URL("../migrations/0001_project_files.sql", import.meta.url), "utf8");
  a.exec(migration); a.exec(migration);
  for (const sql of FILE_SCHEMA) b.exec(sql);
  const schema = db => db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name").all()
    .map(row => ({ ...row, sql: row.sql?.replace(/\s+/g, "").toLowerCase() }));
  assert.deepEqual(schema(a), schema(b));
  a.close(); b.close();
});
