const {fillOwnerCredentials}=require("./owner-fixture.cjs");
// Real page controls against the Worker and SQLite. No external fetch, real
// credentials, live balance, network webhook or paid agent.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const openSettingsVia=async page=>{if(await page.locator("#openSettings").isVisible())return page.locator("#openSettings").click();await page.locator("#openHistory").click();await page.locator("#menuSettings").click();await page.locator("#settingsDialog[open]").waitFor();};
const { fork } = require("node:child_process");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const password = require("node:crypto").randomBytes(16).toString("base64url");
const out = process.env.PROOF_DIR;
const origin = "http://localhost:8798";
const fixture = fork(path.join(__dirname, "honest-wait-fixture.mjs"), [], {
  env:{...process.env, PREVIEW_JOBS:"1"}, stdio:["ignore","inherit","inherit","ipc"]
});
const receipts = [];
fixture.on("message", message => { if (message.event === "receipt") receipts.push(message); });
function waitFor(name, id) {
  return new Promise((resolve, reject) => {
    function listener(m) {
      if (m.event !== name || (id !== undefined && id !== m.id)) return;
      clearTimeout(timer); fixture.off("message", listener);
      if (m.error) reject(Error(m.error)); else resolve(m);
    }
    const timer = setTimeout(() => { fixture.off("message", listener); reject(Error("Missing " + name)); }, 10000);
    fixture.on("message", listener);
  });
}
let serial = 0;
async function command(command, answer) {
  const id = ++serial, result = waitFor("command", id);
  fixture.send({id, command, answer}); await result;
}

let browser, page;
const at = selector => page.locator(selector);
const click = selector => selector === "#openSettings" ? openSettingsVia(page) : at(selector).click();
const text = (selector, hasText) => at(selector).filter({hasText}).waitFor();
const shoot = async name => {
  if (!out) return;
  fs.mkdirSync(out, {recursive:true});
  await page.screenshot({path:path.join(out, name+".png")});
};
const requests = [], errors = [];
const count = (method, route) => requests.filter(r => r.method === method && r.path === route).length;
const posts = route => requests.filter(r => r.method === "POST" && r.path === route);
const writes = route => requests.filter(r => r.method !== "GET" && r.path === route);
const dialog = yes => page.once("dialog", d => yes ? d.accept() : d.dismiss());
async function acceptAfter(selector, confirm = false) {
  const next = waitFor("receipt");
  if (confirm) dialog(true);
  await click(selector); await next; await command("accept");
  await text("#bannerState","Running");
}
async function fits(selector, widths) {
  for (const width of widths) {
    await page.setViewportSize({width,height:width===320?568:844});
    assert.equal(await page.evaluate(selector => {
      const el = document.querySelector(selector);
      return el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth;
    }, selector), true, selector+" fits "+width);
  }
}
const hidden = selector => at(selector).waitFor({state:"hidden"});
const visible = selector => at(selector).waitFor();
const make = async () => { await click("#makeJob"); await visible("#jobFields:not(:disabled)"); };
const save = async () => { await click("#saveSettings"); await text("#settingsMessage","Changes saved."); };

