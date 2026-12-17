// Actual UI + local Worker/SQLite. Invented private setup key/email only, no mail/provider calls.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||"playwright");
const {spawn}=require("node:child_process"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const {fillOwnerCredentials,EMAIL,SETUP_KEY}=require("./owner-fixture.cjs");
const password="synthetic-private-owner-password",out=process.env.PROOF_DIR,root=path.join(__dirname,"..");
(async()=>{
 let browser;const servers=[];
 try{
  browser=await chromium.launch({headless:true,args:["--no-sandbox"]});
  for(const [name,port,extra] of [["fresh",8827,{}],["legacy",8828,{PREVIEW_LEGACY_PIN:"1"}],["shared",8830,{PREVIEW_SHARED_PASSWORD:"1"}],["disabled",8829,{PREVIEW_OWNER_SETUP_DISABLED:"1"}]]){
   const server=spawn(process.execPath,["test/dev-server.mjs"],{cwd:root,env:{...process.env,PORT:String(port),PREVIEW_WORKSPACE:"1",...extra},stdio:["ignore","pipe","inherit"]});servers.push(server);
   await new Promise((resolve,reject)=>{server.stdout.on("data",b=>{if(String(b).includes("http://"))resolve();});server.on("error",reject);server.on("exit",c=>reject(Error("Fixture exited "+c)));});
   const base="http://localhost:"+port,context=await browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:2,reducedMotion:"reduce",...(out&&name==="fresh"?{recordVideo:{dir:path.join(out,"video"),size:{width:390,height:844}}}:{})});
   const page=await context.newPage(),errors=[],requests=[];page.on("pageerror",e=>errors.push(String(e)));page.on("request",r=>requests.push(r.url()));
   const shot=async label=>{if(out){fs.mkdirSync(out,{recursive:true});await page.screenshot({path:path.join(out,name+"-"+label+".png"),fullPage:true});}};
   await page.goto(base);await page.locator("#locked:not([hidden])").waitFor();
   if(name==="disabled"){
    assert.equal(await page.locator("#unlock").isDisabled(),true);assert.match(await page.locator("#gateErr").innerText(),/public signup is disabled/);
    const r=await page.request.post(base+"/auth/setup",{data:{email:EMAIL,setup_key:SETUP_KEY,password,confirm_password:password}});assert.equal(r.status(),503);
    await shot("blocked");await context.close();continue;
   }
   assert.equal(await page.evaluate(()=>document.activeElement.id),"ownerEmail");
   await fillOwnerCredentials(page);await page.locator("#ownerDisplayName").fill("Fixture Owner");
   if(name==="legacy"){assert.equal(await page.locator("#gateTitle").innerText(),"Make your account private");await page.locator("#legacyPin").fill("135790");await shot("migration");}
   await page.locator("#password").fill(password);await page.locator("#confirmPassword").fill(password);
   if(name==="shared"||name==="legacy"){
    const field=page.locator(name==="shared"?"#claimPassword":"#legacyPin");
    await field.fill(name==="shared"?"123456":"000000");
    const rejected=page.waitForResponse(r=>r.url()===base+"/auth/claim-owner"&&r.request().method()==="POST");
    await page.locator("#unlock").click();const response=await rejected;
    assert.equal(response.status(),name==="shared"?400:401);
    await page.locator("#unlock:not(:disabled)").waitFor();
    await shot("rejected");
    assert.match(await page.locator("#claimCredentialErr").innerText(),name==="shared"?/could not be used/:/was not accepted/);
    assert.equal(await field.getAttribute("aria-invalid"),"true");
    assert.equal(await page.evaluate(()=>document.activeElement.id),name==="shared"?"claimPassword":"legacyPin");
    await field.fill(name==="shared"?"synthetic-shared-workspace-password":"135790");
    await shot("correcting");
    assert.equal(await page.locator("#claimCredentialErr").innerText(),"","editing clears stale feedback");
    assert.equal(await field.getAttribute("aria-invalid"),null);
    if(name==="shared"){
     for(const [value,status,message] of [
      ["        ",400,/could not be used/],
      ["x".repeat(1025),400,/could not be used/],
      ["wrong-synthetic-workspace-password",401,/was not accepted/]
     ]){
      await field.fill(value);
      const rejected=page.waitForResponse(r=>r.url()===base+"/auth/claim-owner"&&r.request().method()==="POST");
      await page.locator("#unlock").click();assert.equal((await rejected).status(),status);
      await page.locator("#unlock:not(:disabled)").waitFor();
      assert.match(await page.locator("#claimCredentialErr").innerText(),message);
      assert.equal(await field.getAttribute("aria-invalid"),"true");
     }
     await field.fill("synthetic-shared-workspace-password");
     await page.locator("#ownerSetupKey").fill("wrong-synthetic-setup-key-with-32-bytes");
     await page.locator("#unlock").click();
     await page.getByText("A valid private owner setup key is required.",{exact:true}).waitFor();
     assert.equal(await field.getAttribute("aria-invalid"),null,"setup-key error must not blame existing password");
     assert.equal(await page.locator("#claimCredentialErr").innerText(),"");
     await page.locator("#ownerSetupKey").fill(SETUP_KEY);
     assert.equal(await page.locator("#gateErr").innerText(),"","editing clears general stale feedback");
    }
    // A delayed response for an older input must not mark an edited field invalid.
    let release;const held=new Promise(resolve=>release=resolve);
    await page.route("**/auth/claim-owner",async route=>{
     const response=await route.fetch();await held;await route.fulfill({response});
    });
    await field.fill(name==="shared"?"123456":"000000");
    const sent=page.waitForRequest(r=>r.url()===base+"/auth/claim-owner"&&r.method()==="POST");
    await page.locator("#unlock").click();await sent;
    await field.fill(name==="shared"?"synthetic-shared-workspace-password":"135790");
    release();await page.locator("#unlock:not(:disabled)").waitFor();
    await page.unroute("**/auth/claim-owner");
    assert.equal(await page.locator("#claimCredentialErr").innerText(),"","old response cannot invalidate edited fields");
    // Native required validation still blocks empty proof without a request.
    await field.fill("");let posts=0;const count=r=>{if(r.url()===base+"/auth/claim-owner"&&r.method()==="POST")posts++;};
    page.on("request",count);await page.locator("#unlock").click();
    assert.equal(await field.evaluate(el=>el.validity.valueMissing),true);assert.equal(posts,0);page.off("request",count);
    await field.fill(name==="shared"?"synthetic-shared-workspace-password":"135790");
    if(name==="shared"){
     // Value assignment without an input event models a password-manager-style DOM fill.
     await field.fill("");
     await field.evaluate(el=>{el.value="synthetic-shared-workspace-password";});
     for(const width of [320,390,768,1440]){
      await page.setViewportSize({width,height:1000});
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"migration fits "+width);
     }
     await page.setViewportSize({width:390,height:844});
    }
   }
   await page.locator("#unlock").click();await page.locator("#makeJob:not(:disabled)").waitFor();
   await page.locator("#openHistory").click();await page.locator("#menuSettings").click();await page.locator("#diagnosticsTab").click();
   assert.equal(await page.locator("#profileEmail").inputValue(),EMAIL);assert.equal(await page.locator("#profileEmail").getAttribute("readonly"),"");
   await page.locator("#profileDisplayName").fill("<img src=x onerror=alert(1)>");await page.locator("#saveOwnerProfile").click();await page.getByText("Display name saved.",{exact:true}).waitFor();
   assert.equal(await page.locator(".acct-name img").count(),0);assert.equal(await page.locator(".acct-name b").first().innerText(),"<img src=x onerror=alert(1)>");
   await page.locator("#profileDisplayName").fill("Fixture Owner");await page.locator("#saveOwnerProfile").click();await page.getByText("Display name saved.",{exact:true}).waitFor();
   await shot("account-mobile");
   for(const width of [320,390,768,1440]){await page.setViewportSize({width,height:1000});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"page fits "+width);assert.ok(await page.locator("#settingsScroll").evaluate(el=>el.scrollWidth<=el.clientWidth),"settings fits "+width);}
   await shot("account-desktop");await page.setViewportSize({width:390,height:844});
   await page.locator("#lock").click();await page.locator("#locked:not([hidden])").waitFor();assert.equal(await page.locator("#ownerSetupKey").isVisible(),false);
   await shot("signin-mobile");
   await page.locator("#ownerEmail").fill("wrong@example.invalid");await page.locator("#password").fill(password);await page.locator("#unlock").click();await page.getByText("Email or password was not accepted.",{exact:true}).waitFor();
   await fillOwnerCredentials(page);await page.locator("#password").fill(password);await page.locator("#unlock").click();await page.locator("#makeJob:not(:disabled)").waitFor();
   await page.reload();await page.locator("#makeJob:not(:disabled)").waitFor();
   assert.ok(!await page.evaluate(()=>JSON.stringify({...localStorage,...sessionStorage}).includes("synthetic-private-owner")));
   assert.ok(requests.every(url=>url.startsWith(base)||url.startsWith("data:")),"no external login/mail traffic");assert.deepEqual(errors,[]);await context.close();
   console.log("PASS native owner UI "+name+": private setup/migration, email/password login, safe editable name, signout/reload, four widths; local fixtures only");
  }
 }finally{await browser?.close();for(const s of servers)s.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
