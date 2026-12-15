// Native OAuth stays at Viktor. Router stores only allowlisted authorization links.
export const PROVIDERS = Object.freeze({ github: "GitHub", cloudflare: "Cloudflare MCP" });
const q = (env, sql, ...args) => env.DB.prepare(sql).bind(...args);
const reply = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
});
const migrated = new WeakSet();
export async function integrationsSchema(env) {
  if (migrated.has(env.DB)) return;
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS router_workspace_integrations (
      endpoint_id TEXT NOT NULL, provider TEXT NOT NULL CHECK(provider IN ('github','cloudflare')),
      status TEXT NOT NULL DEFAULT 'disconnected', setup_url TEXT NOT NULL DEFAULT '',
      account_label TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (endpoint_id, provider))`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS router_integration_sources (
      job_id TEXT PRIMARY KEY, endpoint_id TEXT NOT NULL, connection_hash TEXT NOT NULL)`),
    // A generation binds a setup reply to its exact endpoint and one-message capability.
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS router_integration_requests (
      endpoint_id TEXT NOT NULL, provider TEXT NOT NULL, job_id TEXT NOT NULL,
      connection_hash TEXT NOT NULL, PRIMARY KEY(endpoint_id, provider))`),
  ]);
  migrated.add(env.DB);
}
export function validatedSetupURL(provider, value) {
  if (!Object.hasOwn(PROVIDERS, provider) || typeof value !== "string" || value.length > 8192 ||
      /[\s\\]/u.test(value) || [...value].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
      /%0[ad]/i.test(value)) return "";
  try {
    if (/\[private/i.test(decodeURIComponent(value))) return "";
    const u = new URL(value);
    if (u.protocol !== "https:" || u.username || u.password || u.port || u.hash ||
        [...u.searchParams.keys()].some(k => /token|secret|hash/i.test(k) || /^(?:code|auth_code|authorization_code)$/i.test(k)) ||
        /\/api\/(?:chat|billing)\/callback\/|\b[a-f0-9]{64}\b/i.test(decodeURIComponent(value))) return "";
    const redirects = u.searchParams.getAll("redirect_uri");
    if (redirects.length > 1) return "";
    if (redirects.length) {
      const r = new URL(redirects[0]);
      if (r.protocol !== "https:" || r.hostname !== "api.viktor.com" || r.port ||
          r.username || r.password || r.hash || !redirects[0].startsWith("https://api.viktor.com/") ||
          [...r.searchParams.keys()].some(k => /token|secret|hash/i.test(k) || /^(?:code|auth_code|authorization_code)$/i.test(k))) return "";
    }
    if (provider === "github") {
      if (u.hostname !== "github.com") return "";
      const oauth = ["/login/oauth/select_account", "/login/oauth/authorize"].includes(u.pathname);
      if (!((oauth && redirects.length === 1) || u.pathname.startsWith("/apps/"))) return "";
    } else if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+cloudflare\.com$/.test(u.hostname)) return "";
    return u.href;
  } catch { return ""; }
}
export function extractIntegrationResult(provider, text, status = "done") {
  if (status !== "done" || typeof text !== "string") return { status: "error", setup_url: "" };
  // Structured confirmation avoids interpreting "not connected" as success.
  try {
    const data = JSON.parse(text);
    if (data && data.status === "connected" && Object.keys(data).every(k => k === "status"))
      return { status: "connected", setup_url: "" };
  } catch { /* Native tools can also return a plain authorization link. */ }
  for (const candidate of text.match(/https:\/\/[^\s<>"'`]+/g) || []) {
    const setup_url = validatedSetupURL(provider, candidate.replace(/[),.;\]}]+$/, ""));
    if (setup_url) return { status: "link_ready", setup_url };
  }
  return { status: "error", setup_url: "" };
}
export const setupPrompt = provider => `Initiate Viktor.com's native ${PROVIDERS[provider]} ${provider === "cloudflare" ? "MCP OAuth" : "OAuth/App"} setup for this workspace. Use your native integration setup tools. Return the authorization URL, or exactly {"status":"connected"} only if already connected. Do not implement OAuth yourself, ask for keys, or return credentials, webhook links, callback URLs, tokens, or secrets. Router does not handle OAuth or store credentials.`;
export async function resetEndpointIntegrations(env, endpoint) {
  await integrationsSchema(env);
  await env.DB.batch([
    q(env, "DELETE FROM router_workspace_integrations WHERE endpoint_id = ?", endpoint),
    q(env, "DELETE FROM router_integration_requests WHERE endpoint_id = ?", endpoint),
    q(env, "DELETE FROM router_integration_sources WHERE endpoint_id = ?", endpoint),
  ]);
}
export const integrationMessage = result => result.status === "connected" ?
  "Viktor confirmed this workspace integration is already connected." : result.status === "link_ready" ?
  "Your secure authorization link is ready. Approve on Viktor.com's provider screen, then verify below." :
  "No approved authorization link was returned. Open Settings → Integrations to try again.";
export function integrationStatements(env, endpoint, provider, result, jobID, now, messageID = null) {
  return [q(env, `UPDATE router_workspace_integrations SET status = ?, setup_url = ?, account_label = '', updated_at = ?
    WHERE endpoint_id = ? AND provider = ? AND EXISTS (SELECT 1 FROM router_integration_requests
      WHERE endpoint_id = ? AND provider = ? AND job_id = ?)
      AND (? IS NULL OR EXISTS (SELECT 1 FROM workspace_chat_messages WHERE id = ?))`,
    result.status, result.setup_url, now, endpoint, provider, endpoint, provider, jobID, messageID, messageID)];
}
const fingerprint = async text => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",
  new TextEncoder().encode(text || ""))), b => b.toString(16).padStart(2,"0")).join("");
