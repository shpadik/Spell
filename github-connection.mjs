// Direct, owner-operated GitHub App reads. This is not a webhook/model tool.
// No tokens, file contents or provider error bodies are stored.
import { ownerSession, ownerPolicy } from "./owner-account.mjs";
import { githubFileScope } from "./workspace-integrations.mjs";

const API = "https://api.github.com";
const MAX_FILE = 65536, MAX_JSON = 262144;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/;
const q = (env, sql, ...args) => env.DB.prepare(sql).bind(...args);
const hash = async value => [...new Uint8Array(await crypto.subtle.digest("SHA-256",
  new TextEncoder().encode(value)))].map(n => n.toString(16).padStart(2, "0")).join("");
const reply = (value, status = 200) => Response.json(value, { status,
  headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const exact = (value, keys) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
const positive = value => Number.isSafeInteger(value) && value > 0;
const b64 = bytes => btoa(String.fromCharCode(...bytes));
const url64 = bytes => b64(bytes).replaceAll("+", "-").replaceAll("/", "_").split("=")[0];
const encode = value => url64(new TextEncoder().encode(JSON.stringify(value)));

async function schema(env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS router_github_connection (
      id INTEGER PRIMARY KEY CHECK(id=1), fingerprint TEXT NOT NULL, generation TEXT NOT NULL,
      repositories TEXT NOT NULL, account TEXT NOT NULL, manage_url TEXT NOT NULL, connected_at INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS router_github_chat_grants (
      chat_id TEXT NOT NULL, repository_id INTEGER NOT NULL, binding TEXT NOT NULL, generation TEXT NOT NULL,
      PRIMARY KEY(chat_id,repository_id))`),
  ]);
  const columns = (await env.DB.prepare("PRAGMA table_info(router_github_chat_grants)").all()).results;
  if (!columns.some(column => column.name === "generation")) {
    try { await env.DB.prepare("ALTER TABLE router_github_chat_grants ADD COLUMN generation TEXT NOT NULL DEFAULT ''").run(); }
    catch (error) {
      const current = (await env.DB.prepare("PRAGMA table_info(router_github_chat_grants)").all()).results;
      if (!current.some(column => column.name === "generation")) throw error;
    }
  }
  // Keep a tombstone generation: a disconnect must beat an in-flight connect.
  await q(env, "INSERT OR IGNORE INTO router_github_connection VALUES (1,'',?,'[]','','',0)", crypto.randomUUID()).run();
}
async function config(env) {
  const app = env.ROUTER_GITHUB_APP_ID, installation = env.ROUTER_GITHUB_INSTALLATION_ID,
    key = env.ROUTER_GITHUB_PRIVATE_KEY;
  if (!/^[1-9]\d{0,14}$/.test(app || "") || !/^[1-9]\d{0,14}$/.test(installation || "") ||
      typeof key !== "string" || key.length > 16384) return null;
  const pem = key.trim(), begin = "-----BEGIN PRIVATE KEY-----", end = "-----END PRIVATE KEY-----";
  if (!pem.startsWith(begin) || !pem.endsWith(end) ||
      !/^[A-Za-z0-9+/=\r\n]+$/.test(pem.slice(begin.length, -end.length))) return null;
  return { app, installation, key,
    fingerprint: await hash(JSON.stringify([app, installation, key, await ownerPolicy(env)])) };
}
async function boundedJSON(response, max = MAX_JSON) {
  if (!response.ok) fail("GitHub access could not be verified. Check the App installation and repository selection.", 502);
  const reader = response.body?.getReader(); if (!reader) fail("GitHub returned an invalid response.", 502);
  const chunks = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > max) { await reader.cancel(); fail("The response exceeds the supported size.", 413); }
      chunks.push(value);
    }
    const all = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.length; }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(all));
  } catch (error) {
    if (error.status) throw error;
    fail("Invalid JSON response.", 400);
  }
}
async function body(request) {
  if (!request.headers.get("Content-Type")?.startsWith("application/json")) fail("Send JSON.", 415);
  // Reuse the bounded parser, without reflecting attacker-controlled content.
  return boundedJSON(new Response(request.body), 4096);
}
async function jwt(c) {
  const raw = atob(c.key.replace(/-----[^-]+-----|\s/g, ""));
  const key = await crypto.subtle.importKey("pkcs8", Uint8Array.from(raw, ch => ch.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const now = Math.floor(Date.now() / 1000), unsigned = encode({ alg: "RS256", typ: "JWT" }) + "." +
    encode({ iat: now - 60, exp: now + 540, iss: c.app });
  return unsigned + "." + url64(new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key,
    new TextEncoder().encode(unsigned))));
}
async function api(path, token, payload) {
  const response = await fetch(API + path, {
    method: payload ? "POST" : "GET", redirect: "manual", signal: AbortSignal.timeout(10000),
    headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "ViktorRouter-read-only",
      ...(payload ? { "Content-Type": "application/json" } : {}) },
    ...(payload ? { body: JSON.stringify(payload) } : {}),
  });
  return boundedJSON(response);
}
async function installation(c) {
  const signed = await jwt(c), info = await api("/app/installations/" + c.installation, signed);
  if (String(info.id) !== c.installation || String(info.app_id) !== c.app ||
      info.repository_selection !== "selected" || info.suspended_at !== null ||
      !exact(info.permissions, ["contents", "metadata"]) ||
      info.permissions.contents !== "read" || info.permissions.metadata !== "read" ||
      !/^[A-Za-z0-9-]{1,100}$/.test(info.account?.login || "") ||
      !["User", "Organization"].includes(info.account?.type))
    fail("Use an unsuspended GitHub App installation with selected repositories and only Contents/Metadata read permissions.", 403);
  return { signed, account: info.account.login, manage_url: info.account.type === "Organization" ?
    `https://github.com/organizations/${info.account.login}/settings/installations/${c.installation}` :
    `https://github.com/settings/installations/${c.installation}` };
}
async function token(c, signed, repositoryID) {
  const value = await api(`/app/installations/${c.installation}/access_tokens`, signed,
    { permissions: { contents: "read", metadata: "read" }, ...(repositoryID ? { repository_ids: [repositoryID] } : {}) });
  if (typeof value.token !== "string" || value.token.length < 10 || value.token.length > 1024 ||
      !Number.isFinite(Date.parse(value.expires_at)) || Date.parse(value.expires_at) <= Date.now())
    fail("GitHub did not issue a usable installation token.", 502);
  return value.token;
}
async function connection(env, c) {
  const row = await q(env, "SELECT * FROM router_github_connection WHERE id=1").first();
  return row && c && row.fingerprint === c.fingerprint ? { ...row, repositories: JSON.parse(row.repositories) } : null;
}
async function savedChat(env, id) {
  if (!UUID.test(id || "")) return null;
  if (!await q(env, "SELECT name FROM sqlite_master WHERE type='table' AND name='workspace_chats'").first()) return null;
  return q(env, "SELECT id,title FROM workspace_chats WHERE id=?", id).first();
}
async function chats(env, selected) {
  // Chat owns this table; a fresh Router may not have opened Chat yet.
  const exists = await q(env, "SELECT name FROM sqlite_master WHERE type='table' AND name='workspace_chats'").first();
  if (!exists) return [];
  const recent = (await q(env, "SELECT id,title FROM workspace_chats ORDER BY updated_at DESC,id DESC LIMIT 100").all()).results;
  const open = await savedChat(env, selected);
  if (open && !recent.some(chat => chat.id === open.id)) recent.push(open);
  return recent;
}
const eligible = (scope, repo) => scope?.repositories.includes(repo.full_name);
const binding = (c, row, scope, chat, repo) => hash(JSON.stringify([
  c.fingerprint, row.generation, scope.binding, scope.policy_hash, chat, repo.id, repo.full_name,
]));
async function authorized(request, env, c, generation, chatID, repositoryID, grantGeneration) {
  if (!await ownerSession(request, env)) fail("Sign in to the private owner account.", 403);
  const currentConfig = await config(env);
  if (currentConfig?.fingerprint !== c.fingerprint) fail("GitHub configuration changed. Reconnect.", 409);
  const row = await connection(env, c), scope = await githubFileScope(env),
    repo = row?.repositories.find(r => r.id === repositoryID);
  if (!row || row.generation !== generation || !repo || !eligible(scope, repo) ||
      !await savedChat(env, chatID)) fail("Reconnect GitHub and approve this chat and repository.", 403);
  const grant = await q(env, "SELECT binding,generation FROM router_github_chat_grants WHERE chat_id=? AND repository_id=?", chatID, repositoryID).first();
  if (!UUID.test(grant?.generation || "") || (grantGeneration && grant.generation !== grantGeneration) ||
      grant?.binding !== await binding(c, row, scope, chatID, repo))
    fail("Approve this chat and repository for owner-only file reads.", 403);
  return { repo, grantGeneration: grant.generation };
}
function validPath(path) {
  return typeof path === "string" && path.length > 0 && path.length <= 500 &&
    !/[\\%?#\u0000-\u001f\u007f]/u.test(path) &&
    path.split("/").length <= 20 && path.split("/").every(part => part && part !== "." && part !== "..");
}
async function regularBlob(base, commit, path, access) {
  // Contents API can transparently dereference symlinks. Verify every tree entry
  // at the pinned commit first, including intermediate directories.
  let treeSHA = commit.commit?.tree?.sha;
  if (!/^[a-f0-9]{40}$/.test(treeSHA || "")) fail("GitHub returned an invalid tree.", 502);
  const parts = path.split("/");
  for (let index = 0; index < parts.length; index++) {
    const tree = await api(base + "/git/trees/" + treeSHA, access);
    if (tree.sha !== treeSHA || tree.truncated !== false || !Array.isArray(tree.tree))
      fail("The repository tree exceeds the supported size.", 413);
    const entry = tree.tree.find(item => item.path === parts[index]);
    if (!entry || !/^[a-f0-9]{40}$/.test(entry.sha || ""))
      fail("The exact file path was not found.", 404);
    if (index === parts.length - 1) {
      if (entry.type !== "blob" || !["100644", "100755"].includes(entry.mode) ||
          !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > MAX_FILE)
        fail("Only regular text files up to 64 KiB are supported; no symlinks or submodules.", 413);
      return entry;
    }
    if (entry.type !== "tree" || entry.mode !== "040000")
      fail("Symlink and submodule paths are not supported.", 413);
    treeSHA = entry.sha;
  }
}
function validRef(ref) {
  return typeof ref === "string" && /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$/.test(ref) &&
    !ref.includes("..") && !ref.includes("//") && !ref.endsWith("/") && !ref.endsWith(".");
}
export async function githubConnectionRoute(request, env, url) {
  try {
    const data = request.method === "POST" ? await body(request) : null;
    if (!await ownerSession(request, env)) return reply({ error: "Private owner sign-in required. Shared sessions and webhooks have no GitHub access." }, 403);
    await schema(env);
    const c = await config(env), path = url.pathname;
    if (path === "/api/github" && request.method === "GET") {
      const row = await connection(env, c), scope = await githubFileScope(env);
      const repositories = row?.repositories || [], approved = [],
        grants = (await q(env, "SELECT chat_id,repository_id,binding,generation FROM router_github_chat_grants").all()).results;
      for (const chat of await chats(env, url.searchParams.get("chat_id"))) {
        const repository_ids = [];
        for (const repo of repositories) {
          const grant = grants.find(g => g.chat_id === chat.id && g.repository_id === repo.id);
          if (eligible(scope, repo) && UUID.test(grant?.generation || "") &&
              grant?.binding === await binding(c, row, scope, chat.id, repo)) repository_ids.push(repo.id);
        }
        approved.push({ ...chat, repository_ids });
      }
      return reply({ configured: !!c, connected: !!row, account: row?.account || "",
        manage_url: row?.manage_url || "", repositories: repositories.map(repo => ({
          id: repo.id, full_name: repo.full_name, eligible: eligible(scope, repo) || false,
        })), chats: approved });
    }
    if (path === "/api/github" && request.method === "DELETE") {
      await env.DB.batch([q(env, "UPDATE router_github_connection SET fingerprint='',generation=?,repositories='[]',account='',manage_url='' WHERE id=1", crypto.randomUUID()),
        env.DB.prepare("DELETE FROM router_github_chat_grants")]);
      return reply({ ok: true });
    }
    if (!c) fail("Operator preparation required: provision the read-only GitHub App and selected-repository installation. Do not paste tokens here.", 503);
    if (path === "/api/github/connect" && request.method === "POST") {
      if (!exact(data, [])) fail("No credentials or repository overrides are accepted.");
      const previous = await q(env, "SELECT generation FROM router_github_connection WHERE id=1").first();
      const info = await installation(c), access = await token(c, info.signed);
      const list = await api("/installation/repositories?per_page=100", access);
      if (!positive(list.total_count) || list.total_count > 100 || !Array.isArray(list.repositories) ||
          list.repositories.length !== list.total_count || list.repositories.some(r =>
            !positive(r.id) || !REPO.test(r.full_name || "") || !validRef(r.default_branch)) ||
          new Set(list.repositories.map(r => r.id)).size !== list.total_count)
        fail("Select between 1 and 100 repositories in the GitHub App installation.", 403);
      if (!await ownerSession(request, env) || (await config(env))?.fingerprint !== c.fingerprint)
        fail("Owner session or configuration changed. Sign in again.", 403);
      const repositories = list.repositories.map(r => ({ id: r.id, full_name: r.full_name, default_branch: r.default_branch }));
      const nextGeneration = crypto.randomUUID();
      const results = await env.DB.batch([
        q(env, `UPDATE router_github_connection SET fingerprint=?,generation=?,repositories=?,account=?,manage_url=?,connected_at=?
          WHERE id=1 AND generation=?`,
        c.fingerprint, nextGeneration, JSON.stringify(repositories), info.account, info.manage_url, Date.now(), previous.generation),
        q(env, `DELETE FROM router_github_chat_grants WHERE EXISTS
          (SELECT 1 FROM router_github_connection WHERE id=1 AND generation=?)`, nextGeneration),
      ]);
      if (!results[0].meta?.changes) fail("The connection changed while connecting. Review and connect again.", 409);
      return reply({ ok: true });
    }
    const row = await connection(env, c);
    if (!row) fail("Connect the selected GitHub repositories first.", 409);
    if (path === "/api/github/approve" && request.method === "POST") {
      if (!exact(data, ["chat_id", "repository_id"]) || !UUID.test(data.chat_id) || !positive(data.repository_id))
        fail("Choose a saved chat and repository.");
      const repo = row.repositories.find(r => r.id === data.repository_id), scope = await githubFileScope(env);
      if (!repo || !eligible(scope, repo) || !await savedChat(env, data.chat_id))
        fail("The chat source must already be approved for this repository by the operator.", 403);
      await q(env, `INSERT INTO router_github_chat_grants (chat_id,repository_id,binding,generation) VALUES (?,?,?,?)
        ON CONFLICT(chat_id,repository_id) DO UPDATE SET binding=excluded.binding,generation=excluded.generation`,
      data.chat_id, repo.id, await binding(c, row, scope, data.chat_id, repo), crypto.randomUUID()).run();
      return reply({ ok: true });
    }
    if (path === "/api/github/revoke" && request.method === "POST") {
      if (!exact(data, ["chat_id", "repository_id"]) || !UUID.test(data.chat_id) || !positive(data.repository_id))
        fail("Choose a saved chat and repository.");
      await q(env, "DELETE FROM router_github_chat_grants WHERE chat_id=? AND repository_id=?", data.chat_id, data.repository_id).run();
      return reply({ ok: true });
    }
    if (path === "/api/github/read" && request.method === "POST") {
      if (!exact(data, ["chat_id", "repository_id", "path", "ref"]) || !UUID.test(data.chat_id) ||
          !positive(data.repository_id) || !validPath(data.path) || (data.ref !== "" && !validRef(data.ref)))
        fail("Choose a saved chat, repository, exact file path and valid branch or commit.");
      let grantGeneration;
      const authorize = async () => {
        const permission = await authorized(request, env, c, row.generation, data.chat_id, data.repository_id, grantGeneration);
        grantGeneration = permission.grantGeneration;
        return permission.repo;
      };
      const repo = await authorize(), info = await installation(c);
      await authorize();
      const access = await token(c, info.signed, repo.id), base = "/repos/" + repo.full_name.split("/").map(encodeURIComponent).join("/");
      await authorize();
      const metadata = await api(base, access);
      if (metadata.id !== repo.id || metadata.full_name !== repo.full_name) fail("Repository identity changed. Reconnect GitHub.", 409);
      const commit = await api(base + "/commits/" + encodeURIComponent(data.ref || repo.default_branch), access);
      if (!/^[a-f0-9]{40}$/.test(commit.sha || "")) fail("GitHub returned an invalid commit.", 502);
      await authorize();
      const blob = await regularBlob(base, commit, data.path, access);
      await authorize();
      const file = await api(base + "/contents/" + data.path.split("/").map(encodeURIComponent).join("/") + "?ref=" + commit.sha, access);
      if (file.type !== "file" || file.submodule_git_url || file.target || file.path !== data.path ||
          !Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_FILE ||
          file.sha !== blob.sha || file.size !== blob.size || file.encoding !== "base64" ||
          typeof file.content !== "string" || file.content.length > 100000 ||
          !/^[A-Za-z0-9+/=\r\n]*$/.test(file.content))
        fail("Only regular UTF-8 text files up to 64 KiB can be read; no directories, symlinks or submodules.", 413);
      const bytes = Uint8Array.from(atob(file.content.replace(/[\r\n]/g, "")), ch => ch.charCodeAt(0));
      if (bytes.length !== file.size || bytes.length > MAX_FILE) fail("Invalid file size.", 502);
      let content;
      try { content = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
      catch { fail("Only UTF-8 text files are supported.", 415); }
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(content)) fail("Binary content is not supported.", 415);
      await authorize(); // Disconnect, source changes and revocation win over a delayed response.
      return reply({ repository: repo.full_name, path: file.path, commit: commit.sha,
        content, untrusted: true, disclosure: "Owner-only preview. Not sent to Chat, webhooks or models." });
    }
    return reply({ error: "Not found" }, 404);
  } catch (error) {
    // Never forward GitHub response bodies, tokens, PEMs, URLs or raw exceptions.
    return reply({ error: error.status ? error.message : "GitHub is unavailable or the App configuration is invalid. Ask the operator to check it." }, error.status || 502);
  }
}
