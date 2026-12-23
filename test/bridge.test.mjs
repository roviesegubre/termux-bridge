import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const TEST_PORT = 18765;
const TEST_TOKEN = crypto.randomBytes(24).toString("hex");
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "termux-bridge-test-"));
const TOKEN_FILE = path.join(TMP_ROOT, ".token");
const WORKSPACE = path.join(TMP_ROOT, "workspace");
fs.mkdirSync(WORKSPACE, { recursive: true });
fs.writeFileSync(TOKEN_FILE, TEST_TOKEN, { mode: 0o600 });

let serverProc;
let localEchoServer;
let localEchoPort;

async function waitForHealth(url) {
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("Server did not become healthy in time");
}

async function rpc(method, params = {}, { useHeader = false, token = TEST_TOKEN } = {}) {
  const url = useHeader
    ? `http://127.0.0.1:${TEST_PORT}/mcp`
    : `http://127.0.0.1:${TEST_PORT}/${token}/mcp`;
  const headers = { "Content-Type": "application/json" };
  if (useHeader) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  });
  return { status: res.status, headers: res.headers, body: res.status === 200 ? await res.json() : await res.text() };
}

test.before(async () => {
  localEchoServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url, method: req.method }));
  });
  await new Promise((resolve) => localEchoServer.listen(0, "127.0.0.1", resolve));
  localEchoPort = localEchoServer.address().port;

  serverProc = spawn("node", [path.join(REPO_ROOT, "server.mjs")], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      HOST: "127.0.0.1",
      TOKEN_FILE,
      WORKSPACE_ROOTS: WORKSPACE
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  await waitForHealth(`http://127.0.0.1:${TEST_PORT}/health`);
});

test.after(() => {
  if (serverProc && !serverProc.killed) serverProc.kill("SIGTERM");
  if (localEchoServer) localEchoServer.close();
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

test("health endpoint reports 24 tools", async () => {
  const res = await fetch(`http://127.0.0.1:${TEST_PORT}/health`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.name, "termux-bridge");
  assert.equal(data.tools, 24);
});

test("unauthenticated request returns 404; path and Bearer auth both succeed", async () => {
  const bad = await rpc("ping", {}, { token: "wrong-token-value-12345678901234567890" });
  assert.equal(bad.status, 404);

  const initPath = await rpc("initialize", { protocolVersion: "2025-03-26" });
  assert.equal(initPath.status, 200);
  assert.equal(initPath.body.result.serverInfo.name, "termux-bridge-mcp");
  assert.ok(initPath.headers.get("mcp-session-id"));

  const initHeader = await rpc("tools/list", {}, { useHeader: true });
  assert.equal(initHeader.status, 200);
  assert.equal(initHeader.body.result.tools.length, 24);
});

test("fs tools read/write/patch inside workspace and block .env and bridge dir", async () => {
  const sample = path.join(WORKSPACE, "hello.txt");
  const w = await rpc("tools/call", { name: "fs_write", arguments: { path: sample, content: "line1\nline2\n" } });
  assert.equal(w.body.result.isError, false);

  const p = await rpc("tools/call", { name: "fs_patch", arguments: { path: sample, find: "line2", replace: "lineTWO" } });
  assert.equal(p.body.result.isError, false);

  const r = await rpc("tools/call", { name: "fs_read", arguments: { path: sample } });
  const parsed = JSON.parse(r.body.result.content[0].text);
  assert.match(parsed.content, /lineTWO/);

  // .env must be blocked by default
  const envFile = path.join(WORKSPACE, ".env");
  fs.writeFileSync(envFile, "SECRET=123\n");
  const envRead = await rpc("tools/call", { name: "fs_read", arguments: { path: envFile } });
  assert.equal(envRead.body.result.isError, true);
  assert.match(envRead.body.result.content[0].text, /Access blocked/);

  // Bridge own server.mjs must be blocked
  const bridgeRead = await rpc("tools/call", { name: "fs_read", arguments: { path: path.join(REPO_ROOT, "server.mjs") } });
  assert.equal(bridgeRead.body.result.isError, true);
});

test("lan_info, tcp_probe, and http_probe work on localhost and block public hosts", async () => {
  const lan = await rpc("tools/call", { name: "lan_info", arguments: {} });
  assert.equal(lan.body.result.isError, false);

  const tcpOk = await rpc("tools/call", { name: "tcp_probe", arguments: { host: "127.0.0.1", port: localEchoPort } });
  assert.equal(tcpOk.body.result.isError, false);

  const httpOk = await rpc("tools/call", {
    name: "http_probe",
    arguments: { url: `http://127.0.0.1:${localEchoPort}/config` }
  });
  assert.equal(httpOk.body.result.isError, false);
  const httpData = JSON.parse(httpOk.body.result.content[0].text);
  assert.equal(httpData.status, 200);
  assert.match(httpData.body, /"path":"\/config"/);

  const ssrfBlocked = await rpc("tools/call", {
    name: "http_probe",
    arguments: { url: "https://example.com" }
  });
  assert.equal(ssrfBlocked.body.result.isError, true);
  assert.match(ssrfBlocked.body.result.content[0].text, /Refused/);
});

test("run_cmd executes safe commands and blocks destructive/bridge-killing commands", async () => {
  const ok = await rpc("tools/call", { name: "run_cmd", arguments: { command: "echo bridge-ok", workdir: WORKSPACE } });
  assert.equal(ok.body.result.isError, false);
  assert.match(ok.body.result.content[0].text, /bridge-ok/);

  const blocked = await rpc("tools/call", { name: "run_cmd", arguments: { command: "rm -rf ~" } });
  assert.equal(blocked.body.result.isError, true);
  assert.match(blocked.body.result.content[0].text, /Blocked by safety guard/);
});

test("preview_media generates working expiring link for a file", async () => {
  const txt = path.join(WORKSPACE, "note.txt");
  fs.writeFileSync(txt, "preview test body");
  const prev = await rpc("tools/call", { name: "preview_media", arguments: { path: txt, mode: "link_only" } });
  assert.equal(prev.body.result.isError, false);
  const data = JSON.parse(prev.body.result.content[0].text);
  assert.ok(data.links.player_url.includes("/view/"));

  const viewRes = await fetch(data.links.player_url);
  assert.equal(viewRes.status, 200);
  const html = await viewRes.text();
  assert.match(html, /Termux Bridge Preview/);
});
