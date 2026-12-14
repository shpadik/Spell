// URL shape identifies a provider, never a billing account or permission.
export function webhookProvider(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/\.+$/, "");
    if (url.protocol === "https:" && !url.port && !url.username && !url.password &&
        host === "api.viktor.com" && /^\/api\/triggers\/in\/webhook\/[a-zA-Z0-9_-]+\/?$/.test(url.pathname))
      return { id: "viktor", label: "Viktor", detected_from: "url_shape" };
  } catch { /* Never return an unparsed link or its capability token. */ }
  return { id: "unknown", label: "Unknown provider", detected_from: "url_shape" };
}
export function unavailableMetric(scope) {
  return { status: "unavailable", value: null, scope, source: null, updated_at: null,
    reason: "No authorized billing source is connected. A webhook link does not grant credit access." };
}
export function webhookMetadata(value) {
  return { provider: webhookProvider(value), balance: unavailableMetric("provider_workspace"),
    usage: unavailableMetric("webhook") };
}
