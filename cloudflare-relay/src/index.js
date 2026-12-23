/**
 * Termux Bridge — Permanent Cloudflare Worker Relay
 *
 * Gives your Android Termux MCP Bridge a permanent https://<worker>.<account>.workers.dev URL
 * ($0/month, no custom domain needed). Whenever Termux restarts and opens a new Cloudflare
 * Quick Tunnel, start-bridge.sh calls POST /_relay/register with RELAY_SECRET to update the
 * active target in KV. Gemini keeps using the exact same permanent URL forever.
 */

const KV_KEY = "active_tunnel";
const MAX_TARGET_LEN = 256;

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ...extraHeaders
    }
  });
}

function timingSafeEqual(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  const enc = new TextEncoder();
  const ba = enc.encode(sa);
  const bb = enc.encode(sb);
  const len = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ba[i] || 0) ^ (bb[i] || 0);
  }
  return diff === 0 && ba.length > 0;
}

function isAllowedTargetUrl(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_TARGET_LEN) {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password || parsed.port) return null;
  const host = parsed.hostname.toLowerCase();
  if (!host.endsWith(".trycloudflare.com") || host.length <= ".trycloudflare.com".length) {
    return null;
  }
  return parsed.origin;
}

async function handleRegister(request, env) {
  if (request.method !== "POST") {
    return json({ ok: false, error: "Method not allowed" }, 405, { Allow: "POST" });
  }
  const secret = String(env.RELAY_SECRET || "").trim();
  if (secret.length < 16) {
    return json({ ok: false, error: "RELAY_SECRET is not configured on this Worker" }, 500);
  }
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!timingSafeEqual(token, secret)) {
    return json({ ok: false, error: "Unauthorized" }, 401);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "Invalid JSON body" }, 400);
  }

  const origin = isAllowedTargetUrl(body?.target_url);
  if (!origin) {
    return json(
      { ok: false, error: "target_url must be a valid https://<subdomain>.trycloudflare.com origin" },
      400
    );
  }

  const record = {
    target_url: origin,
    updated_at: new Date().toISOString()
  };
  await env.RELAY_KV.put(KV_KEY, JSON.stringify(record));
  return json({ ok: true, updated_at: record.updated_at });
}

async function handleStatus(env) {
  const raw = await env.RELAY_KV.get(KV_KEY);
  if (!raw) {
    return json({ ok: true, configured: false, updated_at: null });
  }
  try {
    const parsed = JSON.parse(raw);
    return json({
      ok: true,
      configured: Boolean(parsed?.target_url),
      updated_at: parsed?.updated_at || null
    });
  } catch {
    return json({ ok: true, configured: false, updated_at: null });
  }
}

async function handleProxy(request, env, url) {
  const raw = await env.RELAY_KV.get(KV_KEY);
  let targetOrigin = null;
  if (raw) {
    try {
      targetOrigin = isAllowedTargetUrl(JSON.parse(raw)?.target_url);
    } catch {}
  }

  if (!targetOrigin) {
    return json(
      {
        error: "Termux bridge is not registered yet. Start termux-bridge on your phone."
      },
      503
    );
  }

  const upstreamUrl = `${targetOrigin}${url.pathname}${url.search}`;
  const headers = new Headers(request.headers);
  headers.delete("host");
  headers.set("x-forwarded-host", url.host);
  headers.set("x-forwarded-proto", url.protocol.replace(":", ""));

  const init = {
    method: request.method,
    headers,
    redirect: "manual"
  };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
  }

  try {
    const upstreamResp = await fetch(upstreamUrl, init);
    const respHeaders = new Headers(upstreamResp.headers);
    respHeaders.set("Cache-Control", "no-store");
    return new Response(upstreamResp.body, {
      status: upstreamResp.status,
      statusText: upstreamResp.statusText,
      headers: respHeaders
    });
  } catch {
    return json(
      {
        error: "Termux bridge tunnel is currently unreachable. Restart start-bridge.sh on your phone."
      },
      502
    );
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/_relay/register") {
      return handleRegister(request, env);
    }
    if (url.pathname === "/_relay/status" && (request.method === "GET" || request.method === "HEAD")) {
      return handleStatus(env);
    }

    return handleProxy(request, env, url);
  }
};
