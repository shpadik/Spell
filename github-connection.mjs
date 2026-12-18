// Owner-approved GitHub App connection. Credentials never leave this module.
import { ownerSession, ownerPolicy } from "./owner-account.mjs";

const API = "https://api.github.com", MAX_JSON = 262144, MAX_FILE = 65536;
const UUID = /^[a-f0-9-]{36}$/, SHA = /^[a-f0-9]{40}$/;
const q = (env, sql, ...args) => env.DB.prepare(sql).bind(...args);
export const githubHash = async value => [...new Uint8Array(await crypto.subtle.digest("SHA-256",
  new TextEncoder().encode(value)))].map(n => n.toString(16).padStart(2, "0")).join("");
const random = () => [...crypto.getRandomValues(new Uint8Array(32))].map(n => n.toString(16).padStart(2, "0")).join("");
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const exact = (value, keys) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const positive = value => Number.isSafeInteger(value) && value > 0;
const reply = (value, status = 200) => Response.json(value, { status,
  headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" } });
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").split("=")[0];
const encode = value => b64url(new TextEncoder().encode(JSON.stringify(value)));

export async function githubSchema(env) {
  // V2 never consumes the earlier per-chat preview grants.
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS router_github_destination_policy (
      generation TEXT PRIMARY KEY, destination_mode TEXT NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS router_github_policy (
      generation TEXT PRIMARY KEY, repository_mode TEXT NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS router_github_approvals (
      id TEXT PRIMARY KEY, generation TEXT NOT NULL, session_hash TEXT NOT NULL,
      destination_id TEXT NOT NULL, destination_hash TEXT NOT NULL,
      request TEXT NOT NULL, expires_at INTEGER NOT NULL, state TEXT NOT NULL, result TEXT NOT NULL DEFAULT '')`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS router_github_app_connection (
      id INTEGER PRIMARY KEY CHECK(id=1), config_hash TEXT NOT NULL, generation TEXT NOT NULL,
      installation_id TEXT NOT NULL, repositories TEXT NOT NULL, destinations TEXT NOT NULL,
      account TEXT NOT NULL, manage_url TEXT NOT NULL, connected_at INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS router_github_app_setup (
      id INTEGER PRIMARY KEY CHECK(id=1), state_hash TEXT NOT NULL, session_hash TEXT NOT NULL,
      config_hash TEXT NOT NULL, origin TEXT NOT NULL, expires_at INTEGER NOT NULL,
      candidate TEXT NOT NULL DEFAULT '')`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS router_github_turns (
      job_id TEXT PRIMARY KEY, generation TEXT NOT NULL, destination_id TEXT NOT NULL,
      destination_hash TEXT NOT NULL, session_hash TEXT NOT NULL, expires_at INTEGER NOT NULL,
      round INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0,
      phase TEXT NOT NULL DEFAULT 'waiting', disclosed INTEGER NOT NULL DEFAULT 0)`),
  ]);
  await q(env, "INSERT OR IGNORE INTO router_github_app_connection VALUES (1,'',?,'','[]','[]','','',0)", crypto.randomUUID()).run();
  if (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='workspace_chat_jobs'").first())
    await q(env, `DELETE FROM router_github_turns WHERE expires_at<? AND NOT EXISTS
      (SELECT 1 FROM workspace_chat_jobs WHERE id=router_github_turns.job_id AND status IN ('sending','waiting'))`,
    Date.now() - 604800000).run();
}
export async function githubSessionHash(request) {
  const token = (request.headers.get("Cookie") || "").split(";").map(s => s.trim())
    .find(s => s.startsWith("vr_session="))?.slice(11);
  return /^[a-f0-9]{64}$/.test(token || "") ? githubHash(token) : "";
}
export async function githubSessionActive(env, hash) {
  if (!/^[a-f0-9]{64}$/.test(hash || "")) return false;
  return !!await q(env, `SELECT id FROM router_auth WHERE id=1 AND owner_email IS NOT NULL AND
    (session_hash=? AND expires_at>? OR EXISTS
      (SELECT 1 FROM router_sessions WHERE session_hash=? AND expires_at>?))`, hash, Date.now(), hash, Date.now()).first();
}
async function config(env) {
  // Never accept this credential in an HTTP body, browser form or model request.
  if (env.ROUTER_GITHUB_TOKEN) {
    const access = env.ROUTER_GITHUB_TOKEN;
    if (typeof access !== "string" || !/^github_pat_[A-Za-z0-9_]{20,240}$/.test(access)) return null;
    return { kind: "token", access, hash: await githubHash(JSON.stringify([access, await ownerPolicy(env)])) };
  }
  const app = env.ROUTER_GITHUB_APP_ID, key = env.ROUTER_GITHUB_PRIVATE_KEY, slug = env.ROUTER_GITHUB_APP_SLUG || "",
    pin = env.ROUTER_GITHUB_INSTALLATION_ID || "";
  if (!/^[1-9]\d{0,14}$/.test(app || "") || typeof key !== "string" || key.length > 16384) return null;
  const pem = key.trim(), begin = "-----BEGIN PRIVATE KEY-----", end = "-----END PRIVATE KEY-----";
  if (!pem.startsWith(begin) || !pem.endsWith(end) ||
      !/^[A-Za-z0-9+/=\r\n]+$/.test(pem.slice(begin.length, -end.length)) ||
      (slug && !/^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/.test(slug)) ||
      (pin && !/^[1-9]\d{0,14}$/.test(pin))) return null;
  return { app, key, slug, pin, hash: await githubHash(JSON.stringify([app, key, slug, pin, await ownerPolicy(env)])) };
}
async function boundedJSON(response, max = MAX_JSON) {
  if (!response.ok) fail("GitHub access could not be verified. Check the App installation and selected repositories.", 502);
  const reader = response.body?.getReader(); if (!reader) fail("A JSON response is required.", 400);
  const chunks = []; let size = 0;
  while (true) {
    const { done, value } = await reader.read(); if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel(); fail("The response exceeds the supported size.", 413); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { fail("Invalid JSON.", 400); }
}
async function body(request) {
  if (!request.headers.get("Content-Type")?.startsWith("application/json")) fail("Send JSON.", 415);
  return boundedJSON(new Response(request.body), 16384);
}
async function jwt(c) {
  const raw = atob(c.key.replace(/-----[^-]+-----|\s/g, ""));
  const key = await crypto.subtle.importKey("pkcs8", Uint8Array.from(raw, ch => ch.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const now = Math.floor(Date.now() / 1000), unsigned = encode({ alg: "RS256", typ: "JWT" }) + "." +
    encode({ iat: now - 60, exp: now + 540, iss: c.app });
  return unsigned + "." + b64url(new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key,
    new TextEncoder().encode(unsigned))));
}
export async function githubAPI(path, token, data, guard = async () => {}, method) {
  await guard();
  const response = await fetch(API + path, {
    method: method || (data ? "POST" : "GET"), redirect: "manual", signal: AbortSignal.timeout(10000),
    headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "ViktorRouter",
      ...(data ? { "Content-Type": "application/json" } : {}) },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
  const result = await boundedJSON(response); await guard(); return result;
}
async function installation(c, id, guard) {
  if (!/^[1-9]\d{0,14}$/.test(id || "")) fail("Choose a GitHub App installation.", 400);
  if (c.pin && c.pin !== id) fail("This is not the operator-pinned GitHub installation.", 403);
  const signed = await jwt(c), info = await githubAPI("/app/installations/" + id, signed, undefined, guard);
  if (String(info.id) !== id || String(info.app_id) !== c.app || info.repository_selection !== "selected" ||
      info.suspended_at !== null || !exact(info.permissions, ["contents", "metadata"]) ||
      info.permissions.contents !== "read" || info.permissions.metadata !== "read" ||
      !/^[A-Za-z0-9-]{1,100}$/.test(info.account?.login || "") || !["User", "Organization"].includes(info.account?.type))
    fail("Use an unsuspended App with selected repositories and only Contents/Metadata read permissions.", 403);
  return { signed, account: info.account.login, manage_url: info.account.type === "Organization" ?
    `https://github.com/organizations/${info.account.login}/settings/installations/${id}` :
    `https://github.com/settings/installations/${id}` };
}
async function token(c, id, signed, repositoryID, guard) {
  const value = await githubAPI(`/app/installations/${id}/access_tokens`, signed, {
    permissions: { contents: "read", metadata: "read" }, ...(repositoryID ? { repository_ids: [repositoryID] } : {}),
  }, guard);
  if (typeof value.token !== "string" || value.token.length < 10 || value.token.length > 1024 ||
      !Number.isFinite(Date.parse(value.expires_at)) || Date.parse(value.expires_at) <= Date.now())
    fail("GitHub did not issue a usable installation token.", 502);
  return value.token;
}
export function validRef(ref) {
  return typeof ref === "string" && /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$/.test(ref) &&
    !ref.includes("..") && !ref.includes("//") && !ref.endsWith("/") && !ref.endsWith(".");
}
export function validPath(path, root = false) {
  return (root && path === "") || (typeof path === "string" && path.length > 0 && path.length <= 500 &&
    !/[\\%?#\u0000-\u001f\u007f]/u.test(path) && path.split("/").length <= 20 &&
    path.split("/").every(part => part && part !== "." && part !== ".."));
}
async function discover(c, id, guard) {
  if (c.kind === "token") {
    const user = await githubAPI("/user", c.access, undefined, guard);
    if (!positive(user.id) || !/^[A-Za-z0-9-]{1,100}$/.test(user.login || "")) fail("Cannot verify GitHub credential owner.", 403);
    const repos = await githubAPI("/user/repos?per_page=100&sort=full_name", c.access, undefined, guard);
    if (!Array.isArray(repos) || !repos.length || repos.length >= 100 ||
        repos.some(repo => !positive(repo.id) || !/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(repo.full_name || "") ||
          !validRef(repo.default_branch)) || new Set(repos.map(repo => repo.id)).size !== repos.length)
      fail("Use a fine-grained credential with 1–99 accessible repositories; larger inventories are blocked, never silently truncated.", 403);
    return { generation: crypto.randomUUID(), installation_id: "token", account: user.login,
      manage_url: "https://github.com/settings/personal-access-tokens",
      repositories: repos.map(({ id, full_name, default_branch }) => ({ id, full_name, default_branch })) };
  }
  const info = await installation(c, id, guard), access = await token(c, id, info.signed, undefined, guard);
  const list = await githubAPI("/installation/repositories?per_page=100", access, undefined, guard);
  if (!positive(list.total_count) || list.total_count > 100 || !Array.isArray(list.repositories) ||
      list.repositories.length !== list.total_count || list.repositories.some(repo => !positive(repo.id) ||
        !/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(repo.full_name || "") || !validRef(repo.default_branch)) ||
      new Set(list.repositories.map(repo => repo.id)).size !== list.total_count)
    fail("Select between 1 and 100 repositories in the GitHub App installation.", 403);
  return { generation: crypto.randomUUID(), installation_id: id, account: info.account, manage_url: info.manage_url,
    repositories: list.repositories.map(({ id, full_name, default_branch }) => ({ id, full_name, default_branch })) };
}
function destinationURL(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "api.viktor.com" && !url.port && !url.username && !url.password &&
      !url.hash && /^\/api\/triggers\/in\/webhook\/[A-Za-z0-9_-]+\/?$/.test(url.pathname) &&
      url.searchParams.getAll("token").length === 1 && !!url.searchParams.get("token") &&
      [...url.searchParams.keys()].every(key => key === "token") ? url : null;
  } catch { return null; }
}
export async function githubDestinations(env) {
  const tables = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).results.map(row => row.name);
  const primary = tables.includes("router_chat_connection") ?
    await q(env, "SELECT url FROM router_chat_connection WHERE id=1").first() : null;
  const addons = tables.includes("addon_webhooks") ? (await env.DB.prepare("SELECT id,url,label,enabled,status FROM addon_webhooks").all()).results : [];
  const rows = [{ id: "primary", url: primary?.url, label: "Viktor chat connection", enabled: true, status: "ready" }, ...addons];
  const destinations = [];
  for (const row of rows) {
    if (!row.url) continue;
    const parsed = destinationURL(row.url);
    destinations.push({ id: row.id, label: row.id === "primary" ? row.label : `Pool endpoint ${destinations.length}`,
      source: parsed ? parsed.origin + parsed.pathname : "Unsupported destination",
      binding: await githubHash(row.url), eligible: !!parsed && !!row.enabled && row.status !== "unconfirmed", _url: row.url });
  }
  return destinations;
}
export async function githubConnection(env) {
  const c = await config(env); if (!c) return null;
  await githubSchema(env);
  const row = await q(env, "SELECT * FROM router_github_app_connection WHERE id=1").first();
  const policy = await q(env, "SELECT repository_mode FROM router_github_policy WHERE generation=?", row.generation).first();
  const destinationPolicy = await q(env, "SELECT destination_mode FROM router_github_destination_policy WHERE generation=?", row.generation).first();
  return c && row.config_hash === c.hash ? { ...row, destination_mode: destinationPolicy?.destination_mode || "selected", repository_mode: policy?.repository_mode || "selected",
    repositories: JSON.parse(row.repositories), destinations: JSON.parse(row.destinations), config: c } : null;
}
// One policy decision for chat delivery, status and owner-reviewed coding.
// Automatic scope follows eligible endpoints, but each turn/approval still pins
// its exact ID and URL hash. Existing generations without a policy stay exact.
export function githubDestinationAllowed(connection, target) {
  return !!connection && !!target?.eligible && (connection.destination_mode === "all_eligible" ||
    connection.destinations.some(row => row.id === target.id && row.binding === target.binding));
}
export async function githubScope(env, destination) {
  const connection = await githubConnection(env); if (!connection) return null;
  const target = (await githubDestinations(env)).find(row => row._url === destination && row.eligible);
  return githubDestinationAllowed(connection, target) ?
    { ...connection, target } : null;
}
async function candidateFor(env, c, session) {
  const row = await q(env, "SELECT * FROM router_github_app_setup WHERE id=1").first();
  return row && row.config_hash === c?.hash && row.session_hash === session && row.expires_at > Date.now() && row.candidate ?
    JSON.parse(row.candidate) : null;
}
const publicRepositories = repos => repos.map(({ id, full_name }) => ({ id, full_name }));
async function status(request, env, c) {
  const connection = await githubConnection(env), candidate = await candidateFor(env, c, await githubSessionHash(request));
  const destinations = (await githubDestinations(env)).map(({ _url, ...row }) => ({ ...row,
    trusted: githubDestinationAllowed(connection, row) }));
  return reply({ configured: !!c, credential_kind: c?.kind || "app",
    destination_mode: connection?.destination_mode || "selected",
    repository_mode: connection?.repository_mode || "selected", coding_enabled: c?.kind === "token",
    test_runner_configured: !!env.ROUTER_GITHUB_TEST_RUNNER,
    installation_ready: c?.kind === "token" || /^[1-9]\\d{0,14}$/.test(env.ROUTER_GITHUB_INSTALLATION_ID || ""),
    connected: !!connection, account: connection?.account || "", manage_url: connection?.manage_url || "",
    repositories: publicRepositories(connection?.repositories || []), destinations,
    candidate: candidate ? { ...candidate, repositories: publicRepositories(candidate.repositories) } : null,
    setup_required: c ? [] : ["Recommended for one owner: fine-grained ROUTER_GITHUB_TOKEN Worker secret", "Alternative: existing read-only App ID, PKCS#8 private key and App slug"] });
}
async function storeCandidate(request, env, c, candidate, pending) {
  if (!await ownerSession(request, env) || (await config(env))?.hash !== c.hash) fail("Owner session changed. Sign in again.", 403);
  const result = await q(env, `UPDATE router_github_app_setup SET state_hash='',candidate=?
    WHERE id=1 AND state_hash=? AND session_hash=? AND config_hash=? AND origin=? AND expires_at=?
    AND expires_at>? AND candidate=''`, JSON.stringify(candidate), pending.state_hash,
  pending.session_hash, c.hash, pending.origin, pending.expires_at, Date.now()).run();
  if (!result.meta?.changes) fail("GitHub setup was cancelled. Start again.", 409);
}
async function start(request, env, c, url) {
  if (!c.slug) fail("The operator must configure ROUTER_GITHUB_APP_SLUG and the App setup URL first.", 503);
  const state = random();
  await q(env, `INSERT INTO router_github_app_setup VALUES (1,?,?,?,?,?,'')
    ON CONFLICT(id) DO UPDATE SET state_hash=excluded.state_hash,session_hash=excluded.session_hash,
      config_hash=excluded.config_hash,origin=excluded.origin,expires_at=excluded.expires_at,candidate=''`,
  await githubHash(state), await githubSessionHash(request), c.hash, url.origin, Date.now() + 600000).run();
  return reply({ authorization_url: `https://github.com/apps/${c.slug}/installations/new?state=${state}` });
}
async function setupCallback(request, env, c, url) {
  const state = url.searchParams.get("state"), id = url.searchParams.get("installation_id"),
    pending = await q(env, "SELECT * FROM router_github_app_setup WHERE id=1").first();
  if (!/^[a-f0-9]{64}$/.test(state || "") || !pending || pending.state_hash !== await githubHash(state) ||
      pending.session_hash !== await githubSessionHash(request) || pending.config_hash !== c.hash ||
      pending.origin !== url.origin || pending.expires_at <= Date.now()) fail("The GitHub setup link expired. Start again in Connections.", 403);
  const claim = random();
  const claimed = await q(env, "UPDATE router_github_app_setup SET state_hash=? WHERE id=1 AND state_hash=?", claim, pending.state_hash).run();
  if (!claimed.meta?.changes) fail("This GitHub setup link was already used.", 409);
  pending.state_hash = claim;
  const guard = async () => {
    const current = await q(env, "SELECT * FROM router_github_app_setup WHERE id=1").first();
    if (!current || current.state_hash !== claim || current.candidate || current.session_hash !== pending.session_hash || current.config_hash !== c.hash ||
        current.expires_at !== pending.expires_at || !await ownerSession(request, env)) fail("GitHub setup was cancelled.", 403);
  };
  const candidate = await discover(c, id, guard); await guard();
  await storeCandidate(request, env, c, candidate, pending);
  return new Response(null, { status: 303, headers: { Location: "/?github=review#settings", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}
async function connect(request, env, c, data) {
  const mode = data?.repository_mode || "selected";
  const destinationMode = Object.hasOwn(data || {}, "destination_mode") ? data.destination_mode : "selected";
  if (!["selected", "all_eligible"].includes(destinationMode) || !["selected", "all"].includes(mode) || (mode === "all" && c.kind !== "token") ||
      !exact(data, ["candidate_generation", "repository_ids", "destinations", "share_with_models",
        ...(Object.hasOwn(data || {}, "repository_mode") ? ["repository_mode"] : []),
        ...(Object.hasOwn(data || {}, "destination_mode") ? ["destination_mode"] : [])]) ||
      data.share_with_models !== true || !UUID.test(data.candidate_generation || "") ||
      !Array.isArray(data.repository_ids) || !data.repository_ids.length || data.repository_ids.length > 100 ||
      data.repository_ids.some(id => !positive(id)) || new Set(data.repository_ids).size !== data.repository_ids.length ||
      !Array.isArray(data.destinations) || data.destinations.length > 50 ||
      (destinationMode === "selected" ? !data.destinations.length : data.destinations.length !== 0))
    fail("Review repositories and trusted destinations, then explicitly approve sharing requested code with their models.");
  const candidate = await candidateFor(env, c, await githubSessionHash(request));
  if (!candidate || candidate.generation !== data.candidate_generation) fail("Review the selected GitHub repositories again.", 409);
  const guard = async () => {
    if (!await ownerSession(request, env) || (await candidateFor(env, c, await githubSessionHash(request)))?.generation !== candidate.generation ||
        (await config(env))?.hash !== c.hash) fail("The connection review changed. Start again.", 409);
  };
  const fresh = await discover(c, candidate.installation_id, guard), all = await githubDestinations(env);
  const repositories = data.repository_ids.map(id => {
    const repo = fresh.repositories.find(row => row.id === id), reviewed = candidate.repositories.find(row => row.id === id);
    if (!repo || !reviewed || repo.full_name !== reviewed.full_name) fail("Repository selection changed. Review again.", 409);
    return repo;
  });
  if (mode === "all" && (repositories.length !== fresh.repositories.length ||
      repositories.some(repo => !candidate.repositories.some(item => item.id === repo.id))))
    fail("All-repository inventory changed during review. Refresh and review again.", 409);
  const destinations = data.destinations.map(item => {
    if (!exact(item, ["id", "binding"])) fail("Choose saved trusted destinations.");
    const target = all.find(row => row.id === item.id && row.binding === item.binding && row.eligible);
    if (!target) fail("A destination changed or is not eligible. Review again.", 409);
    return { id: target.id, binding: target.binding };
  });
  if (new Set(destinations.map(row => row.id)).size !== destinations.length) fail("Choose each destination only once.");
  await guard();
  // Candidate consumption and connection replacement are atomic. Disconnect
  // removes the candidate, so an in-flight review cannot reconnect behind it.
  const generation = crypto.randomUUID();
  const result = await env.DB.batch([
    q(env, `UPDATE router_github_app_connection SET config_hash=?,generation=?,installation_id=?,repositories=?,
      destinations=?,account=?,manage_url=?,connected_at=? WHERE id=1 AND EXISTS
      (SELECT 1 FROM router_github_app_setup WHERE id=1 AND candidate=? AND session_hash=?
        AND config_hash=? AND expires_at>((julianday('now')-2440587.5)*86400000))
      AND EXISTS (SELECT 1 FROM router_auth WHERE id=1 AND owner_email IS NOT NULL AND
        (session_hash=? AND expires_at>((julianday('now')-2440587.5)*86400000) OR EXISTS
          (SELECT 1 FROM router_sessions WHERE session_hash=?
            AND expires_at>((julianday('now')-2440587.5)*86400000))))`,
    c.hash, generation, candidate.installation_id, JSON.stringify(repositories), JSON.stringify(destinations),
    fresh.account, fresh.manage_url, Date.now(), JSON.stringify(candidate), await githubSessionHash(request),
    c.hash, await githubSessionHash(request), await githubSessionHash(request)),
    q(env, "INSERT INTO router_github_policy SELECT generation,? FROM router_github_app_connection WHERE generation=?", mode, generation),
    q(env, "INSERT INTO router_github_destination_policy SELECT generation,? FROM router_github_app_connection WHERE generation=?", destinationMode, generation),
    q(env, "DELETE FROM router_github_app_setup WHERE id=1 AND candidate=?", JSON.stringify(candidate)),
  ]);
  if (!result[0].meta?.changes) fail("GitHub setup was cancelled. Review again.", 409);
  return reply({ ok: true });
}
export async function githubConnectionRoute(request, env, url) {
  try {
    const data = request.method === "POST" ? await body(request) : null;
    if (!await ownerSession(request, env)) return reply({ error: "Private owner sign-in required." }, 403);
    await githubSchema(env);
    const c = await config(env), route = request.method + " " + url.pathname;
    if (url.pathname.startsWith("/api/github/approvals")) {
      const { githubOwnerActions } = await import("./github-coding.mjs");
      return await githubOwnerActions(request, env, url, data);
    }
    if (route === "GET /api/github") return await status(request, env, c);
    if (route === "DELETE /api/github") {
      await env.DB.batch([
        q(env, "UPDATE router_github_app_connection SET config_hash='',generation=?,repositories='[]',destinations='[]' WHERE id=1", crypto.randomUUID()),
        env.DB.prepare("DELETE FROM router_github_app_setup"),
        env.DB.prepare("DELETE FROM router_github_approvals"),
      ]);
      return reply({ ok: true });
    }
    if (!c) fail("Operator App provisioning is required. Open the GitHub setup steps in Connections; never paste tokens.", 503);
    if (route === "GET /api/github/setup") return await setupCallback(request, env, c, url);
    if (route === "POST /api/github/start" && exact(data, [])) {
      if (c.kind === "token") fail("Use Review GitHub repositories for the configured Worker secret.", 400);
      return await start(request, env, c, url);
    }
    if (route === "POST /api/github/prepare" && exact(data, [])) {
      const pending = { state_hash: random(), session_hash: await githubSessionHash(request),
        origin: url.origin, expires_at: Date.now() + 600000 };
      await q(env, `INSERT INTO router_github_app_setup VALUES (1,?,?,?,?,?,'')
        ON CONFLICT(id) DO UPDATE SET state_hash=excluded.state_hash,session_hash=excluded.session_hash,
          config_hash=excluded.config_hash,origin=excluded.origin,expires_at=excluded.expires_at,candidate=''`,
      pending.state_hash, pending.session_hash, c.hash, pending.origin, pending.expires_at).run();
      const guard = async () => {
        const current = await q(env, "SELECT * FROM router_github_app_setup WHERE id=1").first();
        if (!current || current.state_hash !== pending.state_hash || current.expires_at <= Date.now() ||
            (await config(env))?.hash !== c.hash || !await ownerSession(request, env)) fail("GitHub setup was cancelled.", 403);
      };
      const candidate = await discover(c, env.ROUTER_GITHUB_INSTALLATION_ID, guard);
      await storeCandidate(request, env, c, candidate, pending); return reply({ ok: true });
    }
    if (route === "POST /api/github/connect") return await connect(request, env, c, data);
    return reply({ error: "Not found. Per-chat approvals and private-reader routes are retired." }, 404);
  } catch (error) {
    return reply({ error: error.status ? error.message : "GitHub is unavailable or the App configuration is invalid. Ask the operator to check it." }, error.status || 502);
  }
}
async function tree(base, sha, access, guard) {
  const value = await githubAPI(base + "/git/trees/" + sha, access, undefined, guard);
  if (value.sha !== sha || value.truncated !== false || !Array.isArray(value.tree))
    fail("The repository tree exceeds the supported size.", 413);
  return value.tree;
}
async function treeEntry(base, commit, path, access, guard) {
  let sha = commit.commit?.tree?.sha;
  if (!SHA.test(sha || "")) fail("Invalid GitHub tree.", 502);
  if (!path) return { type: "tree", mode: "040000", sha };
  const parts = path.split("/");
  for (let index = 0; index < parts.length; index++) {
    const entries = await tree(base, sha, access, guard), entry = entries.find(item => item.path === parts[index]);
    if (!entry || !SHA.test(entry.sha || "")) fail("The exact repository path was not found.", 404);
    if (index === parts.length - 1) return entry;
    if (entry.type !== "tree" || entry.mode !== "040000") fail("Symlink and submodule paths are not supported.", 413);
    sha = entry.sha;
  }
}
export async function githubReadResource(env, scope, request, guard) {
  if (!exact(request, ["action", "repository", "path", "ref"]) ||
      !["read_file", "list_directory"].includes(request.action) ||
      !validPath(request.path, request.action === "list_directory") ||
      (request.ref !== "" && !validRef(request.ref))) fail("Invalid bounded GitHub read request.");
  const { repo, access, base } = await githubRepositoryAccess(env, scope, request.repository, guard);
  const commit = await githubAPI(base + "/commits/" + encodeURIComponent(request.ref || repo.default_branch), access, undefined, guard);
  if (!SHA.test(commit.sha || "")) fail("Invalid GitHub commit.", 502);
  const entry = await treeEntry(base, commit, request.path, access, guard);
  const identity = { action: request.action, repository: repo.full_name, path: request.path, commit: commit.sha };
  if (request.action === "list_directory") {
    if (entry.type !== "tree" || entry.mode !== "040000") fail("Choose a regular directory, not a symlink or submodule.", 413);
    const entries = (await tree(base, entry.sha, access, guard))
      .filter(item => validPath(item.path) && !item.path.includes("/") &&
        ((item.type === "tree" && item.mode === "040000") || (item.type === "blob" && ["100644", "100755"].includes(item.mode))));
    return { ...identity, entries: entries.slice(0, 80).map(item => ({ name: item.path, type: item.type === "tree" ? "directory" : "file" })),
      truncated: entries.length > 80 };
  }
  if (entry.type !== "blob" || !["100644", "100755"].includes(entry.mode) ||
      !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > MAX_FILE)
    fail("Only regular UTF-8 files up to 64 KiB are supported; no symlinks or submodules.", 413);
  const file = await githubAPI(base + "/contents/" + request.path.split("/").map(encodeURIComponent).join("/") + "?ref=" + commit.sha,
    access, undefined, guard);
  if (file.type !== "file" || file.target || file.submodule_git_url || file.path !== request.path ||
      file.sha !== entry.sha || file.size !== entry.size || file.encoding !== "base64" ||
      typeof file.content !== "string" || file.content.length > 100000 || !/^[A-Za-z0-9+/=\r\n]*$/.test(file.content))
    fail("Invalid regular GitHub file.", 413);
  const bytes = Uint8Array.from(atob(file.content.replace(/[\r\n]/g, "")), ch => ch.charCodeAt(0));
  if (bytes.length !== entry.size) fail("Invalid GitHub file size.", 502);
  let content;
  try { content = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { fail("Only UTF-8 text files are supported.", 415); }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(content)) fail("Binary files are not supported.", 415);
  await guard(); return { ...identity, content };
}

// Fixed GitHub origin and immutable repository identity on EVERY action.
export async function githubRepositoryAccess(env, scope, repository, guard, write = false) {
  await guard();
  const current = await githubConnection(env);
  if (!current || current.generation !== scope.generation) fail("GitHub connection changed.", 403);
  let repositories = current.repositories;
  if (current.repository_mode === "all")
    repositories = (await discover(current.config, current.installation_id, guard)).repositories;
  const repo = repositories.find(row => row.full_name === repository);
  if (!repo) fail("That repository was not selected in Connections.", 403);
  const c = current.config;
  if (write && c.kind !== "token") fail("The existing App remains read-only. Coding needs the separately provisioned fine-grained Worker secret.", 403);
  let access;
  if (c.kind === "token") access = c.access;
  else {
    const info = await installation(c, current.installation_id, guard);
    access = await token(c, current.installation_id, info.signed, repo.id, guard);
  }
  const base = "/repos/" + repo.full_name.split("/").map(encodeURIComponent).join("/");
  const metadata = await githubAPI(base, access, undefined, guard);
  if (metadata.id !== repo.id || metadata.full_name !== repo.full_name)
    fail("Repository identity changed. Reconnect GitHub.", 409);
  return { repo, access, base, metadata };
}
