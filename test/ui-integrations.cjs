// Owner controls through the product UI. Synthetic providers only, no live OAuth.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || "playwright");
const {spawn}=require("node:child_process");
const path=require("node:path"),fs=require("node:fs"),assert=require("node:assert/strict");
const KEY="fixture-owner-only-key-with-32-bytes-minimum",BASE="http://localhost:8797",out=process.env.PROOF_DIR;
const server=spawn(process.execPath,["test/dev-server.mjs"],{cwd:path.join(__dirname,".."),
  env:{...process.env,PORT:"8797",PREVIEW_WORKSPACE:"1",PREVIEW_INTEGRATIONS:"1"},stdio:["ignore","pipe","inherit"]});
const ready=new Promise((resolve,reject)=>{server.stdout.on("data",d=>{if(d.toString().includes(BASE))resolve();});server.once("exit",c=>reject(Error("Fixture exited "+c)));});
let browser,page;const errors=[],requests=[];
const card=provider=>page.locator(`#workspaceIntegrations .integration-card[data-provider="${provider}"][data-endpoint="primary"]`);
async function settings(){
  if(await page.locator("#openSettings").isVisible())await page.locator("#openSettings").click();
  else{await page.locator("#openHistory").click();await page.locator("#menuSettings").click();}
  await page.locator("#settingsDialog[open]").waitFor();await page.locator("#integrationsTab").click();
}
async function unlock(){
  await page.locator("#integrationOwnerKey").fill(KEY);
  await page.getByRole("button",{name:"Unlock owner tools",exact:true}).click();
  await card("github").getByText("Not checked",{exact:true}).waitFor();
  assert.equal(await page.locator("#integrationOwnerKey").inputValue(),"");
}
async function shoot(name){
  if(!out)return;fs.mkdirSync(out,{recursive:true});
  await page.screenshot({path:path.join(out,name+".png"),animations:"disabled"});
}
(async()=>{
  await ready;browser=await chromium.launch({headless:true});
  page=await browser.newPage({viewport:{width:390,height:844},deviceScaleFactor:2,...(out?{recordVideo:{dir:path.join(out,"video"),size:{width:390,height:844}}}:{})});
  page.on("pageerror",e=>errors.push(e.message));page.on("request",r=>requests.push(r.url()));
  await page.goto(BASE);await page.locator("#unlock:not(:disabled)").waitFor();
  await page.waitForFunction(()=>document.activeElement===document.getElementById("password"));
  await page.locator("#password").fill("fixture-integration-pearl-ocean");
  await page.locator("#confirmPassword").fill("fixture-integration-pearl-ocean");await page.locator("#unlock").click();
  await page.locator("#makeJob:not(:disabled)").waitFor();
  await settings();await card("github").getByText("Owner access required",{exact:true}).waitFor();
  assert.ok(!(await page.locator("#workspaceIntegrations").innerText()).includes("fixture-org"));
  await page.locator("#workspaceIntegrations").scrollIntoViewIfNeeded();await shoot("owner-locked-mobile");
  await unlock();
  // Full owner action: select approved resource -> real protocol -> scoped summary.
  await card("github").getByLabel("Approved GitHub resource").selectOption("repo");
  await card("github").getByRole("button",{name:"Check GitHub access",exact:true}).click();
  await card("github").getByText("Verified · read-only",{exact:true}).waitFor();
  await card("github").locator("dd").getByText("fixture-org/router",{exact:true}).waitFor();
  assert.match(await card("github").innerText(),/Open issues and pull requests\s+7/);
  await card("github").scrollIntoViewIfNeeded();await shoot("verified-github-mobile");
  await page.setViewportSize({width:1440,height:1000});await shoot("verified-github-desktop");
  await page.setViewportSize({width:390,height:844});
  const before=await (await page.request.get(BASE+"/__fixture/integrations")).json();
  await page.locator("#refreshIntegrations").click();
  const after=await (await page.request.get(BASE+"/__fixture/integrations")).json();assert.equal(after.length,before.length);
  await card("cloudflare").getByRole("button",{name:"Check Cloudflare MCP access",exact:true}).click();
  await card("cloudflare").getByText("Verified · read-only",{exact:true}).waitFor();
  await card("cloudflare").locator("dd").getByText("fixture-router",{exact:true}).waitFor();
  await card("cloudflare").scrollIntoViewIfNeeded();await shoot("verified-cloudflare-mobile");
  for(const width of [320,390,768,1440]){
    await page.setViewportSize({width,height:1000});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"page fits "+width);
    assert.ok(await page.locator("#settingsScroll").evaluate(el=>el.scrollWidth<=el.clientWidth),"settings fits "+width);
  }
  await page.setViewportSize({width:390,height:844});
  // Lock clears private UI, key and live polling. Reload cannot restore access.
  await page.locator("#lockOwnerTools").click();
  await card("github").getByText("Owner access required",{exact:true}).waitFor();
  assert.ok(!(await page.locator("#workspaceIntegrations").innerText()).includes("fixture-org"));
  await page.reload();await page.locator("#settingsDialog[open]").waitFor();await page.locator("#integrationsTab").click();
  await card("github").getByText("Owner access required",{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>JSON.stringify({...localStorage,...sessionStorage}).includes("fixture-owner")),false);
  await page.locator("#integrationOwnerKey").fill("wrong-owner-key-with-32-characters-minimum");
  await page.getByRole("button",{name:"Unlock owner tools",exact:true}).click();
  await page.locator("#integrationsMessage").getByText("Owner access key required.",{exact:true}).waitFor();
  assert.equal(await page.locator("#workspaceIntegrations").innerText(),"");
  await page.locator("#integrationOwnerKey").fill(KEY);await page.getByRole("button",{name:"Unlock owner tools",exact:true}).click();
  await card("github").getByText("Verified · read-only",{exact:true}).waitFor();
  page.once("dialog",d=>d.accept());await card("github").getByRole("button",{name:"Clear saved check",exact:true}).click();
  await card("github").getByText("Not checked",{exact:true}).waitFor();
  await page.request.post(BASE+"/__fixture/integration-failure");
  await card("github").getByRole("button",{name:"Check GitHub access",exact:true}).click();
  await card("github").getByText("Provider check failed",{exact:true}).waitFor();
  await page.locator("#closeSettings").click();await page.locator("#settingsDialog").waitFor({state:"hidden"});
  await settings();await card("github").getByText("Owner access required",{exact:true}).waitFor();
  assert.ok(!(await page.locator("#workspaceIntegrations").innerText()).includes("fixture-org"));
  await page.request.post(BASE+"/__fixture/integration-success");
  // Use explicit deterministic tools directly from the Chat composer, not model text.
  await page.locator("#closeSettings").click();
  await page.locator("#settingsDialog").waitFor({state:"hidden"});
  await page.locator("#openChatTools").click();await page.locator("#toolsDialog[open]").waitFor();
  const setup=page.getByRole("link",{name:"Open Viktor integrations",exact:true});
  assert.equal(await setup.getAttribute("href"),"https://app.viktor.com/integrations");
  assert.equal(await setup.getAttribute("rel"),"noopener noreferrer");
  await page.locator("#integrationOwnerKey").fill(KEY);
  await page.getByRole("button",{name:"Unlock owner tools",exact:true}).click();
  await card("github").getByLabel("GitHub read action").selectOption("list_pull_requests");
  await card("github").getByRole("button",{name:"List open pull requests",exact:true}).click();
  const pull=card("github").getByRole("link",{name:"#17 Improve webhook routing",exact:true});
  await pull.waitFor();assert.equal(await pull.getAttribute("href"),"https://github.com/fixture-org/router/pull/17");
  await card("github").scrollIntoViewIfNeeded();await shoot("chat-open-pull-requests");
  await card("cloudflare").getByLabel("Cloudflare MCP read action").selectOption("latest_deployment");
  await card("cloudflare").getByRole("button",{name:"Latest Worker deployment",exact:true}).click();
  await page.locator('#workspaceIntegrations .integration-card[data-provider="cloudflare"][data-action="latest_deployment"]').getByText("Verified · read-only",{exact:true}).waitFor();
  await page.setViewportSize({width:390,height:1000});
  await card("cloudflare").scrollIntoViewIfNeeded();await shoot("chat-latest-deployment");
  await page.setViewportSize({width:390,height:844});
  assert.ok(!requests.some(url=>url.endsWith("/api/chat/send")),"no model dispatch for tool actions");
  const receipts=await (await page.request.get(BASE+"/__fixture/integrations")).json();
  assert.ok(receipts.some(r=>r.action==="list_pull_requests"));assert.ok(receipts.some(r=>r.action==="latest_deployment"));
  await page.request.post(BASE+"/__fixture/integration-approval");
  await card("cloudflare").getByRole("button",{name:"Read again",exact:true}).click();
  await card("cloudflare").getByText("Approval required in Viktor",{exact:true}).waitFor();
  assert.equal(await card("cloudflare").locator("[data-provider-result]").count(),0);
  await page.locator("#closeChatTools").click();await page.locator("#toolsDialog").waitFor({state:"hidden"});
  assert.equal(await page.locator("#integrationOwnerKey").inputValue(),"");
  await page.locator("#openChatTools").click();await card("github").getByText("Owner access required",{exact:true}).waitFor();
  assert.ok(!(await page.locator("#toolsDialog").innerText()).includes("Improve webhook routing"));
  await page.locator("#closeChatTools").click();await settings();
  await card("github").getByText("Owner access required",{exact:true}).waitFor();
  assert.ok(!requests.some(url=>!url.startsWith(BASE)),"no browser egress");
  assert.deepEqual(errors,[]);
  console.log("PASS integration UI: Chat tools list PRs/latest deployment without model dispatch, generic Viktor setup navigation, owner unlock/lock/reload/wrong key, scoped summaries, refresh, clear/failure, 320/390/768/1440px; synthetic only");
})().catch(async e=>{console.error(e);if(page&&out)await shoot("failure");process.exitCode=1;}).finally(async()=>{await browser?.close();server.kill();});
