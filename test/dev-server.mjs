// Local preview: `node test/dev-server.mjs`; choose a made-up 16-word password in the page.
// Uses the in-memory D1 stand-in and a fake Viktor that answers after 3 seconds.
import http from "node:http";
import { githubFixture } from "./github-fixture.mjs";
import { codingFixture, NEXT } from "./github-coding-fixture.mjs";
import { SETUP_HASH } from "./owner-fixture.cjs";
import { createHash, pbkdf2Sync } from "node:crypto";
import { loadWorker, fakeDB, executionContext } from "./harness.mjs";

const chatEnabled = process.env.PREVIEW_CHAT === "1";
const worker = await loadWorker({ chatEnabled });
const port = Number(process.env.PORT || 8787);
const seed = Array.from({ length: Number(process.env.DONE || 0) }, (_, i) => ({ job_id: "seed" + i, status: "done" }));
const env = { ROUTER_OWNER_SETUP_KEY_SHA256: SETUP_HASH, DB: fakeDB(seed), ...(chatEnabled ? { VIKTOR_WEBHOOK_URL: "http://fake-viktor/", CALLBACK_SECRET: "dev-secret" } : {}) };
if (process.env.PREVIEW_OWNER_SETUP_DISABLED === "1") delete env.ROUTER_OWNER_SETUP_KEY_SHA256;
// Opt-in legacy ownership fixture for the real browser migration flow.
if (process.env.PREVIEW_LEGACY_PIN === "1") {
  env.DB.db.exec(`CREATE TABLE router_auth (id INTEGER PRIMARY KEY CHECK(id=1),salt TEXT NOT NULL,pin_hash TEXT NOT NULL,session_hash TEXT,expires_at INTEGER NOT NULL DEFAULT 0,failed_attempts INTEGER NOT NULL DEFAULT 0,locked_until INTEGER NOT NULL DEFAULT 0)`);
  env.DB.db.prepare("INSERT INTO router_auth (id,salt,pin_hash) VALUES (1,?,?)").run("legacy-fixture",pbkdf2Sync("135790","legacy-fixture",10000,32,"sha256").toString("hex"));
}
// Opt-in shared-password migration fixture; invented credentials, local SQLite only.
if (process.env.PREVIEW_SHARED_PASSWORD === "1") {
  await worker.fetch(new Request("http://localhost/auth/status"), env, executionContext());
  env.DB.db.prepare("INSERT INTO router_auth (id,salt,pin_hash,credential_version) VALUES (1,?,?,1)")
    .run("shared-fixture",pbkdf2Sync("synthetic-shared-workspace-password","shared-fixture",10000,32,"sha256").toString("hex"));
}
// Explicit local-only fixture: no real webhook or agent is contacted.
const workspaceFixture = process.env.PREVIEW_WORKSPACE === "1";
if (workspaceFixture) {
  env.VIKTOR_WEBHOOK_URL = "https://hooks.example.com/chat?token=local-fixture";
  env.CHAT_LOCAL_PREVIEW = "1";
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS router_chat_connection (id INTEGER PRIMARY KEY CHECK(id = 1), url TEXT NOT NULL, updated_at INTEGER NOT NULL)").run();
  await env.DB.prepare("INSERT INTO router_chat_connection VALUES (1, ?, ?)").bind(env.VIKTOR_WEBHOOK_URL,Date.now()).run();
}

// Synthetic owner-only provider bridge. Never uses real provider accounts.
const integrationsFixture = workspaceFixture && process.env.PREVIEW_INTEGRATIONS === "1";
const integrationReceipts = [];
let integrationFailure = null;
if (integrationsFixture) {
  env.VIKTOR_WEBHOOK_URL = "https://api.viktor.com/api/triggers/in/webhook/wh_integrations_fixture?token=synthetic-only";
  await env.DB.prepare("UPDATE router_chat_connection SET url=? WHERE id=1").bind(env.VIKTOR_WEBHOOK_URL).run();
  env.ROUTER_INTEGRATIONS_OWNER_KEY_SHA256 = createHash("sha256").update("fixture-owner-only-key-with-32-bytes-minimum").digest("hex");
  env.ROUTER_INTEGRATION_SOURCES = JSON.stringify([{endpoint_id:"primary",source_id:"fixture-source",
    source_url:env.VIKTOR_WEBHOOK_URL.split("?")[0],owner_approved:true,
    providers:{github:{actions:["check","list_pull_requests"],resources:[{id:"repo",repository:"fixture-org/router"}]},
      cloudflare:{actions:["check","latest_deployment"],resources:[{id:"worker",account_id:"a".repeat(32),script_name:"fixture-router"}]}}}]);
}

