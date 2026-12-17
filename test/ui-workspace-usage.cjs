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
    if(process.env.EXPECT_BASE==="1"){
      assert.equal(await page.locator("#workspaceUsage").count(),0);
      await page.locator("#creditConnection").filter({hasText:/approved/i}).waitFor();
      if(out)await page.screenshot({path:path.join(out,"before.png")});
      console.log("PASS base: Credits has no overall usage or per-workspace report");return;
    }
    await page.locator("#refreshWorkspaceUsage:not([disabled])").waitFor();
    assert.equal(await page.locator("#overallUsageValue").innerText(),"—");
    await page.locator("#refreshWorkspaceUsage").click();await page.waitForTimeout(300);
    await page.reload();await ready(page);await settings(page);
    await page.locator("#overallUsageValue").filter({hasText:"12,000 / 32,000"}).waitFor();
    assert.match(await page.locator("#overallUsagePercent").innerText(),/37.5%/);
    const rows=page.locator(".workspace-usage-row");assert.equal(await rows.count(),2);
    assert.match(await rows.nth(0).innerText(),/Personal.*50%/s);
    assert.match(await rows.nth(1).innerText(),/Studio.*25%/s);
    assert.equal(await page.locator("#overallUsageBar").getAttribute("aria-valuetext"),"37.5% of configured reporting budget used");
    assert.equal(await page.locator("#overallUsageBar > i").evaluate(el=>el.style.width),"37.5%");
    await page.locator("#overallUsageTitle").click();await page.waitForTimeout(300);
    if(out)await page.screenshot({path:path.join(out,"after.png")});
    for(const width of [1440,768,390,320]){
      await page.setViewportSize({width,height:1120});
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,"overflow "+width);
      await page.locator("#workspaceUsage").scrollIntoViewIfNeeded();
      if(out)await page.screenshot({path:path.join(out,"usage-"+width+".png")});
    }
    // Source labels are text; partial/unknown budgets never invent a percentage.
    const report=await (await page.request.get("http://localhost:8818/api/usage")).json();
    let fixture={...report,sources:report.sources.map((s,i)=>({...s,label:i===0?"<img src=x onerror=alert(1)>":s.label,
      used:i===0?8000:null,total:i===0?16000:null,percent:i===0?50:null,status:i===0?"stale":"unavailable",
      updated_at:i===0?s.updated_at:null})),
      summary:{...report.summary,used:null,total:null,percent:null,known_used:8000,reported:1,status:"partial"}};
    await page.route("**/api/usage",r=>r.fulfill({json:fixture}));
    await page.reload();await ready(page);await settings(page);
    await page.locator("#usageStatus").filter({hasText:/Partial/}).waitFor();
    assert.equal(await page.locator("#overallUsageValue").innerText(),"—");
    assert.equal(await page.locator("#overallUsageBar").isHidden(),true);
    assert.equal(await page.locator("#workspaceUsageRows img").count(),0);
    assert.match(await rows.nth(0).innerText(),/Stale/);
    assert.match(await rows.nth(1).innerText(),/Usage unavailable.*Budget unavailable/s);
    if(out)await page.screenshot({path:path.join(out,"partial-320.png")});
    // Over-budget values are explicit; bars clamp visually, not numerically.
    fixture={...report,sources:report.sources.map(s=>({...s,used:32000,total:16000,percent:200})),
      summary:{...report.summary,used:64000,total:32000,percent:200}};
    await page.reload();await ready(page);await settings(page);
    await page.locator("#overallUsagePercent").filter({hasText:/200%/}).waitFor();
    assert.equal(await page.locator("#overallUsageBar").getAttribute("aria-valuenow"),"100");
    assert.match(await page.locator("#overallUsageBar").getAttribute("aria-valuetext"),/200%/);
    assert.deepEqual(errors,[]);
    console.log("PASS usage: sign-in -> Settings -> explicit refresh -> two callbacks -> weighted overall/rows; responsive, partial/stale, XSS, over-budget");
  }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e.stack);process.exitCode=1});
