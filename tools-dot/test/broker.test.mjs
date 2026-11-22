// magpie-dot — broker surfaces: bearer auth, cross-site refusal, the plugin
// lease and the worker MCP endpoint.
import test from "node:test";
import assert from "node:assert/strict";

import { startBroker } from "../providers/dots-broker.mjs";
import { FakeDotAdapter } from "../providers/dots-fake.mjs";
import { tmpDir, scopeOf, userMsg } from "./helpers.mjs";

async function post(base, route, body, token, headers = {}) {
  const res = await fetch(base + route, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body ?? {}),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
}

async function boot(t, opts = {}) {
  const dir = tmpDir();
  const broker = await startBroker({
    port: 0,
    dataDir: dir,
    adapter: new FakeDotAdapter(),
    selfLease: true,
    ...opts,
  });
  t.after(() => broker.close());
  return { broker, base: `http://127.0.0.1:${broker.port}` };
}

test("the broker needs a bearer token and refuses cross-site writes", async (t) => {
  const { broker, base } = await boot(t);
  const health = await (await fetch(base + "/health")).json();
  assert.equal(health.ok, true);
  assert.equal(health.suspended, false);

  const noAuth = await fetch(base + "/control/status", { method: "POST", body: "{}" });
  assert.equal(noAuth.status, 401);

  const cross = await post(
    base,
    "/control/submit",
    { scope: scopeOf(), idempotency_key: "k", messages: userMsg("hi") },
    broker.token,
    { origin: "https://evil.example" },
  );
  assert.equal(cross.status, 403);
  assert.equal(cross.json.error.code, "cross_origin_denied");

  const nullOrigin = await post(
    base,
    "/control/submit",
    { scope: scopeOf(), idempotency_key: "k", messages: userMsg("hi") },
    broker.token,
    { origin: "null" },
  );
  assert.equal(nullOrigin.status, 200);
});

test("the same idempotency key never creates a second job", async (t) => {
  const { broker, base } = await boot(t);
  const body = { scope: scopeOf(), idempotency_key: "k1", messages: userMsg("hi") };
  const a = await post(base, "/control/submit", body, broker.token);
  const b = await post(base, "/control/submit", body, broker.token);
  assert.equal(a.status, 200);
  assert.equal(a.json.job_id, b.json.job_id);
  assert.equal(b.json.idempotent_replay, true);
  const state = await (await fetch(base + "/api/state")).json();
  assert.equal(state.jobs.length, 1);
});

test("the scheduler dispatches, polls and commits a result", async (t) => {
  const { broker, base } = await boot(t);
  const submitted = await post(base, "/control/submit", { scope: scopeOf(), idempotency_key: "k1", messages: userMsg("hi") }, broker.token);
  await broker.tick();
  const res = await post(base, "/control/result", { scope: scopeOf(), job_id: submitted.json.job_id }, broker.token);
  assert.equal(res.json.status, "committed");
  assert.match(res.json.result.text, /fake reply/);
});

test("an expired plugin lease suspends new work but keeps results readable", async (t) => {
  const { broker, base } = await boot(t, { selfLease: false, policy: { pluginLeaseExpireMs: 60 } });
  broker.service.renewLease("plugin");
  const accepted = await post(base, "/control/submit", { scope: scopeOf(), idempotency_key: "k1", messages: userMsg("hi") }, broker.token);
  assert.equal(accepted.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const suspended = await post(base, "/control/submit", { scope: scopeOf("s2"), idempotency_key: "k2", messages: userMsg("hi") }, broker.token);
  assert.equal(suspended.status, 503);
  assert.equal(suspended.json.error.code, "broker_suspended");
  const status = await post(base, "/control/status", { scope: scopeOf(), job_id: accepted.json.job_id }, broker.token);
  assert.equal(status.status, 200);
  assert.equal(status.json.state, "queued");
});

test("the MCP surface speaks JSON-RPC and answers with versioned text results", async (t) => {
  const { broker, base } = await boot(t);
  const init = await post(base, "/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
  }, broker.token);
  assert.equal(init.status, 200);
  assert.equal(init.json.result.protocolVersion, "2025-06-18");

  const list = await post(base, "/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" }, broker.token);
  assert.deepEqual(list.json.result.tools.map((x) => x.name).sort(), [
    "claim_binding",
    "complete_task",
    "heartbeat",
    "next_binding_request",
    "next_task",
    "read_context",
    "register_worker",
    "report_state",
  ]);

  const unknown = await post(base, "/mcp", { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "nope", arguments: {} } }, broker.token);
  assert.equal(unknown.json.error.code, -32602);

  const registered = await post(base, "/mcp", {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "register_worker", arguments: { worker_id: "w1" } },
  }, broker.token);
  assert.equal(registered.json.result.isError, false);
  const payload = JSON.parse(registered.json.result.content[0].text);
  assert.equal(payload.schema_version, 1);
  assert.equal(payload.result.worker_id, "w1");
});

test("the page view is local only", async (t) => {
  const { broker, base } = await boot(t);
  const res = await fetch(base + "/api/state", { headers: { origin: "https://evil.example" } });
  assert.equal(res.status, 403);
  const ok = await fetch(base + "/api/state");
  assert.equal(ok.status, 200);
});

test("only the owner may revoke an account, and a revoked account stops working", async (t) => {
  const { broker, base } = await boot(t);
  const accepted = await post(base, "/control/submit", { scope: scopeOf(), idempotency_key: "k1", messages: userMsg("hi") }, broker.token);
  assert.equal(accepted.status, 200);

  const revoked = await post(base, "/control/revoke_account", { account: "a1", reason: "operator decision" }, broker.token);
  assert.equal(revoked.status, 200);
  assert.equal(revoked.json.revoked, true);

  // §29 a revoked account may not submit or read any more.
  const blocked = await post(base, "/control/submit", { scope: scopeOf("s2"), idempotency_key: "k2", messages: userMsg("hi") }, broker.token);
  assert.equal(blocked.status, 403);
  assert.equal(blocked.json.error.code, "account_revoked");

  // A scoped credential is never an owner: it may not revoke anything.
  const issued = await post(base, "/control/credential", { scope: scopeOf("s3") }, broker.token);
  const scoped = await post(base, "/control/revoke_account", { account: "a1" }, issued.json.credential.token);
  assert.equal(scoped.status, 403);
  assert.equal(scoped.json.error.code, "credential_scope_mismatch");

  const back = await post(base, "/control/unrevoke_account", { account: "a1" }, broker.token);
  assert.equal(back.status, 200);
  assert.equal(back.json.revoked, false);
  const again = await post(base, "/control/submit", { scope: scopeOf("s2"), idempotency_key: "k2", messages: userMsg("hi") }, broker.token);
  assert.equal(again.status, 200);
});
