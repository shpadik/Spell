// Bounded, purpose-specific GitHub REST operations. Never a URL proxy or shell.
import { githubAPI, githubRepositoryAccess, githubReadResource, githubConnection,
  githubDestinations, githubSessionHash, githubSessionActive, validPath, validRef } from "./github-connection.mjs";
const q = (env, sql, ...args) => env.DB.prepare(sql).bind(...args);
const bad = message => { throw Object.assign(new Error(message), { status: 400 }); };
const SHA = /^[a-f0-9]{40}$/;
const encoder = new TextEncoder();
const keys = (r, fields) => {
  const expected = ["action", "repository", ...fields];
  if (!r || Object.keys(r).length !== expected.length || expected.some(key => !Object.hasOwn(r, key)))
    bad("Unexpected GitHub action fields.");
};
const text = (value, max = 200) => typeof value === "string" && value.trim().length > 0 && value.length <= max;
const number = value => Number.isSafeInteger(value) && value > 0;
const branch = value => validRef(value) && value.startsWith("router/") && !value.endsWith(".lock") && !value.includes("@{");
const clean = value => ({ number: value.number, title: value.title, state: value.state,
  url: value.html_url, body: String(value.body || "").slice(0, 12000),
  ...(value.head?.sha ? { head_sha: value.head.sha } : {}) });
