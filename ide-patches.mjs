import { q, encoder, language, normalizePath, validateEdits, ideSchema, messageEdits } from "./ide-storage.mjs";
const reply = (data, status=200) => new Response(JSON.stringify(data), {status,
  headers:{"Content-Type":"application/json", "Cache-Control":"no-store"}});
// Avoid a second monolithic ~20 MiB JSON allocation at the filesystem limit.
export function fileReply(files) {
  let index=-1;
  return new Response(new ReadableStream({
    pull(controller) {
      if (index<0) {index=0;controller.enqueue(encoder.encode('{"ok":true,"files":['));}
      else if(index<files.length) {
        controller.enqueue(encoder.encode((index?",":"")+JSON.stringify(files[index])));
        files[index++]=null;
      } else {controller.enqueue(encoder.encode("]}"));controller.close();}
    },cancel(){files.length=0;},
  }),{headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
}
export const filesOf = async (env, project) => (await q(env,
  "SELECT id,path,content,language,size_bytes,updated_at FROM project_files WHERE project_id=? ORDER BY path",project).all()).results;
export const revision = async (env, project) => (await q(env,
  "SELECT COALESCE(SUM(version),0) AS version FROM ide_file_versions WHERE project_id=?",project).first()).version;
// Optimistic guard is rechecked INSIDE D1's transaction. All statements depend
// on its random operation ID, so a concurrent mutation is a clean 409, not a
// stale snapshot, partial write or accidental overwrite. No diff work here.
export async function mutate(env, project, edits, rev, {message=`file:${crypto.randomUUID()}`,
  revert=false, owner=false, expected=[]}={}) {
  const operation=crypto.randomUUID(), now=Date.now();
  const gate="EXISTS (SELECT 1 FROM ide_operations WHERE id=?)";
  const result=await env.DB.batch([
    q(env, `INSERT INTO ide_operations(id,project_id) SELECT ?,? WHERE
      (SELECT COALESCE(SUM(version),0) FROM ide_file_versions WHERE project_id=?)=?
      AND (SELECT COUNT(*) FROM project_files WHERE project_id=?
        AND path NOT IN (SELECT json_extract(value,'$.path') FROM json_each(?))) +
        (SELECT COUNT(*) FROM json_each(?) WHERE json_extract(value,'$.action')='upsert') <= 100
      AND ${owner ? `(EXISTS (SELECT 1 FROM workspace_chat_messages WHERE id=? AND role='assistant')
        AND NOT EXISTS (SELECT 1 FROM ide_message_projects WHERE message_id=? AND project_id!=?))` : "1=1"}
      AND NOT EXISTS (SELECT 1 FROM json_each(?) e WHERE COALESCE(
        (SELECT state FROM ide_patch_paths WHERE project_id=? AND message_id=? AND path=json_extract(e.value,'$.path')),'') != json_extract(e.value,'$.state'))`,
      operation,project,project,rev,project,JSON.stringify(edits.map(e=>({path:e.path}))),
      JSON.stringify(edits.map(e=>({action:e.action}))),...(owner?[message,message,project]:[]),
      JSON.stringify(expected),project,message),
    ...(owner ? [q(env, `INSERT OR IGNORE INTO ide_message_projects(message_id,project_id)
      SELECT ?,? WHERE ${gate}`,message,project,operation)] : []),
    ...edits.flatMap(edit => {
      const snapshot=crypto.randomUUID(), content=edit.action==="delete" ? null : edit.content;
      return [
        ...(!revert ? [q(env, `INSERT INTO project_snapshots(id,project_id,message_id,path,previous_content,new_content,applied_at)
          SELECT ?,?,?,?,(SELECT content FROM project_files WHERE project_id=? AND path=?),?,? WHERE ${gate}`,
          snapshot,project,message,edit.path,project,edit.path,content,now,operation)] : []),
        ...(content===null ? [q(env,`DELETE FROM project_files WHERE project_id=? AND path=? AND ${gate}`,project,edit.path,operation)] :
          [q(env,`INSERT INTO project_files(id,project_id,path,content,language,size_bytes,updated_at)
            SELECT ?,?,?,?,?,?,? WHERE ${gate} ON CONFLICT(project_id,path) DO UPDATE SET
            content=excluded.content,language=excluded.language,size_bytes=excluded.size_bytes,updated_at=excluded.updated_at`,
            crypto.randomUUID(),project,edit.path,content,language(edit.path),encoder.encode(content).byteLength,now,operation)]),
        ...(owner ? [revert ?
          q(env,`UPDATE ide_patch_paths SET state='reverted' WHERE project_id=? AND message_id=? AND path=? AND ${gate}`,
            project,message,edit.path,operation) :
          q(env,`INSERT INTO ide_patch_paths(project_id,message_id,path,snapshot_id,state,applied_version)
            SELECT ?,?,?,?,'applied',COALESCE((SELECT version FROM ide_file_versions WHERE project_id=? AND path=?),0) WHERE ${gate}`,
            project,message,edit.path,snapshot,project,edit.path,operation)] : []),
      ];
    }),
    q(env,"DELETE FROM ide_operations WHERE id=?",operation),
  ]);
  return !!result[0].meta?.changes;
}
export async function patchRoute(request,env,project,kind,data) {
  if (request.method!=="POST") return reply({error:"Not found"},404);
  await ideSchema(env);
  const message=data.messageId;
  if (typeof message!=="string" || !await q(env,"SELECT name FROM sqlite_master WHERE name='workspace_chat_messages'").first() || !await q(env,
    "SELECT id FROM workspace_chat_messages WHERE id=? AND role='assistant'",message).first())
    return reply({error:"Assistant message not found"},404);
  const binding=await q(env,"SELECT project_id FROM ide_message_projects WHERE message_id=?",message).first();
  if (binding && binding.project_id!==project) return reply({error:"Message belongs to a different job"},409);
  const rev=await revision(env,project);
  const states=(await q(env,`SELECT p.*,s.previous_content,s.new_content,
    COALESCE(v.version,0) AS current_version FROM ide_patch_paths p
    JOIN project_snapshots s ON s.id=p.snapshot_id AND s.project_id=p.project_id AND s.message_id=p.message_id
    LEFT JOIN ide_file_versions v ON v.project_id=p.project_id AND v.path=p.path
    WHERE p.project_id=? AND p.message_id=?`,project,message).all()).results;
  const byPath=new Map(states.map(s=>[s.path,s]));
  let edits, expected=[];
  if (kind==="apply-edits") {
    edits=validateEdits(data.edits);
    if (!edits?.length) return reply({error:"Invalid edits"},400);
    const proposals=new Map((await messageEdits(env,message)).map(e=>[e.path,e]));
    if (edits.some(e=>{const saved=proposals.get(e.path);return !saved || saved.action!==e.action || saved.content!==e.content;}))
      return reply({error:"Edits must match this assistant message"},400);
    for (const edit of edits) {
      const state=byPath.get(edit.path);
      if (state?.state==="reverted") return reply({error:"Reverted patches cannot be reapplied; request a new patch"},409);
      expected.push({path:edit.path,state:state?.state||""});
    }
    // Applied paths are idempotent, even if a later manual edit exists.
    edits=edits.filter(e=>!byPath.has(e.path));
    expected=expected.filter(e=>!byPath.has(e.path));
  } else {
    if (!Array.isArray(data.paths) || !data.paths.length || data.paths.length>100)
      return reply({error:"Invalid paths"},400);
    const paths=data.paths.map(normalizePath);
    if (paths.some(p=>!p) || new Set(paths).size!==paths.length) return reply({error:"Invalid paths"},400);
    edits=[];
    for (const path of paths) {
      const state=byPath.get(path);
      if (!state) return reply({error:"Snapshot not found"},404);
      if (state.state==="reverted") continue;
      if (state.current_version!==state.applied_version)
        return reply({error:"File changed since apply; refusing to overwrite later work"},409);
      edits.push({path,action:state.previous_content===null?"delete":"upsert",
        ...(state.previous_content===null?{}:{content:state.previous_content})});
      expected.push({path,state:"applied"});
    }
  }
  if (edits.length && !await mutate(env,project,edits,rev,{message,owner:true,revert:kind==="revert-edits",expected}))
    return reply({error:"Files changed or file limit reached; reload and retry"},409);
  return fileReply(await filesOf(env,project));
}
