// Optional read-only, fixed-origin API. Never use task webhook tokens as API keys.
import { unavailableMetric } from "./webhook-metadata.mjs";
const cache = new WeakMap();
const FRESH_MS = 60000, RETRY_MS = 30000, TIMEOUT_MS = 4000;
const SOURCE = "Viktor public API";
const unavailable = () => ({ balance: unavailableMetric("provider_workspace"),
  usage: unavailableMetric("provider_workspace") });
async function providerJSON(path, key, signal) {
  const response = await fetch("https://api.viktor.com/api/public/v1" + path, {
    method: "GET", headers: { Authorization: "Bearer " + key, Accept: "application/json" },
    redirect: "error", signal,
  });
  if (!response.ok) {
    const error = Error("Billing source unavailable");
    const retry = response.headers.get("Retry-After");
    const seconds = retry && /^\d+$/.test(retry) ? Number(retry) * 1000 :
      (retry ? Date.parse(retry) - Date.now() : 0);
    error.retryMs = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
    await response.body?.cancel().catch(() => {});
    throw error;
  }
  const reader = response.body.getReader();
  const chunks = []; let size = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 65536) throw Error("Billing response too large");
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) {bytes.set(chunk, offset); offset += chunk.byteLength;}
  return JSON.parse(new TextDecoder().decode(bytes));
}
const validNumber = value => typeof value === "number" && Number.isFinite(value) && value >= 0;
// Dashboard reads are cache-only. Explicit refresh is the only network entry.
export function cachedBillingMetrics(env) {
  const key = env.VIKTOR_BILLING_API_KEY, entry = cache.get(env);
  if (typeof key !== "string" || !key.trim() || !entry || entry.key !== key) return unavailable();
  if (Date.now() < entry.retry_at) return entry.data;
  const stale = metric => metric?.value !== null && metric?.source ?
    {...metric, status: "stale", reason: "Refresh to update the last reported value."} : metric;
  return {balance: stale(entry.data.balance), usage: stale(entry.data.usage)};
}
export async function billingMetrics(env) {
  const key = env.VIKTOR_BILLING_API_KEY;
  if (typeof key !== "string" || !key.trim()) {cache.delete(env); return unavailable();}
  const now = Date.now(), previous = cache.get(env);
  // Rotating/removing credentials cannot expose the previous account's cached balance.
  const entry = previous?.key === key ? previous : null;
  if (entry && now < entry.retry_at) return entry.data;
  if (entry?.pending) return entry.pending;
  const state = {key, data: entry?.data || unavailable(), retry_at: 0};
  cache.set(env, state);
  state.pending = (async () => {
    const controller = new AbortController(); let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {controller.abort(); reject(Error("Billing timeout"));}, TIMEOUT_MS);
      });
      const result = await Promise.race([Promise.all([
        providerJSON("/credits", key, controller.signal),
        providerJSON("/usage/summary?period=current_billing_period", key, controller.signal),
      ]), timeout]);
      const [balance, usage] = result, window = usage.window;
      if (!validNumber(balance.total_credits) || !validNumber(usage.total_credits) ||
          !window || !Number.isFinite(Date.parse(window.start_time)) ||
          !Number.isFinite(Date.parse(window.end_time)) || typeof window.timezone !== "string")
        throw Error("Invalid billing response");
      const updated_at = new Date().toISOString();
      const metric = value => ({status: "current", value, scope: "provider_workspace",
        source: SOURCE, updated_at});
      state.data = {balance: metric(balance.total_credits), usage: {
        ...metric(usage.total_credits), window: {start_time: window.start_time,
          end_time: window.end_time, timezone: window.timezone}}};
      state.retry_at = Date.now() + FRESH_MS;
    } catch (error) {
      // No URLs, headers, credential values or provider error bodies escape.
      const stale = metric => metric?.value !== null && metric?.source
        ? {...metric, status: "stale", reason: "Billing refresh failed; last successful value."}
        : {...unavailableMetric("provider_workspace"), reason: "Billing connection could not be verified."};
      state.data = {balance: stale(state.data.balance), usage: stale(state.data.usage)};
      state.retry_at = Date.now() + Math.max(RETRY_MS, error.retryMs || 0);
    } finally {clearTimeout(timer); controller.abort(); state.pending = null;}
    return state.data;
  })();
  return state.pending;
}
