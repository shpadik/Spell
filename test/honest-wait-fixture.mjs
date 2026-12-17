// Synthetic, IPC-controlled webhook fixture. No external network is permitted.
import http from "node:http";
import { SETUP_HASH } from "./owner-fixture.cjs";
import { loadWorker, fakeDB, executionContext } from "./harness.mjs";
const worker = await loadWorker();
const jobs = process.env.PREVIEW_JOBS === "1", port = jobs ? 8798 : 8797;
const destination = "https://hooks.example.com/" + (jobs ? "chat" : "synthetic") + "?token=local-fixture";
let billing = 4200;
const env = { ROUTER_OWNER_SETUP_KEY_SHA256:SETUP_HASH, DB: fakeDB(), CHAT_LOCAL_PREVIEW: "1" };
await env.DB.prepare("CREATE TABLE router_chat_connection (id INTEGER PRIMARY KEY CHECK(id=1), url TEXT NOT NULL, updated_at INTEGER NOT NULL)").run();
await env.DB.prepare("INSERT INTO router_chat_connection VALUES (1, ?, ?)").bind(destination, Date.now()).run();
let payload, accept;
async function dispatch(request) {
  const ctx = executionContext();
  const response = await worker.fetch(request, env, ctx);
  ctx.drain().catch(e => { console.error(e.message); process.exitCode = 1; });
  return response;
}
globalThis.fetch = async (url, init) => {
  const backup = jobs && new URL(url).hostname === "hooks.example.com" && new URL(url).pathname === "/alternate";
  if (backup && init.method === "HEAD") return new Response(null, {status:204});
  if (String(url) !== destination && !backup) throw Error("Unexpected fixture egress");
  const data = JSON.parse(init.body);
  if (jobs && data.purpose === "router.billing.snapshot.v1") {
    if (backup) throw Error("Billing must only use the approved fixture");
    // Synthetic bridge response. Keep it separate from the held job delivery.
    setTimeout(() => dispatch(new Request(data.callback_url, {method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({request_id:data.job_id,connection_id:data.connection_id,observed_at:new Date().toISOString(),
        billing_credits:billing,top_up_credits:300,reward_credits:80,usage_this_month:600,error:null})})), 100);
    return new Response(null, {status:202});
  }
  payload = data;
  process.send?.({ event: "receipt", messages: payload.messages, backup });
  return new Promise((resolve, reject) => { accept = { resolve, reject }; });
};
process.on("message", async ({ command, id, seq = 1, answer }) => {
  try {
    if (jobs && command === "spend") {
      billing -= 100;
      // Advance past the bridge cooldown in local SQLite, not in the app.
      env.DB.db.exec("UPDATE router_billing_bridge SET requested_at = 0");
    }
    if (command === "accept") accept.resolve(new Response(null, { status: 202 }));
    if (command === "uncertain") accept.reject(Error("Synthetic uncertain delivery"));
    if (command === "refuse") accept.resolve(new Response(null, { status: 401 }));
    if (command === "progress") {
      const response = await dispatch(new Request(payload.callback_url, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ job_id: payload.job_id, status: "progress", seq, answer: answer || "Received your message." }),
      }));
      const ack=await response.json();
      process.send?.({ event: "command", id, ack, status: response.status });
      return;
    }
    if (command === "reply" || command === "fail") {
      const response = await dispatch(new Request(payload.callback_url, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ job_id: payload.job_id, status: command === "fail" ? "error" : "done", answer: answer || "Late synthetic reply.\nAll lines are preserved.", plan: "Synthetic plan." }),
      }));
      if (!response.ok) throw Error("Fixture callback failed: " + response.status);
    }
    if (command === "age") env.DB.db.prepare("UPDATE workspace_chat_jobs SET created_at = ? WHERE id = ?").run(Date.now() - 65000, payload.job_id);
    process.send?.({ event: "command", id });
  } catch (e) { process.send?.({ event: "command", id, error: e.message }); }
});
http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  // This constructs an in-process Worker Request, not an outbound fetch.
  // dispatch calls worker.fetch directly; global fetch above fails closed.
  const response = await dispatch(new Request("http://localhost:" + port + req.url, { // NOSONAR — internal test routing, no network sink.
    method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined,
  }));
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(port, "127.0.0.1", () => process.send?.({ event: "ready" }));
