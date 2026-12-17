// Real Worker entrypoint, invented identities and local SQLite only. No provider/mail calls.
import {test,beforeEach} from "node:test";
import assert from "node:assert/strict";
import {pbkdf2Sync,createHash} from "node:crypto";
import {loadWorker,fakeDB,executionContext} from "./harness.mjs";
import {EMAIL,SETUP_KEY,SETUP_HASH} from "./owner-fixture.cjs";
const PASSWORD="fixture-private-owner-password",OTHER="another-private-owner-password",ORIGIN="https://router.example";
let worker,env;
beforeEach(async()=>{worker=await loadWorker();env={DB:fakeDB(),ROUTER_OWNER_SETUP_KEY_SHA256:SETUP_HASH};});
const body=(extra={})=>({email:EMAIL,setup_key:SETUP_KEY,display_name:"Fixture Owner",password:PASSWORD,confirm_password:PASSWORD,...extra});
function call(path,{data,cookie="",headers={},method=data===undefined?"GET":"POST"}={}){
 return worker.fetch(new Request(ORIGIN+path,{method,headers:{"Content-Type":"application/json",Cookie:cookie,...headers},body:data===undefined?undefined:JSON.stringify(data)}),env,executionContext());
}
const cookieOf=r=>r.headers.get("Set-Cookie")?.split(";")[0];
const setup=extra=>call("/auth/setup",{data:body(extra)});
const row=()=>env.DB.db.prepare("SELECT * FROM router_auth WHERE id=1").get();
async function seedShared(){
 const cookie=cookieOf(await setup());env.DB.db.prepare("UPDATE router_auth SET owner_email=NULL,display_name=NULL").run();return cookie;
}
test("no anonymous first-visitor claim, even with existing cookies or guessed setup key",async()=>{
 delete env.ROUTER_OWNER_SETUP_KEY_SHA256;
 assert.equal((await setup()).status,503);assert.equal((await(await call("/auth/status")).json()).configured,false);
 env.ROUTER_OWNER_SETUP_KEY_SHA256=SETUP_HASH;
 assert.equal((await setup({setup_key:undefined})).status,403);assert.equal((await setup({setup_key:"x".repeat(40)})).status,403);
 assert.equal((await(await call("/auth/status")).json()).authenticated,false);
 assert.equal((await call("/api/integrations")).status,401);
});
test("private setup stores normalized email and optional name; unsigned status never exposes either",async()=>{
 const r=await setup({email:"  OWNER@Example.Invalid  ",display_name:"  Ada Fixture  "}),cookie=cookieOf(r);assert.equal(r.status,200);
 assert.equal(row().owner_email,EMAIL);assert.equal(row().display_name,"Ada Fixture");
 assert.ok(!JSON.stringify(row()).includes(SETUP_KEY));
 const unsigned=await(await call("/auth/status")).json();assert.equal(unsigned.account,undefined);assert.ok(!JSON.stringify(unsigned).includes(EMAIL));
 const signed=await(await call("/auth/status",{cookie})).json();assert.deepEqual(signed.account,{email:EMAIL,display_name:"Ada Fixture"});
 assert.equal((await setup({email:"attacker@example.invalid"})).status,409);
});
test("email is required for owner login; unknown emails share the same credential budget and error",async()=>{
 await setup();
 for(const email of [undefined,"wrong@example.invalid",[EMAIL],"bad"]){
  const r=await call("/auth/login",{data:{email,password:PASSWORD}});assert.equal(r.status,401);assert.equal((await r.json()).error,"Email or password was not accepted.");
 }
 assert.equal((await call("/auth/login",{data:{email:EMAIL.toUpperCase(),password:PASSWORD}})).status,200);
 assert.equal((await call("/auth/login",{data:{email:EMAIL,password:OTHER}})).status,401);
});
test("ordinary shared sessions and shared-password migrations never become private owner proof",async()=>{
 const cookie=await seedShared();
 assert.equal((await(await call("/auth/status",{cookie})).json()).owner_account,false);
 assert.equal((await(await call("/api/integrations",{cookie})).json()).owner_unlocked,false);
 assert.equal((await call("/auth/profile",{cookie,data:{display_name:"Not owner"}})).status,401);
 assert.equal((await call("/auth/claim-owner",{cookie,data:body({setup_key:undefined,current_password:PASSWORD})})).status,403);
 assert.equal(row().owner_email,null);
});
test("private migration needs existing credential plus setup key and revokes every old session while preserving data",async()=>{
 const first=await seedShared();
 const second=cookieOf(await call("/auth/login",{data:{password:PASSWORD}}));
 await call("/api/settings",{cookie:first,data:{settings:{pinned_objective:"Keep this saved objective"}}});
 assert.equal((await call("/auth/claim-owner",{data:body({current_password:OTHER})})).status,401);
 const migrated=await call("/auth/claim-owner",{data:body({current_password:PASSWORD,password:OTHER,confirm_password:OTHER})});assert.equal(migrated.status,200);
 const owner=cookieOf(migrated);
 for(const cookie of [first,second])assert.equal((await call("/api/settings",{cookie})).status,401);
 const settings=await(await call("/api/settings",{cookie:owner})).json();assert.equal(settings.settings.pinned_objective,"Keep this saved objective");
 assert.equal((await(await call("/api/integrations",{cookie:owner})).json()).owner_unlocked,true);
 assert.equal((await call("/auth/claim-owner",{data:body({current_password:OTHER})})).status,409);
});
test("legacy PIN proof plus private key can migrate directly without elevating its remembered cookie",async()=>{
 await call("/auth/status");
 const salt="invented-legacy-salt",pin="135790",token="a".repeat(64);
 env.DB.db.prepare("INSERT INTO router_auth(id,salt,pin_hash,session_hash,expires_at) VALUES(1,?,?,?,?)")
  .run(salt,pbkdf2Sync(pin,salt,10000,32,"sha256").toString("hex"),createHash("sha256").update(token).digest("hex"),Date.now()+100000);
 const migrated=await call("/auth/claim-owner",{data:body({legacy_pin:pin})});assert.equal(migrated.status,200);assert.equal(row().owner_email,EMAIL);
 assert.equal((await call("/api/settings",{cookie:"vr_session="+token})).status,401);
});
test("simultaneous setup claims cannot create a second owner or replace the winner",async()=>{
 const replies=await Promise.all([EMAIL,"other@example.invalid"].map(email=>setup({email})));
 assert.deepEqual(replies.map(r=>r.status).sort(),[200,409]);assert.equal(env.DB.db.prepare("SELECT count(*) n FROM router_auth").get().n,1);
});
test("editable name is bounded, text-only and same-origin; owner email cannot be changed via profile",async()=>{
 const cookie=cookieOf(await setup());
 assert.equal((await call("/auth/profile",{cookie,data:{display_name:"Anne-Marie"}})).status,200);
 assert.equal((await call("/auth/profile",{cookie,data:{display_name:"<img src=x onerror=alert(1)>"}})).status,200);
 for(const display_name of ["x".repeat(81),"bad\nname",null,12])assert.equal((await call("/auth/profile",{cookie,data:{display_name}})).status,400);
 assert.equal((await call("/auth/profile",{cookie,data:{display_name:"",email:"other@example.invalid"}})).status,400);
 assert.equal((await call("/auth/profile",{cookie,data:{display_name:"Stolen"},headers:{Origin:"https://evil.invalid"}})).status,403);
 assert.equal((await call("/auth/profile",{cookie,data:{display_name:""}})).status,200);assert.equal(row().display_name,"");assert.equal(row().owner_email,EMAIL);
 await call("/auth/logout",{cookie,data:{}});assert.equal((await call("/auth/profile",{cookie,data:{display_name:"Revoked"}})).status,401);
});
test("private setup rejects invalid email/name without making an owner; callback auth remains independent",async()=>{
 for(const email of [null,"not-email",[EMAIL],"one@example.invalid,two@example.invalid"])
  assert.equal((await setup({email})).status,400);
 assert.equal((await setup({display_name:"x".repeat(81)})).status,400);
 for(const path of ["/api/chat/callback/invalid","/api/integrations/callback/invalid","/api/usage/callback/invalid","/api/billing/callback/invalid"]){
  const r=await call(path,{data:{}});assert.ok(!(await r.text()).includes("session_ended"));
 }
});

test("legacy migration endpoint cannot replace a credential with only a remembered shared cookie",async()=>{
 const cookie=await seedShared(),before=row();
 const r=await call("/auth/migrate",{cookie,data:{password:OTHER,confirm_password:OTHER}});assert.equal(r.status,403);
 assert.equal(row().pin_hash,before.pin_hash);assert.equal(row().owner_email,null);
});
