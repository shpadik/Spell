// One approved workspace/source -> one exact Router. Not a generic webhook billing API.
import { unavailableMetric } from "./webhook-metadata.mjs";
import { billingMetrics, cachedBillingMetrics } from "./viktor-billing.mjs";
export const BRIDGE_ORIGIN = "https://viktor-router.claudeiscool67.workers.dev";
export const BRIDGE_SOURCE = "https://api.viktor.com/api/triggers/in/webhook/wh_taAsE4WxQqGhkQja-ONPV15s";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const TTL = 300000, COOLDOWN = 30000, STALE = 300000;
const q = (env, sql, ...args) => env.DB.prepare(sql).bind(...args);
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
});
const hash = async s => [...new Uint8Array(await crypto.subtle.digest("SHA-256",
  new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2,"0")).join("");
const token = () => [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2,"0")).join("");
function equal(a,b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== 64 || b.length !== 64) return false;
  let diff = 0; for(let i=0;i<64;i++) diff |= a.charCodeAt(i)^b.charCodeAt(i); return diff===0;
}
// The operator pins a token-free source only after verifying workspace ownership
// and approving its billing handler. Never derive this from the saved Chat URL.
function approvedSourcePin(env) {
  if (!Object.hasOwn(env, "VIKTOR_BILLING_APPROVED_SOURCE")) return BRIDGE_SOURCE;
  const pin = env.VIKTOR_BILLING_APPROVED_SOURCE;
  return typeof pin === "string" &&
    /^https:\/\/api\.viktor\.com\/api\/triggers\/in\/webhook\/wh_[A-Za-z0-9_-]+$/.test(pin)
    ? pin : null;
}
export function approvedSource(value, env) {
  try {
    const u = new URL(value);
    const fixture = env.CHAT_LOCAL_PREVIEW === "1" && u.origin === "https://hooks.example.com" && u.pathname === "/chat";
    return (u.origin + u.pathname === approvedSourcePin(env) || fixture) && !u.username && !u.password &&
      !u.hash && u.searchParams.getAll("token").length === 1 && !!u.searchParams.get("token") &&
      [...u.searchParams.keys()].every(k=>k==="token");
  } catch {return false;}
}
function approvedOrigin(url, env) {
  return url.origin === BRIDGE_ORIGIN || (env.CHAT_LOCAL_PREVIEW === "1" &&
    url.protocol === "http:" && url.hostname === "localhost" && !url.username && !url.password);
}
const migrated = new WeakSet();
async function schema(env) {
  if (migrated.has(env.DB)) return;
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS router_chat_connection (
      id INTEGER PRIMARY KEY CHECK(id=1), url TEXT NOT NULL, updated_at INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS router_billing_bridge (
      id INTEGER PRIMARY KEY CHECK(id=1), generation TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0,
      connection_hash TEXT, request_id TEXT, requested_at INTEGER NOT NULL DEFAULT 0,
      snapshot TEXT, observed_at INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'disconnected',
      error TEXT NOT NULL DEFAULT '')`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS router_billing_requests (
      id TEXT PRIMARY KEY, generation TEXT NOT NULL, token_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending')`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS router_billing_pending
      ON router_billing_requests(generation,status,expires_at)`),
  ]);
  await q(env, "INSERT OR IGNORE INTO router_billing_bridge (id,generation) VALUES (1,?)",crypto.randomUUID()).run();
  migrated.add(env.DB);
}
async function saved(env) {
  return (await env.DB.prepare("SELECT url FROM router_chat_connection WHERE id=1").first())?.url || null;
}
const state = env => env.DB.prepare("SELECT * FROM router_billing_bridge WHERE id=1").first();
export async function resetBridge(env, expected=null) {
  await schema(env);
  const generation=crypto.randomUUID();
  const guard=expected ? ` AND generation=? AND connection_hash IS ?
    AND (SELECT url FROM router_chat_connection WHERE id=1) IS ?` : "";
  await env.DB.batch([
    q(env, `UPDATE router_billing_bridge SET generation=?,enabled=0,connection_hash=NULL,
      request_id=NULL,requested_at=0,snapshot=NULL,observed_at=0,status='disconnected',error='' WHERE id=1`+guard,
      generation,...(expected?[expected.generation,expected.connection_hash,expected.url]:[])),
    q(env,`UPDATE router_billing_requests SET status='revoked' WHERE status='pending'
      ${expected?"AND generation=?":""}
      AND EXISTS(SELECT 1 FROM router_billing_bridge WHERE id=1 AND generation=?)`,
      ...(expected?[expected.generation]:[]),generation),
    q(env,"DELETE FROM router_billing_requests WHERE expires_at < ?",Date.now()-86400000),
  ]);
}
async function current(env) {
  await schema(env);
  const read=()=>env.DB.prepare(`SELECT b.*,(SELECT url FROM router_chat_connection WHERE id=1) AS saved_url
    FROM router_billing_bridge b WHERE b.id=1`).first();
  let row=await read(),url=row.saved_url;
  const available = approvedSource(url,env);
  if(row.enabled && (!available || row.connection_hash !== await hash(url))) {
    await resetBridge(env,{generation:row.generation,connection_hash:row.connection_hash,url});
    row=await read();url=row.saved_url;
  }
  if(row.status==="pending" && row.requested_at+TTL<=Date.now()) {
    await q(env,`UPDATE router_billing_bridge SET status='error',error='No snapshot received before expiry.'
      WHERE id=1 AND request_id=? AND status='pending'`,row.request_id).run();
    row=await state(env);
  }
  return {row,url,available:approvedSource(url,env)};
}
export async function readBridge(env) {
  const {row,available}=await current(env);
  const bridge={available,enabled:!!row.enabled,status:row.status,error:row.error,
    requested_at:row.requested_at ? new Date(row.requested_at).toISOString() : null,
    api_available:typeof env.VIKTOR_BILLING_API_KEY==="string" && !!env.VIKTOR_BILLING_API_KEY.trim()};
  if(!row.enabled) return {...cachedBillingMetrics(env),bridge};
  let snapshot; try {snapshot=JSON.parse(row.snapshot);} catch {/* Empty or unavailable. */}
  const stale=!!snapshot && (row.status==="error" || Date.now()-row.observed_at>STALE);
  const metric=(value,label)=> Number.isSafeInteger(value) && value>=0 ? {
    value,label,status:stale?"stale":"current",scope:"provider_workspace",
    source:"Viktor account SDK",updated_at:snapshot.observed_at,
    ...(stale?{reason:row.error || "Snapshot is older than five minutes."}:{})
  } : {...unavailableMetric("provider_workspace"),label,
    reason:row.error || "Awaiting an approved workspace snapshot."};
  return {balance:metric(snapshot?.billing_credits,"Billing credits remaining"),
    usage:{...metric(snapshot?.usage_this_month,"Workspace usage this month"),period:"this_month"},
    pools:{top_up:metric(snapshot?.top_up_credits,"Top-up credits"),
      reward:metric(snapshot?.reward_credits,"Reward credits")},bridge};
}
async function dispatch(env,destination,payload,id,generation) {
  const controller=new AbortController();let timer;
  try {
    const response=await Promise.race([
      fetch(destination,{method:"POST",headers:{"Content-Type":"application/json"},
        // manual is supported by the app's workerd compatibility date. Never
        // follow Location; accept only 2xx below (including capability privacy).
        body:JSON.stringify(payload),redirect:"manual",signal:controller.signal}),
      new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error("timeout"));},5000);})
    ]);
    const ok=response.status>=200 && response.status<300;
    await response.body?.cancel().catch(()=>{});
    if(!ok)throw Error("refused");
  }catch{
    await q(env,`UPDATE router_billing_bridge SET status='error',error='Snapshot request could not be delivered; delivery may be uncertain.'
      WHERE id=1 AND generation=? AND request_id=? AND status='pending'
      AND EXISTS (SELECT 1 FROM router_billing_requests WHERE id=? AND status='pending')`,generation,id,id).run();
  }finally{clearTimeout(timer);controller.abort();}
}
export async function requestBridge(env,url,ctx,connect=false) {
  if(!approvedOrigin(url,env))return json({error:"Credit connection requires the approved Router origin."},403);
  let {row,available,url:destination}=await current(env);
  if(!row.enabled && !connect && env.VIKTOR_BILLING_API_KEY)
    return json({...await billingMetrics(env),bridge:(await readBridge(env)).bridge});
  if(!available) {
    if(!connect && env.VIKTOR_BILLING_API_KEY) return json({...await billingMetrics(env),bridge:(await readBridge(env)).bridge});
    return json({error:"Save this owner's approved Viktor Chat webhook in Settings first. Other webhooks do not grant billing access."},409);
  }
  if(connect && !row.enabled) {
    await q(env,`UPDATE router_billing_bridge SET enabled=1,connection_hash=?,status='connected',error=''
      WHERE id=1 AND generation=?`,await hash(destination),row.generation).run();
    row=await state(env);
  }
  if(!row.enabled)return json({error:"Connect workspace credits first."},409);
  const now=Date.now(),id=crypto.randomUUID(),secret=token();
  await env.DB.batch([
    q(env,"DELETE FROM router_billing_requests WHERE expires_at < ?",now-86400000),
    // An explicit retry after a failed/uncertain send supersedes the old cap.
    q(env,`UPDATE router_billing_requests SET status='revoked' WHERE generation=? AND status='pending'
      AND EXISTS(SELECT 1 FROM router_billing_bridge WHERE id=1 AND generation=?
        AND status='error' AND requested_at<=?)`,row.generation,row.generation,now-COOLDOWN),
  ]);
  const result=await q(env,`UPDATE router_billing_bridge SET request_id=?,requested_at=?,status='pending',error=''
    WHERE id=1 AND enabled=1 AND generation=? AND (requested_at=0 OR requested_at<=?)
    AND EXISTS(SELECT 1 FROM router_chat_connection WHERE id=1 AND url=?)
    AND NOT EXISTS(SELECT 1 FROM router_billing_requests WHERE generation=? AND status='pending' AND expires_at>?)`,
    id,now,row.generation,now-COOLDOWN,destination,row.generation,now).run();
  if(!result.meta?.changes)return json({...(await readBridge(env)),coalesced:true},202);
  await q(env,`INSERT INTO router_billing_requests (id,generation,token_hash,created_at,expires_at)
    SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM router_billing_bridge WHERE id=1 AND generation=? AND request_id=? AND enabled=1)`,
    id,row.generation,await hash(secret),now,now+TTL,row.generation,id).run();
  // Recheck connection generation before scheduling network delivery.
  const active=await state(env);
  if(!active.enabled || active.generation!==row.generation || active.request_id!==id)
    return json({error:"Credit connection changed; no request was sent."},409);
  const payload={kind:"chat.message",purpose:"router.billing.snapshot.v1",model:"router.billing",effort:"snapshot",
    messages:[],job_id:id,connection_id:row.generation,requested_at:new Date(now).toISOString(),
    expires_at:new Date(now+TTL).toISOString(),callback_url:`${url.origin}/api/billing/callback/${id}?token=${secret}`};
  ctx.waitUntil(dispatch(env,destination,payload,id,row.generation));
  return json({...await readBridge(env),requested:true},202);
}
export async function billingRoute(request,env,url,ctx) {
  const action=url.pathname.slice("/api/billing/".length);
  if(request.method==="GET" && action==="status")return json((await readBridge(env)).bridge);
  if(request.method!=="POST" || !["connect","refresh","disconnect"].includes(action))return json({error:"Not found."},404);
  if(action==="disconnect"){await resetBridge(env);return json({ok:true,...await readBridge(env)});}
  return requestBridge(env,url,ctx,action==="connect");
}
export async function billingCallback(request,env,url) {
  const id=url.pathname.slice("/api/billing/callback/".length),secret=url.searchParams.get("token");
  if(!approvedOrigin(url,env) || !UUID.test(id) || typeof secret!=="string" ||
    !/^[a-f0-9]{64}$/.test(secret) || [...url.searchParams.keys()].length!==1)
    return json({error:"Invalid billing capability."},401);
  // A deployment pin can change without a Chat save. Revoke the old
  // generation before accepting even the first callback after that change.
  await current(env);
  const req=await q(env,"SELECT * FROM router_billing_requests WHERE id=?",id).first();
  if(!req || !equal(await hash(secret),req.token_hash))return json({error:"Invalid billing capability."},401);
  if(req.status!=="pending")return json({ok:true,duplicate:true});
  if(req.expires_at<=Date.now())return json({error:"Billing capability expired."},410);
  if(!request.headers.get("Content-Type")?.startsWith("application/json"))return json({error:"Send JSON."},415);
  const reader=request.body?.getReader();if(!reader)return json({error:"Send JSON."},400);
  let raw="",size=0;
  try{const decoder=new TextDecoder();while(true){const {done,value}=await reader.read();if(done)break;
    size+=value.byteLength;if(size>8192){await reader.cancel();return json({error:"Snapshot too large."},413);}raw+=decoder.decode(value,{stream:true});}raw+=decoder.decode();}
  catch{return json({error:"Invalid snapshot."},400);}
  let data;try{data=JSON.parse(raw);}catch{return json({error:"Invalid snapshot."},400);}
  const keys=["request_id","connection_id","observed_at","billing_credits","top_up_credits","reward_credits","usage_this_month","error"];
  const observed=Date.parse(data?.observed_at);
  if(!data || Array.isArray(data) || Object.keys(data).length!==keys.length || keys.some(k=>!Object.hasOwn(data,k)) ||
    data.request_id!==id || data.connection_id!==req.generation || typeof data.observed_at!=="string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(data.observed_at) ||
    !Number.isFinite(observed) || observed<req.created_at-10000 || observed>Date.now()+10000 ||
    observed>req.expires_at || ![null,"billing_unavailable"].includes(data.error) ||
    ["billing_credits","top_up_credits","reward_credits","usage_this_month"].some(k=>data[k]!==null && (!Number.isSafeInteger(data[k]) || data[k]<0)))
    return json({error:"Invalid workspace snapshot."},400);
  const now=Date.now(),snapshot=JSON.stringify(data);
  // A partial observation must not discard valid new sibling fields. A complete
  // read failure retains the prior snapshot, visibly stale; null is never zero.
  const hasValues=["billing_credits","top_up_credits","reward_credits","usage_this_month"].some(k=>data[k]!==null);
  const replace=data.error===null || hasValues;
  const result=await env.DB.batch([
    q(env,`UPDATE router_billing_bridge SET snapshot=CASE WHEN ? OR snapshot IS NULL THEN ? ELSE snapshot END,
      observed_at=CASE WHEN ? OR snapshot IS NULL THEN ? ELSE observed_at END,status=?,error=?
      WHERE id=1 AND enabled=1 AND generation=? AND request_id=?
      AND (observed_at<? OR snapshot IS NULL) AND EXISTS(SELECT 1 FROM router_billing_requests
        WHERE id=? AND status='pending' AND expires_at>?)`,
      replace?1:0,snapshot,replace?1:0,observed,data.error?(hasValues?"partial":"error"):"connected",
      data.error?(hasValues?"Workspace snapshot is incomplete; unavailable fields are not zero.":"Workspace account snapshot is unavailable."):"",
      req.generation,id,observed,id,now),
    q(env,`UPDATE router_billing_requests SET status='consumed' WHERE id=? AND status='pending'
      AND EXISTS(SELECT 1 FROM router_billing_bridge WHERE id=1 AND generation=? AND request_id=? AND enabled=1)`,id,req.generation,id),
  ]);
  return json(result[0].meta?.changes?{ok:true}:{ok:true,duplicate:true});
}
