// Reporting only: never routes work, shares access or transfers credits.
import { BRIDGE_ORIGIN } from "./keyless-billing.mjs";
const TTL=300000,COOLDOWN=30000,STALE=300000;
const q=(env,sql,...args)=>env.DB.prepare(sql).bind(...args);
const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
const digest=async value=>[...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value)))].map(n=>n.toString(16).padStart(2,"0")).join("");
const token=()=>[...crypto.getRandomValues(new Uint8Array(32))].map(n=>n.toString(16).padStart(2,"0")).join("");
function equal(a,b){
  if(typeof a!=="string"||typeof b!=="string"||a.length!==64||b.length!==64)return false;
  let diff=0;for(let i=0;i<64;i++)diff|=a.charCodeAt(i)^b.charCodeAt(i);return diff===0;
}
const integer=n=>Number.isSafeInteger(n)&&n>=0;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const ID=/^[A-Za-z0-9_-]{1,100}$/;
const MONTH=/^\d{4}-(?:0[1-9]|1[0-2])$/;
// Operator-provided display fields must not accidentally expose connection material.
const PRIVATE_DISPLAY=/(?:https?:\/\/|\/api\/(?:usage|billing)\/callback\/|[?&](?:token|key|secret)=|[a-f0-9]{64})/i;
const tables=new WeakSet();
async function schema(env){
  if(tables.has(env.DB))return;
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS router_usage_snapshots (
    id TEXT PRIMARY KEY,binding TEXT NOT NULL,request_id TEXT,token_hash TEXT,
    requested_at INTEGER NOT NULL DEFAULT 0,expires_at INTEGER NOT NULL DEFAULT 0,
    snapshot TEXT,observed_at INTEGER NOT NULL DEFAULT 0,status TEXT NOT NULL DEFAULT 'unavailable')`).run();
  tables.add(env.DB);
}
export function usagePeriod(now=Date.now()){
  const d=new Date(now),year=d.getUTCFullYear(),month=d.getUTCMonth();
  return {month:`${year}-${String(month+1).padStart(2,"0")}`,timezone:"UTC",
    start:new Date(Date.UTC(year,month,1)).toISOString(),end:new Date(Date.UTC(year,month+1,1)).toISOString()};
}
function originAllowed(url,env){
  return url.origin===BRIDGE_ORIGIN || (env.CHAT_LOCAL_PREVIEW==="1"&&url.origin.match(/^http:\/\/localhost:\d+$/));
}
async function registry(env){
  if(env.VIKTOR_USAGE_SOURCES===undefined)return {sources:[],error:false};
  try{
    const entries=JSON.parse(env.VIKTOR_USAGE_SOURCES);
    if(!Array.isArray(entries)||entries.length>50)throw Error();
    const sources=[],ids=new Set(),workspaces=new Set(),hooks=new Set();
    for(const row of entries){
      // Unapproved identity/labels are private and are not listed or fetched.
      if(!row||row.owner_approved!==true)continue;
      const keys=["id","label","workspace_id","webhook_url","owner_approved","budget"];
      if(Object.keys(row).length!==keys.length||keys.some(k=>!Object.hasOwn(row,k))||
        typeof row.id!=="string"||typeof row.workspace_id!=="string"||
        !ID.test(row.id)||!ID.test(row.workspace_id)||typeof row.label!=="string"||
        !row.label.trim()||row.label.length>100||/[\r\n]/.test(row.label)||
        PRIVATE_DISPLAY.test(row.label)||PRIVATE_DISPLAY.test(row.id)||typeof row.webhook_url!=="string")throw Error();
      const u=new URL(row.webhook_url),hook=u.origin+u.pathname;
      if(!/^https:\/\/api\.viktor\.com\/api\/triggers\/in\/webhook\/wh_[A-Za-z0-9_-]+$/.test(hook)||
        u.username||u.password||u.hash||u.href!==row.webhook_url||
        u.searchParams.getAll("token").length!==1||!u.searchParams.get("token")||
        [...u.searchParams.keys()].some(k=>k!=="token"))throw Error();
      if(row.budget!==null&&(!row.budget||Object.keys(row.budget).length!==2||
        !MONTH.test(row.budget.month)||!integer(row.budget.credits)))throw Error();
      // Operator-verified billing identity, not webhook count, defines uniqueness.
      if(ids.has(row.id)||workspaces.has(row.workspace_id)||hooks.has(hook))throw Error();
      ids.add(row.id);workspaces.add(row.workspace_id);hooks.add(hook);
      sources.push({...row,binding:await digest(JSON.stringify(row))});
    }
    const secrets=sources.map(source=>new URL(source.webhook_url).searchParams.get("token"));
    if(sources.some(source=>secrets.some(secret=>source.label.includes(secret)||source.id.includes(secret))))throw Error();
    return {sources,error:false};
  }catch{return {sources:[],error:true};}
}
const addSafe=values=>{const total=values.reduce((a,b)=>a+b,0);return integer(total)?total:null;};
function monthlyTarget(env){
  // A comparison target only: never a provider allowance or spending cutoff.
  const raw=env.VIKTOR_USAGE_MONTHLY_TARGET;
  if(raw===undefined)return 10000000;
  return typeof raw==="string"&&/^[1-9]\d*$/.test(raw)&&integer(Number(raw))?Number(raw):null;
}
export async function readWorkspaceUsage(env){
  const {sources,error}=await registry(env),period=usagePeriod();
  await schema(env);
  const rows=[];
  for(const source of sources){
    const cache=await q(env,"SELECT * FROM router_usage_snapshots WHERE id=?",source.id).first();
    let snapshot;try{snapshot=JSON.parse(cache?.snapshot);}catch{/* No observation. */}
    const matching=cache?.binding===source.binding&&snapshot?.month===period.month;
    const used=matching&&integer(snapshot.used_credits)?snapshot.used_credits:null;
    const total=source.budget?.month===period.month?source.budget.credits:null;
    const stale=used!==null&&(Date.now()-cache.observed_at>STALE||cache.status==="error");
    const pending=cache?.binding===source.binding&&cache.status==="pending"&&cache.expires_at>Date.now();
    rows.push({id:source.id,label:source.label,used,total,
      percent:used!==null&&total>0?used/total*100:null,
      status:used===null?"unavailable":stale?"stale":total===null?"partial":"current",
      pending,denominator:"configured_budget",updated_at:used!==null?snapshot.observed_at:null});
  }
  const complete=rows.length>0&&rows.every(row=>row.used!==null);
  const observedRows=rows.filter(row=>row.used!==null);
  const knownUsed=observedRows.length?addSafe(observedRows.map(row=>row.used)):null;
  const used=complete?knownUsed:null,total=monthlyTarget(env);
  return {period,sources:rows,configuration_error:error,target_configuration_error:total===null,
    summary:{used,total,percent:used!==null&&total>0?used/total*100:null,
      known_used:knownUsed,reported:rows.filter(row=>row.used!==null).length,count:rows.length,
      status:!rows.length?"unavailable":!complete||used===null||total===null?"partial":rows.some(row=>row.status==="stale")?"stale":"current",
      denominator:"reporting_target"}};
}
async function dispatch(env,source,payload){
  const controller=new AbortController();let timer;
  try{
    const response=await Promise.race([fetch(source.webhook_url,{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify(payload),redirect:"manual",signal:controller.signal}),
      new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error());},5000);})]);
    const ok=response.status>=200&&response.status<300;
    await response.body?.cancel().catch(()=>{});
    if(!ok)throw Error();
  }catch{
    await q(env,"UPDATE router_usage_snapshots SET status='error' WHERE id=? AND binding=? AND request_id=? AND status='pending'",
      source.id,source.binding,payload.request_id).run();
  }finally{clearTimeout(timer);controller.abort();}
}
export async function refreshWorkspaceUsage(env,url,ctx){
  if(!originAllowed(url,env))return json({error:"Usage reporting requires the approved Router origin."},403);
  const {sources,error}=await registry(env);
  if(error)return json({error:"Usage source configuration is invalid; ask its authorized operator to review it."},409);
  await schema(env);
  let requested=0;
  for(const source of sources){
    const now=Date.now(),requestID=crypto.randomUUID(),secret=token();
    const previous=await q(env,"SELECT * FROM router_usage_snapshots WHERE id=?",source.id).first();
    if(previous?.binding===source.binding&&(previous.requested_at>now-COOLDOWN||
      previous.status==="pending"&&previous.expires_at>now))continue;
    const changed=previous?.binding!==source.binding;
    const result=await q(env,`INSERT INTO router_usage_snapshots
      (id,binding,request_id,token_hash,requested_at,expires_at,status) VALUES (?,?,?,?,?,?,'pending')
      ON CONFLICT(id) DO UPDATE SET binding=excluded.binding,request_id=excluded.request_id,token_hash=excluded.token_hash,
      requested_at=excluded.requested_at,expires_at=excluded.expires_at,status='pending',
      snapshot=CASE WHEN ? THEN NULL ELSE snapshot END,observed_at=CASE WHEN ? THEN 0 ELSE observed_at END
      WHERE binding<>excluded.binding OR (requested_at<=? AND (status<>'pending' OR expires_at<=?))`,
      source.id,source.binding,requestID,await digest(secret),now,now+TTL,changed?1:0,changed?1:0,now-COOLDOWN,now).run();
    if(!result.meta?.changes)continue;
    const payload={kind:"router.usage.request.v1",source_id:source.id,workspace_id:source.workspace_id,
      request_id:requestID,period:usagePeriod(now),requested_at:new Date(now).toISOString(),
      expires_at:new Date(now+TTL).toISOString(),callback_url:`${url.origin}/api/usage/callback/${source.id}/${requestID}?token=${secret}`};
    ctx.waitUntil(dispatch(env,source,payload));requested++;
  }
  return json({...await readWorkspaceUsage(env),requested},202);
}
export async function workspaceUsageCallback(request,env,url){
  if(!originAllowed(url,env))return json({error:"Invalid usage capability."},401);
  const path=url.pathname.slice("/api/usage/callback/".length).split("/"),secret=url.searchParams.get("token");
  if(path.length!==2||!ID.test(path[0])||!UUID.test(path[1])||typeof secret!=="string"||
    !/^[a-f0-9]{64}$/.test(secret)||[...url.searchParams.keys()].length!==1)return json({error:"Invalid usage capability."},401);
  const {sources}=await registry(env),source=sources.find(s=>s.id===path[0]);
  if(!source)return json({error:"Invalid usage capability."},401);
  await schema(env);
  const row=await q(env,"SELECT * FROM router_usage_snapshots WHERE id=?",source.id).first();
  const secretHash=await digest(secret);
  if(!row||row.binding!==source.binding||row.request_id!==path[1]||!equal(row.token_hash,secretHash)||row.status!=="pending")
    return json({error:"Invalid usage capability."},401);
  if(row.expires_at<=Date.now())return json({error:"Usage capability expired."},410);
  if(!request.headers.get("Content-Type")?.startsWith("application/json"))return json({error:"Send JSON."},415);
  const reader=request.body?.getReader();if(!reader)return json({error:"Send JSON."},400);
  let raw="",size=0;
  try{
    const decoder=new TextDecoder();
    while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;
      if(size>4096){await reader.cancel();return json({error:"Usage snapshot too large."},413);}raw+=decoder.decode(value,{stream:true});}
    raw+=decoder.decode();
  }catch{return json({error:"Invalid usage snapshot."},400);}
  let data;try{data=JSON.parse(raw);}catch{return json({error:"Invalid usage snapshot."},400);}
  const keys=["request_id","source_id","workspace_id","month","timezone","observed_at","used_credits","error"];
  const observed=Date.parse(data?.observed_at),period=usagePeriod(row.requested_at);
  if(!data||Array.isArray(data)||Object.keys(data).length!==keys.length||keys.some(k=>!Object.hasOwn(data,k))||
    data.request_id!==row.request_id||data.source_id!==source.id||data.workspace_id!==source.workspace_id||
    data.month!==period.month||data.timezone!=="UTC"||typeof data.observed_at!=="string"||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(data.observed_at)||
    !Number.isFinite(observed)||observed<row.requested_at-10000||observed>Date.now()+10000||observed>row.expires_at||
    ![null,"usage_unavailable"].includes(data.error)||(data.used_credits!==null&&!integer(data.used_credits))||
    (data.used_credits===null)!==(data.error==="usage_unavailable"))
    return json({error:"Invalid usage snapshot."},400);
  const result=await q(env,`UPDATE router_usage_snapshots SET snapshot=CASE WHEN ? THEN ? ELSE snapshot END,
    observed_at=CASE WHEN ? THEN ? ELSE observed_at END,status=?,token_hash=NULL
    WHERE id=? AND binding=? AND request_id=? AND token_hash=? AND status='pending' AND expires_at>?`,
    data.error?0:1,JSON.stringify(data),data.error?0:1,observed,data.error?"error":"current",
    source.id,source.binding,row.request_id,secretHash,Date.now()).run();
  return json({ok:true,...(!result.meta?.changes?{duplicate:true}:{})});
}
export async function workspaceUsageRoute(request,env,url,ctx){
  if(request.method==="GET"&&url.pathname==="/api/usage")return json(await readWorkspaceUsage(env));
  if(request.method==="POST"&&url.pathname==="/api/usage/refresh"){
    if(!request.headers.get("Content-Type")?.startsWith("application/json"))return json({error:"Send same-origin JSON."},403);
    return refreshWorkspaceUsage(env,url,ctx);
  }
  return json({error:"Not found."},404);
}
