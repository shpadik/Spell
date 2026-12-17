import { fixtureAuthBody } from "./owner-fixture.cjs";
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadWorker, fakeDB, executionContext } from "./harness.mjs";
import { IDE_SCHEMA } from "../ide-storage.mjs";
const origin = "https://viktor-router.fixture.workers.dev";
let worker, env, cookie, project, base, contexts, sent, originalFetch, python;
async function call(path, { method = "GET", body, raw, session = cookie, headers = {} } = {}) {
  const ctx = executionContext();
  contexts.push(ctx);
  return worker.fetch(
    new Request(origin + path, {
      method,
      headers: { "Content-Type": "application/json", Cookie: session || "", ...headers },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(fixtureAuthBody(env,path,body))),
    }),
    env,
    ctx,
  );
}
const put = (path, content = "before") => call(base + "/files", { method: "PUT", body: { path, content } });
const list = async () => (await (await call(base + "/files")).json()).files;
const patch = (id, edits, extra = {}) =>
  call(base + "/apply-edits", { method: "POST", body: { messageId: id, edits, ...extra } });
const revert = (id, paths) =>
  call(base + "/revert-edits", { method: "POST", body: { messageId: id, paths } });
async function drain() {
  while (contexts.length) await Promise.all(contexts.splice(0).map(c => c.drain()));
}
async function send(extra = {}) {
  const result = await call("/api/chat/send", {
    method: "POST",
    body: {
      id: crypto.randomUUID(),
      text: "Help",
      model: "claude-fable-5-2",
      effort: "high",
      attachments: [],
      ...extra,
    },
  });
  await drain();
  return result;
}
async function callback(edits, extra = {}) {
  const payload = sent.at(-1),
    url = new URL(payload.callback_url);
  return call(url.pathname + url.search, {
    method: "POST",
    session: "",
    body: { job_id: payload.job_id, status: "done", answer: "Patch", edits, ...extra },
  });
}
async function proposal(edits, extra = {}) {
  const result = await send(extra);
  assert.equal(result.status, 202);
  assert.equal((await callback(edits)).status, 200);
  const thread = await (await call("/api/chat/threads/" + (await result.json()).thread.id)).json();
  return thread.messages.at(-1);
}
beforeEach(async () => {
  worker = await loadWorker();
  env = { DB: fakeDB() };
  contexts = [];
  sent = [];
  python = [];
  originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/scripts/runs")) {
      python.push({ url, init });
      return new Response(
        JSON.stringify({
          id: "run_123",
          status: "completed",
          result: { exit_code: 0, stdout: "hello", stderr: "" },
        }),
        { status: 202 },
      );
    }
    sent.push(JSON.parse(init.body));
    return new Response("{}", { status: 202 });
  };
  const password = "synthetic lantern glacier meadow forest river";
  cookie = (
    await call("/auth/setup", { method: "POST", session: "", body: { password, confirm_password: password } })
  ).headers
    .get("Set-Cookie")
    .split(";")[0];
  project = (await (await call("/api/projects", { method: "POST", body: { name: "IDE fixture" } })).json())
    .project.id;
  base = "/api/projects/" + project;
  await call("/api/chat/connection", {
    method: "POST",
    body: { url: "https://api.viktor.com/api/triggers/in/webhook/fixture?token=fixture" },
  });
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  env.DB.db.close();
});

