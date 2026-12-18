const {fillOwnerCredentials}=require("./owner-fixture.cjs");
// Synthetic only. No real account, secret, billing read or external delivery.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||"playwright");
const {spawn}=require("node:child_process"),fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
const root=process.env.ROOT||path.resolve(__dirname,".."),out=process.env.PROOF_DIR;
const ready=page=>page.waitForFunction(()=>{const app=document.querySelector("#app");return app&&!app.hidden&&!app.inert});
async function settings(page){
  if(await page.locator("#settingsDialog[open]").count())return;
  if(await page.locator("#openSettings").isVisible())await page.locator("#openSettings").click();
  else{await page.locator("#openHistory").click();await page.locator("#menuSettings").click();}
  await page.locator("#settingsDialog[open]").waitFor();
}
(async()=>{
  if(out)fs.mkdirSync(out,{recursive:true});
  const server=spawn(process.execPath,["test/dev-server.mjs"],{cwd:root,env:{...process.env,PORT:"8818",PREVIEW_WORKSPACE:"1",PREVIEW_WEBHOOKS:"1",PREVIEW_USAGE:"1"},stdio:["ignore","pipe","pipe"]});
  let browser;
  try{
    await new Promise((resolve,reject)=>{server.stdout.on("data",b=>{if(String(b).includes("http://"))resolve()});server.on("error",reject);server.on("exit",c=>reject(Error("Local fixture exited "+c)))});
    browser=await chromium.launch({headless:true,args:["--no-sandbox"]});
    const page=await browser.newPage({viewport:{width:430,height:1120},deviceScaleFactor:2,reducedMotion:"reduce"}),errors=[];
    page.on("pageerror",e=>errors.push(String(e)));
    await page.route("**/*",r=>new URL(r.request().url()).origin==="http://localhost:8818"?r.continue():r.abort());
    await page.goto("http://localhost:8818");await page.locator("#unlock:not([disabled])").waitFor();
    await fillOwnerCredentials(page);await page.locator("#password").fill("synthetic-password");await page.locator("#confirmPassword").fill("synthetic-password");
    await page.locator("#unlock").click();await ready(page);await settings(page);
    const base=process.env.EXPECT_BASE==="1";
    await page.locator("#refreshWorkspaceUsage:not([disabled])").waitFor();
    assert.equal(await page.locator("#overallUsageValue").innerText(),base?"—":"— / 10,000,000");
    await page.locator("#refreshWorkspaceUsage").click();await page.waitForTimeout(300);
    await page.reload();await ready(page);await settings(page);
    await page.locator("#overallUsageValue").filter({hasText:base?"12,000 / 32,000":"12,000 / 10,000,000"}).waitFor();
    assert.match(await page.locator("#overallUsagePercent").innerText(),base?/37.5%/:/0.12% of monthly reporting target used/);
    const rows=page.locator(".workspace-usage-row");assert.equal(await rows.count(),2);
    assert.match(await rows.nth(0).innerText(),/Personal.*50%/s);
    assert.match(await rows.nth(1).innerText(),/Studio.*25%/s);
    assert.equal(await page.locator("#overallUsageBar").getAttribute("aria-valuetext"),base?
      "37.5% of configured reporting budget used":"0.12% of monthly reporting target used");
    assert.equal(await page.locator("#overallUsageBar > i").evaluate(el=>el.style.width),base?"37.5%":"0.12%");
    await page.locator("#overallUsageTitle").click();await page.waitForTimeout(300);
    if(out)await page.screenshot({path:path.join(out,base?"before.png":"after.png")});
    if(base){console.log("PASS base: 12k / 32k summed budgets = 37.5%; workspace rows 50% and 25%");return;}
    for(const width of [1440,768,390,320]){
      await page.setViewportSize({width,height:1120});
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,"overflow "+width);
      await page.locator("#workspaceUsage").scrollIntoViewIfNeeded();
      if(out)await page.screenshot({path:path.join(out,"usage-"+width+".png")});
    }
    // Source labels are text; partial observations never invent a usage total.
    const report=await (await page.request.get("http://localhost:8818/api/usage")).json();
    let fixture={...report,sources:report.sources.map((s,i)=>({...s,label:i===0?"<img src=x onerror=alert(1)>":s.label,
      used:i===0?8000:null,total:i===0?16000:null,percent:i===0?50:null,status:i===0?"stale":"unavailable",
      updated_at:i===0?s.updated_at:null})),
      summary:{...report.summary,used:null,percent:null,known_used:8000,reported:1,status:"partial"}};
    await page.route("**/api/usage",r=>r.fulfill({json:fixture}));
    await page.reload();await ready(page);await settings(page);
    await page.locator("#usageStatus").filter({hasText:/Partial/}).waitFor();
    assert.equal(await page.locator("#overallUsageValue").innerText(),"— / 10,000,000");
    assert.equal(await page.locator("#overallUsageBar").isHidden(),true);
    assert.equal(await page.locator("#workspaceUsageRows img").count(),0);
    assert.match(await rows.nth(0).innerText(),/Stale/);
    assert.match(await rows.nth(1).innerText(),/Usage unavailable.*Budget unavailable/s);
    if(out)await page.screenshot({path:path.join(out,"partial-320.png")});
    // Missing row budgets cannot erase complete measured overall usage.
    fixture={...report,sources:report.sources.map(s=>({...s,total:null,percent:null,status:"partial"}))};
    await page.reload();await ready(page);await settings(page);
    await page.locator("#overallUsagePercent").filter({hasText:/0.12%/}).waitFor();
    assert.match(await rows.nth(0).innerText(),/8,000 credits used.*Budget unavailable/s);
    assert.equal(await rows.nth(0).locator(".workspace-usage-top strong").nth(1).innerText(),"—");
    // Over-target values are explicit; bars clamp visually, never reject usage.
    fixture={...report,sources:report.sources.map((s,i)=>({...s,used:i===0?12000000:8000000,
      percent:i===0?75000:50000})),summary:{...report.summary,used:20000000,known_used:20000000,percent:200}};
    await page.reload();await ready(page);await settings(page);
    await page.locator("#overallUsagePercent").filter({hasText:/200%/}).waitFor();
    assert.equal(await page.locator("#overallUsageBar").getAttribute("aria-valuenow"),"100");
    assert.match(await page.locator("#overallUsageBar").getAttribute("aria-valuetext"),/200%/);
    assert.equal(await page.locator("#overallUsageValue").innerText(),"20,000,000 / 10,000,000");
    assert.equal(await rows.nth(0).locator("[role=progressbar]").getAttribute("aria-valuenow"),"100");
    // A single credit must not be rounded into fake zero percent.
    fixture={...report,sources:report.sources.map((s,i)=>({...s,used:i===0?1:0,percent:i===0?0.00625:0})),
      summary:{...report.summary,used:1,known_used:1,percent:1/10000000*100}};
    await page.reload();await ready(page);await settings(page);
    await page.locator("#overallUsagePercent").filter({hasText:/0.00001%/}).waitFor();
    assert.match(await rows.nth(0).innerText(),/0.00625%/);
    assert.ok(Number(await page.locator("#overallUsageBar").getAttribute("aria-valuenow"))>0);
    if(out)await page.screenshot({path:path.join(out,"tiny-320.png")});
    fixture={...fixture,summary:{...fixture.summary,total:Number.MAX_SAFE_INTEGER,percent:1/Number.MAX_SAFE_INTEGER*100}};
    await page.reload();await ready(page);await settings(page);
    await page.locator("#overallUsagePercent").filter({hasText:/<0.000001%/}).waitFor();
    // The known target is not fabricated usage when no sources are approved.
    fixture={...report,sources:[],summary:{...report.summary,used:null,percent:null,known_used:null,reported:0,count:0,status:"unavailable"}};
    await page.reload();await ready(page);await settings(page);
    await page.locator("#overallUsagePercent").filter({hasText:/No approved/}).waitFor();
    assert.equal(await page.locator("#overallUsageValue").innerText(),"— / 10,000,000");
    assert.equal(await page.locator("#overallUsageBar").isHidden(),true);
    // Invalid operator target stays unavailable; never silently revert to 10m.
    fixture={...report,target_configuration_error:true,summary:{...report.summary,total:null,percent:null,status:"partial"}};
    await page.reload();await ready(page);await settings(page);
    await page.locator("#usageStatus").filter({hasText:/target needs the authorized operator/}).waitFor();
    assert.equal(await page.locator("#overallUsageValue").innerText(),"12,000 / —");
    assert.deepEqual(errors,[]);
    console.log("PASS usage: real controls/callbacks -> independent 10m target and unchanged rows; responsive, partial/stale, tiny/zero, unknown budgets, over-target, invalid target, XSS");
  }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e.stack);process.exitCode=1});