async function signIn() {
  await page.goto(origin);
  await visible("#unlock:not(:disabled)");
  assert.equal(requests.filter(r => r.path.startsWith("/api/")).length,0);
  await fillOwnerCredentials(page);await at("#password").fill(password); await at("#confirmPassword").fill(password);
  await click("#unlock");
  await visible("#makeJob:not(:disabled)");
  assert.equal(await at("#workspaceStrip #poolPill").count(),0);
  await click("#openSettings");await click("#poolDetails summary");await text("#poolAge","Not linked");await click("#closeSettings");
  await fits("#workspaceStrip",[320,768,1440,390]);
}
async function credits() {
  await click("#openSettings"); await visible("#settingsDialog[open]");
  assert.equal(new URL(page.url()).hash,"#settings");
  await click("#connectCredits:not(:disabled)");
  await text("#billingPool","4,200");
  await shoot("settings-pool-phone");
  await click("#poolDetails summary");
  await text("#stripReward","80"); await text("#stripBilling","4,200"); await text("#stripTopUp","300");
  assert.doesNotMatch(await at("#poolPill").innerText(), /4,?580|4,?280/);
  await click("#syncPool"); await text("#poolMessage","No duplicate sync");
  assert.equal(posts("/api/pool/sync").length,1);
  // Shape matches /api/pool/status, including internal fields that must never
  // become a headline. Only response rendering is mocked for these edge cases.
  const status = await (await page.request.get(origin+"/api/pool/status")).json();
  const original = status.credits;
  const unknown = {value:null, status:"unavailable", updated_at:null};
  const zero = {...original.pools.billing, value:0};
  const variants = [
    [{...original,pools:{...original.pools,billing:zero,top_up:unknown}}, "Partial", ["80","0","—"]],
    [{...original,stale:true,age_ms:360000}, "Stale", ["80","4,200","300"]],
    [{...original,source:"api",pools:{balance:zero}}, "Just now", ["0"]],
    [{...original,source:"none",pools:{balance:unknown}}, "Unknown", ["—","—","—"]]
  ];
  for (const [credits,label,values] of variants) {
    await page.route("**/api/pool/status", r => r.fulfill({json:{...status,credits:{...credits,total:987654,non_topup:876543}}}));
    await page.reload(); await click("#poolDetails summary"); await text("#poolAge",label);
    assert.deepEqual(await at("#openPool span:not(.freshness)>b:visible").allTextContents(),values);
    assert.doesNotMatch(await at("#poolPill").innerText(),/987,?654|876,?543/);
    if (label==="Stale") await shoot("stale-phone");
    await page.unroute("**/api/pool/status");
  }
  await page.route("**/api/pool/status", r => r.fulfill({json:{...status,bridge:{...status.bridge,status:"pending"}}}));
  await page.reload(); await click("#poolDetails summary"); await text("#poolAge","Syncing");
  assert.equal(await at("#syncPool").isDisabled(),true);
  await page.unroute("**/api/pool/status");
  await page.reload(); await click("#poolDetails summary"); await text("#stripBilling","4,200");
  await page.route("**/api/pool/sync", r => r.abort(), {times:1});
  await click("#syncPool"); await text("#poolAge","Stale");
  assert.equal(await at("#stripBilling").innerText(),"4,200");
  await click("#syncPool"); await text("#poolAge","Just now");
  await click("#closeSettings");
  console.log("PASS approved credit bridge, one-tap sync and cooldown, stale/partial/unknown/zero/API and failed sync; no total");
}