test("all three new routes enforce session, same-origin, JSON and existing job", async () => {
  for (const route of ["apply-edits", "revert-edits", "run-python"]) {
    const path = base + "/" + route;
    for (const [options, status] of [
      [{ session: "" }, 401],
      [{ headers: { Origin: "https://evil.example" } }, 403],
      [{ headers: { "Sec-Fetch-Site": "cross-site" } }, 403],
      [{ headers: { "Content-Type": "text/plain" } }, 403],
    ])
      assert.equal((await call(path, { method: "POST", body: {}, ...options })).status, status);
    assert.equal(
      (await call("/api/projects/" + crypto.randomUUID() + "/" + route, { method: "POST", body: {} })).status,
      404,
    );
  }
});
test("folder moves/deletes are segment-scoped, atomic, collision-safe and infer languages", async () => {
  await put("src/a.js");
  await put("src/sub/b.py");
  await put("srcish/c.js");
  await put("dest/a.js", "collision");
  const move = overwrite =>
    call(base + "/files/move", { method: "PATCH", body: { oldPath: "src", newPath: "dest", overwrite } });
  assert.equal((await move(false)).status, 409);
  assert.equal((await list()).length, 4);
  assert.equal((await move(true)).status, 200);
  assert.deepEqual(
    (await list()).map(f => f.path),
    ["dest/a.js", "dest/sub/b.py", "srcish/c.js"],
  );
  assert.equal((await call(base + "/files", { method: "DELETE", body: { prefix: "dest/" } })).status, 200);
  assert.deepEqual(
    (await list()).map(f => f.path),
    ["srcish/c.js"],
  );
  for (const ext of ["jsx", "tsx", "sh"])
    assert.notEqual((await (await put("test." + ext)).json()).file.language, "plaintext");
});
test("callback edits persist chunked Unicode, IDs and path statuses across thread reload", async () => {
  const edits = [{ path: "src/a.js", action: "upsert", content: "😀".repeat(50000) }];
  const message = await proposal(edits, { project_id: project });
  assert.deepEqual(message.edits, edits);
  assert.deepEqual(message.applied_paths, {});
  assert.ok(
    env.DB.db.prepare("SELECT COUNT(*) n FROM ide_message_chunks WHERE message_id=?").get(message.id).n > 1,
  );
  assert.equal((await patch(message.id, edits)).status, 200);
  const thread = await (
    await call(
      "/api/chat/threads/" +
        env.DB.db.prepare("SELECT chat_id FROM workspace_chat_messages WHERE id=?").get(message.id).chat_id,
    )
  ).json();
  assert.deepEqual(thread.messages.at(-1).applied_paths, { "src/a.js": "applied" });
});
test("malformed callback patches fail closed and remain retryable", async () => {
  for (const edits of [
    null,
    {},
    [{ path: "../x", action: "delete" }],
    [{ path: "a", action: "write", content: "x" }],
    [{ path: "a", action: "upsert" }],
    [{ path: "a", action: "upsert", content: "é".repeat(102401) }],
    [
      { path: "a", action: "delete" },
      { path: "./a", action: "delete" },
    ],
    [{ path: "a\0b", action: "delete" }],
  ]) {
    await send();
    assert.equal((await callback(edits)).status, 400);
    assert.equal((await callback([{ path: "valid", action: "delete" }])).status, 200);
  }
});
test("apply/revert preserve originals and are idempotent; implicit reapply after revert is refused", async () => {
  await put("old.py", "original");
  const edits = [
    { path: "new.js", action: "upsert", content: "new" },
    { path: "old.py", action: "delete" },
  ];
  const message = await proposal(edits);
  assert.equal((await patch(message.id, edits)).status, 200);
  assert.equal((await patch(message.id, edits)).status, 200);
  assert.deepEqual(
    (await list()).map(f => f.path),
    ["new.js"],
  );
  assert.equal((await revert(message.id, ["old.py"])).status, 200);
  assert.equal((await revert(message.id, ["new.js"])).status, 200);
  assert.equal((await revert(message.id, ["new.js"])).status, 200);
  assert.deepEqual(
    (await list()).map(f => [f.path, f.content]),
    [["old.py", "original"]],
  );
  assert.equal((await patch(message.id, edits)).status, 409);
});
test("apply retries never overwrite later manual work; revert refuses ABA edits and deletions", async () => {
  const edits = [{ path: "a", action: "upsert", content: "AI" }],
    message = await proposal(edits);
  await patch(message.id, edits);
  await put("a", "later");
  await put("a", "AI");
  assert.equal((await patch(message.id, edits)).status, 200);
  assert.equal((await revert(message.id, ["a"])).status, 409);
  await call(base + "/files", { method: "DELETE", body: { path: "a" } });
  assert.equal((await revert(message.id, ["a"])).status, 409);
});
test("message ownership, proposal integrity, duplicate targets and cross-job snapshots are enforced", async () => {
  const edits = [{ path: "a", action: "upsert", content: "AI" }],
    message = await proposal(edits, { project_id: project });
  assert.equal((await patch(message.id, [{ ...edits[0], content: "tampered" }])).status, 400);
  assert.equal((await patch(message.id, [...edits, ...edits])).status, 400);
  assert.equal((await patch(message.id, edits)).status, 200);
  const other = (await (await call("/api/projects", { method: "POST", body: { name: "Other" } })).json())
    .project.id;
  for (const [suffix, body] of [
    ["apply-edits", { messageId: message.id, edits }],
    ["revert-edits", { messageId: message.id, paths: ["a"] }],
  ])
    assert.equal((await call(`/api/projects/${other}/${suffix}`, { method: "POST", body })).status, 409);
  assert.equal((await patch("file:synthetic", edits)).status, 404);
});
test("concurrent first-use bindings and duplicate applies have one winner with no partial writes", async () => {
  const edits = [{ path: "a", action: "upsert", content: "AI" }],
    message = await proposal(edits);
  const other = (await (await call("/api/projects", { method: "POST", body: { name: "Other" } })).json())
    .project.id;
  const results = await Promise.all([
    patch(message.id, edits),
    call(`/api/projects/${other}/apply-edits`, { method: "POST", body: { messageId: message.id, edits } }),
  ]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.equal(
    env.DB.db.prepare("SELECT COUNT(*) n FROM ide_patch_paths WHERE message_id=?").get(message.id).n,
    1,
  );
});
test("batch failure rolls back snapshots, files, binding and statuses", async () => {
  await put("a", "before");
  const edits = [
      { path: "a", action: "upsert", content: "after" },
      { path: "b", action: "upsert", content: "new" },
    ],
    message = await proposal(edits);
  env.DB.db.exec(
    "CREATE TRIGGER fixture_failure BEFORE INSERT ON project_files WHEN NEW.path='b' BEGIN SELECT RAISE(ABORT,'fixture'); END",
  );
  await assert.rejects(patch(message.id, edits), /fixture/);
  assert.equal((await list())[0].content, "before");
  assert.equal(
    env.DB.db.prepare("SELECT COUNT(*) n FROM project_snapshots WHERE message_id=?").get(message.id).n,
    0,
  );
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) n FROM ide_patch_paths").get().n, 0);
});
test("patch file-cap accounts for deletes and rejects entire oversized result", async () => {
  for (let i = 0; i < 99; i++) await put("f" + i);
  const bad = [
      { path: "a", action: "upsert", content: "x" },
      { path: "b", action: "upsert", content: "y" },
    ],
    message = await proposal(bad);
  assert.equal((await patch(message.id, bad)).status, 409);
  assert.equal((await list()).length, 99);
  const good = [{ path: "f0", action: "delete" }, ...bad],
    other = await proposal(good);
  assert.equal((await patch(other.id, good)).status, 200);
  assert.equal((await list()).length, 100);
  assert.equal((await revert(other.id, ["f0"])).status, 409);
});
const context = () => ({
  active_path: "a.js",
  open_tabs: ["a.js"],
  file_tree: [{ path: "a.js", size: 2 }],
  files: [{ path: "a.js", content: "hi" }],
});
test("IDE context forwards intact; malformed context and full webhook overflow leave no active job", async () => {
  assert.equal((await send({ ide_context: context() })).status, 202);
  assert.deepEqual(sent.at(-1).ide_context, context());
  await callback([]);
  for (const ide_context of [
    null,
    {},
    { ...context(), open_tabs: ["../x"] },
    { ...context(), files: [{ path: "a", content: 4 }] },
  ])
    assert.equal((await send({ ide_context })).status, 400);
  const id = crypto.randomUUID();
  const large = { ...context(), files: [{ path: "a.js", content: "x".repeat(204800) }] };
  assert.equal((await send({ id, text: "x".repeat(50000), ide_context: large })).status, 413);
  assert.equal(env.DB.db.prepare("SELECT id FROM workspace_chats WHERE id=?").get(id), undefined);
});
test("outbound IDE cap includes prior history, while ordinary Chat retains previous limit", async () => {
  const id = crypto.randomUUID();
  assert.equal((await send({ id })).status, 202);
  await callback([], { answer: "x".repeat(246000) });
  assert.equal((await send({ id, ide_context: context() })).status, 413);
  assert.equal(
    env.DB.db.prepare("SELECT active_job FROM workspace_chats WHERE id=?").get(id).active_job,
    null,
  );
  assert.equal((await send({ id })).status, 202);
});
test("Python proxy unconfigured response, validation and authenticated documented contract", async () => {
  const run = body => call(base + "/run-python", { method: "POST", body });
  assert.equal((await (await run({ path: "main.py", code: "print('hi')" })).json()).unconfigured, true);
  env.VIKTOR_USAGE_API_KEY = "billing-only";
  assert.equal((await (await run({ path: "main.py", code: "print('hi')" })).json()).unconfigured, true);
  env.VIKTOR_API_KEY = "fixture-execution-key";
  for (const body of [
    { path: "../x", code: "x" },
    { path: "a.py", code: "x".repeat(100001) },
    { path: "a.py", code: "" },
  ])
    assert.equal((await run(body)).status, 400);
  const result = await (await run({ path: "main.py", code: "print('hi')" })).json();
  assert.equal(result.stdout, "hello");
  assert.equal(result.exit_code, 0);
  assert.equal(python.length, 1);
  assert.equal(python[0].url, "https://api.viktor.com/api/public/v1/scripts/runs");
  assert.equal(python[0].init.redirect, "manual");
  assert.ok(python[0].init.headers["Idempotency-Key"]);
  assert.deepEqual(JSON.parse(python[0].init.body), {
    code: "print('hi')",
    timeout_seconds: 60,
    wait_seconds: 25,
  });
});
test("Python polls once, preserves pending, and never reflects upstream errors or keys", async () => {
  env.VIKTOR_API_KEY = "private-fixture";
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(JSON.stringify({ id: "run_123", status: "in_progress", result: null }), {
      status: 202,
    });
  };
  const run = () => call(base + "/run-python", { method: "POST", body: { path: "a.py", code: "print(1)" } });
  const result = await (await run()).json();
  assert.equal(calls, 2);
  assert.equal(result.status, "in_progress");
  assert.equal(result.stdout, null);
  globalThis.fetch = async () => new Response("private-fixture", { status: 401 });
  const failure = await run();
  assert.equal(failure.status, 502);
  assert.ok(!(await failure.text()).includes("private-fixture"));
});
test("additive migration matches runtime and is repeatable on existing schema", async () => {
  await put("existing.txt");
  const sql = readFileSync(new URL("../migrations/0002_ide_backend.sql", import.meta.url), "utf8");
  env.DB.db.exec(sql);
  env.DB.db.exec(sql);
  for (const statement of IDE_SCHEMA) env.DB.db.exec(statement);
  assert.equal((await list())[0].content, "before");
});

