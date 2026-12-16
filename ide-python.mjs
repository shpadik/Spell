import { normalizePath } from "./ide-storage.mjs";
const reply = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
const endpoint = "https://api.viktor.com/api/public/v1/scripts/runs";
export async function pythonRoute(env, data) {
  if (
    !normalizePath(data.path) ||
    typeof data.code !== "string" ||
    !data.code.trim() ||
    data.code.length > 200000 ||
    [...data.code].length > 100000
  )
    return reply({ ok: false, error: "Provide a safe path and 1–100000 characters of Python code" }, 400);
  if (!env.VIKTOR_API_KEY)
    return reply({
      ok: false,
      unconfigured: true,
      message:
        "Python sandbox execution requires VIKTOR_API_KEY in Cloudflare Worker secrets. HTML/CSS/JS runs directly in Live Preview.",
    });
  // Never reuse the billing-only key. A scripts:execute key runs as its owner;
  // configure this secret only when every Router user is trusted at that level.
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${env.VIKTOR_API_KEY}` };
  // workerd supports manual redirects without an opt-in compatibility flag.
  // Never follow Location; both requests refuse every non-2xx response.
  try {
    const create = await fetch(endpoint, {
      method: "POST",
      headers: { ...headers, "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({ code: data.code, timeout_seconds: 60, wait_seconds: 25 }),
      redirect: "manual",
      signal: AbortSignal.timeout(35000),
    });
    if (!create.ok) {
      await create.body?.cancel();
      return reply({ ok: false, error: "Python sandbox request failed" }, 502);
    }
    let run = await create.json();
    if (["queued", "in_progress"].includes(run.status) || run.wait_timed_out === true) {
      if (typeof run.id !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(run.id)) throw Error("Invalid run ID");
      const poll = await fetch(`${endpoint}/${encodeURIComponent(run.id)}`, {
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
      });
      if (!poll.ok) {
        await poll.body?.cancel();
        throw Error("Poll failed");
      }
      run = await poll.json();
    }
    if (!["queued", "in_progress", "completed", "failed", "cancelled", "timed_out"].includes(run.status))
      throw Error("Invalid status");
    return reply({
      ok: true,
      id: run.id,
      status: run.status,
      exit_code: run.result?.exit_code ?? null,
      stdout: run.result?.stdout ?? null,
      stderr: run.result?.stderr ?? null,
      stdout_truncated: run.result?.stdout_truncated ?? false,
      stderr_truncated: run.result?.stderr_truncated ?? false,
    });
  } catch {
    return reply(
      {
        ok: false,
        error: "Python sandbox unavailable; execution may have started. Do not automatically retry.",
      },
      502,
    );
  }
}
