// magpie-dot — regression tests derived from the 1117 development spec.
//
// Every case here is a requirement the previous implementation would fail:
// a cancel before the send, a result that does not free the shared resource,
// a session-fair queue, the MCP acceptance boundary, the control plane,
// scoped credentials, the adapter mode, the lease sweep and the owner lock.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { Store } from "../lib/store.mjs";
import { DotService } from "../providers/dots.mjs";
import { FakeDotAdapter } from "../providers/dots-fake.mjs";
import { startBroker } from "../providers/dots-broker.mjs";
import { tmpDir, scopeOf, userMsg } from "./helpers.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot(t, options = {}) {
  const dir = tmpDir("magpie-dot-spec-");
  const broker = await startBroker({
    port: 0,
    dataDir: dir,
    adapter: options.adapter ?? new FakeDotAdapter(options.adapterOptions ?? {}),
    selfLease: true,
  });
  t.after(async () => {
    await broker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { broker, dir, base: "http://127.0.0.1:" + broker.port, token: broker.token };
}

const post = async (base, token, route, body, extra = {}) => {
  const res = await fetch(base + route, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token, ...extra },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, json: await res.json().catch(() => null), headers: res.headers };
};

test("§16 a job cancelled before it is sent really is cancelled", async (t) => {
  const h = await boot(t);
  const scope = scopeOf("s-cancel-early");
  const submitted = await post(h.base, h.token, "/control/submit", {
    scope, idempotency_key: "k", messages: userMsg("hi"),
  });
  assert.equal(submitted.status, 200);
  const cancelled = await post(h.base, h.token, "/control/cancel", {
    scope, job_id: submitted.json.job_id, reason: "not needed any more",
  });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.state, "cancelled");
  assert.equal(cancelled.json.remote_stopped, "not_applicable");
  const status = await post(h.base, h.token, "/control/status", { scope, job_id: submitted.json.job_id });
  assert.equal(status.json.state, "cancelled");
  assert.equal(status.json.remote_stopped, "not_applicable");
  assert.ok(status.json.events.some((e) => e.to === "cancelled" && e.reason === "cancelled before sending"));
});

test("§13 a committed result does not by itself free a shared worker resource", async (t) => {
  const h = await boot(t);
  const scope = scopeOf("s-resource");
  const submitted = await post(h.base, h.token, "/control/submit", {
    scope, idempotency_key: "k", messages: userMsg("hi"),
  });
  const jobId = submitted.json.job_id;
  // The worker path: a binding request, a ticket, a worker claim, a result.
  await post(h.base, h.token, "/mcp", {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "next_binding_request", arguments: { principal: scope.principal, account: scope.account, session: scope.session } },
  });
  const bindingReq = await post(h.base, h.token, "/mcp", {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "next_binding_request", arguments: { principal: scope.principal, account: scope.account, session: scope.session } },
  });
  const ticket = JSON.parse(bindingReq.json.result.content[0].text).result.ticket;
  await post(h.base, h.token, "/mcp", {
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "register_worker", arguments: { worker_id: "w1" } },
  });
  await post(h.base, h.token, "/mcp", {
    jsonrpc: "2.0", id: 4, method: "tools/call",
    params: { name: "claim_binding", arguments: { ticket, worker_id: "w1" } },
  });
  const claimed = await post(h.base, h.token, "/mcp", {
    jsonrpc: "2.0", id: 5, method: "tools/call",
    params: { name: "next_task", arguments: { worker_id: "w1" } },
  });
  const task = JSON.parse(claimed.json.result.content[0].text).result;
  assert.ok(task?.job_id, "the worker claims the task");
  assert.equal(task.requires_confirmation, "report_state(started)");
  await post(h.base, h.token, "/mcp", {
    jsonrpc: "2.0", id: 6, method: "tools/call",
    params: { name: "report_state", arguments: { worker_id: "w1", job_id: task.job_id, attempt: task.attempt, generation: task.lease_generation, state: "started" } },
  });
  const done = await post(h.base, h.token, "/mcp", {
    jsonrpc: "2.0", id: 7, method: "tools/call",
    params: { name: "complete_task", arguments: { worker_id: "w1", job_id: task.job_id, attempt: task.attempt, generation: task.lease_generation, result: { text: "worker answer" } } },
  });
  assert.equal(done.json.result.isError, false);
  const status = await post(h.base, h.token, "/control/status", { scope, job_id: task.job_id });
  assert.equal(status.json.state, "completed");
  assert.equal(status.json.binding.resource_state, "unknown", "the shared resource stays busy after a worker callback");
  assert.match(status.json.next_action, /still busy/i);
  // An operator release is the only way to free it, and it is recorded as human evidence.
  const released = await post(h.base, h.token, "/control/release_binding", { scope, reason: "checked in the Dot app" });
  assert.equal(released.status, 200);
  assert.equal(released.json.resource_state, "idle");
  assert.equal(released.json.evidence, "operator_confirmation");
  const after = await post(h.base, h.token, "/control/status", { scope, job_id: task.job_id });
  assert.equal(after.json.binding.resource_state, "idle");
});