test("ownership tombstones survive deleting the original job", async () => {
  const edits = [{ path: "a", action: "upsert", content: "AI" }],
    message = await proposal(edits, { project_id: project });
  assert.equal((await call(base, { method: "DELETE", body: {} })).status, 200);
  const other = (await (await call("/api/projects", { method: "POST", body: { name: "Other" } })).json())
    .project.id;
  assert.equal(
    (
      await call(`/api/projects/${other}/apply-edits`, {
        method: "POST",
        body: { messageId: message.id, edits },
      })
    ).status,
    409,
  );
});
test("revert refuses the entire request when only one target has later work", async () => {
  const edits = [
      { path: "a", action: "upsert", content: "AI" },
      { path: "b", action: "upsert", content: "AI" },
    ],
    message = await proposal(edits);
  await patch(message.id, edits);
  await put("b", "later");
  assert.equal((await revert(message.id, ["a", "b"])).status, 409);
  assert.deepEqual(
    (await list()).map(f => [f.path, f.content]),
    [
      ["a", "AI"],
      ["b", "later"],
    ],
  );
  assert.equal((await revert(message.id, ["a", "./a"])).status, 400);
  assert.equal((await revert(message.id, ["missing"])).status, 404);
});
test("callback duplicates cannot replace proposed edits or applied states", async () => {
  const edits = [{ path: "a", action: "upsert", content: "AI" }],
    message = await proposal(edits);
  await patch(message.id, edits);
  assert.equal((await callback([{ path: "b", action: "delete" }])).status, 200);
  const row = env.DB.db
    .prepare("SELECT content FROM ide_message_chunks WHERE message_id=? ORDER BY part")
    .all(message.id)
    .map(r => r.content)
    .join("");
  assert.deepEqual(JSON.parse(row), edits);
  assert.equal(
    env.DB.db.prepare("SELECT COUNT(*) n FROM ide_patch_paths WHERE message_id=?").get(message.id).n,
    1,
  );
});
test("raw IDE byte cap counts whitespace and multibyte data; normal Chat remains compatible", async () => {
  const body = {
    id: crypto.randomUUID(),
    text: "hello",
    model: "claude-fable-5-2",
    effort: "high",
    attachments: [],
    ide_context: context(),
  };
  const raw = JSON.stringify(body) + " ".repeat(245760 - Buffer.byteLength(JSON.stringify(body)));
  assert.equal((await call("/api/chat/send", { method: "POST", raw })).status, 413);
  delete body.ide_context;
  assert.equal((await send({ ...body, text: "x".repeat(246000) })).status, 202);
});
test("postclaim overflow caused by newly arrived history is cleaned up without dispatch", async () => {
  const id = crypto.randomUUID();
  await send({ id });
  await callback([]);
  const prepare = env.DB.prepare;
  env.DB.prepare = sql => {
    const stmt = prepare(sql);
    if (!sql.startsWith("UPDATE workspace_chats SET active_job = ?")) return stmt;
    const bind = stmt.bind;
    stmt.bind = (...args) => {
      const bound = bind(...args),
        run = bound.run;
      bound.run = () => {
        const m = crypto.randomUUID();
        env.DB.db
          .prepare(
            "INSERT INTO workspace_chat_messages(id,chat_id,role,metadata) VALUES (?,?,'assistant','{}')",
          )
          .run(m, id);
        env.DB.db
          .prepare("INSERT INTO workspace_chat_chunks(message_id,part,content) VALUES (?,0,?)")
          .run(m, "x".repeat(246000));
        return run();
      };
      return bound;
    };
    return stmt;
  };
  const before = sent.length;
  assert.equal((await send({ id, ide_context: context() })).status, 413);
  assert.equal(sent.length, before);
  assert.equal(
    env.DB.db.prepare("SELECT active_job FROM workspace_chats WHERE id=?").get(id).active_job,
    null,
  );
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) n FROM workspace_chat_jobs WHERE chat_id=?").get(id).n, 1);
});
test("thread replay uses constant query count with many assistant messages", async () => {
  const result = await send();
  await callback([]);
  const id = (await result.json()).thread.id;
  for (let i = 0; i < 60; i++) {
    const message = crypto.randomUUID();
    env.DB.db
      .prepare("INSERT INTO workspace_chat_messages(id,chat_id,role,metadata) VALUES (?,?,'assistant','{}')")
      .run(message, id);
    env.DB.db
      .prepare("INSERT INTO workspace_chat_chunks(message_id,part,content) VALUES (?,0,'hi')")
      .run(message);
  }
  env.DB.resetQueryCount();
  assert.equal((await call("/api/chat/threads/" + id)).status, 200);
  assert.ok(env.DB.queryCount() < 30, env.DB.queryCount());
});

