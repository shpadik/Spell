// Viktor Router: a private, single-workspace prompt runner.
//
// Secrets (Cloudflare > Worker > Settings > Variables and Secrets, type "Secret"):
//   VIKTOR_WEBHOOK_URL  full Viktor webhook URL, including ?token=...
//   CALLBACK_SECRET     long random string, checked on POST /callback
//   ACCESS_PIN          PIN the UI asks for once, checked on every API call
// Binding: DB (D1) with table jobs(job_id, status, result).

import PAGE from "./page.html";

const CREDITS_TOTAL = 16000;
const CREDITS_PER_JOB = 85;
const MAX_PROMPT_CHARS = 8000;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });

// Compare two strings without leaking where they differ.
async function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function credits(env) {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'done'").first();
  const completed = Number(row?.n ?? 0);
  const used = completed * CREDITS_PER_JOB;
  return {
    total: CREDITS_TOTAL,
    per_job: CREDITS_PER_JOB,
    completed_jobs: completed,
    used,
    remaining: Math.max(0, CREDITS_TOTAL - used),
  };
}

async function run(request, env, url) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Body must be JSON" }, 400);
  }
  const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt) return json({ error: "Missing 'prompt'" }, 400);
  if (prompt.length > MAX_PROMPT_CHARS) {
    return json({ error: `Prompt is over ${MAX_PROMPT_CHARS} characters` }, 413);
  }

  const jobId = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO jobs (job_id, status) VALUES (?, 'pending')").bind(jobId).run();

  const callbackUrl = `${url.origin}/callback?secret=${encodeURIComponent(env.CALLBACK_SECRET)}`;
  let failure = null;
  try {
    const res = await fetch(env.VIKTOR_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ job_id: jobId, prompt, callback_url: callbackUrl }),
    });
    if (!res.ok) failure = `Viktor webhook answered ${res.status}`;
  } catch {
    failure = "Could not reach the Viktor webhook";
  }

  if (failure) {
    await env.DB.prepare("UPDATE jobs SET status = 'failed', result = ? WHERE job_id = ?")
      .bind(failure, jobId)
      .run();
    return json({ error: failure, job_id: jobId }, 502);
  }
  return json({ job_id: jobId, status: "pending" }, 202);
}

async function job(env, jobId) {
  const row = await env.DB.prepare("SELECT job_id, status, result FROM jobs WHERE job_id = ?")
    .bind(jobId)
    .first();
  if (!row) return json({ error: "Unknown job" }, 404);
  return json({ job_id: row.job_id, status: row.status, result: row.result ?? null });
}

async function callback(request, env, url) {
  if (!(await safeEqual(url.searchParams.get("secret") ?? "", env.CALLBACK_SECRET))) {
    return json({ error: "Unauthorized callback" }, 401);
  }
  let data;
  try {
    data = await request.json();
  } catch {
    return json({ error: "Body must be JSON" }, 400);
  }
  if (typeof data?.job_id !== "string" || !data.job_id) return json({ error: "Missing job_id" }, 400);
  const result = typeof data.result === "string" ? data.result : JSON.stringify(data.result ?? null);
  // Only a pending job can be completed, so a replayed callback can't rewrite an answer.
  const out = await env.DB.prepare(
    "UPDATE jobs SET status = 'done', result = ? WHERE job_id = ? AND status = 'pending'"
  )
    .bind(result, data.job_id)
    .run();
  if (!out.meta?.changes) return json({ error: "No pending job with that id" }, 404);
  return json({ ok: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method;

    if (method === "GET" && pathname === "/") {
      return new Response(PAGE, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "X-Frame-Options": "DENY",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy":
            "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        },
      });
    }

    // Everything below needs the secrets. Fail closed if one is missing.
    if (!env.VIKTOR_WEBHOOK_URL || !env.CALLBACK_SECRET || !env.ACCESS_PIN) {
      return json({ error: "Worker is not configured: add VIKTOR_WEBHOOK_URL, CALLBACK_SECRET and ACCESS_PIN as secrets" }, 503);
    }

    if (method === "POST" && pathname === "/callback") return callback(request, env, url);

    const isApi =
      (method === "GET" && pathname === "/credits") ||
      (method === "POST" && pathname === "/run") ||
      (method === "GET" && pathname.startsWith("/job/"));
    if (!isApi) return json({ error: "Not found" }, 404);

    if (!(await safeEqual(request.headers.get("X-Access-Pin") ?? "", env.ACCESS_PIN))) {
      return json({ error: "Wrong or missing PIN" }, 401);
    }

    if (pathname === "/credits") return json(await credits(env));
    if (pathname === "/run") return run(request, env, url);
    return job(env, decodeURIComponent(pathname.slice("/job/".length)));
  },
};
