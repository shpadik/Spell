// D1 virtual files. Every accepted mutation and its before/after history commit
// in one batch. Snapshot IDs also guard writes, so concurrent requests cannot
// bypass the file limit, overwrite a rename target, or record stale history.
import { normalizePath, normalizeDirectoryPath, language, ideSchema } from "./ide-storage.mjs";
import { mutate, revision, filesOf, fileReply, patchRoute, editBases } from "./ide-patches.mjs";
import { pythonRoute } from "./ide-python.mjs";
import { jobsSchema } from "./router-jobs.mjs";

export const FILE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS project_files (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES router_projects(id) ON DELETE CASCADE, path TEXT NOT NULL,
    content TEXT NOT NULL, language TEXT NOT NULL DEFAULT 'plaintext',
    size_bytes INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS project_files_project_path ON project_files(project_id, path)`,
  `CREATE INDEX IF NOT EXISTS project_files_project_updated ON project_files(project_id, updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS project_snapshots (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES router_projects(id) ON DELETE CASCADE, message_id TEXT NOT NULL,
    path TEXT NOT NULL, previous_content TEXT, new_content TEXT, applied_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS project_snapshots_message ON project_snapshots(message_id)`,
];
const initialized = new WeakSet();
async function filesSchema(env) {
  if (initialized.has(env.DB)) return;
  await env.DB.batch(FILE_SCHEMA.map(sql => env.DB.prepare(sql)));
  initialized.add(env.DB);
}
const q = (env, sql, ...args) => env.DB.prepare(sql).bind(...args);
const reply = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
});
// D1 already materializes the rows. Stream the JSON one file at a time rather
// than allocating another full ~20 MiB JSON string plus its encoded copy at
// the allowed maximum. The public response is still one { files: [...] }.
function listReply(files) {
  let index = -1;
  return new Response(new ReadableStream({
    pull(controller) {
      if (index < 0) {
        index = 0; controller.enqueue(encoder.encode('{"files":['));
      } else if (index < files.length) {
        const chunk = (index ? "," : "") + JSON.stringify(files[index]);
        files[index++] = null;
        controller.enqueue(encoder.encode(chunk));
      } else {
        controller.enqueue(encoder.encode("]}")); controller.close();
      }
    },
    cancel() { files.length = 0; },
  }), { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}
const columns = "id, path, content, language, size_bytes, updated_at";
const encoder = new TextEncoder();
// Bound raw JSON before parsing/encoding (JSON escapes can expand a 200 KiB file
// sixfold). Streaming also bounds chunked requests without Content-Length.
async function readBody(request, max = 204800 * 6 + 8192) {
  const reader = request.body?.getReader();
  if (!reader) return { response: reply({ error: "Body must be JSON" }, 400) };
  const chunks = []; let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return { response: reply({ error: "Request is too large" }, 413) };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try {
    const data = JSON.parse(new TextDecoder().decode(bytes));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw Error();
    return { data };
  } catch { return { response: reply({ error: "Body must be a JSON object" }, 400) }; }
}
const starter = [
  ["index.html", `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>My web app</title>
  <link rel="stylesheet" href="style.css">
  <script src="app.js" defer></script>
</head>
<body>
  <main><h1>Hello, world!</h1><p>Your web app is ready.</p>
    <button id="hello" type="button">Say hello</button><p id="message" aria-live="polite"></p>
  </main>
</body>
</html>
`],
  ["style.css", `body { margin: 0; font: 18px system-ui, sans-serif; background: #f5f5f5; color: #202020; }
main { max-width: 48rem; margin: 4rem auto; padding: 2rem; }
button { padding: .6rem 1rem; font: inherit; cursor: pointer; }
`],
  ["app.js", `document.querySelector("#hello").addEventListener("click", () => {
  document.querySelector("#message").textContent = "Hello from your web app!";
});
`],
];
// One insert guards all three seed snapshots, then one insert installs the files.
// Concurrent seeds/writes serialize in D1; no request can leave a partial starter.
async function seed(env, project) {
  const message = `file:${crypto.randomUUID()}`, now = Date.now();
  const rows = starter.map(([path, content]) => [crypto.randomUUID(), path, content]);
  await env.DB.batch([
    q(env, `WITH starter(id, path, content) AS (VALUES (?, ?, ?), (?, ?, ?), (?, ?, ?))
      INSERT INTO project_snapshots (id, project_id, message_id, path, previous_content, new_content, applied_at)
      SELECT id, ?, ?, path, NULL, content, ? FROM starter
      WHERE NOT EXISTS (SELECT 1 FROM project_files WHERE project_id = ?)`,
    ...rows.flat(), project, message, now, project),
    ...rows.map(([id, path, content]) => q(env, `INSERT INTO project_files
      (id, project_id, path, content, language, size_bytes, updated_at)
      SELECT ?, project_id, path, new_content, ?, ?, applied_at FROM project_snapshots WHERE id = ?`,
    crypto.randomUUID(), language(path), encoder.encode(content).byteLength, id)),
  ]);
}

export async function projectFilesRoute(request, env, url, match) {
  const [, project, operation] = match, method = request.method;
  const move = operation === "/move", bases = operation === "/edit-bases";
  if (!(move ? method === "PATCH" : bases ? method === "GET" : operation ? method === "POST" : ["GET", "PUT", "DELETE"].includes(method)))
    return reply({ error: "Not found" }, 404);
  await jobsSchema(env);
  if (!await q(env, "SELECT id FROM router_projects WHERE id = ?", project).first())
    return reply({ error: "File container not found" }, 404);
  await filesSchema(env);
  await ideSchema(env, true);
  if (bases) return editBases(env, project, url.searchParams.get("messageId"));
  if (method === "GET") {
    if (url.searchParams.get("seed") === "1") await seed(env, project);
    return listReply((await q(env, `SELECT ${columns} FROM project_files WHERE project_id = ? ORDER BY path ASC`, project).all()).results);
  }
  const bodyLimit = operation === "/apply-edits" ? 24 * 1024 * 1024 :
    operation === "/run-python" ? 100000 * 12 + 8192 :
    operation === "/revert-edits" ? 100 * 240 * 12 + 8192 : undefined;
  const parsed = await readBody(request, bodyLimit);
  if (parsed.response) return parsed.response;
  const data = parsed.data;
  if (operation === "/run-python") return pythonRoute(env, data);
  if (operation && !move) return patchRoute(request,env,project,operation.slice(1),data);
  const path = normalizePath(move ? data.oldPath : data.path);
  const targetPath = move ? normalizePath(data.newPath) : null;
  // An exact file move needs only an existence check, not all file contents.
  const exactMove = move && path && targetPath && await q(env,
    "SELECT id FROM project_files WHERE project_id = ? AND path = ?", project, path).first();
  if ((move && !exactMove) || (method === "DELETE" && data.prefix !== undefined)) {
    const folder = normalizeDirectoryPath(move ? data.oldPath : data.prefix);
    const targetFolder = move ? normalizeDirectoryPath(data.newPath) : null;
    if (!folder || (move && (!targetFolder ||
        (data.overwrite !== undefined && typeof data.overwrite !== "boolean"))))
      return reply({ error: "Invalid file path" }, 400);
    const rev = await revision(env, project), prefix = folder + "/";
    // substr is a literal, segment-scoped prefix match, not SQL LIKE.
    // Deletion needs paths only; a folder move reads content only in its subtree.
    const sources = (await q(env, `SELECT path${move ? ", content" : ""} FROM project_files
      WHERE project_id = ? AND substr(path, 1, length(?)) = ? ORDER BY path`,
    project, prefix, prefix).all()).results;
    if (!sources.length) {
      if (!move) return reply({ ok: true, deleted: 0 });
      return !path || !targetPath ? reply({ error: "Invalid file path" }, 400) :
        reply({ error: "File not found" }, 404);
    }
    if (move && (targetFolder === folder || targetFolder.startsWith(prefix)))
      return reply({ error: "Cannot move a folder into itself" }, 400);
    const edits = sources.map(file => ({ path: file.path, action: "delete" }));
    if (move) {
      const existingPaths = new Set((await q(env,
        "SELECT path FROM project_files WHERE project_id = ?", project).all()).results.map(file => file.path));
      for (const file of sources) {
        const destination = normalizePath(targetFolder + file.path.slice(folder.length));
        if (!destination) return reply({ error: "Invalid destination path" }, 400);
        if (existingPaths.has(destination) && data.overwrite !== true)
          return reply({ error: "Target already exists" }, 409);
        edits.push({ path: destination, action: "upsert", content: file.content });
      }
    }
    if (!await mutate(env, project, edits, rev))
      return reply({ error: "Files changed; reload and retry" }, 409);
    return move ? fileReply(await filesOf(env, project)) : reply({ ok: true, deleted: sources.length });
  }
  const target = move ? normalizePath(data.newPath) : null;
  if (!path || (move && !target)) return reply({ error: "Invalid file path" }, 400);
  if (move && data.overwrite !== undefined && typeof data.overwrite !== "boolean")
    return reply({ error: "overwrite must be true or false" }, 400);
  const now = Date.now(), id = crypto.randomUUID(), message = `file:${crypto.randomUUID()}`;
  if (method === "PUT") {
    if (typeof data.content !== "string") return reply({ error: "content must be a string" }, 400);
    if (data.content.length > 204800) return reply({ error: "File exceeds 204800 bytes" }, 413);
    const size = encoder.encode(data.content).byteLength;
    if (size > 204800) return reply({ error: "File exceeds 204800 bytes" }, 413);
    const result = await env.DB.batch([
      q(env, `INSERT INTO project_snapshots
        (id, project_id, message_id, path, previous_content, new_content, applied_at)
        SELECT ?, ?, ?, ?, (SELECT content FROM project_files WHERE project_id = ? AND path = ?), ?, ?
        WHERE EXISTS (SELECT 1 FROM project_files WHERE project_id = ? AND path = ?)
          OR (SELECT COUNT(*) FROM project_files WHERE project_id = ?) < 100`,
      id, project, message, path, project, path, data.content, now, project, path, project),
      q(env, `INSERT INTO project_files (id, project_id, path, content, language, size_bytes, updated_at)
        SELECT ?, project_id, path, new_content, ?, ?, applied_at FROM project_snapshots WHERE id = ?
        ON CONFLICT(project_id, path) DO UPDATE SET content = excluded.content, language = excluded.language,
          size_bytes = excluded.size_bytes, updated_at = excluded.updated_at`,
      crypto.randomUUID(), language(path), size, id),
    ]);
    if (!result[0].meta?.changes) return reply({ error: "File limit reached (100)" }, 409);
  } else if (method === "DELETE") {
    const result = await env.DB.batch([
      q(env, `INSERT INTO project_snapshots
        (id, project_id, message_id, path, previous_content, new_content, applied_at)
        SELECT ?, project_id, ?, path, content, NULL, ? FROM project_files WHERE project_id = ? AND path = ?`,
      id, message, now, project, path),
      q(env, `DELETE FROM project_files WHERE project_id = ? AND path = ?
        AND EXISTS (SELECT 1 FROM project_snapshots WHERE id = ?)`, project, path, id),
    ]);
    return reply({ ok: true, deleted: result[1].meta?.changes || 0 });
  } else {
    // Capture both paths under one synthetic operation/message ID. A move to the
    // same normalized path is a no-op, but a missing source still returns 404.
    if (path === target) {
      const file = await q(env, `SELECT ${columns} FROM project_files WHERE project_id = ? AND path = ?`, project, path).first();
      return file ? reply({ ok: true, file }) : reply({ error: "File not found" }, 404);
    }
    const result = await env.DB.batch([
      q(env, `INSERT INTO project_snapshots
        (id, project_id, message_id, path, previous_content, new_content, applied_at)
        SELECT ?, project_id, ?, path, content, NULL, ? FROM project_files
        WHERE project_id = ? AND path = ? AND (? = 1 OR NOT EXISTS
          (SELECT 1 FROM project_files WHERE project_id = ? AND path = ?))`,
      id, message, now, project, path, data.overwrite === true ? 1 : 0, project, target),
      q(env, `INSERT INTO project_snapshots
        (id, project_id, message_id, path, previous_content, new_content, applied_at)
        SELECT ?, project_id, message_id, ?, (SELECT content FROM project_files WHERE project_id = ? AND path = ?),
          previous_content, applied_at FROM project_snapshots WHERE id = ?`,
      crypto.randomUUID(), target, project, target, id),
      q(env, `DELETE FROM project_files WHERE project_id = ? AND path = ?
        AND EXISTS (SELECT 1 FROM project_snapshots WHERE id = ?)`, project, target, id),
      q(env, `UPDATE project_files SET path = ?, language = ?, updated_at = ?
        WHERE project_id = ? AND path = ? AND EXISTS (SELECT 1 FROM project_snapshots WHERE id = ?)`,
      target, language(target), now, project, path, id),
    ]);
    if (!result[0].meta?.changes) {
      const source = await q(env, "SELECT id FROM project_files WHERE project_id = ? AND path = ?", project, path).first();
      return reply({ error: source ? "Target already exists" : "File not found" }, source ? 409 : 404);
    }
  }
  return reply({ ok: true, file: await q(env, `SELECT ${columns} FROM project_files WHERE project_id = ? AND path = ?`,
    project, target || path).first() });
}
