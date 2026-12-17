import { DatabaseSync } from "node:sqlite";
// Loads worker.js under plain Node with the one page (chat.html) inlined and an in-memory stand-in for D1.
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export async function loadWorker({ chatEnabled } = {}) {
  let src = readFileSync(join(root, "worker.js"), "utf8").replace('import APP_PAGE from "./chat.html";',
    `const APP_PAGE = ${JSON.stringify(readFileSync(join(root, "chat.html"), "utf8"))};`);
  const adapter = join(mkdtempSync(join(tmpdir(), "vr-chat-")), "webhook-chat.mjs");
  const catalog = readFileSync(join(root, "chat-models.json"), "utf8");
  writeFileSync(adapter, readFileSync(join(root, "webhook-chat.js"), "utf8")
    .replace('import CATALOG from "./chat-models.json";', `const CATALOG = ${catalog};`)
    .replace('"./router-jobs.mjs"', JSON.stringify(pathToFileURL(join(root, "router-jobs.mjs")).href))
    .replace('"./ide-storage.mjs"', JSON.stringify(pathToFileURL(join(root, "ide-storage.mjs")).href))
    .replace('"./github-chat.mjs"', JSON.stringify(pathToFileURL(join(root, "github-chat.mjs")).href))
    .replace('"./workspace-integrations.mjs"', JSON.stringify(pathToFileURL(join(root, "workspace-integrations.mjs")).href)));
  src = src.replace('"./webhook-chat.js"', JSON.stringify(pathToFileURL(adapter).href));
  src = src.replace('"./webhook-metadata.mjs"', JSON.stringify(pathToFileURL(join(root, "webhook-metadata.mjs")).href));
  src = src.replace('"./viktor-billing.mjs"', JSON.stringify(pathToFileURL(join(root, "viktor-billing.mjs")).href));
  src = src.replace('"./keyless-billing.mjs"', JSON.stringify(pathToFileURL(join(root, "keyless-billing.mjs")).href));
  src = src.replace('"./workspace-usage.mjs"', JSON.stringify(pathToFileURL(join(root, "workspace-usage.mjs")).href));
  src = src.replace('"./workspace-integrations.mjs"', JSON.stringify(pathToFileURL(join(root, "workspace-integrations.mjs")).href));
  src = src.replace('"./router-jobs.mjs"', JSON.stringify(pathToFileURL(join(root, "router-jobs.mjs")).href));
  src = src.replace('"./project-files.mjs"', JSON.stringify(pathToFileURL(join(root, "project-files.mjs")).href));
  src = src.replace('"./github-connection.mjs"', JSON.stringify(pathToFileURL(join(root, "github-connection.mjs")).href));
  src = src.replace('"./owner-account.mjs"', JSON.stringify(pathToFileURL(join(root, "owner-account.mjs")).href));
  src = src.replace('"./pwa.mjs"', JSON.stringify(pathToFileURL(join(root, "pwa.mjs")).href));
  // Exercise the parked orchestrator without enabling it in the deployed build.
  if (typeof chatEnabled === "boolean") src = src.replace("const CHAT_ENABLED = false;", `const CHAT_ENABLED = ${chatEnabled};`);
  const file = join(mkdtempSync(join(tmpdir(), "vr-")), "worker.mjs");
  writeFileSync(file, src);
  return (await import(pathToFileURL(file).href)).default;
}

// Execute real SQLite SQL so tests also validate D1 queries and atomic batches.
export function fakeDB(rows = []) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE jobs (job_id TEXT PRIMARY KEY, status TEXT, result TEXT)");
  for (const r of rows) db.prepare("INSERT INTO jobs VALUES (?, ?, ?)").run(r.job_id, r.status, r.result ?? null);
  let queryCount = 0, inBatch = false;
  const count = () => { if (!inBatch) queryCount++; };
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    async all() { count(); return { results: db.prepare(sql).all(...args) }; },
    async first() { count(); return db.prepare(sql).get(...args) ?? null; },
    run() { count(); return { meta: { changes: Number(db.prepare(sql).run(...args).changes) } }; },
  });
  return {
    prepare: (sql) => stmt(sql),
    async batch(statements) {
      queryCount++; inBatch = true;
      db.exec("BEGIN");
      try {
        const results = [];
        for (const s of statements) results.push(s.run());
        db.exec("COMMIT");
        return results;
      } catch (e) { db.exec("ROLLBACK"); throw e; } finally { inBatch = false; }
    },
    queryCount: () => queryCount, resetQueryCount: () => { queryCount = 0; },
    db,
  };
}

// Cloudflare keeps waitUntil tasks alive after returning the HTTP response.
export function executionContext() {
  const tasks = [];
  return {
    waitUntil(promise) { tasks.push(promise); },
    async drain() { while (tasks.length) await Promise.all(tasks.splice(0)); },
  };
}
