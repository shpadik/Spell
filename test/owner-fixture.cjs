// Explicit invented private provisioning credentials for offline tests only.
// Adds no production bypass: these go through the real bounded setup/login routes.
const {createHash}=require("node:crypto");
const EMAIL="owner@example.invalid",SETUP_KEY="synthetic-private-owner-setup-key-with-32-bytes";
const SETUP_HASH=createHash("sha256").update(SETUP_KEY).digest("hex");
module.exports.EMAIL=EMAIL;module.exports.SETUP_KEY=SETUP_KEY;module.exports.SETUP_HASH=SETUP_HASH;
module.exports.fixtureAuthBody=(env,path,body)=>{
 if(!body||typeof body!=="object"||Array.isArray(body))return body;
 if(path==="/auth/setup") {env.ROUTER_OWNER_SETUP_KEY_SHA256=SETUP_HASH;return {email:EMAIL,setup_key:SETUP_KEY,...body};}
 if(path==="/auth/migrate") {env.ROUTER_OWNER_SETUP_KEY_SHA256=SETUP_HASH;return {email:EMAIL,setup_key:SETUP_KEY,legacy_pin:"246810",...body};}
 if(path==="/auth/login")return {email:EMAIL,...body};
 return body;
};
module.exports.fillOwnerCredentials=async page=>{
 const email=page.locator("#ownerEmail");
 if(await email.isVisible())await email.fill(EMAIL);
 const key=page.locator("#ownerSetupKey");
 if(await key.isVisible())await key.fill(SETUP_KEY);
};
