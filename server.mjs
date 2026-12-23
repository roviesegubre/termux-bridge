import http from "node:http";
import fs from "node:fs";
import crypto from "node:crypto";
import { TOKEN_FILE, textResult } from "./lib/guard.mjs";
import { handleMediaRequest, resolvePublicOrigin } from "./lib/mediaStore.mjs";
import { fsTools } from "./tools/fs.mjs";
import { shellTools } from "./tools/shell.mjs";
import { tmuxTools } from "./tools/tmux.mjs";
import { gitTools } from "./tools/git.mjs";
import { lanTools } from "./tools/lan.mjs";
import { deviceTools } from "./tools/device.mjs";
import { mediaTools } from "./tools/media.mjs";

const VERSION = "1.0.0";
const PORT = Number(process.env.PORT || 8765);
const HOST = process.env.HOST || "127.0.0.1";
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_BATCH_SIZE = 20;
const BATCH_CONCURRENCY = 4;
const RATE_LIMIT_MAX = Math.max(10, Number(process.env.RATE_LIMIT_PER_MIN || 120));
const RATE_LIMIT_WINDOW_MS = 60_000;

const TOKEN = fs.readFileSync(TOKEN_FILE, "utf8").trim();
if (TOKEN.length < 32) {
  console.error("Refusing to start: .token must be at least 32 characters.");
  process.exit(1);
}

const ALL_TOOLS = [
  ...fsTools,
  ...shellTools,
  ...tmuxTools,
  ...gitTools,
  ...lanTools,
  ...deviceTools,
  ...mediaTools
];
const TOOL_MAP = new Map(ALL_TOOLS.map((t) => [t.name, t]));

const READ_ONLY_ANN = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
});

