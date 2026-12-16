import { jobsSchema } from "./router-jobs.mjs";
import { ideSchema, validateEdits, validateContext, editsStatements, encoder } from "./ide-storage.mjs";
// One workspace webhook, asynchronous replies, message-scoped callback capabilities.
// The single webhook URL is write-only in D1; no reusable callback secret is sent.
import { integrationsSchema, resetEndpointIntegrations, setupPrompt, extractIntegrationResult,
  integrationMessage, integrationStatements } from "./workspace-integrations.mjs";
import CATALOG from "./chat-models.json";

const PENDING = ["sending", "waiting"];
const TTL = 24 * 60 * 60 * 1000; // Security expiry, not an agent generation timeout.
const MAX_ATTACHMENTS = 100000;
const idOK = id => typeof id === "string" && /^[a-f0-9-]{36}$/.test(id);
const q = (env, sql, ...args) => env.DB.prepare(sql).bind(...args);
const reply = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
});
const hash = async text => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",
  new TextEncoder().encode(text))), b => b.toString(16).padStart(2, "0")).join("");
const capability = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, "0")).join("");
function matches(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== 64 || b.length !== 64) return false;
  let difference = 0;
  for (let i = 0; i < 64; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}
function validatedConnection(value, env) {
  if (typeof value !== "string" || value.length > 4096) return null;
  try {
    const url = new URL(value.trim());
    const production = url.hostname === "api.viktor.com" && /^\/api\/triggers\/in\/webhook\/[a-zA-Z0-9_-]+\/?$/.test(url.pathname);
    const fixture = env.CHAT_LOCAL_PREVIEW === "1" && url.hostname === "hooks.example.com";
    if ((production || fixture) && url.protocol === "https:" && !url.port && !url.username && !url.password &&
        url.searchParams.get("token") && [...url.searchParams.keys()].every(k => k === "token")) {
      url.hash = ""; return url.href;
    }
  } catch { /* Never echo tokenized links. */ }
  return null;
}
async function connectionSchema(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS router_chat_connection (
    id INTEGER PRIMARY KEY CHECK(id = 1), url TEXT NOT NULL, updated_at INTEGER NOT NULL)`).run();
}
async function webhookURL(env) {
  await connectionSchema(env);
  const row = await env.DB.prepare("SELECT url FROM router_chat_connection WHERE id = 1").first();
  return validatedConnection(row?.url, env);
}
function callbackOrigin(url, env) {
  if (url.protocol === "https:" && /^([a-z0-9]+-)?viktor-router\.[a-z0-9-]+\.workers\.dev$/.test(url.hostname) && !url.port)
    return url.origin;
  // Explicit dev-server-only fixture switch, never set in wrangler.jsonc.
  if (env.CHAT_LOCAL_PREVIEW === "1" && url.protocol === "http:" && url.hostname === "localhost") return url.origin;
  return null;
}
async function schema(env) {
  await jobsSchema(env);
  await integrationsSchema(env);
  await ideSchema(env);
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS workspace_chats (
      id TEXT PRIMARY KEY, title TEXT NOT NULL,
      updated_at INTEGER NOT NULL, active_job TEXT)`),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS workspace_chats_recency ON workspace_chats(updated_at DESC, id DESC)"),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS workspace_chat_jobs (
      id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL,
      status TEXT NOT NULL, callback_hash TEXT NOT NULL, expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL, error TEXT NOT NULL DEFAULT '')`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS workspace_chat_progress (
      job_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, answer TEXT NOT NULL, updated_at INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS workspace_chat_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
      chat_id TEXT NOT NULL, role TEXT NOT NULL, metadata TEXT NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS workspace_chat_chunks (
      message_id TEXT NOT NULL, part INTEGER NOT NULL, content TEXT NOT NULL,
      PRIMARY KEY(message_id, part))`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS workspace_chat_plan_chunks (
      message_id TEXT NOT NULL, part INTEGER NOT NULL, content TEXT NOT NULL,
      PRIMARY KEY(message_id, part))`),
  ]);
}
async function expire(env) {
  const now = Date.now();
  await env.DB.batch([
    q(env, `UPDATE workspace_chat_jobs SET status = 'timed_out', error = 'This message callback expired after 24 hours. The Viktor run may still use credits.'
      WHERE status IN ('sending', 'waiting') AND expires_at <= ?`, now),
    env.DB.prepare(`UPDATE workspace_chats SET active_job = NULL WHERE active_job IN
      (SELECT id FROM workspace_chat_jobs WHERE status NOT IN ('sending', 'waiting'))`),
    env.DB.prepare(`DELETE FROM workspace_chat_progress WHERE job_id NOT IN
      (SELECT id FROM workspace_chat_jobs WHERE status IN ('sending', 'waiting'))`),
    q(env, "DELETE FROM workspace_chat_jobs WHERE expires_at < ? AND status NOT IN ('sending', 'waiting')", now - 86400000),
  ]);
}
async function readJSON(request, limit) {
  if (!request.headers.get("Content-Type")?.startsWith("application/json")) return { response: reply({ error: "Send JSON." }, 415) };
  if (limit === undefined) {
    try { return { data: await request.json() }; }
    catch { return { response: reply({ error: "Invalid JSON." }, 400) }; }
  }
  const reader = request.body?.getReader();
  if (!reader) return { response: reply({ error: "Send a JSON body." }, 400) };
  let size = 0;
  const chunks = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return { response: reply({ error: "Request is too large for this endpoint." }, 413) };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  try { return { data: JSON.parse(new TextDecoder().decode(bytes)), bytes: size }; }
  catch { return { response: reply({ error: "Invalid JSON." }, 400) }; }
}
function attachmentsOf(items) {
  if (!Array.isArray(items) || items.length > 3) return null;
  const attachments = []; let total = 0;
  for (const a of items) {
    if (!a || typeof a.name !== "string" || !a.name.trim() || a.name.length > 120 ||
        !["text/plain", "image/png", "image/jpeg", "image/webp"].includes(a.type) ||
        typeof a.data_base64 !== "string" || a.data_base64.length > 133336 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(a.data_base64)) return null;
    total += a.data_base64.length / 4 * 3 - (a.data_base64.endsWith("==") ? 2 : a.data_base64.endsWith("=") ? 1 : 0);
    if (total > MAX_ATTACHMENTS) return null;
    attachments.push({ name: a.name, type: a.type, data_base64: a.data_base64 });
  }
  return attachments;
}
async function publicJob(env, row) {
  const progress = row && PENDING.includes(row.status)
    ? await q(env, "SELECT seq, answer, updated_at FROM workspace_chat_progress WHERE job_id = ?", row.id).first() : null;
  return row ? { id: row.id, status: row.status, model: row.model, effort: row.effort,
    error: row.error, created_at: row.created_at, expires_at: row.expires_at, progress } : null;
}
async function thread(env, id) {
  const row = await q(env, "SELECT * FROM workspace_chats WHERE id = ?", id).first();
  if (!row) return null;
  const latest = await q(env, "SELECT * FROM workspace_chat_jobs WHERE chat_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", id).first();
  const parts = (await q(env, `SELECT m.id, m.role, m.metadata, c.content FROM workspace_chat_messages m
    JOIN workspace_chat_chunks c ON c.message_id = m.id WHERE m.chat_id = ? ORDER BY m.seq, c.part`, id).all()).results;
  const messages = [], byID = new Map();
  for (const part of parts) {
    if (!byID.has(part.id)) {
      const message = { id: part.id, role: part.role, ...JSON.parse(part.metadata), content: "" };
      byID.set(part.id, message); messages.push(message);
    }
    byID.get(part.id).content += part.content;
  }
  const plans = (await q(env, `SELECT m.id, c.content FROM workspace_chat_messages m
    JOIN workspace_chat_plan_chunks c ON c.message_id = m.id WHERE m.chat_id = ? ORDER BY m.seq, c.part`, id).all()).results;
  for (const part of plans) {
    const message = byID.get(part.id);
    if (message) message.plan = (message.plan || "") + part.content;
  }
  const editChunks = (await q(env, `SELECT c.message_id,c.content FROM ide_message_chunks c
    JOIN workspace_chat_messages m ON m.id=c.message_id WHERE m.chat_id=? ORDER BY m.seq,c.part`, id).all()).results;
  const editText = new Map();
  for (const part of editChunks) {
    if (!editText.has(part.message_id)) editText.set(part.message_id, []);
    editText.get(part.message_id).push(part.content);
  }
  const paths = (await q(env, `SELECT p.message_id,p.path,p.state FROM ide_patch_paths p
    JOIN workspace_chat_messages m ON m.id=p.message_id WHERE m.chat_id=?`, id).all()).results;
  for (const message of messages) if (message.role === "assistant") {
    message.edits = JSON.parse(editText.get(message.id)?.join("") || "[]");
    message.applied_paths = {};
  }
  for (const path of paths) {
    const message = byID.get(path.message_id);
    if (message?.applied_paths) Object.defineProperty(message.applied_paths, path.path,
      { value: path.state, enumerable: true, configurable: true });
  }
  return { id: row.id, title: row.title, messages, job: await publicJob(env, latest) };
}
function contentStatements(env, id, content, kind = "answer") {
  // Fixed SQL for each kind: callback input is never used as a SQL identifier.
  const insert = kind === "plan" ?
    `INSERT INTO workspace_chat_plan_chunks (message_id, part, content)
      SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM workspace_chat_messages WHERE id = ?)` :
    `INSERT INTO workspace_chat_chunks (message_id, part, content)
      SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM workspace_chat_messages WHERE id = ?)`;
  const statements = [];
  // Chunk storage avoids imposing D1's per-value ceiling on an answer or plan.
  for (let start = 0, part = 0; start < content.length || part === 0; part++) {
    let end = Math.min(start + 64000, content.length);
    const code = content.charCodeAt(end - 1);
    if (end < content.length && code >= 0xD800 && code <= 0xDBFF) end--;
    statements.push(q(env, insert, id, part, content.slice(start, end), id));
    start = end;
  }
  return statements;
}
// Drop known capabilities even when a native handler accidentally echoes them.
// Never use caught exceptions, response bodies or arbitrary account labels in diagnostics.
async function publicReplySanitizer(env, token) {
  const urls = [(await q(env, "SELECT url FROM router_chat_connection WHERE id = 1").first())?.url];
  const haveAddons = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'addon_webhooks'").first();
  if (haveAddons) urls.push(...(await env.DB.prepare("SELECT url FROM addon_webhooks").all()).results.map(r => r.url));
  const secrets = [token, ...urls, ...Object.entries(env).filter(([key, value]) =>
    /SECRET|TOKEN|API_KEY|WEBHOOK_URL/.test(key) && typeof value === "string").map(([,value]) => value)].filter(Boolean);
  for (const value of urls.filter(Boolean)) {
    try { secrets.push(...[...new URL(value).searchParams].map(([,v]) => v).filter(Boolean)); } catch { /* stored private metadata */ }
  }
  const sanitize = text => {
    let out = String(text || "");
    for (const value of secrets) {
      out = out.split(value).join("[private]");
      out = out.split(encodeURIComponent(value)).join("[private]");
    }
    return out.replace(/https?:\/\/[^\s<>"']*(?:\/api\/(?:triggers\/in\/webhook|chat\/callback|billing\/callback)\/|[?&](?:token|secret)=)[^\s<>"']*/gi, "[private link]")
      .replace(/\b[a-f0-9]{64}\b/gi, "[private]");
  };
  sanitize.containsPrivate = text => typeof text === "string" && secrets.some(value =>
    text.includes(value) || text.includes(encodeURIComponent(value)));
  return sanitize;
}
async function deliver(env, destination, payload) {
  const started = Date.now();
  let stage = "fetch", httpStatus = 0;
  // Fixed-schema metadata only. Never pass destination, payload, or caught errors
  // to the logging sink: URLs and exceptions can contain reusable capabilities.
  const diagnostic = (eventStage, outcome) => {
    try {
      console.info(JSON.stringify({ event: "chat_delivery", job_id: payload.job_id,
        stage: eventStage, outcome, http_status: httpStatus,
        elapsed_ms: Math.max(0, Date.now() - started) }));
    } catch { /* Diagnostics must not change delivery or persistence behaviour. */ }
  };
  try {
    // workerd rejects redirect:"error" without an opt-in compatibility flag.
    // Manual never follows Location; every 3xx is refused below via res.ok.
    const res = await fetch(destination, { method: "POST", redirect: "manual",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000) });
    httpStatus = res.status;
    diagnostic("fetch", "response");
    // Headers already tell us whether delivery was accepted or refused.
    // Cleanup is best effort: a broken body must not erase that HTTP outcome.
    if (res.body) {
      try { await res.body.cancel(); diagnostic("cleanup", "completed"); }
      catch { diagnostic("cleanup", "failed"); }
    } else {
      diagnostic("cleanup", "skipped");
    }
    diagnostic("http", res.ok ? "accepted" : "refused");
    stage = "persistence";
    if (!res.ok) {
      await env.DB.batch([
        q(env, `UPDATE workspace_chat_jobs SET status = 'error', error = ?
          WHERE id = ? AND status IN ('sending', 'waiting')`,
        res.status === 401 ? "The webhook refused its token. Replace the connection link in Chat or Settings." :
          "The webhook refused delivery. No automatic retry was sent.", payload.job_id),
        q(env, `UPDATE workspace_chats SET active_job = NULL WHERE active_job = ?
          AND EXISTS (SELECT 1 FROM workspace_chat_jobs WHERE id = ? AND status = 'error')`, payload.job_id, payload.job_id),
      ]);
      diagnostic("persistence", "completed");
      return;
    }
    await q(env, "UPDATE workspace_chat_jobs SET status = 'waiting' WHERE id = ? AND status = 'sending'", payload.job_id).run();
    diagnostic("persistence", "completed");
  } catch {
    diagnostic(stage, "failed");
    // A timeout/network error cannot prove the webhook did not start the run.
    try {
      await q(env, `UPDATE workspace_chat_jobs SET status = 'waiting',
        error = 'Delivery is not confirmed. Keep waiting; resending may spend credits twice.'
        WHERE id = ? AND status = 'sending'`, payload.job_id).run();
      diagnostic("uncertain_persistence", "completed");
    } catch {
      diagnostic("uncertain_persistence", "failed");
      // Preserve rejection without leaking a D1 error through runtime logging.
      throw new Error("Chat delivery state persistence failed.");
    }
  }
}
export async function chatCallback(request, env, url) {
  const id = url.pathname.slice("/api/chat/callback/".length), token = url.searchParams.get("token");
  if (!idOK(id) || typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token))
    return reply({ error: "Invalid callback capability." }, 401);
  await schema(env);
  const job = await q(env, "SELECT * FROM workspace_chat_jobs WHERE id = ?", id).first();
  if (!job || !matches(await hash(token), job.callback_hash)) return reply({ error: "Invalid callback capability." }, 401);
  // A spent capability acknowledges duplicates but can never change anything.
  if (!PENDING.includes(job.status)) return reply({ ok: true, duplicate: true });
  if (job.expires_at <= Date.now()) { await expire(env); return reply({ error: "Callback expired." }, 410); }
  const parsed = await readJSON(request, 24 * 1024 * 1024);
  if (parsed.response) return parsed.response;
  const data = parsed.data;
  const requestMessage = await q(env, "SELECT metadata FROM workspace_chat_messages WHERE chat_id = ? AND role = 'user' ORDER BY seq DESC LIMIT 1", job.chat_id).first();
  const options = JSON.parse(requestMessage?.metadata || "{}");
  const setup = options.integration_setup;
  const sanitize = await publicReplySanitizer(env, token);
  if (data?.status === "progress") {
    if (data.job_id !== id || !Number.isInteger(data.seq) || data.seq < 1 || data.seq > 1000 ||
        typeof data.answer !== "string" || !data.answer.trim() || [...data.answer].length > 4000 ||
        Object.keys(data).some(key => !["job_id","status","seq","answer"].includes(key)))
      return reply({ error: "Invalid public progress snapshot." }, 400);
    const previous = await q(env, "SELECT seq FROM workspace_chat_progress WHERE job_id = ?", id).first();
    if (!previous && data.seq !== 1) return reply({ error: "Initial progress acknowledgement required." }, 409);
    // Atomic monotonic snapshot: concurrent stale callbacks cannot regress it.
    // Recheck the active capability inside the write, not just before parsing.
    const result = await q(env, `INSERT INTO workspace_chat_progress (job_id, seq, answer, updated_at)
      SELECT ?, ?, ?, ? WHERE EXISTS (
        SELECT 1 FROM workspace_chat_jobs j JOIN workspace_chats c ON c.id = j.chat_id
        WHERE j.id = ? AND j.status IN ('sending','waiting') AND j.expires_at > ? AND c.active_job = j.id)
      ON CONFLICT(job_id) DO UPDATE SET seq = excluded.seq, answer = excluded.answer, updated_at = excluded.updated_at
      WHERE excluded.seq > workspace_chat_progress.seq`,
      id, data.seq, setup ? "Waiting for Viktor to return an authorization link." : sanitize(data.answer), Date.now(), id, Date.now()).run();
    return reply(result.meta?.changes ? { ok: true } : { ok: true, duplicate: true });
  }
  if (data?.job_id !== id || !["done", "error"].includes(data.status) || typeof data.answer !== "string" ||
      !data.answer.trim() ||
      (data.reasoning !== undefined && typeof data.reasoning !== "string") ||
      (data.plan !== undefined && typeof data.plan !== "string"))
    return reply({ error: "Invalid callback body." }, 400);
  const proposals = data.edits === undefined ? [] : validateEdits(data.edits);
  if (!proposals) return reply({ error: "Invalid edits." }, 400);
  if (proposals.some(edit => sanitize.containsPrivate(edit.path) || sanitize.containsPrivate(edit.content)))
    return reply({ error: "Edits contain private connection data. Remove it and retry." }, 400);
  // Integration setup and error replies are not executable patch proposals.
  const edits = data.status === "done" && !setup ? proposals : [];
  // One in-flight message per chat: its last user message owns the request options.
  // Old messages predate these fields and retain Basic AI / planning-off semantics.
  data.answer = sanitize(data.answer);
  if (data.plan) data.plan = sanitize(data.plan);
  if (data.reasoning) data.reasoning = sanitize(data.reasoning);
  let integrationResult = null;
  const messageID = crypto.randomUUID();
  const discovered = [], discoveryStatements = [];
  if (!setup && data.status === "done") {
    const source = await q(env, "SELECT * FROM router_integration_sources WHERE job_id = ?", id).first();
    const current = source?.endpoint_id === "primary" ? await webhookURL(env) :
      source ? (await q(env, "SELECT url FROM addon_webhooks WHERE id = ?", source.endpoint_id).first())?.url : null;
    if (source && current && source.connection_hash === await hash(current)) {
      for (const provider of ["github","cloudflare"]) {
        const result = extractIntegrationResult(provider, data.answer);
        if (result.status !== "link_ready") continue;
        discovered.push({ endpoint_id:source.endpoint_id, provider });
        discoveryStatements.push(q(env, `INSERT INTO router_integration_requests (endpoint_id, provider, job_id, connection_hash)
          SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM router_integration_sources WHERE job_id = ?)
          AND EXISTS (SELECT 1 FROM workspace_chat_messages WHERE id = ?)
          AND NOT EXISTS (SELECT 1 FROM router_workspace_integrations WHERE endpoint_id = ? AND provider = ? AND status = 'pending')
          ON CONFLICT(endpoint_id, provider) DO UPDATE SET job_id = excluded.job_id, connection_hash = excluded.connection_hash`,
          source.endpoint_id, provider, id, source.connection_hash, id, messageID, source.endpoint_id, provider));
        discoveryStatements.push(q(env, `INSERT INTO router_workspace_integrations
          (endpoint_id, provider, status, setup_url, updated_at)
          SELECT ?, ?, 'link_ready', ?, ? WHERE EXISTS (SELECT 1 FROM router_integration_sources WHERE job_id = ?)
          AND EXISTS (SELECT 1 FROM workspace_chat_messages WHERE id = ?)
          AND EXISTS (SELECT 1 FROM router_integration_requests WHERE endpoint_id = ? AND provider = ? AND job_id = ?)
          ON CONFLICT(endpoint_id, provider) DO UPDATE SET status = 'link_ready',
          setup_url = excluded.setup_url, updated_at = excluded.updated_at
          WHERE router_workspace_integrations.status != 'pending'`,
          source.endpoint_id, provider, result.setup_url, Date.now(), id, messageID, source.endpoint_id, provider, id));
      }
    }
  }
  if (setup) {
    const generation = await q(env, "SELECT * FROM router_integration_requests WHERE job_id = ?", id).first();
    const source = setup.endpoint_id === "primary" ?
      await webhookURL(env) : (await q(env, "SELECT url FROM addon_webhooks WHERE id = ?", setup.endpoint_id).first())?.url;
    if (generation && source && generation.connection_hash === await hash(source))
      integrationResult = extractIntegrationResult(setup.provider, data.answer, data.status);
    data.answer = integrationMessage(integrationResult || { status:"error" });
    data.plan = ""; data.reasoning = "";
  }
  // Router-observed wall time from accepted message to final callback.
  // Persist per reply, not on the expiring job; never trust callback timing.
  const now = Date.now();
  const duration = now - job.created_at;
  const assistant = { ...(Number.isFinite(duration) && duration >= 0 ? { worked_ms: duration } : {}),
    reasoning: data.reasoning || "", mode: options.mode === "viktor" ? "viktor" : "basic",
    planning: options.planning === true, model: job.model, effort: job.effort,
    ...(setup ? { integration:setup } : {}), ...(discovered.length ? { integrations:discovered } : {}) };
  await env.DB.batch([
    q(env, `UPDATE workspace_chat_jobs SET status = ?, error = ?
      WHERE id = ? AND status IN ('sending', 'waiting') AND expires_at > ?`,
    data.status, data.status === "error" ? "Viktor could not complete this message. See its reply below." : "", id, now),
    q(env, `INSERT INTO workspace_chat_messages (id, chat_id, role, metadata)
      SELECT ?, ?, 'assistant', ? WHERE EXISTS (SELECT 1 FROM workspace_chats WHERE id = ? AND active_job = ?)
      AND EXISTS (SELECT 1 FROM workspace_chat_jobs WHERE id = ? AND status = ?)`,
    messageID, job.chat_id, JSON.stringify(assistant), job.chat_id, id, id, data.status),
    q(env, "DELETE FROM workspace_chat_progress WHERE job_id = ?", id),
    ...discoveryStatements,
    ...(integrationResult ? integrationStatements(env, setup.endpoint_id, setup.provider, integrationResult, id, now, messageID) : []),
    ...editsStatements(env, messageID, edits),
    ...(options.project_id ? [q(env,`INSERT INTO ide_message_projects(message_id,project_id)
      SELECT ?,? WHERE EXISTS (SELECT 1 FROM workspace_chat_messages WHERE id=?)`,messageID, options.project_id, messageID)] : []),
    ...contentStatements(env, messageID, data.answer),
    ...(data.plan ? contentStatements(env, messageID, data.plan, "plan") : []),
    q(env, `UPDATE workspace_chats SET active_job = NULL, updated_at = ? WHERE id = ? AND active_job = ?
      AND EXISTS (SELECT 1 FROM workspace_chat_messages WHERE id = ?)`, now, job.chat_id, id, messageID),
  ]);
  return reply({ ok: true });
}
export async function webhookChat(request, env, url, ctx) {
  const path = url.pathname.slice("/api/chat".length), method = request.method;
  if (path === "/connection") {
    if (method === "GET") return reply({ configured: !!await webhookURL(env) });
    if (method === "DELETE") {
      await connectionSchema(env);
      await resetEndpointIntegrations(env, "primary");
      await env.DB.prepare("DELETE FROM router_chat_connection WHERE id = 1").run();
      return reply({ ok: true, configured: false });
    }
    if (method === "POST") {
      const parsed = await readJSON(request, 8192);
      if (parsed.response) return parsed.response;
      const destination = validatedConnection(parsed.data?.url, env);
      if (!destination) return reply({ error: "Paste your full tokenized api.viktor.com chat webhook link. It is never shown back." }, 400);
      await connectionSchema(env);
      await resetEndpointIntegrations(env, "primary");
      await q(env, `INSERT INTO router_chat_connection (id, url, updated_at) VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET url = excluded.url, updated_at = excluded.updated_at`, destination, Date.now()).run();
      return reply({ ok: true, configured: true });
    }
    return reply({ error: "Not found." }, 404);
  }
  if (path === "/status" && method === "GET") {
    const configured = !!await webhookURL(env);
    return reply({ configured, message: configured ?
      (env.CHAT_LOCAL_PREVIEW === "1" ? "Local webhook fixture — no Viktor agent is contacted. " : "") +
      "Connected to your Viktor workspace. Messages use your Viktor credits." :
      "Paste your Viktor chat webhook link here once to connect. It stays on the server and is never shown back. No Cloudflare Secret needed.",
    });
  }
  if (path === "/models" && method === "GET") return reply({ models: CATALOG.map(m => ({
    id: m.id, name: m.label, efforts: m.efforts, default_effort: m.recommended_effort,
    provider: m.provider, price_tier: m.price_tier, fast: m.fast,
  })) });
  await schema(env); await expire(env);
  if (path === "/threads" && method === "GET") {
    // Page size is a navigation batch, never a retained-chat/count cap.
    const cursor = url.searchParams.get("before");
    const match = cursor?.match(/^(\d+):([a-f0-9-]{36})$/);
    if (cursor !== null && (!match || !Number.isSafeInteger(Number(match[1]))))
      return reply({ error: "Invalid chat cursor." }, 400);
    const where = match ? "WHERE c.updated_at < ? OR (c.updated_at = ? AND c.id < ?)" : "";
    const args = match ? [Number(match[1]), Number(match[1]), match[2]] : [];
    // project_id groups a chat under the job its newest job-bound message used
    // (or the Router job that owns it). Read-only: nothing is moved or rewritten.
    const rows = (await q(env, `SELECT c.id, c.title, c.updated_at, c.active_job,
      COALESCE((SELECT json_extract(m.metadata, '$.project_id') FROM workspace_chat_messages m
          WHERE m.chat_id = c.id AND m.role = 'user' AND json_extract(m.metadata, '$.project_id') IS NOT NULL
          ORDER BY m.seq DESC LIMIT 1),
        (SELECT j.project_id FROM router_jobs j WHERE j.chat_id = c.id AND j.project_id IS NOT NULL
          ORDER BY j.created_at DESC LIMIT 1)) AS project_id
      FROM workspace_chats c ${where} ORDER BY c.updated_at DESC, c.id DESC LIMIT 51`, ...args).all()).results;
    const threads = rows.slice(0, 50), last = threads.at(-1);
    return reply({ threads, next_cursor: rows.length > 50 ? `${last.updated_at}:${last.id}` : null });
  }
  const threadID = path.startsWith("/threads/") ? path.slice(9) : "";
  if (idOK(threadID)) {
    if (method === "GET") {
      const data = await thread(env, threadID);
      return data ? reply(data) : reply({ error: "Chat not found." }, 404);
    }
    if (method === "DELETE") {
      await env.DB.batch([
        q(env, "UPDATE workspace_chat_jobs SET status = 'cancelled', error = 'Chat deleted.' WHERE chat_id = ?", threadID),
        q(env, "DELETE FROM workspace_chat_plan_chunks WHERE message_id IN (SELECT id FROM workspace_chat_messages WHERE chat_id = ?)", threadID),
        q(env, "DELETE FROM workspace_chat_chunks WHERE message_id IN (SELECT id FROM workspace_chat_messages WHERE chat_id = ?)", threadID),
        ...["ide_message_chunks","ide_message_projects","ide_patch_paths"].map(table=>q(env,
          `DELETE FROM ${table} WHERE message_id IN (SELECT id FROM workspace_chat_messages WHERE chat_id=?)`,threadID)),
        q(env, "DELETE FROM workspace_chat_progress WHERE job_id IN (SELECT id FROM workspace_chat_jobs WHERE chat_id = ?)", threadID),
        q(env, "DELETE FROM workspace_chat_messages WHERE chat_id = ?", threadID),
        q(env, "DELETE FROM workspace_chats WHERE id = ?", threadID),
      ]);
      return reply({ ok: true });
    }
  }
  const jobMatch = path.match(/^\/jobs\/([a-f0-9-]{36})(\/cancel)?$/);
  if (jobMatch && ["GET", "POST"].includes(method)) {
    const job = await q(env, "SELECT * FROM workspace_chat_jobs WHERE id = ?", jobMatch[1]).first();
    if (!job) return reply({ error: "Message not found." }, 404);
    if (method === "POST" && jobMatch[2]) {
      await env.DB.batch([
        q(env, `UPDATE workspace_chat_jobs SET status = 'cancelled', error = 'Stopped waiting. The Viktor run may still use credits; its late answer will be ignored.'
          WHERE id = ? AND status IN ('sending', 'waiting')`, job.id),
        q(env, "UPDATE workspace_chats SET active_job = NULL WHERE active_job = ?", job.id),
      ]);
      return reply({ ok: true });
    }
    if (method === "GET" && !jobMatch[2]) {
      const saved = await publicJob(env, job);
      // Pending polls transfer only the latest bounded snapshot, not the entire
      // conversation every second. Terminal polls return the full saved reply.
      return reply({ job: saved, ...(url.searchParams.get("updates") === "1" && PENDING.includes(job.status)
        ? {} : { thread: await thread(env, job.chat_id) }) });
    }
  }
  if (path !== "/send" || method !== "POST") return reply({ error: "Not found." }, 404);
  const destination = await webhookURL(env), origin = callbackOrigin(url, env);
  if (!destination) return reply({ error: "Connect your Viktor webhook in Chat or Settings first." }, 503);
  if (!origin) return reply({ error: "Chat callbacks require this site's HTTPS workers.dev address." }, 503);
  // No Router text-length allowance: the transport/platform still owns its
  // real request limits. Keep counting bytes for the IDE safety check below.
  const parsed = await readJSON(request, Infinity);
  if (parsed.response) return parsed.response;
  const data = parsed.data, model = CATALOG.find(m => m.id === data?.model);
  const attachments = attachmentsOf(data?.attachments);
  if ((data?.mode !== undefined && !["basic", "viktor"].includes(data.mode)) ||
      (data?.planning !== undefined && typeof data.planning !== "boolean"))
    return reply({ error: "Choose Basic AI or Viktor, and turn planning on or off." }, 400);
  if (!idOK(data?.id) || typeof data.text !== "string" || !data.text.trim() ||
      !model || !model.efforts.includes(data.effort) || !attachments)
    return reply({ error: "Enter a message, a listed model/effort pair and valid attachments (100 KB total)." }, 400);
  const ide = data.ide_context === undefined ? undefined : validateContext(data.ide_context);
  if (ide === null) return reply({ error: "Invalid IDE context." }, 400);
  const project = data.project_id ?? data.ide_context?.project_id;
  if (project !== undefined && (!idOK(project) || !await q(env, "SELECT id FROM router_projects WHERE id=?", project).first()))
    return reply({ error: "Job not found." }, 404);
  if (ide && parsed.bytes >= 240 * 1024)
    return reply({ error: "IDE request must be less than 240 KiB." }, 413);
  const mode = data.mode === undefined ? "basic" : data.mode, planning = data.planning === true;
  const now = Date.now(), id = crypto.randomUUID(), token = capability();
  if (ide) {
    const previous = await thread(env, data.id);
    const candidate = { kind: "chat.message", job_id: id, model: model.id, effort: data.effort, mode, planning,
      messages: [...(previous?.messages || []).map(({ role, content }) => ({ role, content })),
        { role: "user", content: data.text.trim() }],
      ...(attachments.length ? { attachments } : {}), ide_context: ide,
      callback_url: `${origin}/api/chat/callback/${id}?token=${token}` };
    if (encoder.encode(JSON.stringify(candidate)).byteLength >= 240 * 1024)
      return reply({ error: "IDE webhook including history must be less than 240 KiB. Start a new chat or send fewer files." }, 413);
  }
  await q(env, "INSERT OR IGNORE INTO workspace_chats (id, title, updated_at) VALUES (?, ?, ?)",
    data.id, data.text.trim().slice(0, 80), now).run();
  const messageID = crypto.randomUUID();
  // Claim + job + user content are one transaction: interruption cannot leave
  // an active chat pointing at a nonexistent job or an unsaved user message.
  const claim = await env.DB.batch([
    q(env, "UPDATE workspace_chats SET active_job = ?, updated_at = ? WHERE id = ? AND active_job IS NULL", id, now, data.id),
    q(env, `INSERT INTO workspace_chat_jobs (id, chat_id, model, effort, status, callback_hash, expires_at, created_at)
      SELECT ?, ?, ?, ?, 'sending', ?, ?, ? WHERE EXISTS
      (SELECT 1 FROM workspace_chats WHERE id = ? AND active_job = ?)`,
      id, data.id, model.id, data.effort, await hash(token), now + TTL, now, data.id, id),
    q(env, `INSERT INTO workspace_chat_messages (id, chat_id, role, metadata)
      SELECT ?, ?, 'user', ? WHERE EXISTS (SELECT 1 FROM workspace_chats WHERE id = ? AND active_job = ?)`,
      messageID, data.id, JSON.stringify({ mode, planning, ...(project ? { project_id: project } : {}), ...(attachments.length ? { attachments } : {}) }), data.id, id),
    q(env, `INSERT INTO router_integration_sources (job_id, endpoint_id, connection_hash)
      SELECT ?, 'primary', ? WHERE EXISTS (SELECT 1 FROM workspace_chats WHERE id = ? AND active_job = ?)`,
      id, await hash(destination), data.id, id),
    ...contentStatements(env, messageID, data.text.trim()),
  ]);
  if (!claim[0].meta?.changes) return reply({ error: "This chat already has a message in progress. Reopen it to keep waiting." }, 409);
  const saved = await thread(env, data.id);
  const payload = { ...(ide ? { ide_context: ide } : {}), kind: "chat.message", job_id: id, model: model.id, effort: data.effort, mode, planning,
    messages: saved.messages.map(({ role, content }) => ({ role, content })),
    ...(attachments.length ? { attachments } : {}),
    callback_url: `${origin}/api/chat/callback/${id}?token=${token}` };
  // Recheck the exact post-claim payload too: a callback could have appended
  // history between the preflight read and our atomic chat claim.
  if (ide && encoder.encode(JSON.stringify(payload)).byteLength >= 240 * 1024) {
    await env.DB.batch([
      q(env, "DELETE FROM workspace_chat_chunks WHERE message_id=?", messageID),
      q(env, "DELETE FROM workspace_chat_messages WHERE id=?", messageID),
      q(env, "DELETE FROM router_integration_sources WHERE job_id=?", id),
      q(env, "DELETE FROM workspace_chat_jobs WHERE id=?", id),
      q(env, "UPDATE workspace_chats SET active_job=NULL WHERE id=? AND active_job=?", data.id, id),
    ]);
    return reply({ error: "IDE webhook including history must be less than 240 KiB." }, 413);
  }
  // No automatic recovery resend: interruption after persistence can be
  // indistinguishable from a successful webhook delivery and spend credits twice.
  ctx.waitUntil(deliver(env, destination, payload));
  return reply({ job_id: id, thread: saved }, 202);
}
// Jobs (router-jobs.mjs) reuse this module's one-message capabilities, storage and
// thread replay. The saved connection URL is only ever handed to the dispatcher.
async function startIntegrationSetup(env, ctx, endpoint, provider, origin) {
  await schema(env); await expire(env);
  const id = crypto.randomUUID(), chatID = crypto.randomUUID(), messageID = crypto.randomUUID();
  const token = capability(), now = Date.now(), model = CATALOG.find(m => m.id === "gpt-6.1-sol") || CATALOG[0];
  const effort = model.recommended_effort;
  const prompt = setupPrompt(provider), meta = { mode:"viktor", planning:false,
    integration_setup:{ endpoint_id:endpoint.id, provider } };
  const claim = await env.DB.batch([
    q(env, `INSERT INTO router_integration_requests (endpoint_id, provider, job_id, connection_hash) VALUES (?, ?, ?, ?)
      ON CONFLICT(endpoint_id, provider) DO UPDATE SET job_id = excluded.job_id, connection_hash = excluded.connection_hash
      WHERE NOT EXISTS (SELECT 1 FROM workspace_chat_jobs WHERE id = router_integration_requests.job_id
        AND status IN ('sending','waiting') AND expires_at > ?)`,
      endpoint.id, provider, id, await hash(endpoint._url), now),
    q(env, `INSERT INTO router_workspace_integrations (endpoint_id, provider, status, updated_at)
      SELECT ?, ?, 'pending', ? WHERE EXISTS (SELECT 1 FROM router_integration_requests WHERE job_id = ?)
      ON CONFLICT(endpoint_id, provider) DO UPDATE SET status = 'pending', setup_url = '', account_label = '', updated_at = excluded.updated_at`,
      endpoint.id, provider, now, id),
    q(env, `INSERT INTO workspace_chats (id, title, updated_at, active_job)
      SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM router_integration_requests WHERE job_id = ?)`,
      chatID, provider === "github" ? "GitHub integration setup" : "Cloudflare MCP integration setup", now, id, id),
    q(env, `INSERT INTO workspace_chat_jobs (id, chat_id, model, effort, status, callback_hash, expires_at, created_at)
      SELECT ?, ?, ?, ?, 'sending', ?, ?, ? WHERE EXISTS (SELECT 1 FROM router_integration_requests WHERE job_id = ?)`,
      id, chatID, model.id, effort, await hash(token), now + TTL, now, id),
    q(env, `INSERT INTO workspace_chat_messages (id, chat_id, role, metadata)
      SELECT ?, ?, 'user', ? WHERE EXISTS (SELECT 1 FROM router_integration_requests WHERE job_id = ?)`,
      messageID, chatID, JSON.stringify(meta), id),
    ...contentStatements(env, messageID, provider === "github" ? "Connect GitHub for this workspace." : "Connect Cloudflare MCP for this workspace."),
  ]);
  if (!claim[0].meta?.changes) {
    const pending = await q(env, `SELECT j.id, j.chat_id FROM router_integration_requests r
      JOIN workspace_chat_jobs j ON j.id = r.job_id WHERE r.endpoint_id = ? AND r.provider = ?`, endpoint.id, provider).first();
    return pending ? { job_id:pending.id, chat_id:pending.chat_id, pending:true } :
      { integration:{status:"disconnected",setup_url:"",account_label:"",updated_at:0}, pending:false };
  }
  const payload = { kind:"chat.message", job_id:id, model:model.id, effort, mode:"viktor", planning:false,
    messages:[{ role:"user", content:prompt }],
    callback_url:`${origin}/api/chat/callback/${id}?token=${token}` };
  ctx.waitUntil(deliver(env, endpoint._url, payload).then(async () => {
    const job = await q(env, "SELECT status FROM workspace_chat_jobs WHERE id = ?", id).first();
    if (job?.status === "error") await env.DB.batch(integrationStatements(env, endpoint.id, provider, {status:"error",setup_url:""}, id, Date.now()));
  }).catch(() => {}));
  return { job_id:id, chat_id:chatID, pending:true };
}
export const jobChat = Object.freeze({ startIntegrationSetup, catalog: CATALOG, ttl: TTL, schema, expire, hash, capability,
  contentStatements, thread, publicJob, destination: webhookURL, callbackOrigin });
