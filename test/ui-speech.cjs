const {fillOwnerCredentials}=require("./owner-fixture.cjs");
// Deterministic browser SpeechRecognition fixture: no microphone or provider contacted.
// Real Android Chrome microphone/service behavior still needs an on-device check.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || "playwright");
const {spawn}=require("node:child_process");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const root=path.join(__dirname,"..");
const out=process.env.PROOF_DIR;
const password="amber breeze canyon drift ember forest gentle harbor island jasmine kettle lantern meadow north ocean pebble";
async function fixture() {
  window.SpeechRecognition=class {
    constructor(){window.testSpeech=this;}
    start(){this.onstart?.();}
    stop(){this.onend?.();}
    abort(){this.aborted=true;this.onend?.();}
    result(text,final=true,index=0){
      const results=Array.from({length:index+1},()=>Object.assign([{transcript:""}],{isFinal:false}));
      results[index]=Object.assign([{transcript:text}],{isFinal:final});
      this.onresult?.({resultIndex:index,results});
    }
    fail(error){this.onerror?.({error});}
  };
}
(async()=>{
  const server=spawn(process.execPath,["test/dev-server.mjs"],{cwd:root,env:{...process.env,PORT:"8796",PREVIEW_WORKSPACE:"1"},stdio:["ignore","pipe","pipe"]});
  let browser;
  try {
    await new Promise((resolve,reject)=>{server.stdout.on("data",b=>{if(String(b).includes("http://"))resolve();});server.on("error",reject);});
    browser=await chromium.launch({headless:true});
    for(const [name,viewport] of [["phone",{width:390,height:844}],["desktop",{width:1440,height:1000}]]) {
      const context=await browser.newContext({viewport,deviceScaleFactor:2,reducedMotion:"reduce"});
      await context.addInitScript(fixture);
      const page=await context.newPage(), errors=[];
      page.on("pageerror",e=>errors.push(String(e)));
      await page.goto("http://localhost:8796");
      await fillOwnerCredentials(page);await page.locator("#password").fill(password);
      if(await page.locator("#confirmPassword").isVisible())await page.locator("#confirmPassword").fill(password);
      await page.locator("#unlock").click(); // Sign-in is on the chat home page.
      await page.locator("#voice:not([disabled])").waitFor();
      assert.match(await page.locator("#voiceStatus").innerText(),/audio may be sent/);
      await page.locator("#prompt").fill("Keep this draft. ");
      assert.equal(await page.locator("#send").isEnabled(),true);
      await page.locator("#voice").click();
      assert.equal(await page.locator("#voice").getAttribute("aria-pressed"),"true");
      assert.equal(await page.locator("#send").isDisabled(),true,"never send while speech is active");
      await page.evaluate(()=>window.testSpeech.result("interim words",false));
      assert.equal(await page.locator("#prompt").inputValue(),"Keep this draft. ");
      assert.match(await page.locator("#voiceStatus").innerText(),/Hearing: interim words/);
      if(out) {fs.mkdirSync(out,{recursive:true});await page.screenshot({path:path.join(out,`mic-listening-${name}-fixture.png`)});}
      await page.evaluate(()=>{window.testSpeech.result("Speak a little.");window.testSpeech.result("Speak a little.");});
      assert.equal(await page.locator("#prompt").inputValue(),"Keep this draft. Speak a little.","final text appends once, never replaces typing");
      await page.locator("#voice").click();
      assert.equal(await page.locator("#voice").getAttribute("aria-pressed"),"false");
      assert.equal(await page.locator("#send").isEnabled(),true);
      assert.equal(await page.locator("#messages .message").count(),0,"dictation never auto-sends");
      if(out) await page.screenshot({path:path.join(out,`mic-draft-${name}-fixture.png`)});
      // Browser errors recover without discarding typed text.
      for(const error of ["not-allowed","network","no-speech","audio-capture","service-not-allowed","language-not-supported","aborted"]) {
        await page.locator("#voice").click();
        await page.evaluate(error=>window.testSpeech.fail(error),error);
        assert.equal(await page.locator("#voice").getAttribute("aria-pressed"),"false");
        assert.equal(await page.locator("#send").isEnabled(),true);
        assert.equal(await page.locator("#prompt").inputValue(),"Keep this draft. Speak a little.");
      }
      // Start exceptions do not leave the control stuck.
      await page.evaluate(()=>window.SpeechRecognition.prototype.start=function(){throw Error("fixture start refusal");});
      await page.locator("#voice").click();
      assert.match(await page.locator("#voiceStatus").innerText(),/Could not start/);
      await page.evaluate(()=>window.SpeechRecognition.prototype.start=function(){this.onstart?.();});
      await page.locator("#voice").click();
      await page.evaluate(()=>window.lateSpeech=window.testSpeech);
      await page.locator("#openHistory").click();await page.locator("#menuNew").click();await page.waitForFunction(()=>!document.querySelector("#historyDialog").open);
      await page.evaluate(()=>window.lateSpeech.result("Must not leak."));
      assert.equal(await page.locator("#prompt").inputValue(),"");
      assert.equal(await page.evaluate(()=>window.lateSpeech.aborted),true);
      // Sign-out stops the microphone before the network round trip.
      await page.locator("#voice").click();
      await page.evaluate(()=>document.getElementById("lock").click()); // Lock lives in Settings and the side menu.
      await page.locator("#locked:not([hidden])").waitFor();
      assert.equal(await page.evaluate(()=>window.testSpeech.aborted),true);
      assert.deepEqual(errors,[]);
      await context.close();
      console.log(`${name}: PASS dictation append/interim/stop/errors/no-auto-send/navigation/lock with browser fixture`);
    }
    const context=await browser.newContext();
    await context.addInitScript(()=>{window.SpeechRecognition=undefined;window.webkitSpeechRecognition=undefined;});
    const page=await context.newPage();
    await page.goto("http://localhost:8796");await fillOwnerCredentials(page);await page.locator("#password").fill(password);await page.locator("#unlock").click();
    await page.locator("#app:not([hidden])").waitFor();
    assert.equal(await page.locator("#voice").isDisabled(),true);
    assert.match(await page.locator("#voiceStatus").innerText(),/unavailable/);
    console.log("PASS unsupported-browser explanation; no service/microphone contacted by these tests");
    await context.close();
  } finally {await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