async function settings() {
  await click("#openSettings"); await click("#agentTab");await visible("#persistentMode:not(:disabled)");
  assert.equal(await at("#persistentMode").isChecked(),true);
  await click("#persistentMode");await click("#integrationsTab");await click("#poolFailover");
  await at("#jobTimeout").selectOption("30");await click("#poolTab");await at("#defaultLimit").fill("25");
  await at("#creditFloor").fill("-1");
  await click("#poolTab"); await page.keyboard.press("ArrowRight");
  assert.equal(await at("#agentTab").getAttribute("aria-selected"),"true");
  await click("#planFirst"); await at("#scopeLock").selectOption("strict");
  await text("#settingsMessage","Unsaved");
  assert.equal(await at("[role=tab][data-dirty=true]").count(),3);
  await shoot("settings-agent-phone");
  dialog(false); await page.keyboard.press("Escape");
  await visible("#settingsDialog[open]");
  await click("#saveSettings"); await text("#settingsMessage","highlighted");
  assert.equal(writes("/api/settings").length,0,"no write with invalid values on a hidden tab");
  await at("#creditFloor").fill("1500");
  await page.route("**/api/settings", r => r.fulfill({status:503,json:{error:"Settings unavailable."}}), {times:1});
  await click("#saveSettings"); await text("#settingsMessage","Not saved");
  assert.equal(await at("#defaultLimit").inputValue(),"25");
  await save();
  assert.deepEqual(posts("/api/settings").at(-1).body, {action:"update",settings:{
    persistent_mode:false, pool_failover:false, default_job_credit_limit:25, job_timeout_s:30, plan_first:true, scope_lock:"strict"
  }});
  await page.reload();await click("#agentTab"); await visible("#persistentMode:not(:disabled)");
  assert.equal(await at("#persistentMode").isChecked(),false);
  assert.equal(await at("#jobTimeout").inputValue(),"30");
  await click("#agentTab");
  await at("#pinnedObjective").fill("https://hooks.example.com/alternate?token=fixture-value");
  await click("#saveSettings"); await text("#settingsMessage","highlighted");
  assert.equal(writes("/api/settings").length,2,"do not save private links as context");
  await click("#discardSettings");
  await click("#poolTab");
  await click("#protectTopup"); await click("#discardSettings");
  assert.equal(await at("#protectTopup").isChecked(),true);
  assert.equal(await at("#saveSettings").isDisabled(),true);
  await click("#diagnosticsTab");await click("#diagnosticsDetails summary"); await text("#diagEligible","1 of 1");
  await click("#refreshDiagnostics"); await text("#diagnosticsMessage","refreshed");
  await shoot("settings-diagnostics-phone");
  await click("#closeSettings");
  await make(); assert.equal(await at("#jobPersistent").isChecked(),false);
  assert.equal(await at("#jobFailover").isDisabled(),true);
  assert.equal(await at("#jobFailover").isChecked(),false);
  await text("#jobFailoverHelp","workspace settings"); await click("#closeJob");
  await click("#openSettings");await click("#integrationsTab"); await click("#poolFailover"); await save();
  console.log("PASS tabs, keyboard, draft badges, discard, hidden validation, failed save and persisted typed job defaults");
}

async function endpoints() {
  const route = "/api/pool/endpoints";
  const url = "https://hooks.example.com/alternate?token=hidden-ui-value";
  await click("#addEndpoint");
  await at("#endpointUrl").fill(url); await at("#endpointLabel").fill("Research backup");
  await click("#saveEndpoint");
  assert.equal(posts(route).length,0,"explicit same workspace confirmation required");
  await click("#sameWorkspace"); await click("#saveEndpoint"); await hidden("#endpointDialog");
  assert.equal(await at("#endpointUrl").inputValue(),"");
  await text("#endpoints","Research backup");
  await click("#endpoints button");
  assert.equal(await at("#endpointUrl").inputValue(),"");
  await at("#endpointPriority").fill("3"); await click("#endpointEnabled"); await click("#saveEndpoint");
  await text("#endpoints","Priority 3");
  await click("#endpoints button"); dialog(true); await click("#removeEndpoint"); await hidden("#endpointDialog");
  await hidden("#endpoints button");
  // A legacy saved link is ineligible until confirmed independently.
  await click("#savedLinks summary"); await at("#webhookUrl").fill(url); await click("#addWebhook");
  await text("#endpoints","Unconfirmed"); dialog(true); await click("#endpoints button");
  await text("#endpoints","Eligible"); await click("#endpoints button");
  await at("#endpointLabel").fill("Research backup"); await click("#saveEndpoint");
  await hidden("#endpointDialog"); await text("#endpoints","Research backup");
  assert.equal(await at("#webhookUrl").inputValue(),"");
  assert.doesNotMatch(await at("body").textContent(),/hidden-ui-value|local-fixture|callback_hash|session_hash/);
  await click("#closeSettings");
  console.log("PASS masked same-workspace endpoint add, edit, priority, disable, remove and explicit legacy confirmation");
}

