// Local preview: `node test/dev-server.mjs`; choose a made-up six-digit PIN in the page.
// Uses the in-memory D1 stand-in and a fake Viktor that answers after 3 seconds.
import http from "node:http";
import { loadWorker, fakeDB, executionContext } from "./harness.mjs";

const chatEnabled = process.env.PREVIEW_CHAT === "1";
const worker = await loadWorker({ chatEnabled });
const port = Number(process.env.PORT || 8787);
const seed = Array.from({ length: Number(process.env.DONE || 0) }, (_, i) => ({ job_id: "seed" + i, status: "done" }));
const env = { DB: fakeDB(seed), ...(chatEnabled ? { VIKTOR_WEBHOOK_URL: "http://fake-viktor/", CALLBACK_SECRET: "dev-secret" } : {}) };

async function dispatch(request) {
  const ctx = executionContext();
  const response = await worker.fetch(request, env, ctx);
  // Keep background tasks alive just as Workers does.
  ctx.drain().catch(console.error);
  return response;
}
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  // Opt-in deterministic fixtures: never contact these hosts during screenshot checks.
  if (process.env.PREVIEW_WEBHOOKS === "1" && init?.method === "HEAD") {
    const host = new URL(url).hostname;
    if (host === "hooks.example.com") return new Response(null, { status: 204 });
    if (host === "dead.example.com") throw new TypeError("Simulated DNS failure");
  }
  if (String(url) !== env.VIKTOR_WEBHOOK_URL) return realFetch(url, init);
  const { job_id, prompt, callback_url } = JSON.parse(init.body);
  setTimeout(() => {
    const stage = job_id.split(":").pop();
    const result = prompt.includes("preview-error") ? "ERROR: Simulated stage failure." :
      stage === "PLAN" ? JSON.stringify({ task_a: "Draft a clear launch plan", task_b: "List launch risks and practical mitigations" }) :
      stage === "REVIEW" ? "Launch plan: Start with a small pilot, gather feedback, then expand.\n\nRisks: Keep a rollback ready and review the results before widening access.\n\nLocal preview · simulated Viktor response." :
      stage === "FAST" ? "Start with a small pilot, gather feedback, then expand.\n\nLocal preview · simulated Viktor response." :
      "Independent draft: Pilot the launch, verify results, and keep a rollback ready.";
    dispatch(new Request(callback_url, { method: "POST", body: JSON.stringify({ job_id, result }) }));
  }, 3000);
  return new Response("{}", { status: 200 });
};

http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const request = new Request(`http://localhost:${port}${req.url}`, {
    method: req.method,
    headers: req.headers,
    body: chunks.length ? Buffer.concat(chunks) : undefined,
  });
  const out = await dispatch(request);
  res.writeHead(out.status, Object.fromEntries(out.headers));
  res.end(Buffer.from(await out.arrayBuffer()));
}).listen(port, () => console.log(`http://localhost:${port}  Set a fixture PIN in the page. Chat ${chatEnabled ? "enabled (simulated)" : "paused"}.`));