test("§17 the MCP claim is a protocol acceptance: the worker confirms it", async (t) => {
  const dir = tmpDir("magpie-dot-spec-");
  const store = await Store.open({ dir });
  const service = new DotService({ store, adapter: new FakeDotAdapter() });
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const scope = scopeOf("s-mcp");
  service.submit({ scope, idempotency_key: "k", messages: userMsg("hello") });
  service.nextBindingRequest(scope);
  const req = service.nextBindingRequest(scope);
  service.registerWorker({ worker_id: "w1" });
  service.claimBinding({ ticket: req.ticket, worker_id: "w1" });
  const task = service.nextTask({ worker_id: "w1" });
  assert.ok(task);
  assert.equal(store.get("SELECT state FROM jobs WHERE id=?", task.job_id).state, "dispatching");
  // The snapshot is readable under the lease, but the job is not "running" yet.
  const ctx = service.readContext({ worker_id: "w1", job_id: task.job_id });
  assert.ok(ctx.digest);
  assert.equal(store.get("SELECT state FROM jobs WHERE id=?", task.job_id).state, "dispatching");
  const started = service.reportState({
    worker_id: "w1", job_id: task.job_id, attempt: task.attempt, generation: task.lease_generation, state: "started",
  });
  assert.equal(started.state, "running");
  assert.equal(store.get("SELECT state FROM jobs WHERE id=?", task.job_id).state, "running");
});

test("§18 an expired lease becomes uncertain and is never re-queued", async (t) => {
  const dir = tmpDir("magpie-dot-spec-");
  const store = await Store.open({ dir });
  const adapter = new FakeDotAdapter();
  let clock = Date.now();
  const service = new DotService({ store, adapter, now: () => clock, policy: { leaseMs: 1000 } });
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const scope = scopeOf("s-lease");
  service.submit({ scope, idempotency_key: "k", messages: userMsg("hello") });
  const job = service.claimNextJob();
  await service.dispatch(job);
  assert.equal(store.get("SELECT state FROM jobs WHERE id=?", job.id).state, "running");
  clock += 5000;
  const expired = service.expireLeases();
  assert.ok(expired.expired >= 1);
  assert.equal(store.get("SELECT state FROM jobs WHERE id=?", job.id).state, "uncertain");
  const submits = adapter.calls.filter((c) => c[0] === "submit").length;
  assert.equal(submits, 1, "an expired lease never sends a second time");
  service.claimNextJob();
  assert.equal(store.get("SELECT state FROM jobs WHERE id=?", job.id).state, "uncertain", "it is not put back into the queue");
});