async function projects() {
  await click("#openProjects"); await visible("#projectForm");
  await at("#projectName").fill("Orbit"); await at("#projectDescription").fill("Launch checklist");
  await at("#projectObjective").fill("Build a small pilot for the first week.");
  assert.equal(await at("#projectScope").inputValue(),"strict");
  await click("#projectFailover");
  await click("#saveProject"); await text("#busMessage","No handoffs");
  assert.equal(posts("/api/projects").length,1);
  const id = await at("#projectChoice").inputValue();
  await click("#editProject"); await at("#projectName").fill("Orbit release");
  await at("#projectObjective").fill("x".repeat(2001)); await click("#saveProject");
  assert.equal(count("PATCH","/api/projects/"+id),0,"pinned objective cap enforced");
  await at("#projectTier").selectOption("boosted"); await text("#objectiveCount","32,000");
  await at("#projectObjective").fill("Launch a small pilot this week.");
  await at("#projectScope").selectOption("scoped");
  await shoot("edit-project-phone");
  await click("#saveProject"); await text("#projectMessage","saved");
  assert.equal(count("PATCH","/api/projects/"+id),1);
  await click("#closeProjects"); await page.reload();
  await visible("#activeProject:not(:disabled)");
  assert.equal(await at("#activeProject").inputValue(),id);
  await at("#activeProject").selectOption(""); await at("#activeProject").selectOption(id);
  await shoot("workspace-phone");
  await fits("#workspaceStrip",[320,768,1440]); await shoot("workspace-desktop");
  await fits("#workspaceStrip",[390]);
  console.log("PASS project create, edit, objective cap, scope and active project on reload");
  return id;
}

async function lifecycle(project) {
  const prompt = "Plan a one-week pilot for the new release.";
  await make();
  assert.equal(await at("#jobProject").inputValue(),project);
  assert.equal(await at("#jobFailover").isDisabled(),true); await text("#jobFailoverHelp","this project");
  await at("#jobProject").selectOption("");
  assert.equal(await at("#jobFailover").isChecked(),true);
  assert.equal(await at("#jobFailover").isEnabled(),true);
  await at("#jobProject").selectOption(project);
  await at("#jobPrompt").fill(prompt); await at("#jobLimit").fill("0.5");
  await click("#dispatchJob"); assert.equal(posts("/api/jobs").length,0);
  await at("#jobLimit").fill("50"); await click("#jobPersistent");
  await shoot("make-job-phone");
  await fits("#jobDialog",[320,768,1440,390]);
  await acceptAfter("#dispatchJob");
  const job = posts("/api/jobs")[0].body, chat = job.chat_id;
  assert.deepEqual(job,{chat_id:chat,project_id:project,prompt,persistent_mode:true,failover_enabled:false,credit_limit:50});
  assert.match(receipts[0].messages.at(-1).content,/Scope lock \(scoped\)[\s\S]*Plan first:[\s\S]*Launch a small pilot/);
  await command("progress","The pilot has three milestones.");
  await text("#liveReplyBody","three milestones");
  await page.reload(); await text("#bannerTitle","Active Persistent Job");
  await text("#bannerState","Running"); await text("#liveReplyBody","three milestones");
  assert.equal(new URL(page.url()).hash,"#"+chat);
  await shoot("running-phone");
  await page.evaluate(()=>sessionStorage.removeItem("router-active-project"));
  await page.goto(origin+"/"); await text("#bannerState","Running"); await text("#liveReplyBody","three milestones");
  await visible("#activeProject:not(:disabled)");
  assert.equal(await at("#activeProject").inputValue(),project,"the attached job restores an absent selection");
  assert.equal(receipts.length,1); assert.equal(posts("/api/jobs").length,1);
  assert.equal(posts("/api/chat/send").length,0);
  assert.equal(requests.filter(r=>r.path.startsWith("/api/chat/jobs/")).length,0,"no stale message polling");
  dialog(true); await click("#stop"); await text("#bannerState","Paused"); await hidden("#pending");
  assert.equal(await at("#send").isDisabled(),true,"a paused job owns this chat");
  await page.goto(origin+"/"); await text("#bannerState","Paused"); await text("#messages",prompt);
  assert.equal(receipts.length,1,"manual pause survives reopen");
  await click("#activeJobBanner"); await visible("#resumeForm");
  await at("#resumeLimit").fill("80"); await acceptAfter("#resumeJob",true);
  await command("spend");await click("#openSettings");await click("#poolDetails summary"); await click("#syncPool"); await text("#stripBilling","4,100");await click("#closeSettings");
  await text("#bannerState","Limit reached"); await hidden("#pending");
  await click("#activeJobBanner"); await text("#jobReason","Raise or clear");
  await page.getByRole("heading",{name:"Limit reached · Persistent Mode"}).waitFor();
  assert.equal(await at("#jobText").textContent(),prompt);
  await shoot("credit-limit-phone");
  await click("#resumeJob"); await text("#jobStatusMessage","Raise the limit");
  assert.equal(receipts.length,2);
  await at("#resumeLimit").fill("0"); await acceptAfter("#resumeJob",true);
  await command("reply","Draft ready. <em>Run a small pilot.</em>");
  await text("#messages .assistant","Draft ready"); await hidden("#activeJobBanner");
  assert.equal(await at("#send").isVisible(),true);
  const polls = () => requests.filter(r=>r.method==="GET" && r.path.startsWith("/api/jobs/")).length;
  const ended = polls(); await page.waitForTimeout(1800);
  assert.equal(polls(),ended,"terminal job polling stopped");
  assert.equal(posts("/api/jobs").length,1); assert.equal(receipts.length,3,"only two explicit resumes");
  console.log("PASS real dispatch, public progress, hash and plain reopen, manual pause, spend-limit pause, resume and terminal stop");
}

