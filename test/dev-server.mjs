// Local preview: `node test/dev-server.mjs`, open http://localhost:8787, PIN 1234.
// Uses the in-memory D1 stand-in and a fake Viktor that answers after 3 seconds.
import http from "node:http";
import { loadWorker, fakeDB } from "./harness.mjs";

const worker = await loadWorker();
const port = Number(process.env.PORT || 8787);
const seed = Array.from({ length: Number(process.env.DONE || 0) }, (_, i) => ({ job_id: "seed" + i, status: "done" }));
const env = { DB: fakeDB(seed), VIKTOR_WEBHOOK_URL: "http://fake-viktor/", CALLBACK_SECRET: "dev-secret", ACCESS_PIN: "1234" };

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url) !== env.VIKTOR_WEBHOOK_URL) return realFetch(url, init);
  const { job_id, prompt, callback_url } = JSON.parse(init.body);
  setTimeout(() => {
    const result = `You asked: "${prompt}"\n\nThis is a fake answer from the local preview server.`;
    worker.fetch(new Request(callback_url, { method: "POST", body: JSON.stringify({ job_id, result }) }), env);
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
  const out = await worker.fetch(request, env);
  res.writeHead(out.status, Object.fromEntries(out.headers));
  res.end(Buffer.from(await out.arrayBuffer()));
}).listen(port, () => console.log(`http://localhost:${port}  PIN 1234`));