test("§18 the queue rotates between sessions fairly", async (t) => {
  const dir = tmpDir("magpie-dot-spec-");
  const store = await Store.open({ dir });
  const service = new DotService({ store, adapter: new FakeDotAdapter(), policy: { perSessionTurns: 5 } });
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const a = scopeOf("sA");
  const b = scopeOf("sB");
  service.submit({ scope: a, idempotency_key: "a1", messages: userMsg("1") });
  service.submit({ scope: a, idempotency_key: "a2", messages: userMsg("2") });
  service.submit({ scope: b, idempotency_key: "b1", messages: userMsg("3") });
  const first = service.claimNextJob();
  const second = service.claimNextJob();
  const scopes = [first.scope, second.scope].sort();
  assert.deepEqual(scopes, [a, b].map((s) => scopeKeyOf(s)).sort(), "the second slot goes to the other session");
});

function scopeKeyOf(scope) {
  return scope.principal + "|" + scope.account + "|" + scope.session;
}

test("§24 the control plane can stop and start the intake and shows the status", async (t) => {
  const h = await boot(t);
  const status = await fetch(h.base + "/control/status", { headers: { authorization: "Bearer " + h.token } });
  assert.equal(status.status, 200);
  const body = await status.json();
  assert.equal(body.intake, "open");
  assert.ok(body.incarnation);
  assert.equal(body.suspended, false);

  const stopped = await post(h.base, h.token, "/control/stop", {});
  assert.equal(stopped.status, 200);
  assert.equal(stopped.json.intake, "closed");
  assert.ok(Array.isArray(stopped.json.in_flight));

  const scope = scopeOf("s-stopped");
  const refused = await post(h.base, h.token, "/control/submit", { scope, idempotency_key: "k", messages: userMsg("hi") });
  assert.equal(refused.status, 503);
  assert.equal(refused.json.error.code, "intake_closed");
  assert.equal(refused.json.error.details.retry_scope, "same_idempotency_key");

  const started = await post(h.base, h.token, "/control/start", {});
  assert.equal(started.json.intake, "open");
  const accepted = await post(h.base, h.token, "/control/submit", { scope, idempotency_key: "k", messages: userMsg("hi") });
  assert.equal(accepted.status, 200);
  assert.ok(accepted.json.job_id);
});

test("§24 gate G1 a scoped credential only reaches its own session", async (t) => {
  const h = await boot(t);
  const mine = scopeOf("s-mine");
  const other = scopeOf("s-other");
  const issued = await post(h.base, h.token, "/control/credential", { scope: mine });
  assert.equal(issued.status, 200);
  const secret = issued.json.credential.token;
  assert.ok(secret);
  const mineJob = await post(h.base, h.token, "/control/submit", { scope: mine, idempotency_key: "k", messages: userMsg("hi") });
  const otherJob = await post(h.base, h.token, "/control/submit", { scope: other, idempotency_key: "k", messages: userMsg("hi") });
  assert.equal(mineJob.status, 200);
  assert.equal(otherJob.status, 200);
  // The credential reads its own session without the owner token.
  const own = await post(h.base, secret, "/control/status", { scope: mine, job_id: mineJob.json.job_id });
  assert.equal(own.status, 200);
  // It cannot read another session.
  const foreign = await post(h.base, secret, "/control/status", { scope: other, job_id: otherJob.json.job_id });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.json.error.code, "credential_scope_mismatch");
  // Owner-only operations stay owner-only.
  const ownerOnly = await post(h.base, secret, "/control/stop", {});
  assert.equal(ownerOnly.status, 403);
  assert.equal(ownerOnly.json.error.code, "credential_scope_mismatch");
  // The worker API refuses a foreign credential too.
  const mcpRead = await post(h.base, secret, "/mcp", {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "read_context", arguments: { worker_id: "w1", job_id: otherJob.json.job_id } },
  });
  assert.ok(mcpRead.json.result.isError, "a foreign credential is refused");
  const text = JSON.parse(mcpRead.json.result.content[0].text);
  assert.equal(text.error.code, "credential_scope_mismatch");
});