async function handoffs(project) {
  const route = "/api/projects/"+project+"/context-bus";
  await click("#openProjects"); await text("#packets","Draft ready");
  assert.equal(await at("#packets details").count(),3);
  assert.equal(await at("#packets em").count(),0,"packet data is plain text, not HTML");
  assert.match(await at("#packets").textContent(),/Goal.*Launch a small pilot.*Completed.*Draft ready.*Remaining/s);
  await shoot("context-bus-phone");
  await fits("#projectsDialog",[320,768,1440,390]);
  dialog(false); await click("#clearBus"); assert.equal(count("DELETE",route),0);
  dialog(true); await click("#clearBus"); await text("#busMessage","cleared");
  await click("#refreshBus"); await text("#busMessage","No handoffs"); await click("#closeProjects");
  assert.equal(count("DELETE",route),1);
  await click("#openHistory"); await click("#menuJobs"); await text("#jobSummary","Completed");
  await hidden("#resumeForm"); await hidden("#pauseJob"); await hidden("#cancelJob"); await click("#closeJobStatus");
  console.log("PASS scoped packet history, safe text, clear confirmation, persisted empty bus and completed job details");
}

async function topupAndFailover() {
  await click("#openSettings"); await visible("#creditFloor:not(:disabled)");
  await at("#creditFloor").fill("5000"); await save(); await click("#closeSettings");
  await make(); await at("#jobProject").selectOption("");
  await at("#jobPrompt").fill("Review the pilot handoff.");
  await text("#jobGuardrail","Top-up is protected");
  // Losing the HTTP acknowledgment must not lead to another POST.
  await page.route("**/api/jobs", async route => { await route.fetch(); await route.abort(); }, {times:1});
  await click("#dispatchJob"); await text("#bannerState","Top-up protected");
  assert.equal(posts("/api/jobs").length,2);
  assert.equal(Object.hasOwn(posts("/api/jobs").at(-1).body,"credit_limit"),false);
  assert.equal(posts("/api/jobs").at(-1).body.persistent_mode,false);
  assert.equal(posts("/api/jobs").at(-1).body.failover_enabled,true);
  await hidden("#pending"); await click("#activeJobBanner"); await visible("#topupConsent");
  assert.equal(await at("#resumeLimit").inputValue(),"25");
  await click("#resumeJob"); assert.equal(receipts.length,3,"no top-up spend without consent");
  await click("#approveTopup");
  const primary = waitFor("receipt"); dialog(true); await click("#resumeJob"); await primary;
  const backup = waitFor("receipt"); await command("refuse"); assert.equal((await backup).backup,true);
  await command("accept"); await text("#bannerState","Running");
  assert.deepEqual(requests.filter(r=>r.path.endsWith("/resume")).at(-1).body,{credit_limit:25,approve_topup:true});
  await click("#activeJobBanner"); await text("#jobEndpoint","Research backup");
  await text("#jobCounts","0 · 1"); dialog(true); await click("#cancelJob");
  await text("#jobSummary","Failed"); await hidden("#cancelJob"); await hidden("#activeJobBanner");
  assert.match(await at("#recentJobs option:checked").textContent(),/^Failed/);
  await command("reply","Late response must not be shown.");
  await click("#closeJobStatus"); await page.reload(); await visible("#makeJob:not(:disabled)");
  assert.doesNotMatch(await at("#messages").innerText(),/Late response/);
  assert.equal(await at("#activeJobBanner").isVisible(),false);
  assert.equal(posts("/api/jobs").length,2);
  console.log("PASS lost 202 recovery, top-up approval, actual refusal → same-workspace failover, final cancel and ignored late answer");
}

