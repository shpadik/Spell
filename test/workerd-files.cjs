// Actual workerd + local D1. Synthetic files/password only; no deployment.
const assert = require("node:assert/strict");
const { createFixture, PASSWORD } = require("./workerd-chat.cjs");
(async () => {
  const { mf, state, call } = await createFixture();
  try {
    const setup = await call("/auth/setup", { cookie: "", body: { password: PASSWORD, confirm_password: PASSWORD } });
    state.cookie = setup.headers.get("Set-Cookie").split(";")[0];
    const created = await call("/api/projects", { body: { name: "File fixture" } });
    const project = (await created.json()).project.id;
    const endpoint = `/api/projects/${project}/files`;
    assert.equal((await call(endpoint, { cookie: "" })).status, 401);
    // Bypass fixture defaults to exercise a hostile Origin.
    assert.equal((await mf.dispatchFetch("https://router.example" + endpoint, {
      headers: { Cookie: state.cookie, Origin: "https://evil.example" },
    })).status, 403);
    const seeds = await Promise.all(Array.from({ length: 5 }, () => call(endpoint + "?seed=1")));
    for (const response of seeds) assert.equal(response.status, 200);
    const listed = await (await call(endpoint)).json();
    assert.deepEqual(listed.files.map(f => f.path), ["app.js", "index.html", "style.css"]);
    const put = (path, content = "synthetic") => call(endpoint, { method: "PUT", body: { path, content } });
    assert.equal((await put("../bad")).status, 400);
    assert.equal((await put("src\\file.js", "before")).status, 200);
    assert.equal((await put("src/file.js", "after")).status, 200);
    assert.equal((await call(endpoint + "/move", { method: "PATCH",
      body: { oldPath: "src/file.js", newPath: "src/file.ts" } })).status, 200);
    assert.equal((await call(endpoint, { method: "DELETE", body: { path: "src/file.ts" } })).status, 200);
    const db = await mf.getD1Database("DB");
    const snapshots = (await db.prepare("SELECT * FROM project_snapshots ORDER BY rowid").all()).results;
    assert.equal(snapshots.length, 8);
    assert.deepEqual(snapshots.slice(3).map(s => [s.path, s.previous_content, s.new_content]), [
      ["src/file.js", null, "before"], ["src/file.js", "before", "after"],
      ["src/file.js", "after", null], ["src/file.ts", null, "after"], ["src/file.ts", "after", null],
    ]);
    assert.equal(snapshots[5].message_id, snapshots[6].message_id);
    console.log("PASS workerd files: 401/403, concurrent atomic seed, traversal rejection, upsert, rename, delete, snapshot contents");
    for (let n = 0; n < 96; n++) assert.equal((await put(`file${n}.txt`)).status, 200);
    const competing = await Promise.all(Array.from({ length: 8 }, (_, n) => put(`competing${n}.txt`)));
    assert.equal(competing.filter(r => r.status === 200).length, 1);
    assert.equal(competing.filter(r => r.status === 409).length, 7);
    assert.equal((await (await call(endpoint)).json()).files.length, 100);
    assert.deepEqual(state.unexpected, []);
    console.log("PASS workerd files: concurrent inserts enforce 100-file cap without partial history; no outbound calls");
  } finally { await mf.dispose(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
