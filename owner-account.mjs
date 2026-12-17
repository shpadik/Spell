// One private owner account. Legacy shared password cookies never become owner proof.
const HEX=/^[a-f0-9]{64}$/;
export function normalizeEmail(value) {
  if(typeof value!=="string"||value.length>254)return null;
  const email=value.trim().toLowerCase();
  return /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email)?email:null;
}
export function normalizeDisplayName(value="") {
  if(typeof value!=="string"||/[\u0000-\u001f\u007f]/u.test(value))return null;
  const name=value.trim();return [...name].length<=80?name:null;
}
export async function ownerAccount(env) {
  try { return await env.DB.prepare("SELECT owner_email, display_name FROM router_auth WHERE id=1 AND owner_email IS NOT NULL").first(); }
  catch (error) {
    if (/no such (?:table|column)/i.test(error.message)) return null;
    throw error; // Storage failures must not restore legacy-key authority.
  }
}
export async function ownerSession(request,env) {
  const account=await ownerAccount(env);if(!account?.owner_email)return false;
  const token=(request.headers.get("Cookie")||"").split(";").map(s=>s.trim()).find(s=>s.startsWith("vr_session="))?.slice(11);
  if(!HEX.test(token||""))return false;
  const hash=[...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(token)))].map(n=>n.toString(16).padStart(2,"0")).join("");
  const row=await env.DB.prepare(`SELECT id FROM router_auth WHERE id=1 AND owner_email=? AND
    (session_hash=? AND expires_at>? OR EXISTS(SELECT 1 FROM router_sessions WHERE session_hash=? AND expires_at>?))`)
    .bind(account.owner_email,hash,Date.now(),hash,Date.now()).first();
  return !!row;
}
export async function ownerPolicy(env) {
  const account=await ownerAccount(env);
  return account?JSON.stringify(["private-owner-v1",account.owner_email]):(env.ROUTER_INTEGRATIONS_OWNER_KEY_SHA256||"");
}
export async function ownerConfigured(env) {return !!await ownerAccount(env)||HEX.test(env.ROUTER_INTEGRATIONS_OWNER_KEY_SHA256||"");}