test("intentional reapply checkpoints fresh originals; duplicate operations remain idempotent", async () => {
  await put("a", "original");
  await put("c.py", "restored");
  const edits = [
      { path: "a", action: "upsert", content: "AI" },
      { path: "b", action: "upsert", content: "new" },
    { path: "c.py", action: "delete" },
    ],
    message = await proposal(edits);
  for (let i = 0; i < 2; i++) {
    assert.equal((await patch(message.id, edits, { reapply: i > 0 })).status, 200);
    assert.equal((await patch(message.id, edits, { reapply: true })).status, 200);
    assert.equal((await revert(message.id, ["a", "b", "c.py"])).status, 200);
    assert.equal((await revert(message.id, ["a", "b", "c.py"])).status, 200);
    assert.deepEqual(
      (await list()).map(file => [file.path, file.content]),
      [["a", "original"], ["c.py", "restored"]],
    );
  }
  assert.equal(
    env.DB.db.prepare("SELECT COUNT(*) n FROM project_snapshots WHERE message_id=?").get(message.id).n,
    6,
  );
  assert.equal((await patch(message.id, edits)).status, 409);
  assert.equal((await patch(message.id, edits, { reapply: "yes" })).status, 400);
});
test("reapply refuses later manual work after revert including identical-content ABA", async () => {
  await put("a", "original");
  const edits = [{ path: "a", action: "upsert", content: "AI" }],
    message = await proposal(edits);
  await patch(message.id, edits);
  await revert(message.id, ["a"]);
  await put("a", "later");
  await put("a", "original");
  assert.equal((await patch(message.id, edits, { reapply: true })).status, 409);
  assert.equal((await list())[0].content, "original");
});
test("real directories accept trailing separators literally and keep file validation strict", async () => {
  await put("src/100%_done/a.js");
  await put("src/1000_done/b.js");
  const move = (oldPath, newPath) =>
    call(base + "/files/move", { method: "PATCH", body: { oldPath, newPath } });
  assert.equal((await move("src/100%_done/", "done/")).status, 200);
  assert.equal((await move("done\\", "dest\\")).status, 200);
  assert.deepEqual(
    (await list()).map(file => file.path),
    ["dest/a.js", "src/1000_done/b.js"],
  );
  assert.equal((await move("dest/a.js/", "file.js")).status, 400);
  assert.equal((await call(base + "/files", { method: "DELETE", body: { prefix: "dest\\" } })).status, 200);
  assert.deepEqual(
    (await list()).map(file => file.path),
    ["src/1000_done/b.js"],
  );
});
test("directory decisions/deletes do not load unrelated content and apply skips snapshot contents", async () => {
  await put("a.js");
  await put("dir/b.js");
  const seen = [],
    prepare = env.DB.prepare;
  env.DB.prepare = sql => {
    seen.push(sql);
    return prepare(sql);
  };
  assert.equal(
    (await call(base + "/files/move", { method: "PATCH", body: { oldPath: "a.js", newPath: "a.ts" } }))
      .status,
    200,
  );
  assert.ok(
    !seen.some(sql => sql.includes("SELECT id,path,content") || sql.includes("SELECT path, content")),
  );
  seen.length = 0;
  assert.equal((await call(base + "/files", { method: "DELETE", body: { prefix: "dir/" } })).status, 200);
  assert.ok(
    !seen.some(sql => sql.includes("SELECT id,path,content") || sql.includes("SELECT path, content")),
  );
  const edits = [{ path: "a.ts", action: "upsert", content: "AI" }],
    message = await proposal(edits);
  await patch(message.id, edits);
  seen.length = 0;
  await patch(message.id, edits);
  assert.ok(!seen.some(sql => sql.includes("JOIN project_snapshots")));
});
test("known private capabilities in callback code are rejected intact; ordinary source hashes survive", async () => {
  env.PRIVATE_API_KEY = "private-known-" + "a".repeat(64);
  await send();
  for (const content of [
    env.PRIVATE_API_KEY,
    encodeURIComponent(env.PRIVATE_API_KEY),
    sent.at(-1).callback_url,
  ])
    assert.equal((await callback([{ path: "a.js", action: "upsert", content }])).status, 400);
  const content = 'const sha256 = "' + "f".repeat(64) + '";';
  assert.equal((await callback([{ path: "a.js", action: "upsert", content }])).status, 200);
  const saved = env.DB.db
    .prepare("SELECT content FROM ide_message_chunks ORDER BY part")
    .all()
    .map(row => row.content)
    .join("");
  assert.equal(JSON.parse(saved)[0].content, content);
});
test("error and integration-setup replies never retain edit proposals", async () => {
  const edits = [{ path: "a.js", action: "upsert", content: "AI" }];
  const error = await send();
  assert.equal((await callback(edits, { status: "error" })).status, 200);
  assert.deepEqual(
    (await (await call("/api/chat/threads/" + (await error.json()).thread.id)).json()).messages.at(-1).edits,
    [],
  );
  const setup = await send();
  env.DB.db
    .prepare("UPDATE workspace_chat_messages SET metadata=? WHERE chat_id=? AND role='user'")
    .run(
      JSON.stringify({ integration_setup: { endpoint_id: "primary", provider: "github" } }),
      (await setup.clone().json()).thread.id,
    );
  assert.equal((await callback(edits)).status, 200);
  assert.deepEqual(
    (await (await call("/api/chat/threads/" + (await setup.json()).thread.id)).json()).messages.at(-1).edits,
    [],
  );
});

