// Provider boundary: only this adapter knows OpenRouter's protocol.
// No browser-provided URLs, credentials or system messages are accepted.
const BASE = "https://openrouter.ai/api/v1";
let catalogCache;
const reply = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
});
async function provider(env, path, body, signal) {
  const response = await fetch(BASE + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${env.OPENROUTER_API_KEY}`, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60000)]) : AbortSignal.timeout(15000),
  });
  // Do not echo upstream errors (which may contain request content or credentials).
  if (!response.ok) {
    const error = Error(response.status === 402 ? "Provider balance is empty. Add credit in OpenRouter." :
      response.status === 429 ? "Provider rate limit reached. Try again shortly." :
      response.status === 401 ? "Provider key was refused. Check the Cloudflare Secret." :
      "Provider refused this request. Try another model or thinking level.");
    error.status = 502;
    throw error;
  }
  return response.json();
}
async function models(env) {
  if (catalogCache?.expires > Date.now()) return catalogCache.data;
  const result = await provider(env, "/models");
  if (!Array.isArray(result.data)) throw Error("Invalid model catalog");
  const data = result.data.filter(m => typeof m.id === "string" && m.architecture?.output_modalities?.includes("text"))
    .map(m => ({
      id: m.id, name: m.name || m.id,
      images: !!m.architecture?.input_modalities?.includes("image"),
      reasoning: !!m.supported_parameters?.includes("reasoning"),
      efforts: m.reasoning?.supported_efforts === null ? [...efforts] :
        Array.isArray(m.reasoning?.supported_efforts) ? efforts.filter(e => m.reasoning.supported_efforts.includes(e)) : [],
      default_effort: typeof m.reasoning?.default_effort === "string" ? m.reasoning.default_effort : null,
      context: m.context_length || null,
      pricing: m.pricing ? { prompt: m.pricing.prompt, completion: m.pricing.completion } : null,
    }));
  catalogCache = { data, expires: Date.now() + 300000 };
  return data;
}
async function schema(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS direct_chats (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, messages TEXT NOT NULL,
    updated_at INTEGER NOT NULL, busy_until INTEGER NOT NULL DEFAULT 0)`).run();
}
const query = (env, sql, ...args) => env.DB.prepare(sql).bind(...args);
const idOK = id => /^[a-f0-9-]{36}$/.test(id);
const efforts = ["low", "medium", "high", "xhigh", "max"];
export async function directChat(request, env, url) {
  const path = url.pathname.slice("/api/chat".length), method = request.method;
  if (path === "/status" && method === "GET") return reply({
    configured: !!env.OPENROUTER_API_KEY, provider: "OpenRouter",
    message: env.OPENROUTER_API_KEY ? "Provider key configured. Usage is billed by OpenRouter, separately from dashboard credits." :
      "Chat is not connected yet. Add OPENROUTER_API_KEY as a Cloudflare Secret to enable real models. Your dashboard still works.",
  });
  await schema(env);
  if (path === "/threads" && method === "GET")
    return reply({ threads: (await env.DB.prepare("SELECT id, title, updated_at FROM direct_chats ORDER BY updated_at DESC LIMIT 50").all()).results });
  const threadID = path.startsWith("/threads/") ? path.slice(9) : "";
  if (idOK(threadID)) {
    if (method === "DELETE") {
      await query(env, "DELETE FROM direct_chats WHERE id = ?", threadID).run();
      return reply({ ok: true });
    }
    if (method === "GET") {
      const row = await query(env, "SELECT * FROM direct_chats WHERE id = ?", threadID).first();
      return row ? reply({ id: row.id, title: row.title, messages: JSON.parse(row.messages) }) : reply({ error: "Chat not found." }, 404);
    }
  }
  if (!env.OPENROUTER_API_KEY) return reply({ error: "Add OPENROUTER_API_KEY as a Cloudflare Secret to connect chat." }, 503);
  try {
    if (path === "/models" && method === "GET") return reply({ models: await models(env) });
    if (path !== "/send" || method !== "POST") return reply({ error: "Not found" }, 404);
    if (!request.headers.get("Content-Type")?.startsWith("application/json"))
      return reply({ error: "Send JSON." }, 415);
    // Bounded streaming read: Content-Length alone is not trustworthy.
    const reader = request.body?.getReader();
    if (!reader) return reply({ error: "Send a message." }, 400);
    let size = 0, chunks = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 750000) { await reader.cancel(); return reply({ error: "Attachments are too large. Keep the total below 500 KB." }, 413); }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const c of chunks) { bytes.set(c, offset); offset += c.length; }
    let data;
    try { data = JSON.parse(new TextDecoder().decode(bytes)); }
    catch { return reply({ error: "Invalid JSON." }, 400); }
    if (!idOK(data.id) || typeof data.text !== "string" || !data.text.trim() || data.text.length > 20000 ||
        !efforts.includes(data.effort) || !Array.isArray(data.attachments) || data.attachments.length > 3)
      return reply({ error: "Enter a message (up to 20,000 characters), a model and a valid thinking level." }, 400);
    const model = (await models(env)).find(m => m.id === data.model);
    if (!model) return reply({ error: "Choose an available model." }, 400);
    if (model.efforts.length && !model.efforts.includes(data.effort))
      return reply({ error: "This thinking level is not supported by this model. Reload its catalog." }, 400);
    const content = [{ type: "text", text: data.text.trim() }];
    for (const a of data.attachments) {
      if (a?.type === "text" && typeof a.text === "string" && a.text.length <= 100000)
        content.push({ type: "text", text: `Attached file: ${String(a.name).slice(0, 120)}\n${a.text}` });
      else if (a?.type === "image" && model.images && typeof a.url === "string" &&
          /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(a.url))
        content.push({ type: "image_url", image_url: { url: a.url } });
      else return reply({ error: "Unsupported attachment. Use PNG, JPEG, WebP or plain text; images need a vision model." }, 400);
    }
    const now = Date.now();
    await query(env, "INSERT OR IGNORE INTO direct_chats (id, title, messages, updated_at) VALUES (?, ?, '[]', ?)", data.id, data.text.trim().slice(0, 80), now).run();
    const claim = await query(env, "UPDATE direct_chats SET busy_until = ? WHERE id = ? AND busy_until < ?", now + 75000, data.id, now).run();
    if (!claim.meta?.changes) return reply({ error: "This chat is already answering. Please wait." }, 409);
    try {
      const row = await query(env, "SELECT messages FROM direct_chats WHERE id = ?", data.id).first();
      const messages = JSON.parse(row.messages);
      // Reasoning is display-only, never replayed as an instruction.
      const transcript = [...messages.map(({ role, content }) => ({ role, content })), { role: "user", content }];
      if (transcript.length > 60 || JSON.stringify(transcript).length > 800000)
        return reply({ error: "This chat is full. Start a new chat." }, 413);
      const result = await provider(env, "/chat/completions", {
        model: model.id, messages: transcript, stream: false, max_tokens: 8192,
        ...(model.efforts.length ? { reasoning: { effort: data.effort } } : {}),
      }, request.signal);
      const answer = result.choices?.[0]?.message;
      if (typeof answer?.content !== "string" || !answer.content.trim() || answer.content.length > 50000)
        return reply({ error: "The model returned no usable answer. Try less thinking or another model." }, 502);
      messages.push({ role: "user", content }, { role: "assistant", content: answer.content,
        reasoning: typeof answer.reasoning === "string" ? answer.reasoning.slice(0, 30000) : "",
        model: model.id, effort: model.efforts.length ? data.effort : null });
      if (JSON.stringify(messages).length > 950000) return reply({ error: "Chat storage is full. Start a new chat." }, 413);
      await query(env, "UPDATE direct_chats SET messages = ?, updated_at = ? WHERE id = ?", JSON.stringify(messages), Date.now(), data.id).run();
      return reply({ messages });
    } finally {
      await query(env, "UPDATE direct_chats SET busy_until = 0 WHERE id = ?", data.id).run();
    }
  } catch (error) {
    return reply({ error: error.name === "TimeoutError" || error.name === "AbortError" ?
      "Request stopped or timed out. The provider may still charge for work already started." :
      error.status ? error.message : "Could not reach the provider. Try again." }, error.status || 502);
  }
}
