const {fillOwnerCredentials}=require("./owner-fixture.cjs");
// Chat is the home page: where the site opens, where sign-in lives, and that old addresses keep working.
// Real controls against the local preview; every value is made up. No real agent, account or password.
// PLAYWRIGHT_MODULE=/path/to/playwright node test/ui-home.cjs   (PROOF_DIR=<dir> also saves screenshots)
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||"playwright");
const openSettingsVia=async page=>{if(await page.locator("#openSettings").isVisible())return page.locator("#openSettings").click();await page.locator("#openHistory").click();await page.locator("#menuSettings").click();await page.locator("#settingsDialog[open]").waitFor();};
const {spawn}=require("node:child_process"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const root=path.join(__dirname,".."),out=process.env.PROOF_DIR,base="http://localhost:8811";
const made=()=>require("node:crypto").randomBytes(12).toString("base64url"),password=made(),wrong=made(); // Per-run fixtures; never real credentials.
async function shot(page,name){if(out){fs.mkdirSync(out,{recursive:true});await page.screenshot({path:path.join(out,name+".png")});}}
const signIn=page=>page.locator("#locked #unlock:not([disabled])").waitFor();
const inChat=page=>page.locator("#app:not([hidden]) #composer").waitFor();
// The credits panel is part of the page but only visible inside the signed-in Settings sheet.
const credits=page=>page.locator("#creditCount:visible").count();
const lockFromMenu=async page=>{await page.locator("#openHistory").click();await page.locator("#menuLock").click();};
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
   assert.equal(await page.locator("#gateTitle").innerText(),first?"Set up your owner account":"Welcome back");
   assert.equal(await page.locator("#confirmPassword").isVisible(),first);
   // What password managers key on: one form, a fixed identity, named fields, the right autocomplete.
   assert.equal(await page.locator("input[type=password]:visible").count(),first?3:1,"the sign-in fields are the only password fields on screen");
   assert.equal(await page.locator("#gateForm").getAttribute("autocomplete"),"on");
   assert.equal(await page.locator("#ownerEmail").getAttribute("type"),"email");
   assert.equal(await page.locator("#gateForm [name=email]").getAttribute("autocomplete"),"username");
   assert.equal(await page.locator("#password").getAttribute("name"),"password");
   assert.equal(await page.locator("#password").getAttribute("autocomplete"),first?"new-password":"current-password");
   assert.equal(await page.locator("#gateForm").getAttribute("action"),first?"/auth/setup":"/auth/login");
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
   await shot(page,"signed-out-"+name);
   if(!first){
    // A wrong password is answered on this screen; it is not mistaken for an ended session.
    await fillOwnerCredentials(page);await page.locator("#password").fill(wrong);await page.locator("#unlock").click();
    await page.locator("#gateErr").filter({hasText:"not accepted"}).waitFor();
    assert.equal(await page.locator("#unlock").isEnabled(),true);assert.equal(await page.locator("#app").isVisible(),false);
   }

   // 2. Signing in lands in chat on the same address, through one real page load with the fields still filled.
   await fillOwnerCredentials(page);await page.locator("#password").fill(password);if(first)await page.locator("#confirmPassword").fill(password);
   const accepted=page.waitForResponse(r=>new URL(r.url()).pathname===(first?"/auth/setup":"/auth/login")&&r.status()===200);
   const load=page.waitForRequest(r=>r.isNavigationRequest()&&r.url()===base+"/?signed-in=1");
   await page.locator("#unlock").click();await accepted;await load;await inChat(page);
   assert.equal(page.url(),base+"/","the sign-in marker is dropped from the address");
   assert.equal(await page.evaluate(()=>sessionStorage.getItem("fixture-filled-at-leave")),String(password.length),"password field intact until the page load");
   assert.equal(await page.locator("#locked").isVisible(),false);assert.equal(await credits(page),0);
   await shot(page,"signed-in-"+name);
   // Home display text uses the inlined script face (no font request); reduced motion shows it fully written.
   const heading=page.locator("#welcome h1");
   assert.equal(await heading.innerText(),"Where should we start?");
   assert.match(await heading.evaluate(el=>getComputedStyle(el).fontFamily),/^"?Router Script/);
   assert.equal(await page.evaluate(async()=>{await document.fonts.load('48px "Router Script"');return document.fonts.check('48px "Router Script"');}),true);
   assert.match(await heading.evaluate(el=>getComputedStyle(el).webkitMaskPosition||getComputedStyle(el).maskPosition),/^0(%|px) 0(%|px)$/,"written in, not masked");
   // Model bar: pressing and dragging paints no tap highlight, selection or focus box; keyboard focus keeps a round ring.
   await page.locator("#openModel").click();await page.locator("#modelDialog[open]").waitFor();await page.locator("#presetMode").click();
   const bar=await page.locator("#presetSlider").boundingBox();
   await page.mouse.move(bar.x+bar.width*.5,bar.y+bar.height/2);await page.mouse.down();await page.mouse.move(bar.x+bar.width*.9,bar.y+bar.height/2,{steps:5});
   const pressed=await page.evaluate(()=>{const knob=getComputedStyle(document.querySelector("#presetBar .energy-liquid")),range=getComputedStyle(document.querySelector("#presetSlider"));
    return {outline:knob.outlineStyle,ring:knob.boxShadow.includes("0px 0px 0px 5px"),tap:range.webkitTapHighlightColor,select:range.userSelect,selection:String(getSelection())};});
   await page.mouse.up();
   assert.deepEqual(pressed,{outline:"none",ring:false,tap:"rgba(0, 0, 0, 0)",select:"none",selection:""},"no box on the bar while pressed");
   await page.locator("#presetMode").focus();await page.keyboard.press("Tab");
   assert.equal(await page.evaluate(()=>document.activeElement.id),"presetSlider");
   assert.equal(await page.locator("#presetBar .energy-liquid").evaluate(el=>getComputedStyle(el).boxShadow.includes("0px 0px 0px 5px")),true,"keyboard focus ring");
   await page.locator("#customMode").click();await page.keyboard.press("Escape");await page.locator("#modelDialog").waitFor({state:"hidden"});
   await page.reload();await inChat(page);
   assert.equal(await page.locator("#locked").isVisible(),false,"remembered: no second sign-in");

   // 3. Credits, webhooks and Settings are a sheet on this same page: ⚙ or the side menu, no other address.
   assert.equal(await page.locator('a[href^="/dashboard"], a[href^="/settings"]').count(),0,"no links to old pages");
   await openSettingsVia(page);await page.locator("#settingsDialog[open]").waitFor();
   assert.equal(page.url(),base+"/#settings");
   assert.deepEqual((await page.getByRole("tab").allInnerTexts()).map(text=>text.replace(/\s+/g," ")),
    ["Credits","Jobs","Connections","Account"]);
   await page.locator("#integrationsTab").click();await page.locator("#savedLinks summary").click();
   for(const [tab,ids] of [["pool",["creditCount","connectCredits"]],["integrations",["webhookForm","settingsConnection"]],
       ["agent",["persistentMode","scopeLock","autoAttach"]],["diagnostics",["passwordSettings","lock","revokeAll"]]]){
    await page.locator("#"+tab+"Tab").click();
    for(const id of ids) {
     await page.locator("#"+id).scrollIntoViewIfNeeded();assert.equal(await page.locator("#"+id).isVisible(),true,id);
    }
   }
   assert.equal(await page.locator("#saveSettings").isDisabled(),true,"no job changes to save");
   assert.equal(await page.locator("#settingsDialog .advanced, #settingsDialog #backupList, #settingsDialog .info-button").count(),0,"no dead or saved-only controls");
   assert.equal(await page.locator("#settingsDialog #gateForm, #settingsDialog #password, #settingsDialog #unlock").count(),0,"Settings has no sign-in of its own");
   await page.locator("#closeSettings").click();assert.equal(page.url(),base+"/");await inChat(page);
   await page.locator("#openHistory").click();await page.locator("#menuSettings").click();
   await page.locator("#settingsDialog[open]").waitFor();await page.locator("#closeSettings").click();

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
   // Same tab, only the fragment changes: Settings opens on this page.
   await page.evaluate(()=>{location.hash="#settings";});
   await page.locator("#settingsDialog[open]").waitFor();assert.equal(page.url(),base+"/#settings");
   // A fresh open, like a bookmark, and the old dashboard addresses.
   for(const old of ["/#settings","/dashboard","/dashboard#settings"]){
    await page.goto("about:blank");await page.goto(base+old);
    await page.waitForURL(base+"/#settings");await page.locator("#settingsDialog[open]").waitFor();
   }

   // 5. Signed out again, sign-in is always the chat home page. Lock sits in Settings.
   await page.locator("#diagnosticsTab").click();await page.locator("#lock").click();await signIn(page);
   await page.goto(base+"/");await signIn(page);
   assert.equal(await page.locator("#gateTitle").innerText(),"Welcome back");assert.equal(await page.locator("#gateErr").innerText(),"");
   await page.goto(base+"/dashboard");await page.waitForURL(base+"/#settings");await signIn(page);
   assert.equal(await credits(page),0,"a signed-out dashboard address shows the sign-in, not the dashboard");
   // A Settings link opened signed out survives the sign-in.
   await page.goto(base+"/dashboard#settings");await page.waitForURL(base+"/#settings");await signIn(page);
   await fillOwnerCredentials(page);await page.locator("#password").fill(password);await page.locator("#unlock").click();
   await page.waitForURL(base+"/#settings");await page.locator("#settingsDialog[open]").waitFor();
   // Sign out everywhere: back on the sign-in, which says why (once).
   await page.locator("#diagnosticsTab").click();page.once("dialog",d=>d.accept());await page.locator("#revokeAll").click();
   await page.waitForURL(base+"/#settings");await signIn(page);
   await page.locator("#gateErr").filter({hasText:"All sessions were revoked. Sign in again with your password."}).waitFor();
   await page.reload();await signIn(page);assert.equal(await page.locator("#gateErr").innerText(),"");
   // An old chat bookmark opened signed out: sign in on that screen, then that chat opens.
   await page.goto(base+"/chat#"+id);await page.waitForURL(base+"/#"+id);await signIn(page);
   assert.equal(await page.locator("#app").isVisible(),false);
   await fillOwnerCredentials(page);await page.locator("#password").fill(password);await page.locator("#unlock").click();
   await page.locator("#messages .message.assistant").waitFor();
   assert.equal(page.url(),base+"/#"+id);
   assert.equal(await page.locator("#messages .message.user .message-body").innerText(),sent);

   // 6. Lock from the side menu stays on the same screen; signing in elsewhere is noticed on return to the tab.
   await lockFromMenu(page);await signIn(page);
   assert.equal(page.url(),base+"/#"+id);assert.equal(await page.locator("#app").isVisible(),false);
   assert.equal(await page.locator("#messages").innerText(),"");
   await page.setViewportSize({width:320,height:568});
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,"sign-in fits a narrow phone");
   await page.setViewportSize(viewport);
   const other=await context.newPage();await other.goto(base+"/");await signIn(other);
   await fillOwnerCredentials(other);await other.locator("#password").fill(password);await other.locator("#unlock").click();
   try { await inChat(other); } catch(error) { console.error("fixture sign-in diagnostics",await other.locator("#gateErr").innerText(),await other.locator("#ownerEmail").inputValue(),await other.locator("#ownerEmail").evaluate(el=>el.validationMessage),await other.locator("#password").evaluate(el=>el.validationMessage));throw error; }await other.close();
   await page.bringToFront();await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
   await page.locator("#messages .message.assistant").waitFor();
   await lockFromMenu(page);await signIn(page);
   assert.deepEqual(errors,[]);await context.close();
   console.log(name+": PASS opens in chat signed out/in → sign-in on the same screen → Settings sheet with credits on the same page → old /chat, chat and Settings links → lock, revoke and re-sign-in");
  }
 }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