const gated = new Set(["merge_pull_request", "delete_branch", "run_tests"]);
export async function githubRunRequest(env, scope, request, guard, approved = false) {
  if (["read_file", "list_directory"].includes(request?.action))
    return githubReadResource(env, scope, request, guard);
  const r = request;
  if (!r || !text(r.repository)) bad("Specify one allowed repository.");
  const fields = {
    search_code: ["query"], list_issues: [], list_pull_requests: [],
    get_issue: ["number"], get_pull_request: ["number"],
    create_issue: ["title", "body"], comment_issue: ["number", "body"],
    create_branch: ["branch", "base_sha"],
    commit_files: ["branch", "expected_head", "message", "files"],
    create_pull_request: ["branch", "base", "title", "body"],
    merge_pull_request: ["number", "head_sha"],
    delete_branch: ["branch", "expected_head"],
    run_tests: ["ref", "command"], approval_status: ["id"],
  }[r.action];
  if (!fields) bad("Unsupported action. Permission changes, repository deletion, force pushes and workflow edits are never available to chat.");
  keys(r, fields);
  if (r.action === "approval_status") {
    const row = await q(env, "SELECT * FROM router_github_approvals WHERE id=? AND generation=?",
      r.id, scope.generation).first();
    if (!row || JSON.parse(row.request).repository !== r.repository) bad("Approval not found in this connection.");
    await githubRepositoryAccess(env, scope, r.repository, guard);
    return { approval_id: row.id, state: row.state, result: row.result ? JSON.parse(row.result) : null };
  }
  if (["get_issue", "get_pull_request", "comment_issue", "merge_pull_request"].includes(r.action) && !number(r.number))
    bad("Use a positive issue or pull request number.");
  if (["create_issue", "create_pull_request"].includes(r.action) && !text(r.title)) bad("Title is required, up to 200 characters.");
  if (["create_issue", "create_pull_request", "comment_issue"].includes(r.action) &&
      (typeof r.body !== "string" || r.body.length > 12000)) bad("Body must be text up to 12000 characters.");
  if (["create_branch", "commit_files", "create_pull_request", "delete_branch"].includes(r.action) && !branch(r.branch))
    bad("Only non-protected router/… working branches are supported.");
  if (r.action === "create_branch" && !SHA.test(r.base_sha)) bad("Use an immutable base commit SHA.");
  if (["commit_files", "delete_branch"].includes(r.action) && !SHA.test(r.expected_head)) bad("Use the expected branch head SHA.");
  if (r.action === "merge_pull_request" && !SHA.test(r.head_sha)) bad("Use the reviewed pull request head SHA.");
  if (r.action === "create_pull_request" && !validRef(r.base)) bad("Choose a valid base branch.");
  if (r.action === "search_code" && (!text(r.query, 100) || !/^[A-Za-z0-9_ .-]+$/.test(r.query) ||
      /\b(?:OR|AND|NOT)\b/.test(r.query))) bad("Search accepts literal words, not GitHub search operators.");
  if (r.action === "run_tests" && (!SHA.test(r.ref) || !text(r.command, 500)))
    bad("Tests require an immutable commit SHA and a command up to 500 characters.");
  if (r.action === "commit_files") {
    if (!text(r.message, 500) || !Array.isArray(r.files) || !r.files.length || r.files.length > 12 ||
        r.files.some(file => !file || Object.keys(file).length !== 2 || !validPath(file.path) ||
          /(^|\/)(?:\.github|\.git)(\/|$)/i.test(file.path) || typeof file.content !== "string" ||
          encoder.encode(file.content).length > 65536) ||
        new Set(r.files.map(file => file.path)).size !== r.files.length ||
        encoder.encode(JSON.stringify(r.files)).length > 100000)
      bad("Commit 1–12 unique UTF-8 files, ≤64 KiB each / 100 KiB total. No deletions, .git or .github changes.");
  }
  const write = !["search_code", "list_issues", "list_pull_requests", "get_issue", "get_pull_request", "run_tests"].includes(r.action);
  const { repo, access, base, metadata } = await githubRepositoryAccess(env, scope, r.repository, guard, write);
  const api = (suffix, data, method) => githubAPI(base + suffix, access, data, guard, method);
  if (["commit_files", "delete_branch"].includes(r.action)) {
    if (r.branch === metadata.default_branch) bad("The default branch cannot be changed.");
    const info = await api("/branches/" + encodeURIComponent(r.branch));
    if (info.protected !== false) bad("Protected or unverifiable branches cannot be changed.");
  }
  if (gated.has(r.action) && !approved) {
    if (!scope.target || !scope.owner_session_hash) bad("Owner approval requires an active ordinary owner chat.");
    const id = crypto.randomUUID();
    await guard();
    await q(env, `INSERT INTO router_github_approvals
      (id,generation,session_hash,destination_id,destination_hash,request,expires_at,state)
      VALUES (?,?,?,?,?,?,?,'pending')`, id, scope.generation, scope.owner_session_hash,
    scope.target.id, scope.target.binding, JSON.stringify(r), Date.now() + 600000).run();
    return { approval_required: true, approval_id: id,
      instruction: "Owner must open Settings → Connections → GitHub approvals and review this exact request. Chat text cannot approve it." };
  }
  if (r.action === "search_code") {
    const value = await githubAPI("/search/code?q=" + encodeURIComponent(r.query + " repo:" + repo.full_name) + "&per_page=20",
      access, undefined, guard);
    if (!Array.isArray(value.items) || value.items.some(item => item.repository?.id !== repo.id ||
        item.repository?.full_name !== repo.full_name)) bad("Search returned a different repository.");
    return { matches: value.items.map(item => ({ path: item.path, sha: item.sha })), truncated: value.total_count > 20 };
  }
  if (["list_issues", "list_pull_requests"].includes(r.action)) {
    const values = await api(r.action === "list_issues" ? "/issues?state=open&per_page=20" : "/pulls?state=open&per_page=20");
    if (!Array.isArray(values)) bad("Invalid GitHub list.");
    return values.slice(0, 20).map(clean);
  }
  if (r.action === "get_issue") return clean(await api("/issues/" + r.number));
  if (r.action === "get_pull_request") return clean(await api("/pulls/" + r.number));
  if (r.action === "create_issue") return clean(await api("/issues", { title: r.title, body: r.body }));
  if (r.action === "comment_issue") return clean(await api("/issues/" + r.number + "/comments", { body: r.body }));
  if (r.action === "create_branch")
    return { branch: r.branch, sha: (await api("/git/refs", { ref: "refs/heads/" + r.branch, sha: r.base_sha })).object?.sha };
  if (r.action === "commit_files") {
    const head = await api("/git/ref/heads/" + encodeURIComponent(r.branch));
    if (head.object?.sha !== r.expected_head) bad("Branch head changed. Read the new head and review the patch again.");
    const parent = await api("/git/commits/" + r.expected_head);
    if (!SHA.test(parent.tree?.sha)) bad("Invalid base tree.");
    // Reject symlink/submodule ancestors, rather than writing through them.
    for (const file of r.files) {
      const parts = file.path.split("/"); let tree = parent.tree.sha;
      for (let i = 0; i < parts.length; i++) {
        const entries = await api("/git/trees/" + tree);
        if (entries.truncated !== false || !Array.isArray(entries.tree)) bad("Tree cannot be safely inspected.");
        const entry = entries.tree.find(item => item.path === parts[i]);
        if (!entry) break;
        if (i < parts.length - 1) {
          if (entry.type !== "tree" || entry.mode !== "040000") bad("No symlink/submodule ancestors.");
          tree = entry.sha;
        } else if (entry.type !== "blob" || !["100644", "100755"].includes(entry.mode)) bad("Only regular files can be edited.");
      }
    }
    const tree = await api("/git/trees", { base_tree: parent.tree.sha,
      tree: r.files.map(file => ({ path: file.path, mode: "100644", type: "blob", content: file.content })) });
    if (!SHA.test(tree.sha)) bad("Invalid new tree.");
    const commit = await api("/git/commits", { message: r.message, tree: tree.sha, parents: [r.expected_head] });
    if (!SHA.test(commit.sha)) bad("Invalid new commit.");
    // force:false is essential: a concurrent edit must never be overwritten.
    await api("/git/refs/heads/" + encodeURIComponent(r.branch), { sha: commit.sha, force: false }, "PATCH");
    return { branch: r.branch, commit: commit.sha };
  }
  if (r.action === "create_pull_request")
    return clean(await api("/pulls", { head: r.branch, base: r.base, title: r.title, body: r.body, draft: true }));
  if (r.action === "merge_pull_request") {
    const pr = await api("/pulls/" + r.number);
    if (pr.head?.sha !== r.head_sha || pr.head?.repo?.id !== repo.id) bad("PR head changed or is not in this repository.");
    return api("/pulls/" + r.number + "/merge", { sha: r.head_sha, merge_method: "squash" }, "PUT");
  }
  if (r.action === "delete_branch") {
    if (r.branch === metadata.default_branch) bad("The default branch cannot be deleted.");
    const head = await api("/git/ref/heads/" + encodeURIComponent(r.branch));
    if (head.object?.sha !== r.expected_head) bad("Branch changed since review.");
    // GitHub ref DELETE has no atomic expected-head precondition. Fail closed.
    bad("Branch deletion is not executed: GitHub cannot atomically bind deletion to the reviewed SHA. Delete the branch yourself in GitHub.");
  }
  if (r.action === "run_tests") {
    if (!env.ROUTER_GITHUB_TEST_RUNNER?.fetch) bad("No isolated test runner is configured. No tests ran. Follow the credential-free local setup steps.");
    const commit = await api("/commits/" + r.ref);
    if (commit.sha !== r.ref || !SHA.test(commit.commit?.tree?.sha)) bad("Invalid test commit.");
    const tree = await api("/git/trees/" + commit.commit.tree.sha + "?recursive=1");
    if (tree.truncated !== false || !Array.isArray(tree.tree) || tree.tree.length > 300 ||
        tree.tree.some(item => item.type === "commit" || item.mode === "120000")) bad("Test snapshot exceeds bounds or contains symlinks/submodules.");
    const entries = tree.tree.filter(item => item.type === "blob");
    if (entries.length > 60) bad("Isolated test snapshots support at most 60 regular text files.");
    const files = []; let bytes = 0;
    for (const entry of entries) {
      if (!validPath(entry.path) || /(^|\/)\.git(\/|$)/i.test(entry.path)) bad("Invalid snapshot path.");
      const value = await githubReadResource(env, scope,
        { action: "read_file", repository: r.repository, path: entry.path, ref: r.ref }, guard);
      bytes += encoder.encode(value.content).length;
      if (bytes > 1024 * 1024) bad("Test snapshot exceeds 1 MiB.");
      files.push({ path: entry.path, content: value.content });
    }
    await guard();
    // Service binding only; never a model-supplied URL, GitHub token, checkout
    // credential, callback URL or environment. Runner is separately provisioned.
    const response = await env.ROUTER_GITHUB_TEST_RUNNER.fetch("https://runner.invalid/run", {
      method: "POST", body: JSON.stringify({ version: 1, commit: r.ref, command: r.command, files }),
      headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(18000),
    });
    const reader = response.body?.getReader(); let raw = "", size = 0;
    if (!reader) bad("Empty runner response.");
    const decoder = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > 32000) { await reader.cancel(); bad("Runner output exceeded 32 KiB."); }
      raw += decoder.decode(value, { stream: true });
    }
    raw += decoder.decode();
    if (!response.ok || raw.length > 32000) bad("Isolated runner failed or output exceeded 32 KiB; do not claim tests passed.");
    let result; try { result = JSON.parse(raw); } catch { bad("Invalid test runner result."); }
    if (!Number.isInteger(result.exit_code) || typeof result.output !== "string") bad("Invalid test result.");
    await guard();
    return { commit: r.ref, exit_code: result.exit_code, output: result.output.slice(0, 24000),
      verified_by: "separately configured isolated runner", tests_passed: result.exit_code === 0 };
  }
}
export async function githubOwnerActions(request, env, url, data) {
  const connection = await githubConnection(env);
  const reply = (value, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
  if (!connection) return request.method === "GET" ? reply({ approvals: [] }) : reply({error:"GitHub disconnected."},409);
  if (request.method === "GET" && url.pathname === "/api/github/approvals") {
    const rows = (await q(env, "SELECT * FROM router_github_approvals WHERE generation=? AND expires_at>? ORDER BY expires_at DESC LIMIT 30",
      connection.generation, Date.now()).all()).results;
    return reply({ approvals: rows.map(row => ({ id: row.id, request: JSON.parse(row.request),
      state: row.state, result: row.result ? JSON.parse(row.result) : null })) });
  }
  if (request.method !== "POST" || url.pathname !== "/api/github/approvals/decide" ||
      !data || Object.keys(data).length !== 2 || !["approve", "reject"].includes(data.decision) ||
      typeof data.id !== "string") return reply({ error: "Review an exact approval request." }, 400);
  const row = await q(env, "SELECT * FROM router_github_approvals WHERE id=? AND generation=? AND state='pending' AND expires_at>?",
    data.id, connection.generation, Date.now()).first();
  if (!row) return reply({ error: "Approval expired, changed or was already used." }, 409);
  const approvingSession = await githubSessionHash(request);
  const guard = async () => {
    const current = await githubConnection(env);
    const target = (await githubDestinations(env)).find(item => item.id === row.destination_id &&
      item.binding === row.destination_hash && item.eligible);
    if (row.expires_at <= Date.now() || !await githubSessionActive(env, approvingSession) || !current || current.generation !== row.generation || !await githubSessionActive(env, row.session_hash) ||
        !target || !current.destinations.some(item => item.id === target.id && item.binding === target.binding))
      bad("Approval authority changed. Ask in chat again.");
    return current;
  };
  await guard();
  const claimed = await q(env, "UPDATE router_github_approvals SET state=? WHERE id=? AND state='pending'",
    data.decision === "reject" ? "rejected" : "executing", row.id).run();
  if (!claimed.meta?.changes) return reply({ error: "Approval already used." }, 409);
  if (data.decision === "reject") return reply({ ok: true });
  try {
    const result = await githubRunRequest(env, connection, JSON.parse(row.request), guard, true);
    await q(env, "UPDATE router_github_approvals SET state='done',result=? WHERE id=?", JSON.stringify(result), row.id).run();
    return reply({ ok: true, result });
  } catch (error) {
    await q(env, "UPDATE router_github_approvals SET state='failed',result=? WHERE id=?",
      JSON.stringify({ error: error.status ? error.message : "GitHub action failed; verify its state before retrying." }), row.id).run();
    return reply({ error: error.status ? error.message : "GitHub action failed; check GitHub before retrying." }, 400);
  }
}
