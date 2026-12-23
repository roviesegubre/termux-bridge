import os from "node:os";
import net from "node:net";
import { isPrivateOrLoopbackHost, audit, clip, execAsync, textResult } from "../lib/guard.mjs";

const ALLOWED_HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH"]);

function tcpCheck(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.createConnection({ host, port });
    let settled = false;

    const done = (ok, error = null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ ok, host, port, latency_ms: Date.now() - started, ...(error ? { error } : {}) });
    };

    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false, `Timed out after ${timeoutMs}ms`));
    socket.once("error", (err) => done(false, err.message));
  });
}

export const lanTools = [
  {
    name: "lan_info",
    description: "Get the phone's active Wi-Fi/LAN IPv4 addresses, hostname, and listening local TCP ports.",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      const ifaces = os.networkInterfaces();
      const addresses = [];
      for (const [name, list] of Object.entries(ifaces)) {
        for (const info of list || []) {
          if (info.family === "IPv4" && !info.internal) {
            addresses.push({ interface: name, address: info.address, netmask: info.netmask });
          }
        }
      }
      let listening = "";
      const ss = await execAsync("ss", ["-tln"], { timeout: 5000 });
      if (ss.ok) {
        listening = ss.stdout.trim();
      } else {
        const ns = await execAsync("netstat", ["-tln"], { timeout: 5000 });
        if (ns.ok) listening = ns.stdout.trim();
      }
      return textResult({
        hostname: os.hostname(),
        lan_ipv4: addresses,
        listening_tcp: listening || "unavailable (install iproute2 or net-tools)"
      });
    }
  },
  {
    name: "tcp_probe",
    description: "Check whether a local or private LAN TCP host:port (e.g. 127.0.0.1:3000 or 192.168.1.50:9100) is reachable.",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", description: "Loopback or private LAN IP/hostname (e.g. 127.0.0.1, 192.168.1.50)" },
        port: { type: "integer", description: "TCP port (1-65535)" },
        timeout_ms: { type: "integer", description: "Timeout in milliseconds (500-10000, default 3000)" }
      },
      required: ["host", "port"]
    },
    handler: async ({ host, port, timeout_ms = 3000 }) => {
      const cleanHost = String(host || "").trim();
      if (!isPrivateOrLoopbackHost(cleanHost)) {
        throw new Error(`Refused: tcp_probe only allows localhost or private LAN hosts (got '${cleanHost}')`);
      }
      const p = Math.trunc(Number(port));
      if (!Number.isFinite(p) || p < 1 || p > 65535) {
        throw new Error(`Invalid port: ${port}`);
      }
      const ms = Math.max(500, Math.min(10000, Number(timeout_ms) || 3000));
      const res = await tcpCheck(cleanHost, p, ms);
      audit("tcp_probe", { host: cleanHost, port: p, ok: res.ok });
      return textResult(res, !res.ok);
    }
  },
  {
    name: "http_probe",
    description: "Send an HTTP request to a local dev server or private LAN endpoint (blocks public internet hosts).",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "HTTP(S) URL on localhost or a private LAN IP (e.g. http://127.0.0.1:3000/config)" },
        method: { type: "string", enum: ["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH"], description: "HTTP method (default GET)" },
        headers: { type: "object", description: "Optional request headers" },
        body: { type: "string", description: "Optional request body string (for POST/PUT/PATCH)" },
        timeout_ms: { type: "integer", description: "Timeout in ms (500-15000, default 5000)" }
      },
      required: ["url"]
    },
    handler: async ({ url: rawUrl, method = "GET", headers = {}, body, timeout_ms = 5000 }) => {
      let parsed;
      try {
        parsed = new URL(String(rawUrl || ""));
      } catch {
        throw new Error(`Invalid URL: ${rawUrl}`);
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`Unsupported protocol: ${parsed.protocol}`);
      }
      if (!isPrivateOrLoopbackHost(parsed.hostname)) {
        throw new Error(`Refused: http_probe only allows localhost or private LAN hosts (got '${parsed.hostname}')`);
      }
      const upperMethod = String(method || "GET").toUpperCase();
      if (!ALLOWED_HTTP_METHODS.has(upperMethod)) {
        throw new Error(`Unsupported HTTP method: ${upperMethod}`);
      }
      const ms = Math.max(500, Math.min(15000, Number(timeout_ms) || 5000));
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), ms);
      const started = Date.now();
      try {
        const reqHeaders = {};
        if (headers && typeof headers === "object") {
          for (const [k, v] of Object.entries(headers)) {
            if (typeof k === "string" && v !== undefined && v !== null) reqHeaders[k] = String(v);
          }
        }
        const fetchOpts = { method: upperMethod, headers: reqHeaders, signal: controller.signal };
        if (body !== undefined && body !== null && upperMethod !== "GET" && upperMethod !== "HEAD") {
          fetchOpts.body = String(body);
        }
        const resp = await fetch(parsed.toString(), fetchOpts);
        const text = upperMethod === "HEAD" ? "" : await resp.text();
        audit("http_probe", { url: parsed.toString(), method: upperMethod, status: resp.status });
        return textResult({
          ok: resp.ok,
          status: resp.status,
          status_text: resp.statusText,
          latency_ms: Date.now() - started,
          content_type: resp.headers.get("content-type"),
          body: clip(text, 12000)
        });
      } finally {
        clearTimeout(timer);
      }
    }
  }
];