test("§21 one attempt uses one adapter mode and it is persisted", async (t) => {
  const dir = tmpDir("magpie-dot-spec-");
  const store = await Store.open({ dir });
  const service = new DotService({ store, adapter: new FakeDotAdapter() });
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const scope = scopeOf("s-mode");
  service.submit({ scope, idempotency_key: "k", messages: userMsg("hello") });
  const job = service.claimNextJob();
  assert.equal(job.adapter_mode, "native");
  assert.equal(store.get("SELECT adapter_mode FROM jobs WHERE id=?", job.id).adapter_mode, "native");
  // A worker may not commit a native attempt.
  service.registerWorker({ worker_id: "w1" });
  assert.throws(
    () => service.completeTask({
      worker_id: "w1", job_id: job.id, attempt: job.attempt, generation: job.lease_generation,
      result: { text: "not mine to commit" },
    }),
    (err) => err.code === "invalid_state_transition",
  );
  // A worker attempt is never polled natively.
  const workerScope = scopeOf("s-mode-worker");
  service.submit({ scope: workerScope, idempotency_key: "k2", messages: userMsg("hello") });
  service.nextBindingRequest(workerScope);
  const req = service.nextBindingRequest(workerScope);
  service.registerWorker({ worker_id: "w2" });
  service.claimBinding({ ticket: req.ticket, worker_id: "w2" });
  const task = service.nextTask({ worker_id: "w2" });
  assert.ok(task);
  assert.equal(store.get("SELECT adapter_mode FROM jobs WHERE id=?", task.job_id).adapter_mode, "worker");
  service.reportState({
    worker_id: "w2", job_id: task.job_id, attempt: task.attempt, generation: task.lease_generation, state: "started",
  });
  await service.poll(task.job_id);
  const row = store.get("SELECT state, result_state FROM jobs WHERE id=?", task.job_id);
  assert.equal(row.state, "running", "a worker job is never polled natively");
  assert.equal(row.result_state, "none");
});

test("§27 a second broker refuses to own the same data directory", async (t) => {
  const dir = tmpDir("magpie-dot-spec-");
  const first = await startBroker({ port: 0, dataDir: dir, adapter: new FakeDotAdapter(), selfLease: true });
  t.after(async () => {
    await first.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await assert.rejects(
    () => startBroker({ port: 0, dataDir: dir, adapter: new FakeDotAdapter(), selfLease: true }),
    (err) => err.code === "broker_already_running",
  );
});

test("§15 a broken database stops the intake instead of being overwritten", async (t) => {
  const dir = tmpDir("magpie-dot-spec-");
  const file = path.join(dir, "magpie-dot.db");
  fs.writeFileSync(file, "this is not a database");
  await assert.rejects(
    () => Store.open({ dir }),
    (err) => err.code === "db_unreadable",
  );
  assert.equal(fs.readFileSync(file, "utf8"), "this is not a database", "the file is kept as it is");
});

test("§25 a full queue is a 429 with a retry scope and a Retry-After header", async (t) => {
  const h = await boot(t);
  const scope = scopeOf("s-full");
  for (let i = 0; i < 20; i++) {
    const res = await post(h.base, h.token, "/control/submit", {
      scope: scopeOf("s-" + i), idempotency_key: "k" + i, messages: userMsg("hi"),
    });
    if (res.status === 429) {
      assert.equal(res.json.error.code, "queue_full");
      assert.equal(res.json.error.details.retry_scope, "same_idempotency_key");
      assert.ok(res.headers.get("retry-after"), "the transport tells the caller when to retry");
      return;
    }
  }
  assert.fail("the queue never reported itself as full");
});

test("§29 the page view shows the worker, the jobs and the states that need the user", async (t) => {
  const h = await boot(t);
  const scope = scopeOf("s-page");
  await post(h.base, h.token, "/control/submit", { scope, idempotency_key: "k", messages: userMsg("hi") });
  const view = await fetch(h.base + "/api/state");
  assert.equal(view.status, 200);
  const state = await view.json();
  assert.ok(Array.isArray(state.jobs));
  assert.ok(state.jobs.some((j) => j.id));
  assert.ok("needs_user_action" in state.jobs[0]);
  assert.ok(state.workers);
  assert.ok(state.queue_depth >= 1);
});
