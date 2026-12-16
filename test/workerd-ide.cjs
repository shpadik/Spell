// Actual workerd/D1, offline synthetic webhook only. No deployments or API keys.
const assert = require("node:assert/strict");
const { createFixture, PASSWORD } = require("./workerd-chat.cjs");
(async () => {
  const { mf, state, call } = await createFixture();
  try {
    state.cookie = (
      await call("/auth/setup", { cookie: "", body: { password: PASSWORD, confirm_password: PASSWORD } })
    ).headers
      .get("Set-Cookie")
      .split(";")[0];
    const project = (await (await call("/api/projects", { body: { name: "IDE fixture" } })).json()).project
      .id;
    const base = `/api/projects/${project}`;
    await call("/api/chat/connection", {
      body: { url: "https://api.viktor.com/api/triggers/in/webhook/synthetic?token=synthetic-only" },
    });
    const send = await call("/api/chat/send", {
      body: {
        id: require("node:crypto").randomUUID(),
        text: "Synthetic patch",
        model: "claude-fable-5-2",
        effort: "high",
        attachments: [],
        project_id: project,
        ide_context: { active_path: null, open_tabs: [], file_tree: [], files: [] },
      },
    });
    assert.equal(send.status, 202);
    const deadline = Date.now() + 5000;
    while (!state.receipts.length && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
    const payload = state.receipts.at(-1);
    assert.ok(payload.ide_context);
    const edits = Array.from({ length: 100 }, (_, i) => ({
      path: `src/f-${i}.js`,
      action: "upsert",
      content: `// synthetic ${i}`,
    }));
    const callback = await call(payload.callback_url, {
      cookie: "",
      body: { job_id: payload.job_id, status: "done", answer: "Synthetic patch", edits },
    });
    assert.equal(callback.status, 200);
    const db = await mf.getD1Database("DB");
    const message = await db.prepare("SELECT id FROM workspace_chat_messages WHERE role='assistant'").first();
    const apply = () => call(base + "/apply-edits", { body: { messageId: message.id, edits } });
    const competing = await Promise.all([apply(), apply()]);
    assert.ok(competing.every(r => [200, 409].includes(r.status)));
    assert.equal((await apply()).status, 200);
    assert.equal((await (await call(base + "/files")).json()).files.length, 100);
    assert.equal(
      (
        await db
          .prepare("SELECT COUNT(*) n FROM project_snapshots WHERE message_id=?")
          .bind(message.id)
          .first()
      ).n,
      100,
    );
    // B1 diff baselines: applied paths return their pre-apply snapshot (null = created).
    const bases = async () => (await (await call(base + "/edit-bases?messageId=" + message.id)).json()).bases;
    const applied = await bases();
    assert.equal(applied.length, 100);
    assert.ok(applied.every(b => b.previous_content === null));
    const paths = edits.map(e => e.path);
    assert.equal(
      (await call(base + "/revert-edits", { body: { messageId: message.id, paths } })).status,
      200,
    );
    assert.equal((await (await call(base + "/files")).json()).files.length, 0);
    assert.deepEqual(await bases(), []);
    // B1 compact browser context normalizes to the canonical webhook shape.
    const receipts = state.receipts.length;
    const compact = await call("/api/chat/send", {
      body: {
        id: require("node:crypto").randomUUID(),
        text: "Synthetic compact context",
        model: "claude-fable-5-2",
        effort: "high",
        attachments: [],
        project_id: project,
        ide_context: { file_tree: [{ path: "app.js", size: 2 }], active_file: { path: "app.js", content: "hi" } },
      },
    });
    assert.equal(compact.status, 202);
    const compactDeadline = Date.now() + 5000;
    while (state.receipts.length === receipts && Date.now() < compactDeadline) await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(state.receipts.at(-1).ide_context, {
      active_path: "app.js",
      open_tabs: ["app.js"],
      file_tree: [{ path: "app.js", size: 2 }],
      files: [{ path: "app.js", content: "hi" }],
    });
    assert.equal(
      (await call(base + "/revert-edits", { body: { messageId: message.id, paths } })).status,
      200,
    );
    console.log(
      "PASS workerd IDE: context forwarding (canonical + compact active_file), callback persistence, 100-file atomic batch, edit-bases snapshots, concurrent retries, 100-path revert",
    );
    await call(base + "/files", { method: "PUT", body: { path: "src/a.tsx", content: "synthetic" } });
    assert.equal(
      (await call(base + "/files/move", { method: "PATCH", body: { oldPath: "src", newPath: "lib" } }))
        .status,
      200,
    );
    assert.equal((await call(base + "/files", { method: "DELETE", body: { prefix: "lib/" } })).status, 200);
    assert.equal(
      (await (await call(base + "/run-python", { body: { path: "a.py", code: "print(1)" } })).json())
        .unconfigured,
      true,
    );
    assert.deepEqual(state.unexpected, []);
    console.log("PASS workerd IDE: folder move/delete, unconfigured Python; no unexpected outbound traffic");
  } finally {
    await mf.dispose();
  }
  const configured = await createFixture({ python: true });
  try {
    const { state, call } = configured;
    const setup = await call("/auth/setup", {
      cookie: "",
      body: { password: PASSWORD, confirm_password: PASSWORD },
    });
    state.cookie = setup.headers.get("Set-Cookie").split(";")[0];
    const project = (await (await call("/api/projects", { body: { name: "Python fixture" } })).json()).project
      .id;
    const run = () =>
      call(`/api/projects/${project}/run-python`, { body: { path: "main.py", code: "print(5)" } });
    const response = await run();
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.status, "completed");
    assert.equal(result.exit_code, 0);
    assert.equal(result.stdout, "5\n");
    assert.deepEqual(
      state.pythonRequests.map(request => request.method),
      ["POST", "GET"],
    );
    state.pythonRedirect = "create";
    assert.equal((await run()).status, 502);
    assert.deepEqual(
      state.pythonRequests.map(request => request.method),
      ["POST", "GET", "POST"],
    );
    state.pythonRedirect = "poll";
    assert.equal((await run()).status, 502);
    assert.deepEqual(
      state.pythonRequests.map(request => request.method),
      ["POST", "GET", "POST", "POST", "GET"],
    );
    assert.deepEqual(state.unexpected, []);
    console.log(
      "PASS workerd Python: configured synthetic POST + one GET; create/poll redirects refused without following",
    );
  } finally {
    await configured.mf.dispose();
  }
})().catch(e => {
  console.error(e);
  process.exitCode = 1;
});
