import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const HOME = process.env.HOME || "/data/data/com.termux/files/home";
export const BRIDGE_DIR = process.env.BRIDGE_DIR || path.resolve(__dirname, "..");
export const LOGS_DIR = path.join(BRIDGE_DIR, "logs");
export const TOKEN_FILE = process.env.TOKEN_FILE || path.join(BRIDGE_DIR, ".token");
export const AUDIT_LOG = path.join(BRIDGE_DIR, "audit.log");
export const PROTECTED_TMUX = new Set(["mcp-server", "mcp-tunnel"]);

const EXTRA_ROOTS = String(process.env.WORKSPACE_ROOTS || "")
  .split(":")
  .map((p) => p.trim())
  .filter(Boolean);

const RAW_ALLOWED_ROOTS = [
  HOME,
  ...EXTRA_ROOTS,
  "/sdcard",
  "/storage/emulated/0",
  "/data/data/com.termux/files/usr/tmp",
  process.env.TMPDIR,
  os.tmpdir()
].filter(Boolean);

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

export const ALLOWED_ROOTS_REAL = Array.from(
  new Set(RAW_ALLOWED_ROOTS.map(safeRealpath).filter(Boolean))
);

export const BRIDGE_DIR_REAL = safeRealpath(BRIDGE_DIR) || path.resolve(BRIDGE_DIR);
export const TOKEN_FILE_REAL = safeRealpath(TOKEN_FILE) || path.join(BRIDGE_DIR_REAL, ".token");

function isWithinDir(targetPath, dirPath) {
  return targetPath === dirPath || targetPath.startsWith(dirPath + path.sep);
}

function pathOrLinkExists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function isSensitiveSecretPath(resolvedPath) {
  const base = path.basename(resolvedPath).toLowerCase();
  const normalized = resolvedPath.replace(/\\/g, "/");

  if (base === ".token" || base === "bridge.env") return "bridge credential file";
  if (normalized.endsWith("/.config/gh/hosts.yml")) return "GitHub CLI credentials";
  if (/\/\.ssh\/(id_[^/]+|authorized_keys|config)$/.test(normalized) && !base.endsWith(".pub")) {
    return "SSH private key or config";
  }
  if (normalized.endsWith("/.cloudflared/cert.pem") || /\/\.cloudflared\/[a-f0-9-]+\.json$/i.test(normalized)) {
    return "Cloudflare Tunnel credentials";
  }
  if (base === ".env" || (base.startsWith(".env.") && !base.endsWith(".example") && !base.endsWith(".sample"))) {
    const allowDotenv = String(process.env.ALLOW_DOTENV || "").trim().toLowerCase();
    if (allowDotenv !== "1" && allowDotenv !== "true") {
      return ".env secret file (set ALLOW_DOTENV=1 to override)";
    }
  }
  return null;
}

const DANGEROUS_RM_ROOTS = new Set(["/", "~", "$HOME", "/sdcard", "/storage/emulated/0"]);

function hasDangerousRm(cmd) {
  for (const segment of cmd.split(/[;&|\n]+/)) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i] !== "rm") continue;
      for (let j = i + 1; j < tokens.length; j++) {
        const tok = tokens[j];
        if (tok === "--" || tok.startsWith("-")) continue;
        if (DANGEROUS_RM_ROOTS.has(tok)) return true;
      }
    }
  }
  return false;
}

const BLOCKED_CHECKS = [
  { name: "dangerous rm on root directory", test: (s) => hasDangerousRm(s) },
  { name: "rm targeting .token", test: (s) => /\brm\b/.test(s) && /(?:^|[\s/])\.token\b/.test(s) },
  { name: "reading bridge token or gh hosts.yml", test: (s) => /(?:^|[\s/])(?:\.token|hosts\.yml)\b/.test(s) },
  { name: "destructive system command", test: (s) => /\b(?:mkfs|dd\s+if=|reboot|shutdown|poweroff)\b/.test(s) },
  { name: "fork bomb pattern", test: (s) => s.includes(":()") && s.includes(":|:") },
  { name: "tmux kill-server", test: (s) => /\btmux\s+kill-server\b/.test(s) },
  {
    name: "tmux kill targeting protected session",
    test: (s) =>
      /\btmux\s+(?:kill-session|kill-pane|kill-window)\b/.test(s) &&
      /(?:-t\s*=?(?:mcp-server|mcp-tunnel|mcp-s|mcp-t|%0)\b|\b(?:mcp-server|mcp-tunnel)\b)/.test(s)
  },
  {
    name: "pkill/killall targeting bridge process",
    test: (s) =>
      /\b(?:pkill|killall)\b/.test(s) &&
      /\b(?:node|cloudflared|tmux|server\.mjs|mcp-server|mcp-tunnel)\b/.test(s)
  },
  {
    name: "kill targeting bridge process",
    test: (s) => /\bkill\b/.test(s) && /(?:mcp-server|mcp-tunnel|server\.mjs|cloudflared)/.test(s)
  }
];

