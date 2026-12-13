// Loads worker.js under plain Node with page.html inlined and an in-memory stand-in for D1.
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export async function loadWorker() {
  const page = readFileSync(join(root, "page.html"), "utf8");
  const src = readFileSync(join(root, "worker.js"), "utf8").replace(
    'import PAGE from "./page.html";',
    `const PAGE = ${JSON.stringify(page)};`
  );
  const file = join(mkdtempSync(join(tmpdir(), "vr-")), "worker.mjs");
  writeFileSync(file, src);
  return (await import(pathToFileURL(file).href)).default;
}

export function fakeDB(rows = []) {
  const jobs = new Map(rows.map((r) => [r.job_id, { ...r }]));
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    async first() {
      if (sql.startsWith("SELECT COUNT(*)")) return { n: [...jobs.values()].filter((j) => j.status === "done").length };
      if (sql.startsWith("SELECT job_id")) return jobs.get(args[0]) ?? null;
      throw new Error("unexpected first(): " + sql);
    },
    async run() {
      if (sql.startsWith("INSERT INTO jobs")) {
        jobs.set(args[0], { job_id: args[0], status: "pending", result: null });
        return { meta: { changes: 1 } };
      }
      if (sql.startsWith("UPDATE jobs SET status = 'failed'")) {
        Object.assign(jobs.get(args[1]), { status: "failed", result: args[0] });
        return { meta: { changes: 1 } };
      }
      if (sql.startsWith("UPDATE jobs SET status = 'done'")) {
        const j = jobs.get(args[1]);
        if (!j || j.status !== "pending") return { meta: { changes: 0 } };
        Object.assign(j, { status: "done", result: args[0] });
        return { meta: { changes: 1 } };
      }
      throw new Error("unexpected run(): " + sql);
    },
  });
  return { prepare: (sql) => stmt(sql), jobs };
}
