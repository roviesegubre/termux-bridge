import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { safePath } from "./guard.mjs";

const MAX_ENTRIES = 200;
const DEFAULT_TTL_SEC = 1800; // 30 minutes
const store = new Map();

const MIME_MAP = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".pdf": "application/pdf",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8"
};

const INLINE_SAFE_MIME = new Set([
  "video/mp4",
  "video/quicktime",
  "video/webm",
  "video/x-matroska",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "audio/wav",
  "audio/mpeg",
  "audio/mp4",
  "audio/aac",
  "audio/ogg",
  "audio/flac"
]);

const SAFE_HOST_RE = /^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(?::\d{1,5})?$/;

export function guessMime(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_MAP[ext] || "application/octet-stream";
}

export function guessKind(filePath) {
  const mime = guessMime(filePath);
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("image/") && mime !== "image/svg+xml") return "image";
  if (mime.startsWith("audio/")) return "audio";
  return "other";
}

function pruneExpired() {
  const now = Date.now();
  for (const [id, item] of store.entries()) {
    if (item.expiresAt <= now) store.delete(id);
  }
  while (store.size > MAX_ENTRIES) {
    const oldestKey = store.keys().next().value;
    store.delete(oldestKey);
  }
}

export function registerMedia(filePath, opts = {}) {
  pruneExpired();
  const realTarget = safePath(filePath);
  const st = fs.statSync(realTarget);
  if (!st.isFile()) throw new Error(`Not a regular file: ${realTarget}`);
  const ttlSec = Math.max(60, Math.min(7200, Number(opts.ttlSec || DEFAULT_TTL_SEC)));
  const id = crypto.randomBytes(16).toString("hex");
  const now = Date.now();
  const entry = {
    id,
    filePath: realTarget,
    name: path.basename(realTarget),
    size: st.size,
    mime: opts.mime || guessMime(realTarget),
    kind: opts.kind || guessKind(realTarget),
    createdAt: now,
    expiresAt: now + ttlSec * 1000
  };
  store.set(id, entry);
  return entry;
}

export function getMedia(id) {
  if (!id || !/^[a-f0-9]{32}$/.test(id)) return null;
  const entry = store.get(id);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    store.delete(id);
    return null;
  }
  if (!fs.existsSync(entry.filePath)) {
    store.delete(id);
    return null;
  }
  return entry;
}