export function safePath(input = "~") {
  const expanded = String(input).replace(/^~(?=\/|$)/, HOME);
  const lexical = path.resolve(HOME, expanded);

  const suffixParts = [];
  let cur = lexical;
  while (!pathOrLinkExists(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    suffixParts.unshift(path.basename(cur));
    cur = parent;
  }

  let realBase;
  try {
    realBase = fs.realpathSync(cur);
  } catch {
    throw new Error(`Cannot resolve path safely: ${lexical}`);
  }

  const resolved = suffixParts.length > 0 ? path.join(realBase, ...suffixParts) : realBase;

  if (resolved === TOKEN_FILE_REAL || resolved === path.resolve(TOKEN_FILE)) {
    throw new Error("Access to .token is blocked");
  }
  if (isWithinDir(resolved, BRIDGE_DIR_REAL) || isWithinDir(lexical, path.resolve(BRIDGE_DIR))) {
    throw new Error("Access inside termux-bridge directory is blocked");
  }
  const secretReason = isSensitiveSecretPath(resolved);
  if (secretReason) {
    throw new Error(`Access blocked: ${secretReason}`);
  }

  const ok = ALLOWED_ROOTS_REAL.some((root) => isWithinDir(resolved, root));
  if (!ok) throw new Error(`Path outside allowed roots: ${resolved}`);
  return resolved;
}

export function isPrivateOrLoopbackHost(host) {
  const h = String(host || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return false;
  if (h === "localhost" || h === "::1" || h.endsWith(".local")) return true;
  if (net.isIPv4(h)) {
    const parts = h.split(".").map(Number);
    if (parts[0] === 127) return true; // 127.0.0.0/8 loopback
    if (parts[0] === 10) return true; // 10.0.0.0/8 private
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true; // 172.16.0.0/12 private
    if (parts[0] === 192 && parts[1] === 168) return true; // 192.168.0.0/16 private
    if (parts[0] === 169 && parts[1] === 254) return true; // link-local
    return false;
  }
  return false;
}

export function assertShellEnabled() {
  const v = String(process.env.DISABLE_SHELL || "").trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes") {
    throw new Error("Shell execution is disabled (DISABLE_SHELL=1)");
  }
}

export function assertSafeCmd(cmd) {
  const raw = String(cmd || "");
  const normalized = raw.replace(/\\(["'\\])/g, "$1").replace(/['"]/g, "");
  for (const check of BLOCKED_CHECKS) {
    if (check.test(raw) || check.test(normalized)) {
      throw new Error(`Blocked by safety guard: ${check.name}`);
    }
  }
}

function isProtectedSessionName(name) {
  const clean = String(name || "").replace(/^=/, "").trim();
  if (!clean) return false;
  for (const prot of PROTECTED_TMUX) {
    if (clean === prot) return true;
    if (!clean.startsWith("%") && !clean.startsWith("@") && prot.startsWith(clean)) {
      return true;
    }
  }
  return false;
}

export async function assertNotProtectedSession(target) {
  const raw = String(target || "").trim();
  if (!raw || raw.startsWith("-")) {
    throw new Error("Invalid tmux target");
  }
  const sessPart = raw.split(/[:.]/)[0].trim();
  if (isProtectedSessionName(sessPart)) {
    throw new Error(`Refused: tmux session '${sessPart}' is protected`);
  }
  const res = await execAsync("tmux", ["display-message", "-p", "-t", raw, "#{session_name}"], {
    timeout: 5000
  });
  if (res.ok) {
    const actualSession = res.stdout.trim();
    if (PROTECTED_TMUX.has(actualSession)) {
      throw new Error(`Refused: tmux session '${actualSession}' is protected`);
    }
  }
}

export function audit(tool, details) {
  try {
    const line = JSON.stringify({ ts: new Date().toISOString(), tool, details });
    fs.appendFileSync(AUDIT_LOG, line + "\n");
  } catch {}
}

export function clip(str, max = 16000) {
  const s = String(str ?? "");
  return s.length > max ? s.slice(0, max) + `\n...[truncated ${s.length - max} chars]` : s;
}

function formatExecResult(err, stdout, stderr) {
  return {
    ok: !err,
    code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
    timed_out: Boolean(err?.killed),
    stdout: clip(stdout),
    stderr: clip(stderr || (err && !stderr ? err.message : ""))
  };
}

export function execAsync(file, args = [], opts = {}) {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: opts.timeout ?? 30000, maxBuffer: 4 * 1024 * 1024, cwd: opts.cwd, env: process.env },
      (err, stdout, stderr) => resolve(formatExecResult(err, stdout, stderr))
    );
  });
}

export function runBash(command, opts = {}) {
  return new Promise((resolve) => {
    execFile(
      "bash",
      ["-lc", command],
      { timeout: opts.timeout ?? 30000, maxBuffer: 4 * 1024 * 1024, cwd: opts.cwd, env: process.env },
      (err, stdout, stderr) => resolve(formatExecResult(err, stdout, stderr))
    );
  });
}

export function textResult(data, isError = false) {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return { content: [{ type: "text", text }], isError };
}
