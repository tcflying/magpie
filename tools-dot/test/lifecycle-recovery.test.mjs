import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { dispatchJob, makeService, scopeOf, userMsg } from "./helpers.mjs";

for (const receipt of ["accepted", "unproven", "rejected", "timeout"]) {
  test(`late ${receipt} receipt cannot overwrite confirmed cancellation`, async (t) => {
    const h = await makeService();
    t.after(() => h.cleanup());
    const scope = scopeOf();
    const entered = Promise.withResolvers();
    const pending = Promise.withResolvers();
    h.adapter.submit = () => { entered.resolve(); return pending.promise; };
    h.adapter.cancel = async () => ({ remote_stopped: "confirmed" });
    h.service.submit({ scope, idempotency_key: "race", messages: userMsg("hello") });
    const job = h.service.claimNextJob();
    const dispatching = h.service.dispatch(job);
    await entered.promise;
    const cancelled = await h.service.cancel(scope, job.id);
    assert.equal(cancelled.state, "cancelled");
    if (receipt === "rejected" || receipt === "timeout") {
      pending.reject(Object.assign(new Error(receipt), { provenNotExecuted: receipt === "rejected" }));
    } else {
      pending.resolve({ accepted: receipt === "accepted" });
    }
    await dispatching;
    const stored = h.store.get("SELECT * FROM jobs WHERE id=?", job.id);
    assert.equal(stored.state, "cancelled");
    assert.equal(stored.cancel_intent, "requested");
    assert.equal(stored.remote_stopped, "confirmed");
    assert.deepEqual(h.service.status(scope, job.id).events.map(e => e.to).filter(s =>
      ["dispatching", "running", "cancel_requested", "cancelled", "failed", "uncertain"].includes(s)),
    ["dispatching", "cancel_requested", "cancelled"]);
  });
}

for (const [remote, final, released] of [
  ["completed", "completed", true], ["failed", "failed", false],
  ["stopped", "cancelled", false], ["unknown", "cancel_requested", false],
]) {
  test(`unconfirmed cancellation reads back ${remote}`, async (t) => {
    const h = await makeService();
    t.after(() => h.cleanup());
    const { job } = await dispatchJob(h);
    h.adapter.cancel = async () => ({ remote_stopped: "unknown" });
    const request = await h.service.cancel(scopeOf(), job.id);
    assert.equal(request.state, "cancel_requested");
    let reads = 0;
    h.adapter.inspect = async () => {
      reads++;
      return { status: remote, result: { text: "answer" }, evidence: { resource_release: { released } } };
    };
    await h.service.reconcile(job.id);
    await h.service.reconcile(job.id);
    const stored = h.store.get("SELECT * FROM jobs WHERE id=?", job.id);
    assert.equal(stored.state, final);
    assert.equal(stored.cancel_intent, "requested");
    assert.equal(stored.remote_stopped, remote === "stopped" ? "confirmed" : "unknown");
    assert.equal(reads, remote === "unknown" ? 2 : 1);
    assert.equal(h.adapter.calls.filter(([call]) => call === "submit").length, 1);
    const binding = h.store.get("SELECT * FROM bindings WHERE id=?", stored.binding_id);
    assert.equal(binding.resource_state, released ? "idle" : remote === "unknown" ? "busy" : "unknown");
    if (remote === "completed") assert.equal(JSON.parse(stored.result).text, "answer");
  });
}

test("lease expiry reconciles explicit failure once without resending", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  const { job } = await dispatchJob(h);
  h.store.run("UPDATE jobs SET lease_expires_at=0 WHERE id=?", job.id);
  h.service.expireLeases();
  h.adapter.inspect = async () => { throw new Error("offline"); };
  await h.service.reconcile(job.id);
  assert.equal(h.store.get("SELECT state FROM jobs WHERE id=?", job.id).state, "uncertain");
  let reads = 0;
  h.adapter.inspect = async () => { reads++; return { status: "failed", evidence: { reason: "remote failure" } }; };
  await h.service.reconcile(job.id);
  await h.service.reconcile(job.id);
  const stored = h.store.get("SELECT * FROM jobs WHERE id=?", job.id);
  assert.equal(stored.state, "failed");
  assert.equal(stored.error_code, "remote_failed");
  assert.equal(JSON.parse(stored.error_detail).reason, "remote failure");
  assert.equal(reads, 1);
  assert.equal(h.adapter.calls.filter(([call]) => call === "submit").length, 1);
});

test("stale dispatch receipt cannot advance a newer generation", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  const entered = Promise.withResolvers();
  const pending = Promise.withResolvers();
  h.adapter.submit = () => { entered.resolve(); return pending.promise; };
  h.service.submit({ scope: scopeOf(), idempotency_key: "generation", messages: userMsg() });
  const job = h.service.claimNextJob();
  const dispatching = h.service.dispatch(job);
  await entered.promise;
  h.store.run("UPDATE jobs SET lease_generation=lease_generation+1 WHERE id=?", job.id);
  pending.resolve({ accepted: true });
  await dispatching;
  const current = h.service.status(scopeOf(), job.id);
  assert.equal(current.state, "dispatching");
  assert.equal(current.lease_generation, job.lease_generation + 1);
});

test("broker restart reconciles the original cancellation without resending", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  const { job } = await dispatchJob(h);
  h.adapter.cancel = async () => ({ remote_stopped: "unknown" });
  assert.equal((await h.service.cancel(scopeOf(), job.id)).state, "cancel_requested");
  const bindingId = h.service.status(scopeOf(), job.id).binding.id;
  const brokerModule = new URL("../providers/dots-broker.mjs", import.meta.url).href;
  const adapterModule = new URL("../providers/dots-fake.mjs", import.meta.url).href;
  const script = [
    'import assert from "node:assert/strict";',
    'const [brokerModule, adapterModule, dataDir, jobId, bindingId] = process.argv.slice(1);',
    'const { startBroker } = await import(brokerModule);',
    'const { FakeDotAdapter } = await import(adapterModule);',
    'const adapter = new FakeDotAdapter();',
    'let reads = 0;',
    'adapter.inspect = async ({ binding, job }) => {',
    '  reads++;',
    '  assert.equal(binding.id, bindingId);',
    '  assert.equal(job.id, jobId);',
    '  return { status: "completed", result: { text: "recovered" } };',
    '};',
    'const broker = await startBroker({ port: 0, dataDir, adapter, selfLease: true });',
    'try {',
    '  await broker.tick();',
    '  await broker.tick();',
    '  const row = broker.store.get("SELECT * FROM jobs WHERE id=?", jobId);',
    '  assert.equal(row.state, "completed");',
    '  assert.equal(row.cancel_intent, "requested");',
    '  assert.equal(row.remote_stopped, "unknown");',
    '  assert.equal(JSON.parse(row.result).text, "recovered");',
    '  assert.equal(reads, 1);',
    '  assert.equal(adapter.calls.filter(([call]) => call === "submit").length, 0);',
    '} finally { await broker.close(); }',
  ].join("\n");
  execFileSync(process.execPath, ["--input-type=module", "-e", script, brokerModule, adapterModule, h.dir, job.id, bindingId], { timeout: 15000 });
});
