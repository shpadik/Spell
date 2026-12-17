import { ownerAccount, ownerSession, ownerPolicy, ownerConfigured } from "./owner-account.mjs";
// Deterministic read-only provider bridge. Ordinary Chat/model output is never proof.
// Provider credentials stay at the source owner's Viktor connection.
export const PROVIDERS = Object.freeze({ github: "GitHub", cloudflare: "Cloudflare MCP" });
export const INTEGRATION_ORIGIN = "https://viktor-router.claudeiscool67.workers.dev";
export const PROVIDER_ACTIONS = Object.freeze({
  github: ["check", "list_pull_requests"], cloudflare: ["check", "latest_deployment"],
});
const TTL = 300000, STALE = 300000, BODY_LIMIT = 32768;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_.-]{1,100}$/;
const WORKER = /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/;
const HEX = /^[a-f0-9]{64}$/;
const q = (env, sql, ...args) => env.DB.prepare(sql).bind(...args);
const reply = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
});
const digest = async value => [...new Uint8Array(await crypto.subtle.digest("SHA-256",
  new TextEncoder().encode(value)))].map(n => n.toString(16).padStart(2, "0")).join("");
const capability = () => [...crypto.getRandomValues(new Uint8Array(32))].map(n => n.toString(16).padStart(2, "0")).join("");
const exact = (value, keys) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
const int = n => Number.isSafeInteger(n) && n >= 0;
function equal(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !HEX.test(a) || !HEX.test(b)) return false;
  let delta = 0; for (let i = 0; i < 64; i++) delta |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return delta === 0;
}
const tables = new WeakSet();
export async function integrationsSchema(env) {
  if (tables.has(env.DB)) return;
  // Keep legacy tables for rollback/history only. Never consume their trust/status.
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS router_workspace_integrations (
      endpoint_id TEXT NOT NULL, provider TEXT NOT NULL CHECK(provider IN ('github','cloudflare')),
      status TEXT NOT NULL DEFAULT 'disconnected', setup_url TEXT NOT NULL DEFAULT '',
      account_label TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(endpoint_id,provider))`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS router_integration_sources (
      job_id TEXT PRIMARY KEY, endpoint_id TEXT NOT NULL, connection_hash TEXT NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS router_integration_requests (
      endpoint_id TEXT NOT NULL, provider TEXT NOT NULL, job_id TEXT NOT NULL,
      connection_hash TEXT NOT NULL, PRIMARY KEY(endpoint_id,provider))`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS router_provider_checks (
      endpoint_id TEXT NOT NULL, provider TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE,
      binding TEXT NOT NULL, policy_hash TEXT NOT NULL, resource_id TEXT NOT NULL,
      callback_hash TEXT NOT NULL, status TEXT NOT NULL, requested_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, observed_at INTEGER NOT NULL DEFAULT 0,
      result TEXT, PRIMARY KEY(endpoint_id,provider))`),
  ]);
  // Additive migration for operators who evaluated the earlier checks-only bridge.
  const columns = (await env.DB.prepare("PRAGMA table_info(router_provider_checks)").all()).results;
  if (!columns.some(c => c.name === "action")) {
    try { await env.DB.prepare("ALTER TABLE router_provider_checks ADD COLUMN action TEXT NOT NULL DEFAULT 'check'").run(); }
    catch (error) {
      const current = (await env.DB.prepare("PRAGMA table_info(router_provider_checks)").all()).results;
      if (!current.some(c => c.name === "action")) throw error;
    }
  }
  const errorColumns = (await env.DB.prepare("PRAGMA table_info(router_provider_checks)").all()).results;
  if (!errorColumns.some(c => c.name === "error")) {
    try { await env.DB.prepare("ALTER TABLE router_provider_checks ADD COLUMN error TEXT").run(); }
    catch (error) {
      const current = (await env.DB.prepare("PRAGMA table_info(router_provider_checks)").all()).results;
      if (!current.some(c => c.name === "error")) throw error;
    }
  }
  tables.add(env.DB);
}
export async function resetEndpointIntegrations(env, endpoint) {
  await integrationsSchema(env);
  await env.DB.batch([
    q(env, "DELETE FROM router_workspace_integrations WHERE endpoint_id=?", endpoint),
    q(env, "DELETE FROM router_integration_requests WHERE endpoint_id=?", endpoint),
    q(env, "DELETE FROM router_integration_sources WHERE endpoint_id=?", endpoint),
    q(env, "DELETE FROM router_provider_checks WHERE endpoint_id=?", endpoint),
  ]);
}
function canonicalSource(value) {
  if (typeof value !== "string") return "";
  try {
    const u = new URL(value);
    return /^https:\/\/api\.viktor\.com\/api\/triggers\/in\/webhook\/wh_[A-Za-z0-9_-]+$/.test(value) &&
      u.href === value ? value : "";
  } catch { return ""; }
}
function endpointSource(value) {
  try {
    const u = new URL(value);
    if (u.username || u.password || u.hash || u.searchParams.getAll("token").length !== 1 ||
        !u.searchParams.get("token") || [...u.searchParams.keys()].some(k => k !== "token")) return "";
    return canonicalSource(u.origin + u.pathname);
  } catch { return ""; }
}
function validResource(provider, resource) {
  if (!resource || typeof resource.id !== "string" || !ID.test(resource.id)) return false;
  return provider === "github" ?
    exact(resource, ["id", "repository"]) && typeof resource.repository === "string" && REPO.test(resource.repository) &&
      ![".", ".."].includes(resource.repository.split("/")[1]) :
    exact(resource, ["id", "account_id", "script_name"]) && typeof resource.account_id === "string" &&
      /^[a-f0-9]{32}$/.test(resource.account_id) && typeof resource.script_name === "string" && WORKER.test(resource.script_name);
}
async function registry(env) {
  if (env.ROUTER_INTEGRATION_SOURCES === undefined) return { sources: [], error: false };
  try {
    const rows = JSON.parse(env.ROUTER_INTEGRATION_SOURCES), sources = [], endpoints = new Set(), ids = new Set();
    if (!Array.isArray(rows) || rows.length > 50) throw Error();
    for (const row of rows) {
      if (!row || row.owner_approved !== true) continue;
      if (!exact(row, ["endpoint_id", "source_id", "source_url", "owner_approved", "providers"]) ||
          !(row.endpoint_id === "primary" || UUID.test(row.endpoint_id)) ||
          typeof row.source_id !== "string" || !ID.test(row.source_id) ||
          !canonicalSource(row.source_url) || !row.providers || typeof row.providers !== "object" ||
          Array.isArray(row.providers) || !Object.keys(row.providers).length ||
          endpoints.has(row.endpoint_id) || ids.has(row.source_id)) throw Error();
      for (const [provider, policy] of Object.entries(row.providers)) {
        if (!Object.hasOwn(PROVIDERS, provider) ||
            !(exact(policy, ["resources"]) || exact(policy, ["resources", "actions"])) ||
            (policy.actions !== undefined && (!Array.isArray(policy.actions) || !policy.actions.length ||
              policy.actions.some(a => !PROVIDER_ACTIONS[provider].includes(a)) ||
              new Set(policy.actions).size !== policy.actions.length)) ||
            !Array.isArray(policy.resources) || !policy.resources.length || policy.resources.length > 50 ||
            policy.resources.some(r => !validResource(provider, r)) ||
            new Set(policy.resources.map(r => r.id)).size !== policy.resources.length) throw Error();
      }
      endpoints.add(row.endpoint_id); ids.add(row.source_id);
      sources.push({ ...row, policy_hash: await digest(JSON.stringify(row) + "|" + (await ownerPolicy(env))) });
    }
    return { sources, error: false };
  } catch { return { sources: [], error: true }; }
}
const keyConfigured = ownerConfigured;
async function ownerAccess(request, env) {
  if (await ownerAccount(env)) return ownerSession(request, env);
  const key = request.headers.get("X-Router-Integration-Key");
  return await keyConfigured(env) && typeof key === "string" && key.length >= 32 && key.length <= 256 &&
    equal(await digest(key), env.ROUTER_INTEGRATIONS_OWNER_KEY_SHA256);
}
function approvedSource(sources, endpoint) {
  return endpoint?.eligible && endpoint._url ?
    sources.find(s => s.endpoint_id === endpoint.id && s.source_url === endpointSource(endpoint._url)) : null;
}
const resourceBody = (provider, r) => provider === "github" ? { repository: r.repository } :
  { account_id: r.account_id, script_name: r.script_name };
const permittedActions = policy => policy?.actions || ["check"];
function validResult(provider, value, resource, action = "check") {
  if (!PROVIDER_ACTIONS[provider]?.includes(action)) return false;
  if (provider === "github" && action === "list_pull_requests") {
    return exact(value, ["repository", "pull_requests"]) && value.repository === resource.repository &&
      Array.isArray(value.pull_requests) && value.pull_requests.length <= 20 &&
      new Set(value.pull_requests.map(p => p?.number)).size === value.pull_requests.length &&
      value.pull_requests.every(p => exact(p, ["number", "title", "state", "draft", "url"]) &&
        Number.isSafeInteger(p.number) && p.number > 0 && p.state === "open" && typeof p.draft === "boolean" &&
        typeof p.title === "string" && p.title.length > 0 && [...p.title].length <= 200 &&
        ![...p.title].some(c => { const n = c.codePointAt(0); return n < 32 || (n >= 127 && n <= 159) || (n >= 8234 && n <= 8238) || (n >= 8294 && n <= 8297); }) &&
        p.url === `https://github.com/${resource.repository}/pull/${p.number}`);
  }
  if (provider === "github") {
    return exact(value, ["repository", "default_branch", "open_issues", "archived", "private"]) &&
      value.repository === resource.repository && typeof value.default_branch === "string" &&
      /^[A-Za-z0-9_.\/-]{1,255}$/.test(value.default_branch) && !value.default_branch.includes("..") &&
      !value.default_branch.startsWith("/") && !value.default_branch.startsWith("-") &&
      !value.default_branch.endsWith("/") && !value.default_branch.endsWith(".") && !value.default_branch.includes("//") &&
      !/[a-f0-9]{64}/i.test(value.default_branch) &&
      int(value.open_issues) && typeof value.archived === "boolean" && typeof value.private === "boolean";
  }
  return exact(value, ["worker", "deployment_id", "created_on", "versions"]) && value.worker === resource.script_name &&
    typeof value.deployment_id === "string" && UUID.test(value.deployment_id) &&
    typeof value.created_on === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)$/.test(value.created_on) &&
    Number.isFinite(Date.parse(value.created_on)) && int(value.versions);
}
function publicState(row, resource, unlocked, configured) {
  if (!unlocked) return { status: "locked" };
  if (!configured) return { status: "unconfigured" };
  if (!row) return { status: "disconnected", result: null, observed_at: 0 };
  let result = null;
  try { result = JSON.parse(row.result); } catch { /* Never surface stored error prose. */ }
  let status = row.status;
  if (status === "pending" && row.expires_at <= Date.now()) status = "error";
  if (status === "connected" && !validResult(row.provider, result, resource, row.action)) { status = "error"; result = null; }
  if (status === "connected" && Date.now() - row.observed_at > STALE) status = "stale";
  return { status, result: ["connected", "stale"].includes(status) ? result : null,
    observed_at: row.observed_at, resource_id: row.resource_id, action: row.action,
    error: status === "error" && row.error === "approval_required" ? "approval_required" : null };
}
async function currentRow(env, endpoint, source, provider) {
  if (!source?.providers[provider]) return null;
  const row = await q(env, "SELECT * FROM router_provider_checks WHERE endpoint_id=? AND provider=?", endpoint.id, provider).first();
  return row && row.binding === await digest(endpoint._url) && row.policy_hash === source.policy_hash &&
    source.providers[provider].resources.some(r => r.id === row.resource_id) &&
    permittedActions(source.providers[provider]).includes(row.action) ? row : null;
}
async function readJSON(request) {
  if (!request.headers.get("Content-Type")?.startsWith("application/json")) return { response: reply({ error: "Send JSON." }, 415) };
  const reader = request.body?.getReader(); if (!reader) return { response: reply({ error: "Send JSON." }, 400) };
  let size = 0; const chunks = [];
  while (true) {
    const { done, value } = await reader.read(); if (done) break;
    size += value.byteLength;
    if (size > BODY_LIMIT) { await reader.cancel(); return { response: reply({ error: "Provider request is too large." }, 413) }; }
    chunks.push(value);
  }
  const all = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.length; }
  try { return { data: JSON.parse(new TextDecoder().decode(all)) }; }
  catch { return { response: reply({ error: "Invalid JSON." }, 400) }; }
}
async function dispatch(env, endpoint, payload, request, deps) {
  try {
    // Recheck immediately before the side effect, not only after responding to the browser.
    const current = (await deps.integrationEndpoints()).find(e => e.id === endpoint.id);
    const { sources } = await registry(env), source = approvedSource(sources, current);
    if (!await deps.stillSignedIn(request, env) || !await ownerAccess(request, env) ||
        !source || current._url !== endpoint._url || !permittedActions(source.providers[payload.provider]).includes(payload.action) ||
        !source.providers[payload.provider]?.resources.some(r => r.id === payload.resource_id && JSON.stringify(resourceBody(payload.provider,r)) === JSON.stringify(payload.resource))) {
      await q(env, "UPDATE router_provider_checks SET status='error' WHERE request_id=? AND status='pending'", payload.request_id).run();
      return;
    }
    const response = await fetch(endpoint._url, { method: "POST", redirect: "manual",
      signal: AbortSignal.timeout(10000), headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    if (!response.ok) await q(env, `UPDATE router_provider_checks SET status='error'
      WHERE request_id=? AND status='pending'`, payload.request_id).run();
  } catch { /* Network uncertainty: keep pending to expiry, never automatically resend or log capabilities. */ }
}
export async function integrationsRoute(request, env, url, ctx, deps, endpoints) {
  // Consume bounded bodies before authorizing: a stalled body must not preserve a revoked session.
  const parsed = request.method === "POST" ? await readJSON(request) : null;
  if (parsed?.response) return parsed.response;
  if (!await deps.stillSignedIn(request, env)) return reply({ error:"Your session ended. Sign in again.", code:"session_ended" },401);
  endpoints = await deps.integrationEndpoints();
  await integrationsSchema(env);
  const { sources, error } = await registry(env), unlocked = await ownerAccess(request, env);
  if (url.pathname === "/api/integrations" && request.method === "GET") {
    if (!await ownerAccount(env) && request.headers.has("X-Router-Integration-Key") && !unlocked) return reply({ error: "Owner access key required." }, 403);
    const publicEndpoints = [];
    for (const [index, endpoint] of endpoints.entries()) {
      const source = approvedSource(sources, endpoint), integrations = {};
      for (const provider of Object.keys(PROVIDERS)) {
        const policy = source?.providers[provider], row = unlocked ? await currentRow(env, endpoint, source, provider) : null;
        const resource = policy?.resources.find(r => r.id === row?.resource_id);
        integrations[provider] = { ...publicState(row, resource, unlocked, !!policy),
          ...(unlocked && policy ? { resources: policy.resources.map(r => ({ id: r.id,
            label: provider === "github" ? r.repository : r.script_name })), actions: permittedActions(policy) } : {}) };
      }
      publicEndpoints.push({ id: endpoint.id, label: endpoint.id === "primary" ? "Primary workspace" : `Pool workspace ${index}`,
        eligible: endpoint.eligible, integrations });
    }
    return reply({ owner_unlocked: !!unlocked, activation_required: !await keyConfigured(env) || !sources.length,
      configuration_error: error, endpoints: publicEndpoints });
  }
  const match = url.pathname.match(/^\/api\/integrations\/(primary|[a-f0-9-]{36})\/(github|cloudflare)(?:\/(check|run))?$/);
  if (!match) return reply({ error: "Integration route not found. Provider checks replace Chat setup and self-verification." }, 404);
  if (!unlocked) return reply({ error: "Owner access key required. A shared Router password does not authorize provider access." }, 403);
  const [, endpointID, provider, action] = match, endpoint = endpoints.find(e => e.id === endpointID);
  if (!endpoint) return reply({ error: "Workspace not found." }, 404);
  if (request.method === "DELETE" && !action) {
    await q(env, "DELETE FROM router_provider_checks WHERE endpoint_id=? AND provider=?", endpointID, provider).run();
    return reply({ ok: true });
  }
  if (request.method !== "POST" || !["check", "run"].includes(action)) return reply({ error: "Integration route not found." }, 404);
  const source = approvedSource(sources, endpoint), policy = source?.providers[provider];
  if (!policy) return reply({ error: "Operator activation required: approve this exact source and resource scope first." }, 409);
  const resource = policy.resources.find(r => r.id === parsed.data?.resource_id);
  const operation = action === "check" ? "check" : parsed.data?.action;
  if (!exact(parsed.data, action === "check" ? ["resource_id"] : ["resource_id", "action"]) ||
      !resource || !permittedActions(policy).includes(operation))
    return reply({ error: "Select an approved resource and read action. Commands and custom tool input are not supported." }, 400);
  const allowedOrigin = url.origin === INTEGRATION_ORIGIN ||
    (env.CHAT_LOCAL_PREVIEW === "1" && /^http:\/\/localhost:\d+$/.test(url.origin));
  if (!allowedOrigin) return reply({ error: "Provider checks require the approved Router callback origin." }, 503);
  const now = Date.now(), id = crypto.randomUUID(), token = capability(), binding = await digest(endpoint._url);
  await q(env, `INSERT INTO router_provider_checks
    (endpoint_id,provider,request_id,binding,policy_hash,resource_id,callback_hash,status,requested_at,expires_at,action)
    VALUES(?,?,?,?,?,?,?,'pending',?,?,?) ON CONFLICT(endpoint_id,provider) DO UPDATE SET
    request_id=excluded.request_id,binding=excluded.binding,policy_hash=excluded.policy_hash,
    resource_id=excluded.resource_id,callback_hash=excluded.callback_hash,status='pending',action=excluded.action,
    requested_at=excluded.requested_at,expires_at=excluded.expires_at,observed_at=0,result=NULL,error=NULL
    WHERE router_provider_checks.status!='pending' OR router_provider_checks.expires_at<=excluded.requested_at
    OR router_provider_checks.binding!=excluded.binding OR router_provider_checks.policy_hash!=excluded.policy_hash`,
    endpointID, provider, id, binding, source.policy_hash, resource.id, await digest(token), now, now + TTL, operation).run();
  const claimed = await q(env, "SELECT request_id,resource_id,action FROM router_provider_checks WHERE endpoint_id=? AND provider=?", endpointID, provider).first();
  if (claimed?.request_id !== id && (claimed?.resource_id !== resource.id || claimed?.action !== operation))
    return reply({ error:"A different read is already pending for this provider. Wait for it to finish, then choose your next read." },409);
  if (claimed?.request_id === id) {
    const payload = { kind: "router.integration.request.v1", request_id: id, source_id: source.source_id,
      endpoint_id: endpointID, provider, resource_id: resource.id, resource: resourceBody(provider, resource), action: operation,
      requested_at: now, expires_at: now + TTL,
      callback_url: `${url.origin}/api/integrations/callback/${id}?token=${token}` };
    ctx.waitUntil(dispatch(env, endpoint, payload, request, deps));
  }
  return reply({ ok: true, status: "pending", coalesced: claimed?.request_id !== id }, 202);
}
export async function integrationCallback(request, env, url) {
  const id = url.pathname.slice("/api/integrations/callback/".length), token = url.searchParams.get("token");
  if (!UUID.test(id) || typeof token !== "string" || !HEX.test(token) || [...url.searchParams].length !== 1)
    return reply({ error: "Invalid provider callback capability." }, 401);
  await integrationsSchema(env);
  const row = await q(env, "SELECT * FROM router_provider_checks WHERE request_id=?", id).first();
  if (!row || !equal(await digest(token), row.callback_hash)) return reply({ error: "Invalid provider callback capability." }, 401);
  // Revalidate source binding, owner-key revocation and scope before even acknowledging a duplicate.
  const { sources } = await registry(env), destination = row.endpoint_id === "primary" ?
    await q(env, "SELECT url FROM router_chat_connection WHERE id=1").first() :
    await q(env, "SELECT url,enabled,status FROM addon_webhooks WHERE id=?", row.endpoint_id).first();
  const eligible = row.endpoint_id === "primary" || (destination?.enabled === 1 && destination?.status !== "unconfirmed");
  const source = sources.find(s => s.endpoint_id === row.endpoint_id && s.source_url === endpointSource(destination?.url));
  const resource = source?.providers[row.provider]?.resources.find(r => r.id === row.resource_id);
  if (!await keyConfigured(env) || !eligible || !resource || !permittedActions(source.providers[row.provider]).includes(row.action) || source.policy_hash !== row.policy_hash ||
      await digest(destination?.url || "") !== row.binding || row.expires_at <= Date.now())
    return reply({ error: "Provider callback expired or scope changed." }, 410);
  if (row.status !== "pending") return reply({ ok: true, duplicate: true });
  const parsed = await readJSON(request); if (parsed.response) return parsed.response;
  const data = parsed.data, now = Date.now();
  if (!exact(data, ["request_id", "source_id", "endpoint_id", "provider", "resource_id", "action", "status", "observed_at", "result", "error"]) ||
      data.request_id !== id || data.source_id !== source.source_id || data.endpoint_id !== row.endpoint_id ||
      data.provider !== row.provider || data.resource_id !== row.resource_id || data.action !== row.action || !int(data.observed_at) ||
      data.observed_at < row.requested_at - 10000 || data.observed_at > now + 10000 ||
      (data.status === "connected" ? data.error !== null || !validResult(row.provider, data.result, resource, row.action) :
        data.status !== "error" || data.result !== null || !["provider_unavailable", "approval_required"].includes(data.error)))
    return reply({ error: "Invalid typed provider result." }, 400);
  const privateValues = [token, ...new URL(destination.url).searchParams.values()].filter(Boolean);
  if (data.status === "connected" && privateValues.some(value => JSON.stringify(data.result).includes(value)))
    return reply({ error: "Provider result contains private connection data." }, 400);
  await q(env, `UPDATE router_provider_checks SET status=?,observed_at=?,result=?,error=?
    WHERE request_id=? AND callback_hash=? AND status='pending' AND expires_at>?`,
    data.status, data.observed_at, data.result ? JSON.stringify(data.result) : null, data.error, id, row.callback_hash, now).run();
  return reply({ ok: true });
}

// File reads use the existing source registry without widening any bridge action.
// Standard Router chats only use the primary source; pool endpoints gain no access.
export async function githubFileScope(env) {
  const { sources, error } = await registry(env);
  if (error) return null;
  const exists = await q(env, "SELECT name FROM sqlite_master WHERE type='table' AND name='router_chat_connection'").first();
  const endpoint = exists ? await q(env, "SELECT url FROM router_chat_connection WHERE id=1").first() : null;
  const source = sources.find(s => s.endpoint_id === "primary" && s.source_url === endpointSource(endpoint?.url));
  if (!source?.providers.github) return null;
  return { binding: await digest(endpoint.url), policy_hash: source.policy_hash,
    repositories: source.providers.github.resources.map(r => r.repository) };
}
