// Native setup cards through real mobile controls and the in-process Worker/D1.
// All links, accounts and callbacks are local fixtures. Never approves real OAuth.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const openSettingsVia=async page=>{if(await page.locator("#openSettings").isVisible())return page.locator("#openSettings").click();await page.locator("#openHistory").click();await page.locator("#menuSettings").click();await page.locator("#settingsDialog[open]").waitFor();};
const { fork } = require("node:child_process");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const out = process.env.PROOF_DIR;
const fixture = fork(path.join(__dirname,"honest-wait-fixture.mjs"), [], {
  env:{...process.env,PREVIEW_JOBS:"1"},stdio:["ignore","ignore","inherit","ipc"],
});
const gh = "https://github.com/login/oauth/select_account?redirect_uri=https%3A%2F%2Fapi.viktor.com%2Foauth%2Fgithub&client_id=fixture";
const cf = "https://dash.cloudflare.com/oauth2/auth?client_id=fixture";
function wait(event,id) {
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{fixture.off("message",listener);reject(Error("Missing fixture "+event));},10000);
    function listener(m){if(m.event!==event || id!==undefined&&id!==m.id)return;clearTimeout(timer);fixture.off("message",listener);m.error?reject(Error(m.error)):resolve(m);}
    fixture.on("message",listener);
  });
}
let serial=0;
async function command(command,answer){const id=++serial,p=wait("command",id);fixture.send({id,command,answer});await p;}
let browser,page;const errors=[],requests=[];
const at=selector=>page.locator(selector);
const card=(provider,scope="#workspaceIntegrations")=>page.locator(scope+' .integration-card[data-provider="'+provider+'"][data-endpoint="primary"]');
async function shoot(name) { if(out){fs.mkdirSync(out,{recursive:true});await page.screenshot({path:path.join(out,name+".png"),animations:"disabled"});} }
async function fits() {
  for(const width of [320,390,768,1440]) {
    await page.setViewportSize({width,height:844});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"page fits "+width);
    assert.ok(await at("#settingsScroll").evaluate(el=>el.scrollWidth<=el.clientWidth),"settings fits "+width);
  }
  await page.setViewportSize({width:390,height:844});
}
async function settings() {
  await openSettingsVia(page);await at("#settingsDialog[open]").waitFor();
  await at("#integrationsTab").click();await card("github").waitFor();
}
async function connect(provider) {
  const receipt=wait("receipt");await card(provider).getByRole("button",{name:"Connect "+(provider==="github"?"GitHub":"Cloudflare MCP"),exact:true}).click();
  await receipt;await command("accept");
  await card(provider).getByText("Waiting for Viktor",{exact:true}).waitFor();
}
(async()=>{
  await wait("ready");browser=await chromium.launch({headless:true});
  page=await browser.newPage({viewport:{width:390,height:844},deviceScaleFactor:2});
  page.on("pageerror",e=>errors.push(e.message));
  page.on("request",r=>requests.push({method:r.method(),url:r.url()}));
  await page.goto("http://localhost:8798");
  await at("#unlock:not(:disabled)").waitFor();
  // Wait for the existing gate's delayed autofocus before filling confirmation.
  await page.waitForFunction(() => document.activeElement === document.getElementById("password"));
  await at("#password").fill("fixture-integration-pearl-ocean");await at("#confirmPassword").fill("fixture-integration-pearl-ocean");
  await at("#unlock").click();await at("#makeJob:not(:disabled)").waitFor();
  await settings();assert.equal(await at("#settingsDialog [role=tab]").count(),4);
  assert.equal(await card("github").count(),1);assert.equal(await card("cloudflare").count(),1);
  await fits();
  // Keyboard tab navigation includes the new section without changing the draft.
  await at("#integrationsTab").focus();await page.keyboard.press("ArrowRight");assert.equal(await at("#diagnosticsTab").getAttribute("aria-selected"),"true");
  await page.keyboard.press("ArrowLeft");assert.equal(await at("#integrationsTab").getAttribute("aria-selected"),"true");
  await connect("github");
  const dispatches=requests.filter(r=>r.method==="POST"&&r.url.endsWith("/primary/github/connect")).length;
  await at("#refreshIntegrations").click();assert.equal(requests.filter(r=>r.method==="POST"&&r.url.endsWith("/primary/github/connect")).length,dispatches);
  await card("github").getByRole("button",{name:"Open setup chat",exact:true}).click();
  await at("#settingsDialog").waitFor({state:"hidden"});
  await command("reply","Approve Viktor on GitHub: "+gh);
  const inline=card("github","#messages");
  const authorize=inline.getByRole("link",{name:"Authorize Viktor.com on GitHub"});
  await authorize.waitFor();assert.equal(await authorize.getAttribute("href"),gh);assert.equal(await authorize.getAttribute("target"),"_blank");
  assert.match(await authorize.getAttribute("rel"),/noreferrer/);
  await inline.scrollIntoViewIfNeeded();await shoot("after-inline");
  await page.reload();await card("github","#messages").getByRole("link",{name:"Authorize Viktor.com on GitHub"}).waitFor();
  await settings();await card("github").getByRole("link",{name:"Authorize Viktor.com on GitHub"}).waitFor();
  await card("github").scrollIntoViewIfNeeded();await shoot("after-settings");
  await page.setViewportSize({width:1440,height:1000});await shoot("after-settings-desktop");await page.setViewportSize({width:390,height:844});
  await card("github").getByRole("button",{name:"I've Authorized / Verify",exact:true}).click();
  await card("github").getByText("Connected · reported",{exact:true}).waitFor();
  await connect("cloudflare");await command("reply",cf);await at("#refreshIntegrations").click();
  await card("cloudflare").getByRole("link",{name:"Authorize Viktor.com on Cloudflare"}).waitFor();
  await fits();
  await card("cloudflare").getByRole("button",{name:"I've Authorized / Verify",exact:true}).click();
  await card("cloudflare").getByText("Connected · reported",{exact:true}).waitFor();
  // Reset is explicit and clears Router state only; no upstream network request.
  page.once("dialog",d=>d.accept());await card("github").getByRole("button",{name:"Reset in Router",exact:true}).click();
  await card("github").getByRole("button",{name:"Connect GitHub",exact:true}).waitFor();
  await page.reload();await at("#settingsDialog[open]").waitFor();await at("#integrationsTab").click();
  await card("github").getByRole("button",{name:"Connect GitHub",exact:true}).waitFor();
  assert.equal(errors.length,0,errors.join("\n"));
  assert.equal(requests.filter(r=>!r.url.startsWith("http://localhost:8798")).length,0,"no browser egress or OAuth approval");
  console.log("PASS integration UI: four tabs, native setup, shared Settings/Chat cards, safe external link, refresh without dispatch, reload, explicit verify/reset; 320/390/768/1440px");
})().catch(async e=>{console.error(e);console.error("Browser errors:",errors);if(out&&page)await shoot("failure");process.exitCode=1;}).finally(async()=>{await browser?.close();fixture.kill();});
