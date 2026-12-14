// Chat is the home page: where the site opens, where sign-in lives, and that old addresses keep working.
// Real controls against the local preview; every value is made up. No real agent, account or password.
// PLAYWRIGHT_MODULE=/path/to/playwright node test/ui-home.cjs   (PROOF_DIR=<dir> also saves screenshots)
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||"playwright");
const {spawn}=require("node:child_process"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const root=path.join(__dirname,".."),out=process.env.PROOF_DIR,base="http://localhost:8811";
const made=()=>require("node:crypto").randomBytes(12).toString("base64url"),password=made(),wrong=made(); // Per-run fixtures; never real credentials.
async function shot(page,name){if(out){fs.mkdirSync(out,{recursive:true});await page.screenshot({path:path.join(out,name+".png")});}}
const signIn=page=>page.locator("#locked #unlock:not([disabled])").waitFor();
const inChat=page=>page.locator("#app:not([hidden]) #composer").waitFor();
const credits=page=>page.locator("header.credits").count();
(async()=>{
 const server=spawn(process.execPath,["test/dev-server.mjs"],{cwd:root,env:{...process.env,PORT:"8811",PREVIEW_WORKSPACE:"1",PREVIEW_WEBHOOKS:"1"},stdio:["ignore","pipe","pipe"]});
 let browser;
 try{
  await new Promise((resolve,reject)=>{server.stdout.on("data",b=>{if(String(b).includes("http://"))resolve();});server.on("error",reject);server.on("exit",c=>reject(Error("Preview exited "+c)));});
  browser=await chromium.launch({headless:true,args:["--no-sandbox"]});
  // Desktop is the first visitor and claims the workspace; the phone then signs in to it.
  for(const [name,viewport,first] of [["desktop",{width:1440,height:900},true],["phone",{width:390,height:844},false]]){
   const context=await browser.newContext({viewport,deviceScaleFactor:2,reducedMotion:"reduce"});
   // Records only whether the password field was still filled when the sign-in page was left, never its value.
   await context.addInitScript(()=>addEventListener("pagehide",()=>{const field=document.querySelector("#password");if(field&&field.value)sessionStorage.setItem("fixture-filled-at-leave",String(field.value.length));}));
   const page=await context.newPage(),errors=[];page.on("pageerror",e=>errors.push(String(e)));

   // 1. Signed out: the site opens on the chat page with the sign-in on it, never the credits dashboard.
   await page.goto(base+"/");await signIn(page);
   assert.equal(page.url(),base+"/");assert.equal(await page.title(),"Chat · Viktor Router");
   assert.equal(await credits(page),0,"no credits dashboard for a signed-out visitor");
   assert.equal(await page.locator("#app").isVisible(),false,"no chat content before sign-in");
   assert.equal(await page.locator("#gateTitle").innerText(),first?"Make this space yours":"Welcome back");
   assert.equal(await page.locator("#confirmPassword").isVisible(),first);
   // What password managers key on: one form, a fixed identity, named fields, the right autocomplete.
   assert.equal(await page.locator("input[type=password]:visible").count(),first?2:1,"the sign-in fields are the only password fields on screen");
   assert.equal(await page.locator("#gateForm").getAttribute("autocomplete"),"on");
   assert.equal(await page.locator("#gateForm [name=username]").inputValue(),"owner");
   assert.equal(await page.locator("#gateForm [name=username]").getAttribute("autocomplete"),"username");
   assert.equal(await page.locator("#password").getAttribute("name"),"password");
   assert.equal(await page.locator("#password").getAttribute("autocomplete"),first?"new-password":"current-password");
   assert.equal(await page.locator("#gateForm").getAttribute("action"),first?"/auth/setup":"/auth/login");
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
   await shot(page,"signed-out-"+name);
   if(!first){
    // A wrong password is answered on this screen; it is not mistaken for an ended session.
    await page.locator("#password").fill(wrong);await page.locator("#unlock").click();
    await page.locator("#gateErr").filter({hasText:"not accepted"}).waitFor();
    assert.equal(await page.locator("#unlock").isEnabled(),true);assert.equal(await page.locator("#app").isVisible(),false);
   }

   // 2. Signing in lands in chat on the same address, through one real page load with the fields still filled.
   await page.locator("#password").fill(password);if(first)await page.locator("#confirmPassword").fill(password);
   const accepted=page.waitForResponse(r=>new URL(r.url()).pathname===(first?"/auth/setup":"/auth/login")&&r.status()===200);
   const load=page.waitForRequest(r=>r.isNavigationRequest()&&r.url()===base+"/?signed-in=1");
   await page.locator("#unlock").click();await accepted;await load;await inChat(page);
   assert.equal(page.url(),base+"/","the sign-in marker is dropped from the address");
   assert.equal(await page.evaluate(()=>sessionStorage.getItem("fixture-filled-at-leave")),String(password.length),"password field intact until the page load");
   assert.equal(await page.locator("#locked").isVisible(),false);assert.equal(await credits(page),0);
   await shot(page,"signed-in-"+name);
   await page.reload();await inChat(page);
   assert.equal(await page.locator("#locked").isVisible(),false,"remembered: no second sign-in");

   // 3. Everything the dashboard offers is one link from chat, and links back.
   await page.locator('.tabs a[href="/dashboard"]').click();await page.waitForURL(base+"/dashboard");
   await page.locator("header.credits").waitFor();
   for(const id of ["connectCredits","webhookForm","openSettings","lock"])assert.equal(await page.locator("#"+id).isVisible(),true,id);
   assert.equal(await page.locator("#gateForm, #password, #unlock").count(),0,"the dashboard has no sign-in of its own");
   await page.locator("#openSettings").click();await page.locator("#settingsDialog[open]").waitFor();
   for(const id of ["passwordSettings","revokeAll","chatWebhookForm","saveSettings"])assert.equal(await page.locator("#"+id).isVisible(),true,id);
   await page.locator("#closeSettings").click();
   await page.getByRole("link",{name:"Chat ↗"}).click();await page.waitForURL(base+"/");await inChat(page);
   if(name==="phone"){
    await page.locator("#openHistory").click();
    assert.equal(await page.locator('#historyDialog a[href="/dashboard"]').isVisible(),true);
    assert.equal(await page.locator('#historyDialog a[href="/dashboard#settings"]').isVisible(),true);
    await page.locator("#closeHistory").click();
   }

   // 4. Old addresses: /chat, a saved chat under /chat, and the Settings link.
   await page.locator("#prompt").fill("Chat-first home fixture "+name);await page.locator("#send").click();
   await page.locator("#messages .message.assistant").waitFor({timeout:15000});
   const id=new URL(page.url()).hash.slice(1);assert.match(id,/^[a-f0-9-]{36}$/);
   const sent=await page.locator("#messages .message.user .message-body").innerText();
   await page.goto(base+"/chat");await page.waitForURL(base+"/");await inChat(page);
   assert.equal(await page.locator("#messages .message").count(),0);
   await page.goto(base+"/chat#"+id);await page.waitForURL(base+"/#"+id);
   await page.locator("#messages .message.assistant").waitFor();
   assert.equal(await page.locator("#messages .message.user .message-body").innerText(),sent);
   // Same tab, only the fragment changes: still reaches Settings.
   await page.evaluate(()=>{location.hash="#settings";});
   await page.waitForURL(base+"/dashboard#settings");await page.locator("#settingsDialog[open]").waitFor();
   // A fresh open, like a bookmark.
   await page.goto("about:blank");await page.goto(base+"/#settings");
   await page.waitForURL(base+"/dashboard#settings");await page.locator("#settingsDialog[open]").waitFor();

   // 5. Signed out again, sign-in is always the chat home page.
   await page.locator("#closeSettings").click();await page.locator("#lock").click();
   await page.waitForURL(base+"/");await signIn(page);
   assert.equal(await page.locator("#gateTitle").innerText(),"Welcome back");assert.equal(await page.locator("#gateErr").innerText(),"");
   await page.goto(base+"/dashboard");await page.waitForURL(base+"/");await signIn(page);
   assert.equal(await credits(page),0,"a signed-out dashboard address shows the sign-in, not the dashboard");
   // A Settings link opened signed out survives the sign-in.
   await page.goto(base+"/dashboard#settings");await page.waitForURL(base+"/#settings");await signIn(page);
   await page.locator("#password").fill(password);await page.locator("#unlock").click();
   await page.waitForURL(base+"/dashboard#settings");await page.locator("#settingsDialog[open]").waitFor();
   // Sign out everywhere: back on the sign-in, which says why (once).
   page.once("dialog",d=>d.accept());await page.locator("#revokeAll").click();
   await page.waitForURL(base+"/#settings");await signIn(page);
   await page.locator("#gateErr").filter({hasText:"All sessions were revoked. Sign in again with your password."}).waitFor();
   await page.reload();await signIn(page);assert.equal(await page.locator("#gateErr").innerText(),"");
   // An old chat bookmark opened signed out: sign in on that screen, then that chat opens.
   await page.goto(base+"/chat#"+id);await page.waitForURL(base+"/#"+id);await signIn(page);
   assert.equal(await page.locator("#app").isVisible(),false);
   await page.locator("#password").fill(password);await page.locator("#unlock").click();
   await page.locator("#messages .message.assistant").waitFor();
   assert.equal(page.url(),base+"/#"+id);
   assert.equal(await page.locator("#messages .message.user .message-body").innerText(),sent);

   // 6. Lock in chat stays on the same screen; signing in elsewhere is noticed on return to the tab.
   await page.locator("#lock").click();await signIn(page);
   assert.equal(page.url(),base+"/#"+id);assert.equal(await page.locator("#app").isVisible(),false);
   assert.equal(await page.locator("#messages").innerText(),"");
   await page.setViewportSize({width:320,height:568});
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,"sign-in fits a narrow phone");
   await page.setViewportSize(viewport);
   const other=await context.newPage();await other.goto(base+"/");await signIn(other);
   await other.locator("#password").fill(password);await other.locator("#unlock").click();await inChat(other);await other.close();
   await page.bringToFront();await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
   await page.locator("#messages .message.assistant").waitFor();
   await page.locator("#lock").click();await signIn(page);
   assert.deepEqual(errors,[]);await context.close();
   console.log(name+": PASS opens in chat signed out/in → sign-in on the same screen → dashboard and Settings reachable → old /chat, chat and Settings links → lock, revoke and re-sign-in");
  }
 }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
