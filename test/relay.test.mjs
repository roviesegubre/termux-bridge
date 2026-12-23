import test from "node:test";
import assert from "node:assert/strict";
import worker from "../cloudflare-relay/src/index.js";

function makeEnv(secret = "super-secret-relay-token-1234567890") {
  const store = new Map();
  return {
    RELAY_SECRET: secret,
    RELAY_KV: {
      async get(key) {
        return store.has(key) ? store.get(key) : null;
      },
      async put(key, value) {
        store.set(key, String(value));
      }
    }
  };
}

test("status reports unconfigured initially and proxy returns 503", async () => {
  const env = makeEnv();
  const statusRes = await worker.fetch(new Request("https://termux-relay.example.workers.dev/_relay/status"), env);
  assert.equal(statusRes.status, 200);
  const statusBody = await statusRes.json();
  assert.equal(statusBody.configured, false);

  const proxyRes = await worker.fetch(
    new Request("https://termux-relay.example.workers.dev/tok/mcp", { method: "POST", body: "{}" }),
    env
  );
  assert.equal(proxyRes.status, 503);
});

test("register rejects invalid auth and non-trycloudflare targets", async () => {
  const env = makeEnv();

  const badAuth = await worker.fetch(
    new Request("https://termux-relay.example.workers.dev/_relay/register", {
      method: "POST",
      headers: { Authorization: "Bearer wrong", "Content-Type": "application/json" },
      body: JSON.stringify({ target_url: "https://abc-123.trycloudflare.com" })
    }),
    env
  );
  assert.equal(badAuth.status, 401);

  const badHost = await worker.fetch(
    new Request("https://termux-relay.example.workers.dev/_relay/register", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RELAY_SECRET}`, "Content-Type": "application/json" },
      body: JSON.stringify({ target_url: "https://evil.example.com" })
    }),
    env
  );
  assert.equal(badHost.status, 400);
});

test("register accepts valid trycloudflare origin and proxies requests with forwarded host", async () => {
  const env = makeEnv();
  const regRes = await worker.fetch(
    new Request("https://termux-relay.example.workers.dev/_relay/register", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RELAY_SECRET}`, "Content-Type": "application/json" },
      body: JSON.stringify({ target_url: "https://hello-world.trycloudflare.com" })
    }),
    env
  );
  assert.equal(regRes.status, 200);

  const statusRes = await worker.fetch(new Request("https://termux-relay.example.workers.dev/_relay/status"), env);
  const statusBody = await statusRes.json();
  assert.equal(statusBody.configured, true);
  assert.equal("target_url" in statusBody, false);

  let capturedUrl = null;
  let capturedFwdHost = null;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    capturedUrl = url;
    capturedFwdHost = init.headers.get("x-forwarded-host");
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };
  try {
    const mcpRes = await worker.fetch(
      new Request("https://termux-relay.example.workers.dev/my-token/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })
      }),
      env
    );
    assert.equal(mcpRes.status, 200);
    assert.equal(capturedUrl, "https://hello-world.trycloudflare.com/my-token/mcp");
    assert.equal(capturedFwdHost, "termux-relay.example.workers.dev");
  } finally {
    globalThis.fetch = origFetch;
  }
});