// Direct App fixtures are opt-in and never contact GitHub. No real credentials.
const githubFixtureData = (process.env.PREVIEW_GITHUB_CODING === "1" ? codingFixture() : process.env.PREVIEW_GITHUB === "1" ? githubFixture() : null);
const githubReceipts = [];
if (githubFixtureData) {
  Object.assign(env, githubFixtureData.env);
  if (process.env.PREVIEW_GITHUB_CODING === "1")
    env.ROUTER_GITHUB_TEST_RUNNER = { fetch: async () => Response.json({exit_code:0,output:"SIMULATED runner: fixture tests passed; no actual repository tests executed"}) };
  env.VIKTOR_WEBHOOK_URL = "https://api.viktor.com/api/triggers/in/webhook/wh_github_fixture?token=synthetic-only";
  await env.DB.prepare("UPDATE router_chat_connection SET url=? WHERE id=1").bind(env.VIKTOR_WEBHOOK_URL).run();
}
// Opt-in browser fixture (B1): hold chat webhooks so a test can read the exact
// outgoing payload and answer with its own synthetic callback (plans, edits).
const usageFixture = workspaceFixture && process.env.PREVIEW_USAGE === "1";
const usageMonth = new Date().toISOString().slice(0,7);
if (usageFixture) env.VIKTOR_USAGE_SOURCES = JSON.stringify(["Personal","Studio"].map((label,index)=>({
  id:"fixture-"+index,label,workspace_id:"verified-fixture-"+index,owner_approved:true,
  webhook_url:"https://api.viktor.com/api/triggers/in/webhook/wh_usage_fixture_"+index+"?token=synthetic-only",
  budget:{month:usageMonth,credits:16000}
})));
const holdChat = workspaceFixture && process.env.PREVIEW_HOLD_CHAT === "1", held = [];
async function dispatch(request) {
  const ctx = executionContext();
  const response = await worker.fetch(request, env, ctx);
  // Keep background tasks alive just as Workers does.
  ctx.drain().catch(console.error);
  return response;
}
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (githubFixtureData && String(url).startsWith("https://api.github.com/"))
    return githubFixtureData.fetcher(url, init);
  // Opt-in deterministic fixtures: never contact these hosts during screenshot checks.
  if (process.env.PREVIEW_WEBHOOKS === "1" && init?.method === "HEAD") {
    const host = new URL(url).hostname;
    if (host === "hooks.example.com" || host === "api.viktor.com") return new Response(null, { status: 204 });
    if (host === "dead.example.com") throw new TypeError("Simulated DNS failure");
  }
  if (usageFixture && String(url).startsWith("https://api.viktor.com/api/triggers/in/webhook/wh_usage_fixture_")) {
    const p = JSON.parse(init.body);
    setTimeout(()=>dispatch(new Request(p.callback_url,{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({request_id:p.request_id,source_id:p.source_id,workspace_id:p.workspace_id,month:p.period.month,
        timezone:"UTC",observed_at:new Date().toISOString(),used_credits:p.source_id==="fixture-0"?8000:4000,error:null})
    })).catch(console.error),100);
    return Response.json({accepted:true},{status:202});
  }
  if (String(url) !== env.VIKTOR_WEBHOOK_URL) return realFetch(url, init);
  const payload = JSON.parse(init.body);
  if (integrationsFixture && payload.kind === "router.integration.request.v1") {
    integrationReceipts.push({provider:payload.provider,resource_id:payload.resource_id,action:payload.action});
    setTimeout(() => dispatch(new Request(payload.callback_url,{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({request_id:payload.request_id,source_id:payload.source_id,endpoint_id:payload.endpoint_id,
        provider:payload.provider,resource_id:payload.resource_id,action:payload.action,status:integrationFailure?"error":"connected",observed_at:Date.now(),
        result:integrationFailure?null:payload.action==="list_pull_requests"?
          {repository:"fixture-org/router",pull_requests:[{number:17,title:"Improve webhook routing",state:"open",draft:false,url:"https://github.com/fixture-org/router/pull/17"}]}:payload.provider==="github"?
          {repository:"fixture-org/router",default_branch:"main",open_issues:7,archived:false,private:true}:
          {worker:"fixture-router",deployment_id:"11111111-2222-4333-8444-555555555555",created_on:"2026-12-15T10:00:00.000Z",versions:1},
        error:integrationFailure})
    })).catch(console.error),150);
    return Response.json({accepted:true},{status:202});
  }
  if (workspaceFixture && payload.purpose === "router.billing.snapshot.v1") {
    // Explicit fabricated SDK-shaped snapshot; never contact a real workspace.
    setTimeout(() => dispatch(new Request(payload.callback_url, {
      method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({
        request_id:payload.job_id, connection_id:payload.connection_id, observed_at:new Date().toISOString(),
        billing_credits:4200, top_up_credits:300, reward_credits:80, usage_this_month:600, error:null,
      })
    })).catch(console.error), 300);
    return Response.json({accepted:true},{status:202});
  }
  if (holdChat && payload.kind === "chat.message") {
    held.push(payload);
    return Response.json({accepted:true},{status:202});
  }
  if (githubFixtureData && payload.kind === "chat.message" &&
      payload.messages.some(message => message.content.startsWith("Router GitHub access is enabled"))) {
    // Synthetic answering AI: its ONLY input is the ordinary chat payload.
    // This receipt intentionally excludes callback capabilities and transport secrets.
    githubReceipts.push({ job_id: payload.job_id, kind: payload.kind, messages: payload.messages });
    const context = payload.messages.find(message => message.content.startsWith("Router-fetched GitHub context"));
    let answer = context ?
      "The selected repository file src/worker.js contains “fixture code”. Router fetched this bounded context on demand; no separate integration was installed. Synthetic answering-AI fixture." :
      '```router_github\n{"requests":[{"action":"read_file","repository":"fixture-org/router","path":"src/worker.js","ref":""}]}\n```';
    if (process.env.PREVIEW_GITHUB_CODING === "1") {
      const prompt = [...payload.messages].reverse().find(m=>m.role==="user" &&
        !m.content.startsWith("Router GitHub") && !m.content.startsWith("Router-fetched"))?.content || "";
      const request = requests => "```router_github\n" + JSON.stringify({requests}) + "\n```";
      const action = (name, extra={}) => ({action:name,repository:prompt.includes("excluded/private")?"excluded/private":"fixture-org/router",...extra});
      const values = context ? JSON.parse(context.content.split("question:\n")[1]) : null;
      if (!values) {
        if (prompt.includes("Finish PR")) {
          const approval = [...payload.messages].reverse().find(m=>m.role==="assistant"&&m.content.includes("Approval ID:"));
          answer = request([action("approval_status",{id:approval?.content.match(/Approval ID: ([a-f0-9-]+)/)?.[1] || ""})]);
        } else answer = request([action("read_file",{path:"src/worker.js",ref:""})]);
      } else if (values[0]?.error) answer = "Access denied: " + values[0].error + " Synthetic answering-AI fixture.";
      else if (values[0]?.approval_required)
        answer = "Your fix is committed. Tests need your explicit approval in Settings → Connections → Owner approvals. Approval ID: " + values[0].approval_id + ". Tests have NOT run yet. Synthetic fixture.";
      else if (values[0]?.state && values[0]?.approval_id) {
        answer = values[0].state === "done" && values[0].result?.exit_code === 0 ?
          request([action("create_pull_request",{branch:"router/mobile-fix",base:"main",title:"Fix fixture bug",body:"Synthetic isolated-runner receipt; not live tests"})]) :
          "Tests are pending or unavailable. No pull request opened.";
      } else if (values[0]?.number) answer = "Opened draft PR #7 for the fixture fix. The test result was SIMULATED; no real GitHub, Viktor model or test runner was contacted.";
      else if (values.some(value=>value.commit) && !Object.hasOwn(values[0], "content")) answer = request([action("run_tests",{ref:NEXT,command:"node --test"})]);
      else if (prompt.toLowerCase().includes("fix"))
        answer = request([action("create_branch",{branch:"router/mobile-fix",base_sha:values[0].commit}),
          action("commit_files",{branch:"router/mobile-fix",expected_head:githubFixtureData.state.head,message:"Fix fixture bug",
            files:[{path:"src/worker.js",content:"fixed fixture code\n"}]})]);
      else answer = "The allowed repository contains fixture code. Synthetic answering-AI fixture.";
    }
    setTimeout(() => dispatch(new Request(payload.callback_url, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ job_id: payload.job_id, status: "done", answer }),
    })).catch(console.error), 100);
    return Response.json({ accepted: true }, { status: 202 });
  }
  if (workspaceFixture && payload.kind === "chat.message") {
    setTimeout(() => {
      dispatch(new Request(payload.callback_url, { method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({job_id:payload.job_id,status:"done",
          answer:"Start small, learn quickly.\n\n1. Choose one clear outcome for your first week.\n2. Build the smallest version that tests the idea.\n3. Share it with a few people and decide what comes next.\n\nLocal webhook fixture — no Viktor agent was called.",
          ...(payload.planning ? {plan:"## A small, reversible start\n1. Clarify the outcome.\n2. Compare the options.\n3. Try one small step and review.\n\nLocal "+(payload.mode==="viktor"?"Viktor":"Basic AI")+" planning fixture — no agent was called."} : {}),
          reasoning:"Local fixture summary: compared a large launch with a smaller, reversible pilot.\nA focused first step makes feedback more useful."}) })).catch(console.error);
    }, 4000);
    return Response.json({accepted:true},{status:202});
  }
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
  if (githubFixtureData && req.url === "/__fixture/github-unconfigured" && req.method === "POST") {
    delete env.ROUTER_GITHUB_TOKEN; delete env.ROUTER_GITHUB_APP_ID; delete env.ROUTER_GITHUB_PRIVATE_KEY; delete env.ROUTER_GITHUB_APP_SLUG;
    res.writeHead(200, { "Content-Type": "application/json" }); return res.end("{}");
  }
  if (githubFixtureData && req.url === "/__fixture/github") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ model_messages: githubReceipts,
      provider_mutations: githubFixtureData.state.mutations || [],
      provider_paths: githubFixtureData.state.calls.map(call => call.path) }));
  }
  if (integrationsFixture && req.url === "/__fixture/integrations") {
    res.writeHead(200,{"Content-Type":"application/json"}); return res.end(JSON.stringify(integrationReceipts));
  }
  if (integrationsFixture && req.url === "/__fixture/integration-approval" && req.method === "POST") { integrationFailure = "approval_required"; res.writeHead(200); return res.end("{}"); }
  if (integrationsFixture && req.url === "/__fixture/integration-success" && req.method === "POST") { integrationFailure = null; res.writeHead(200,{"Content-Type":"application/json"}); res.end("{}"); return; }
  if (integrationsFixture && req.url === "/__fixture/integration-failure" && req.method === "POST") {
    integrationFailure = "provider_unavailable"; res.writeHead(200); return res.end("{}");
  }
  if (holdChat && req.url === "/__fixture/webhooks") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify(held));
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  // Answer the newest held webhook in-process (never over the network): the
  // test posts only the callback fields; job_id and capability stay here.
  if (holdChat && req.url === "/__fixture/answer" && req.method === "POST") {
    const payload = held.at(-1);
    if (!payload) { res.writeHead(404); return res.end("{}"); }
    const fields = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    const out = await dispatch(new Request(payload.callback_url, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...fields, job_id: payload.job_id }) }));
    res.writeHead(out.status, { "Content-Type": "application/json" });
    return res.end(Buffer.from(await out.arrayBuffer()));
  }
  const request = new Request(`http://localhost:${port}${req.url}`, {
    method: req.method,
    headers: req.headers,
    body: chunks.length ? Buffer.concat(chunks) : undefined,
  });
  const out = await dispatch(request);
  res.writeHead(out.status, Object.fromEntries(out.headers));
  res.end(Buffer.from(await out.arrayBuffer()));
}).listen(port, () => console.log(`http://localhost:${port}  Set a fixture PIN in the page. Chat ${chatEnabled ? "enabled (simulated)" : "paused"}.`));