export async function integrationCapabilityLine(env, endpoint, destination) {
  await integrationsSchema(env);
  const rows = (await q(env, `SELECT i.provider FROM router_workspace_integrations i JOIN router_integration_requests r
    ON r.endpoint_id = i.endpoint_id AND r.provider = i.provider
    WHERE i.endpoint_id = ? AND i.status = 'connected' AND r.connection_hash = ? ORDER BY i.provider DESC`,
    endpoint, await fingerprint(destination)).all()).results;
  const names = rows.map(r => PROVIDERS[r.provider]).filter(Boolean);
  return names.length ? `Workspace integrations active: ${names.join(", ")}.` : "";
}
function publicState(row, provider) {
  const status = ["pending","link_ready","connected","error"].includes(row?.status) ? row.status : "disconnected";
  const setup_url = status === "link_ready" ? validatedSetupURL(provider, row?.setup_url) : "";
  return { status: status === "link_ready" && !setup_url ? "error" : status, setup_url,
    // No untrusted callback prose/account metadata is persisted or returned.
    account_label: "", updated_at: Number.isSafeInteger(row?.updated_at) ? row.updated_at : 0,
    ...(/^[a-f0-9-]{36}$/.test(row?.chat_id || "") ? {chat_id:row.chat_id} : {}) };
}
export async function integrationsRoute(request, env, url, ctx, deps, endpoints) {
  await integrationsSchema(env);
  const method = request.method;
  if (url.pathname === "/api/integrations" && method === "GET") {
    const rows = (await env.DB.prepare(`SELECT i.endpoint_id, i.provider, i.status, i.setup_url, i.updated_at,
      (SELECT r.connection_hash FROM router_integration_requests r WHERE r.endpoint_id = i.endpoint_id AND r.provider = i.provider) AS binding,
      (SELECT j.expires_at FROM router_integration_requests r JOIN workspace_chat_jobs j ON j.id = r.job_id
        WHERE r.endpoint_id = i.endpoint_id AND r.provider = i.provider) AS expires_at,
      (SELECT j.chat_id FROM router_integration_requests r JOIN workspace_chat_jobs j ON j.id = r.job_id
        WHERE r.endpoint_id = i.endpoint_id AND r.provider = i.provider) AS chat_id FROM router_workspace_integrations i`).all()).results;
    const publicEndpoints = [];
    for (const [i, e] of endpoints.entries()) {
      const binding = await fingerprint(e._url);
      publicEndpoints.push({
        id: e.id, kind: e.kind, label: e.id === "primary" ? "Primary workspace" : `Pool workspace ${i}`,
        masked: "Private link", configured: e.configured, enabled: e.enabled, eligible: e.eligible,
        integrations: Object.fromEntries(Object.keys(PROVIDERS).map(provider => {
          const row = rows.find(r => r.endpoint_id === e.id && r.provider === provider);
          const current = row?.binding === binding ? row : null;
          return [provider, publicState(current?.status === "pending" && current.expires_at <= Date.now() ?
            {...current, status:"error", setup_url:""} : current, provider)];
        })),
      });
    }
    return reply({ endpoints:publicEndpoints });
  }
  const match = url.pathname.match(/^\/api\/integrations\/(primary|[a-f0-9-]{36})\/(github|cloudflare)(?:\/(connect|verify))?$/);
  if (!match) return reply({ error: "Integration not found." }, 404);
  const [, endpointID, provider, action] = match, endpoint = endpoints.find(e => e.id === endpointID);
  if (!endpoint) return reply({ error: "Workspace not found." }, 404);
  if (method === "DELETE" && !action) {
    await env.DB.batch([
      q(env, "DELETE FROM router_workspace_integrations WHERE endpoint_id = ? AND provider = ?", endpointID, provider),
      q(env, "DELETE FROM router_integration_requests WHERE endpoint_id = ? AND provider = ?", endpointID, provider),
      q(env, "DELETE FROM router_integration_sources WHERE endpoint_id = ?", endpointID),
    ]);
    return reply({ ok: true, integration: publicState(null, provider) });
  }
  if (method !== "POST" || !action) return reply({ error: "Integration not found." }, 404);
  if (!endpoint.eligible || !endpoint._url) return reply({ error: "Connect and enable a confirmed workspace endpoint first." }, 409);
  let row = await q(env, "SELECT * FROM router_workspace_integrations WHERE endpoint_id = ? AND provider = ?", endpointID, provider).first();
  const generation = await q(env, "SELECT connection_hash FROM router_integration_requests WHERE endpoint_id = ? AND provider = ?", endpointID, provider).first();
  if (generation?.connection_hash !== await fingerprint(endpoint._url)) row = null;
  if (action === "verify") {
    // Explicit owner attestation, not a fabricated remote OAuth status check.
    if (!["link_ready","connected"].includes(publicState(row, provider).status))
      return reply({ error: "Get an authorization link and approve it before verifying." }, 409);
    await q(env, `UPDATE router_workspace_integrations SET status = 'connected', setup_url = '', updated_at = ?
      WHERE endpoint_id = ? AND provider = ? AND status IN ('link_ready','connected')`,
      Date.now(), endpointID, provider).run();
    return reply({ ok: true, integration: publicState({ status:"connected", updated_at:Date.now() }, provider) });
  }
  if (row?.status === "connected") return reply({ ok: true, integration: publicState(row, provider) });
  const origin = deps.chat.callbackOrigin(url, env);
  if (!origin) return reply({ error: "Setup requires this site's HTTPS callback address." }, 503);
  const result = await deps.chat.startIntegrationSetup(env, ctx, endpoint, provider, origin);
  return reply({ ok: true, ...result }, 202);
}
