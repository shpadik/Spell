// Shared IDE validation and chunked message persistence (no runtime dependencies).
export const q = (env, sql, ...args) => env.DB.prepare(sql).bind(...args);
export const encoder = new TextEncoder();
export function normalizePath(value) {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) return null;
  const path = value
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/|\/)+/, "")
    .replace(/\/+/g, "/");
  return path.trim() &&
    path.length <= 480 &&
    [...path].length <= 240 &&
    !path.includes("..") &&
    !path.endsWith("/") &&
    !path.split("/").includes(".")
    ? path
    : null;
}
// Only directory-prefix operations may trim trailing separators. Scan once;
// file paths keep their stricter no-trailing-separator validation.
export function normalizeDirectoryPath(value) {
  if (typeof value !== "string") return null;
  let end = value.length;
  while (end > 0 && (value[end - 1] === "/" || value[end - 1] === "\\")) end--;
  return normalizePath(value.slice(0, end));
}
const languages = {
  html: "html",
  css: "css",
  js: "javascript",
  ts: "typescript",
  jsx: "javascript",
  tsx: "typescript",
  json: "json",
  py: "python",
  md: "markdown",
  sql: "sql",
  sh: "shell",
  txt: "plaintext",
};
export function language(path) {
  const name = path.split("/").pop(),
    dot = name.lastIndexOf(".");
  const ext = name.slice(dot + 1).toLowerCase();
  return dot > 0 && Object.hasOwn(languages, ext) ? languages[ext] : "plaintext";
}
export function validateEdits(value) {
  if (!Array.isArray(value) || value.length > 100) return null;
  const paths = new Set(),
    edits = [];
  for (const edit of value) {
    if (!edit || typeof edit !== "object" || Array.isArray(edit)) return null;
    const path = normalizePath(edit.path);
    if (
      !path ||
      paths.has(path) ||
      !["upsert", "delete"].includes(edit.action) ||
      (edit.action === "upsert" &&
        (typeof edit.content !== "string" ||
          edit.content.length > 204800 ||
          encoder.encode(edit.content).byteLength > 204800))
    )
      return null;
    paths.add(path);
    edits.push({ path, action: edit.action, ...(edit.action === "upsert" ? { content: edit.content } : {}) });
  }
  return edits;
}
export const IDE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ide_message_chunks (message_id TEXT NOT NULL, part INTEGER NOT NULL,
    content TEXT NOT NULL, PRIMARY KEY(message_id, part))`,
  `CREATE TABLE IF NOT EXISTS ide_message_projects (message_id TEXT PRIMARY KEY, project_id TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ide_patch_paths (project_id TEXT NOT NULL REFERENCES router_projects(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL, path TEXT NOT NULL, snapshot_id TEXT NOT NULL, state TEXT NOT NULL,
    applied_version INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(project_id, message_id, path))`,
  `CREATE INDEX IF NOT EXISTS ide_patch_paths_message ON ide_patch_paths(message_id)`,
  `CREATE TABLE IF NOT EXISTS ide_file_versions (project_id TEXT NOT NULL REFERENCES router_projects(id) ON DELETE CASCADE,
    path TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(project_id,path))`,
  `CREATE TABLE IF NOT EXISTS ide_operations (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES router_projects(id) ON DELETE CASCADE)`,
  ...["INSERT", "UPDATE", "DELETE"].map(
    event => `CREATE TRIGGER IF NOT EXISTS ide_version_${event.toLowerCase()}
    AFTER ${event} ON project_files WHEN EXISTS (SELECT 1 FROM router_projects WHERE id=${event === "DELETE" ? "OLD" : "NEW"}.project_id) BEGIN
      INSERT INTO ide_file_versions(project_id,path,version) VALUES (${event === "DELETE" ? "OLD" : "NEW"}.project_id,${event === "DELETE" ? "OLD" : "NEW"}.path,1)
      ON CONFLICT(project_id,path) DO UPDATE SET version=version+1;
      ${
        event === "UPDATE"
          ? `INSERT INTO ide_file_versions(project_id,path,version) SELECT OLD.project_id,OLD.path,1 WHERE OLD.path != NEW.path
        ON CONFLICT(project_id,path) DO UPDATE SET version=version+1;`
          : ""
      }
    END`,
  ),
];
const ready = new WeakSet(),
  filesReady = new WeakSet();
export async function ideSchema(env, files = false) {
  if (files ? filesReady.has(env.DB) : ready.has(env.DB)) return;
  await env.DB.batch(
    IDE_SCHEMA.filter(sql => files || !sql.startsWith("CREATE TRIGGER")).map(sql => env.DB.prepare(sql)),
  );
  ready.add(env.DB);
  if (files) filesReady.add(env.DB);
}
export function editsStatements(env, id, edits) {
  const text = JSON.stringify(edits),
    statements = [];
  for (let start = 0, part = 0; start < text.length; part++) {
    let end = Math.min(start + 16000, text.length);
    const code = text.charCodeAt(end - 1);
    if (end < text.length && code >= 0xd800 && code <= 0xdbff) end--;
    statements.push(
      q(
        env,
        `INSERT INTO ide_message_chunks(message_id,part,content)
      SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM workspace_chat_messages WHERE id=?)`,
        id,
        part,
        text.slice(start, end),
        id,
      ),
    );
    start = end;
  }
  return statements;
}
export async function messageEdits(env, id) {
  const rows = (
    await q(env, "SELECT content FROM ide_message_chunks WHERE message_id=? ORDER BY part", id).all()
  ).results;
  return rows.length ? JSON.parse(rows.map(r => r.content).join("")) : [];
}

// Compact browser form: {file_tree, active_file:{path,content}|null}. It is
// normalized into the canonical context below, so the webhook keeps one shape
// and active content is never sent twice against the 240 KiB guard.
function compactContext(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || !("active_file" in value)) return value;
  if (value.active_path !== undefined || value.open_tabs !== undefined || value.files !== undefined) return null;
  const file = value.active_file;
  if (file !== null && (!file || typeof file !== "object" || Array.isArray(file) || typeof file.content !== "string"))
    return null;
  return {
    active_path: file ? file.path : null,
    open_tabs: file ? [file.path] : [],
    file_tree: value.file_tree,
    files: file ? [{ path: file.path, content: file.content }] : [],
  };
}
export function validateContext(value) {
  value = compactContext(value);
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !Array.isArray(value.open_tabs) ||
    value.open_tabs.length > 100 ||
    !Array.isArray(value.file_tree) ||
    value.file_tree.length > 100 ||
    !Array.isArray(value.files) ||
    value.files.length > 100
  )
    return null;
  const active =
    value.active_path === null || value.active_path === "" ? null : normalizePath(value.active_path);
  if (value.active_path !== null && value.active_path !== "" && !active) return null;
  const tabs = value.open_tabs.map(normalizePath),
    tree = [],
    files = [];
  if (tabs.some(p => !p) || new Set(tabs).size !== tabs.length) return null;
  for (const file of value.file_tree) {
    const path = normalizePath(file?.path);
    if (!path || !Number.isInteger(file.size) || file.size < 0 || file.size > 204800) return null;
    tree.push({ path, size: file.size });
  }
  for (const file of value.files) {
    const path = normalizePath(file?.path);
    if (!path || typeof file.content !== "string" || encoder.encode(file.content).byteLength > 204800)
      return null;
    files.push({ path, content: file.content });
  }
  if (
    new Set(tree.map(f => f.path)).size !== tree.length ||
    new Set(files.map(f => f.path)).size !== files.length
  )
    return null;
  return { active_path: active, open_tabs: tabs, file_tree: tree, files };
}