const TOOL_ANNOTATIONS = Object.freeze({
  fs_list: { title: "List Directory", ...READ_ONLY_ANN },
  fs_read: { title: "Read File", ...READ_ONLY_ANN },
  fs_write: { title: "Write File", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  fs_patch: { title: "Patch File", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  fs_manage: { title: "Manage Files", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  run_cmd: { title: "Run Shell Command", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  check_env: { title: "Check Termux Environment", ...READ_ONLY_ANN },
  dispatch_job: { title: "Dispatch Background Job", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  list_jobs: { title: "List Background Jobs", ...READ_ONLY_ANN },
  check_job: { title: "Check Job Status", ...READ_ONLY_ANN },
  kill_job: { title: "Stop Background Job", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  tmux_list: { title: "List Tmux Sessions", ...READ_ONLY_ANN },
  tmux_read: { title: "Read Tmux Pane", ...READ_ONLY_ANN },
  tmux_send: { title: "Send Keys to Tmux", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  git_status: { title: "Git Status", ...READ_ONLY_ANN },
  git_sync: { title: "Git Fast-Forward Sync", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  lan_info: { title: "Local Network Info", ...READ_ONLY_ANN },
  tcp_probe: { title: "Probe Local/LAN TCP Port", ...READ_ONLY_ANN },
  http_probe: { title: "Probe Local/LAN HTTP Endpoint", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  device_status: { title: "Device Status", ...READ_ONLY_ANN },
  device_notify: { title: "Send Android Notification", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  clipboard_io: { title: "Read/Write Clipboard", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  device_open_url: { title: "Open URL on Phone", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  preview_media: { title: "Preview Media", ...READ_ONLY_ANN }
});

const TOOL_SCHEMAS = ALL_TOOLS.map(({ name, description, inputSchema, annotations }) => ({
  name,
  description,
  inputSchema,
  annotations: annotations || TOOL_ANNOTATIONS[name] || {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true
  }
}));

const EXTRA_ALLOWED_HOSTS = String(process.env.ALLOWED_HOSTS || "")
  .split(",")
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);

let PUBLIC_HOST = "";
if (process.env.PUBLIC_URL) {
  try {
    PUBLIC_HOST = new URL(process.env.PUBLIC_URL).hostname.toLowerCase();
  } catch {}
}

// Lightweight sliding-window rate limiter per client IP
const rateBuckets = new Map();
function isRateLimited(req) {
  const ip = String(req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown")
    .split(",")[0]
    .trim();
  const now = Date.now();
  let bucket = rateBuckets.get(ip);
  if (!bucket || now - bucket.start >= RATE_LIMIT_WINDOW_MS) {
    bucket = { start: now, count: 1 };
    rateBuckets.set(ip, bucket);
    if (rateBuckets.size > 500) {
      for (const [k, v] of rateBuckets.entries()) {
        if (now - v.start >= RATE_LIMIT_WINDOW_MS) rateBuckets.delete(k);
      }
    }
    return false;
  }
  bucket.count += 1;
  return bucket.count > RATE_LIMIT_MAX;
}

function stripPort(hostHeader) {
  const raw = String(hostHeader || "").trim().toLowerCase();
  if (!raw) return "";
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    return end !== -1 ? raw.slice(0, end + 1) : raw;
  }
  return raw.split(":")[0];
}

function matchesHostRule(hostname, rule) {
  if (!hostname || !rule) return false;
  if (rule.startsWith("*.")) {
    const suffix = rule.slice(1);
    return hostname.length > suffix.length && hostname.endsWith(suffix);
  }
  return hostname === rule;
}

function isAllowedHost(hostHeader) {
  const hostname = stripPort(hostHeader);
  if (!hostname) return false;
  if (hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]") return true;
  if (hostname.endsWith(".trycloudflare.com") && hostname.length > ".trycloudflare.com".length) return true;
  if (PUBLIC_HOST && hostname === PUBLIC_HOST) return true;
  return EXTRA_ALLOWED_HOSTS.some((rule) => matchesHostRule(hostname, rule));
}

function isAllowedOrigin(originHeader, req) {
  if (!originHeader) return true;
  try {
    const parsed = new URL(originHeader);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const originHost = parsed.hostname.toLowerCase();
    const reqHost = stripPort(req.headers["x-forwarded-host"] || req.headers.host || "");
    if (originHost === reqHost) return true;
    return isAllowedHost(originHost);
  } catch {
    return false;
  }
}

function safeEq(a, b) {
  const ba = Buffer.from(a || "");
  const bb = Buffer.from(b || "");
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function isAuthed(req, pathname) {
  const auth = req.headers.authorization || "";
  if (auth.startsWith("Bearer ") && safeEq(auth.slice(7).trim(), TOKEN)) return true;
  const parts = pathname.split("/").filter(Boolean);
  return parts.some((seg) => safeEq(seg, TOKEN));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let failed = false;
    req.on("data", (chunk) => {
      if (failed) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        failed = true;
        req.destroy();
        reject(new Error("Payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!failed) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (!failed) reject(err);
    });
  });
}

async function runBounded(items, limit, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function handleRpc(msg, ctx) {
  if (!msg || typeof msg !== "object") {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
  }
  const { id, method, params = {} } = msg;
  if (id === undefined || id === null) return null; // notification
  try {
    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params.protocolVersion || "2025-03-26",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "termux-bridge-mcp", version: VERSION }
        }
      };
    }
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: TOOL_SCHEMAS } };
    if (method === "tools/call") {
      const tool = TOOL_MAP.get(params.name);
      if (!tool) return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${params.name}` } };
      try {
        const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
        const result = await tool.handler(args, ctx);
        return { jsonrpc: "2.0", id, result };
      } catch (err) {
        return { jsonrpc: "2.0", id, result: textResult({ error: err.message }, true) };
      }
    }
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  } catch (err) {
    return { jsonrpc: "2.0", id, error: { code: -32603, message: err.message } };
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const reqHost = req.headers["x-forwarded-host"] || req.headers.host || "";
    if (!isAllowedHost(reqHost)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Forbidden host");
    }

    if (isRateLimited(req)) {
      res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "10" });
      return res.end(JSON.stringify({ error: "Rate limit exceeded" }));
    }

    const originHeader = req.headers.origin;
    const originAllowed = isAllowedOrigin(originHeader, req);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (originHeader) {
      res.setHeader("Vary", "Origin");
      if (originAllowed) {
        res.setHeader("Access-Control-Allow-Origin", originHeader);
        res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id, Range");
        res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, DELETE, OPTIONS");
      } else {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("Forbidden origin");
      }
    }

    if (req.method === "OPTIONS") return res.writeHead(204).end();

    let url;
    try {
      url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Bad request URL");
    }

    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return res.end(JSON.stringify({ ok: true, name: "termux-bridge", version: VERSION, tools: TOOL_SCHEMAS.length }));
    }

    if (handleMediaRequest(req, res, url)) return;
    if (!isAuthed(req, url.pathname)) return res.writeHead(404).end("Not found");
    if (req.method === "DELETE") return res.writeHead(204).end();
    if (req.method === "GET") return res.writeHead(405, { Allow: "POST, DELETE, OPTIONS" }).end();
    if (req.method !== "POST") return res.writeHead(405).end();

    let payload;
    try {
      payload = JSON.parse(await readBody(req));
    } catch (err) {
      const status = err.message === "Payload too large" ? 413 : 400;
      if (!res.headersSent) {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: err.message } }));
      }
      return;
    }

    const isBatch = Array.isArray(payload);
    if (isBatch && payload.length > MAX_BATCH_SIZE) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: `Batch size exceeds limit (${MAX_BATCH_SIZE})` }
        })
      );
    }

    const ctx = { origin: resolvePublicOrigin(req, HOST, PORT) };
    const msgs = isBatch ? payload : [payload];
    const results = (await runBounded(msgs, BATCH_CONCURRENCY, (m) => handleRpc(m, ctx))).filter(Boolean);
    if (results.length === 0) return res.writeHead(202).end();
    const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
    if (!isBatch && payload?.method === "initialize") headers["Mcp-Session-Id"] = crypto.randomUUID();
    res.writeHead(200, headers);
    res.end(JSON.stringify(isBatch ? results : results[0]));
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: err.message } }));
    } else {
      res.end();
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Termux Bridge MCP v${VERSION} listening on http://${HOST}:${PORT} (${TOOL_SCHEMAS.length} tools)`);
});