// B1 browser form: {file_tree, active_file} normalizes into the canonical webhook context.
const compact = (active = { path: "a.js", content: "hi" }) => ({
  project_id: project,
  file_tree: [{ path: "a.js", size: 2 }],
  active_file: active,
});
test("compact active_file context forwards canonically, binds its job and keeps the full-history guard", async () => {
  assert.equal((await send({ ide_context: compact() })).status, 202);
  assert.deepEqual(sent.at(-1).ide_context, context());
  await callback([]);
  assert.equal((await send({ ide_context: compact(null) })).status, 202);
  assert.deepEqual(sent.at(-1).ide_context, {
    active_path: null,
    open_tabs: [],
    file_tree: [{ path: "a.js", size: 2 }],
    files: [],
  });
  await callback([]);
  for (const ide_context of [
    { ...compact(), files: [] },
    { ...compact(), active_path: "a.js" },
    compact({ path: "../x", content: "x" }),
    compact({ path: "a.js", content: 4 }),
    compact([]),
    { ...compact(), file_tree: undefined },
  ])
    assert.equal((await send({ ide_context })).status, 400);
  // ide_context.project_id binds proposals to the originating job.
  const edits = [{ path: "b.js", action: "upsert", content: "bound" }],
    message = await proposal(edits, { ide_context: compact() });
  const other = (await (await call("/api/projects", { method: "POST", body: { name: "Other" } })).json())
    .project.id;
  assert.equal(
    (await call(`/api/projects/${other}/apply-edits`, { method: "POST", body: { messageId: message.id, edits } }))
      .status,
    409,
  );
  assert.equal((await patch(message.id, edits)).status, 200);
  // The entire outgoing webhook, including prior history, stays below 240 KiB.
  const id = crypto.randomUUID();
  assert.equal((await send({ id })).status, 202);
  await callback([], { answer: "x".repeat(240000) });
  const before = sent.length;
  assert.equal((await send({ id, ide_context: compact({ path: "a.js", content: "y".repeat(6000) }) })).status, 413);
  assert.equal(sent.length, before);
  assert.equal(env.DB.db.prepare("SELECT active_job FROM workspace_chats WHERE id=?").get(id).active_job, null);
});
test("edit-bases returns pre-apply snapshots for applied paths only, across subset, revert and reapply", async () => {
  await put("keep.js", "old\n");
  await put("gone.js", "bye\n");
  const edits = [
      { path: "new.js", action: "upsert", content: "fresh\n" },
      { path: "keep.js", action: "upsert", content: "new\n" },
      { path: "gone.js", action: "delete" },
    ],
    message = await proposal(edits, { project_id: project });
  const bases = async (id = message.id, options = {}) => {
    const response = await call(base + "/edit-bases?messageId=" + encodeURIComponent(id), options);
    return response.status === 200 ? (await response.json()).bases : response.status;
  };
  assert.deepEqual(await bases(), []);
  assert.equal((await patch(message.id, [edits[1]])).status, 200);
  assert.deepEqual(await bases(), [{ path: "keep.js", previous_content: "old\n" }]);
  assert.equal((await patch(message.id, edits)).status, 200);
  assert.deepEqual(await bases(), [
    { path: "gone.js", previous_content: "bye\n" },
    { path: "keep.js", previous_content: "old\n" },
    { path: "new.js", previous_content: null },
  ]);
  // Live files are the applied result, never the baseline.
  assert.deepEqual(
    (await list()).map(f => [f.path, f.content]),
    [
      ["keep.js", "new\n"],
      ["new.js", "fresh\n"],
    ],
  );
  assert.equal((await revert(message.id, ["keep.js"])).status, 200);
  assert.deepEqual(
    (await bases()).map(b => b.path),
    ["gone.js", "new.js"],
  );
  assert.equal((await revert(message.id, ["gone.js", "new.js"])).status, 200);
  assert.deepEqual(await bases(), []);
  assert.equal((await patch(message.id, edits, { reapply: true })).status, 200);
  assert.deepEqual(
    (await bases()).map(b => [b.path, b.previous_content]),
    [
      ["gone.js", "bye\n"],
      ["keep.js", "old\n"],
      ["new.js", null],
    ],
  );
  assert.deepEqual(await bases(crypto.randomUUID()), []);
  assert.equal(await bases(message.id, { session: "" }), 401);
  assert.equal(await bases(message.id, { headers: { "Sec-Fetch-Site": "cross-site" } }), 403);
  assert.equal((await call(base + "/edit-bases?messageId=" + message.id, { method: "POST", body: {} })).status, 404);
  assert.equal((await call("/api/projects/" + crypto.randomUUID() + "/edit-bases?messageId=x")).status, 404);
});

test("chat list groups chats under the job their messages were sent from, read-only", async () => {
  const plain = await (await send()).json();
  const bound = await (await send({ project_id: project })).json();
  const threads = (await (await call("/api/chat/threads")).json()).threads;
  const byID = Object.fromEntries(threads.map(t => [t.id, t.project_id]));
  assert.equal(byID[bound.thread.id], project);
  assert.equal(byID[plain.thread.id], null);
  // Listing never rewrites a chat: both remain separate, each with its own message.
  for (const id of [plain.thread.id, bound.thread.id])
    assert.equal((await (await call("/api/chat/threads/" + id)).json()).messages.filter(m => m.role === "user").length, 1);
});