async function automaticRecovery() {
  await make(); await at("#jobPrompt").fill("List the remaining pilot tasks.");
  await click("#jobFailover"); await click("#jobPersistent"); await at("#jobLimit").fill("0");
  await click("#dispatchJob"); await text("#bannerState","Top-up protected");
  await page.reload(); await text("#bannerState","Top-up protected"); await hidden("#pending");
  const job = posts("/api/jobs").at(-1).body;
  assert.equal(job.failover_enabled,false); assert.equal(job.persistent_mode,true);
  assert.equal(job.credit_limit,0); assert.equal(receipts.length,5);
  await click("#openSettings"); await visible("#creditFloor:not(:disabled)");
  await at("#creditFloor").fill("1000");
  const resumed = waitFor("receipt");
  await save(); await click("#closeSettings");
  await resumed; await command("accept"); await text("#bannerState","Running");
  assert.equal(posts("/api/jobs").length,3,"server recovery does not create another job");
  assert.equal(requests.filter(r=>r.path.endsWith("/resume")).length,3,"no extra resume POST");
  await command("fail","Pilot was interrupted.");
  await hidden("#activeJobBanner"); await hidden("#pending"); await text("#jobMessage","Job stopped");
  await click("#openHistory"); await click("#menuJobs"); await text("#jobSummary","Failed");
  await visible("#resumeForm"); await hidden("#pauseJob"); await hidden("#cancelJob");
  await click("#closeJobStatus");
  console.log("PASS persistent top-up pause → automatic recovery without POST after floor change → failed, explicit resume only");
}

(async () => {
  await waitFor("ready");
  browser = await chromium.launch({headless:true,args:["--no-sandbox"]});
  page = await browser.newPage({viewport:{width:390,height:844},deviceScaleFactor:2,reducedMotion:"reduce",isMobile:true,hasTouch:true});
  page.setDefaultTimeout(10000);
  page.on("pageerror", e => errors.push(e.message));
  page.on("request", r => {
    const url = new URL(r.url());
    if (url.origin !== origin) errors.push("External request");
    // Never retain link inputs or credentials in the request trace.
    const body = /^\/api\/(?:jobs(?:\/.*)?|settings|projects)$/.test(url.pathname) && r.method()==="POST" ? r.postDataJSON() : null;
    requests.push({method:r.method(),path:url.pathname,body});
  });
  await signIn(); await credits(); await settings(); await endpoints();
  const project = await projects(); await lifecycle(project); await handoffs(project);
  await topupAndFailover(); await automaticRecovery();
  await click("#openSettings"); await click("#diagnosticsTab"); await click("#lock"); await visible("#locked");
  assert.equal(await at("#stripReward").textContent(),"—");
  assert.equal(await at("#activeProject option").count(),0);
  assert.equal(await at("#packets").textContent(),"");
  assert.doesNotMatch(await at("body").textContent(),/Orbit release|Launch a small pilot|Research backup|hidden-ui-value|local-fixture/);
  assert.equal(await page.evaluate(()=>!!sessionStorage.getItem("router-active-project")),false);
  assert.deepEqual(errors,[]);
  console.log("PASS lock clears private state, no external requests or browser exceptions");
})().catch(async error => {
  console.error(error);
  if (page) await shoot("ui-jobs-error");
  process.exitCode=1;
}).finally(async () => { await browser?.close(); fixture.kill(); });