export function resolvePublicOrigin(req, host, port) {
  if (process.env.PUBLIC_URL) {
    try {
      const parsed = new URL(process.env.PUBLIC_URL);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.origin;
      }
    } catch {}
  }
  const rawHost = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
  const rawProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  if (rawHost && SAFE_HOST_RE.test(rawHost)) {
    const isLocal =
      rawHost.startsWith("127.0.0.1") ||
      rawHost.startsWith("localhost") ||
      rawHost.startsWith("[::1]");
    const proto = rawProto === "http" || rawProto === "https" ? rawProto : isLocal ? "http" : "https";
    return `${proto}://${rawHost}`;
  }
  return `http://${host}:${port}`;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function renderViewerHtml(entry) {
  const safeName = escapeHtml(entry.name);
  const streamUrl = `/stream/${entry.id}`;
  const downloadUrl = `/stream/${entry.id}?download=1`;
  const minsLeft = Math.max(1, Math.round((entry.expiresAt - Date.now()) / 60000));
  let mediaEl = `<p class="note">Preview not available inline for this file type. Use the download button below.</p>`;
  if (entry.kind === "video") {
    mediaEl = `<video controls playsinline preload="metadata" src="${streamUrl}"></video>`;
  } else if (entry.kind === "image" && INLINE_SAFE_MIME.has(entry.mime)) {
    mediaEl = `<a href="${streamUrl}" target="_blank" rel="noopener noreferrer"><img src="${streamUrl}" alt="${safeName}" /></a>`;
  } else if (entry.kind === "audio") {
    mediaEl = `<div class="audio-wrap"><audio controls preload="metadata" src="${streamUrl}"></audio></div>`;
  }

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="robots" content="noindex,nofollow" />
  <title>${safeName} — Termux Bridge Preview</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh; display: flex; flex-direction: column;
      background: #0b0f17; color: #e5e7eb; font-family: system-ui, -apple-system, sans-serif;
    }
    header {
      padding: 14px 18px; background: #111827; border-bottom: 1px solid #1f2937;
      display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between;
    }
    .title { font-weight: 600; font-size: 15px; word-break: break-all; }
    .meta { font-size: 12px; color: #9ca3af; }
    .btn {
      display: inline-block; padding: 8px 14px; border-radius: 8px; background: #2563eb;
      color: #fff; text-decoration: none; font-size: 13px; font-weight: 600;
    }
    main {
      flex: 1; display: flex; align-items: center; justify-content: center; padding: 16px;
    }
    video, img {
      max-width: 100%; max-height: 82vh; border-radius: 10px;
      background: #000; box-shadow: 0 12px 40px rgba(0,0,0,0.55);
    }
    .audio-wrap { width: min(640px, 100%); padding: 24px; background: #111827; border-radius: 12px; }
    audio { width: 100%; }
    .note { color: #9ca3af; font-size: 14px; }
  </style>
</head>
<body>
  <header>
    <div>
      <div class="title">${safeName}</div>
      <div class="meta">${escapeHtml(entry.mime)} &middot; ${formatBytes(entry.size)} &middot; Expires in ~${minsLeft} min</div>
    </div>
    <a class="btn" href="${downloadUrl}">Download</a>
  </header>
  <main>${mediaEl}</main>
</body>
</html>`;
}

function streamFile(req, res, entry, url) {
  let realTarget;
  let st;
  try {
    realTarget = safePath(entry.filePath);
    st = fs.statSync(realTarget);
    if (!st.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      return res.end("Preview file unavailable.");
    }
  } catch {
    store.delete(entry.id);
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    return res.end("Preview file unavailable.");
  }

  const total = st.size;
  const forceAttachment = !INLINE_SAFE_MIME.has(entry.mime);
  const isDownload = forceAttachment || url.searchParams.get("download") === "1";
  const safeFile = entry.name.replace(/["\\\r\n;]/g, "_");
  const baseHeaders = {
    "Content-Type": entry.mime,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex, nofollow",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self'; media-src 'self'",
    "Content-Disposition": `${isDownload ? "attachment" : "inline"}; filename="${safeFile}"`
  };

  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      return res.end();
    }
    let start = m[1] === "" ? 0 : parseInt(m[1], 10);
    let end = m[2] === "" ? total - 1 : parseInt(m[2], 10);
    if (m[1] === "" && m[2] !== "") {
      const suffix = parseInt(m[2], 10);
      start = Math.max(0, total - suffix);
      end = total - 1;
    }
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      return res.end();
    }
    end = Math.min(end, total - 1);
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      ...baseHeaders,
      "Content-Range": `bytes ${start}-${end}/${total}`,
      "Content-Length": chunkSize
    });
    if (req.method === "HEAD") return res.end();
    const rs = fs.createReadStream(realTarget, { start, end });
    rs.on("error", () => { if (!res.headersSent) res.writeHead(500); res.end(); });
    return rs.pipe(res);
  }

  res.writeHead(200, { ...baseHeaders, "Content-Length": total });
  if (req.method === "HEAD") return res.end();
  const rs = fs.createReadStream(realTarget);
  rs.on("error", () => { if (!res.headersSent) res.writeHead(500); res.end(); });
  return rs.pipe(res);
}

export function handleMediaRequest(req, res, url) {
  const m = /^\/(view|stream)\/([a-f0-9]{32})$/.exec(url.pathname);
  if (!m) return false;
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD" }).end();
    return true;
  }
  const [, route, id] = m;
  const entry = getMedia(id);
  if (!entry) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    res.end("Preview link expired or not found.");
    return true;
  }
  if (route === "view") {
    const html = renderViewerHtml(entry);
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": Buffer.byteLength(html),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; media-src 'self'"
    });
    res.end(req.method === "HEAD" ? undefined : html);
    return true;
  }
  streamFile(req, res, entry, url);
  return true;
}
