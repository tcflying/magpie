// magpie-dot — offline test matrix.
//
// Every case here is a regression test for a defect of the old
// magpie-cloud-agents implementation: an in-memory queue, silent 20000
// character clipping, lease expiry re-queueing, cancel without stop proof and
// no idempotency at all.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { makeService, scopeOf, userMsg, tmpDir, dispatchJob } from "./helpers.mjs";
import { Store } from "../lib/store.mjs";
import { DotService } from "../providers/dots.mjs";
import { FakeDotAdapter } from "../providers/dots-fake.mjs";
import { scopeKey, utf8Bytes } from "../lib/transcript.mjs";

test("a job is durable before anything is sent", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  const r = h.service.submit({ scope: scopeOf(), idempotency_key: "k1", messages: userMsg("hello") });
  assert.equal(r.state, "queued");
  const job = h.store.get("SELECT * FROM jobs WHERE id=?", r.job_id);
  assert.equal(job.state, "queued");
  assert.equal(job.result_state, "none");
  assert.equal(h.store.all("SELECT * FROM events WHERE job_id=?", r.job_id).length, 1);
  assert.equal(h.adapter.calls.filter((c) => c[0] === "submit").length, 0);
  assert.equal(h.adapter.calls.filter((c) => c[0] === "bind").length, 0);
});

test("the same idempotency key with the same content returns the same job", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  const a = h.service.submit({ scope: scopeOf(), idempotency_key: "k", messages: userMsg("x") });
  const b = h.service.submit({ scope: scopeOf(), idempotency_key: "k", messages: userMsg("x") });
  assert.equal(b.job_id, a.job_id);
  assert.equal(b.idempotent_replay, true);
  assert.equal(h.store.get("SELECT COUNT(*) c FROM jobs").c, 1);
});

test("the same idempotency key with different content is a conflict", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  h.service.submit({ scope: scopeOf(), idempotency_key: "k", messages: userMsg("x") });
  assert.throws(
    () => h.service.submit({ scope: scopeOf(), idempotency_key: "k", messages: userMsg("y") }),
    (err) => err.code === "idempotency_conflict" && err.status === 409,
  );
});

test("a missing idempotency key is refused, never guessed", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  assert.throws(
    () => h.service.submit({ scope: scopeOf(), messages: userMsg("x") }),
    (err) => err.code === "missing_idempotency_key" && err.status === 400,
  );
});

test("two turns from the same parent revision: only one advances", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  const first = h.service.submit({ scope: scopeOf(), idempotency_key: "a", messages: userMsg("1"), expected_revision: 1 });
  assert.equal(first.revision, 2);
  assert.throws(
    () => h.service.submit({ scope: scopeOf(), idempotency_key: "b", messages: userMsg("2"), expected_revision: 1 }),
    (err) => err.code === "session_revision_conflict" && err.details.current_revision === 2,
  );
});

test("a session has one unfinished turn at a time", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  h.service.submit({ scope: scopeOf(), idempotency_key: "a", messages: userMsg("1") });
  assert.throws(
    () => h.service.submit({ scope: scopeOf(), idempotency_key: "b", messages: userMsg("2") }),
    (err) => err.code === "session_turn_in_flight",
  );
});

test("a full queue is refused with a retry scope, never trimmed", async (t) => {
  const h = await makeService({}, { maxQueue: 1 });
  t.after(() => h.cleanup());
  h.service.submit({ scope: scopeOf("s1"), idempotency_key: "a", messages: userMsg("1") });
  assert.throws(
    () => h.service.submit({ scope: scopeOf("s2"), idempotency_key: "b", messages: userMsg("2") }),
    (err) => {
      assert.equal(err.code, "queue_full");
      assert.equal(err.status, 429);
      assert.equal(err.details.retry_scope, "same_idempotency_key");
      return true;
    },
  );
});

test("a long message is never clipped: the raw text survives byte for byte", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  const text = "中".repeat(30000) + "😀".repeat(100);
  const r = h.service.submit({ scope: scopeOf(), idempotency_key: "long", messages: userMsg(text) });
  const snap = h.store.get("SELECT * FROM snapshots WHERE id=?", r.snapshot_id);
  const envelope = JSON.parse(snap.content);
  assert.equal(envelope.messages[0].content, text);
  assert.ok(snap.bytes >= utf8Bytes(text));
});

test("input over the transport budget is refused explicitly, with the byte count", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  assert.throws(
    () => h.service.submit({ scope: scopeOf(), idempotency_key: "big", messages: userMsg("x".repeat(300 * 1024)) }),
    (err) => {
      assert.equal(err.code, "budget_exceeded");
      assert.equal(err.status, 413);
      assert.equal(err.details.not_sent, true);
      assert.ok(err.details.bytes > err.details.limit);
      assert.ok(err.details.next_step);
      return true;
    },
  );
  assert.equal(h.store.get("SELECT COUNT(*) c FROM jobs").c, 0);
});

test("attachments are refused, never replaced by a placeholder", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  assert.throws(
    () => h.service.submit({
      scope: scopeOf(),
      idempotency_key: "img",
      messages: [{ role: "user", content: [{ type: "image", image_url: "https://example/x.png" }] }],
    }),
    (err) => err.code === "invalid_args",
  );
});

test("a job of another principal is invisible", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  const r = h.service.submit({ scope: scopeOf("s1", "p1"), idempotency_key: "k", messages: userMsg("x") });
  const other = scopeOf("s1", "p2");
  assert.throws(() => h.service.status(other, r.job_id), (err) => err.code === "job_not_found");
  await assert.rejects(() => h.service.cancel(other, r.job_id, "stop"), (err) => err.code === "job_not_found");
  assert.throws(() => h.service.resume(other, r.job_id, { operation_id: "op" }), (err) => err.code === "job_not_found");
});

test("dispatch, poll and result: the binding returns to idle after the result", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  const { submitted, job } = await dispatchJob(h, {});
  assert.equal(h.store.get("SELECT state FROM jobs WHERE id=?", job.id).state, "running");
  await h.service.poll(job.id);
  const st = h.service.status(scopeOf(), submitted.job_id);
  assert.equal(st.state, "completed");
  assert.equal(st.result_state, "committed");
  assert.equal(h.store.get("SELECT resource_state FROM bindings WHERE id=?", st.binding.id).resource_state, "idle");
  const res = h.service.result(scopeOf(), submitted.job_id, 0);
  assert.equal(res.status, "committed");
  assert.match(res.result.text, /fake reply/);
  assert.equal(res.context_version, submitted.snapshot_id);
});

test("a long result is paged, not truncated", async (t) => {
  const h = await makeService({ resultText: () => "y".repeat(45000) });
  t.after(() => h.cleanup());
  const { submitted, job } = await dispatchJob(h, {});
  await h.service.poll(job.id);
  const first = h.service.result(scopeOf(), submitted.job_id, 0);
  assert.equal(first.result.text.length, 20000);
  assert.equal(first.result.truncated, true);
  assert.equal(first.result.next_cursor, 20000);
  const second = h.service.result(scopeOf(), submitted.job_id, first.result.next_cursor);
  assert.equal(second.result.text.length, 20000);
  assert.equal(second.result.next_cursor, 40000);
  const last = h.service.result(scopeOf(), submitted.job_id, second.result.next_cursor);
  assert.equal(last.result.text.length, 5000);
  assert.equal(last.result.next_cursor, null);
  assert.equal(last.result.truncated, false);
});

test("an upstream rejection that proves nothing ran fails the job", async (t) => {
  const h = await makeService({ failSubmit: "not_executed" });
  t.after(() => h.cleanup());
  const { job } = await dispatchJob(h, {});
  const st = h.service.status(scopeOf(), job.id);
  assert.equal(st.state, "failed");
  assert.equal(st.error.code, "upstream_not_executed");
});

test("a crash after the send leaves the job uncertain and it is never resent", async (t) => {
  const h = await makeService({ failSubmit: "unknown", inspectStatus: "unknown" });
  t.after(() => h.cleanup());
  const { job } = await dispatchJob(h, {});
  const st = h.service.status(scopeOf(), job.id);
  assert.equal(st.state, "uncertain");
  assert.equal(st.error.code, "uncertain_delivery");
  for (let i = 0; i < 3; i += 1) await h.service.reconcile(job.id);
  assert.equal(h.adapter.calls.filter((c) => c[0] === "submit").length, 1);
  assert.equal(h.store.get("SELECT state FROM jobs WHERE id=?", job.id).state, "uncertain");
});

test("a cancel without stop proof records the intent and does not claim a stop", async (t) => {
  const h = await makeService({ cancelStopsRemote: false });
  t.after(() => h.cleanup());
  const { job } = await dispatchJob(h, {});
  const res = await h.service.cancel(scopeOf(), job.id, "the user changed their mind");
  assert.equal(res.state, "cancel_requested");
  assert.equal(res.cancel_intent, "requested");
  assert.equal(res.remote_stopped, "unknown");
  assert.ok(res.next_action);
});

test("a cancel after the result was committed does not rewrite history", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  const { job } = await dispatchJob(h, {});
  await h.service.poll(job.id);
  const res = await h.service.cancel(scopeOf(), job.id, "too late");
  assert.equal(res.already_completed, true);
  const events = h.store.all("SELECT after_state FROM events WHERE job_id=?", job.id);
  assert.ok(events.some((e) => e.after_state === "completed"));
  assert.ok(!events.some((e) => e.after_state === "cancelled"));
});

test("without conversation separation evidence only one session may bind", async (t) => {
  const h = await makeService({ conversation_separation: false });
  t.after(() => h.cleanup());
  const first = await dispatchJob(h, { scope: scopeOf("s1"), key: "k1" });
  assert.equal(h.store.get("SELECT state FROM jobs WHERE id=?", first.job.id).state, "running");
  const second = await dispatchJob(h, { scope: scopeOf("s2"), key: "k2" });
  const st = h.service.status(scopeOf("s2"), second.job.id);
  assert.equal(st.state, "failed");
  assert.equal(st.error.code, "session_not_bound");
});

test("a changed history creates a new epoch and a new Dot subtask", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  const first = await dispatchJob(h, { key: "k1" });
  await h.service.poll(first.job.id);
  const rotated = h.service.rotateEpoch(scopeOf(), "history compressed");
  assert.equal(rotated.epoch, 2);
  const second = await dispatchJob(h, { key: "k2" });
  await h.service.poll(second.job.id);
  const binds = h.adapter.calls.filter((c) => c[0] === "bind");
  assert.equal(binds.length, 2);
  const remotes = [...h.adapter.threads.keys()];
  assert.equal(remotes.length, 2);
  assert.notEqual(remotes[0], remotes[1]);
  const job = h.store.get("SELECT * FROM jobs WHERE id=?", second.job.id);
  assert.equal(job.epoch, 2);
});

test("a persistence failure leaves no half record", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  const original = h.store.run.bind(h.store);
  h.store.run = (sql, ...params) => {
    if (String(sql).includes("INSERT INTO jobs")) throw new Error("disk is on fire");
    return original(sql, ...params);
  };
  assert.throws(() => h.service.submit({ scope: scopeOf(), idempotency_key: "k", messages: userMsg("x") }), /disk is on fire/);
  assert.equal(h.store.get("SELECT COUNT(*) c FROM jobs").c, 0);
  assert.equal(h.store.get("SELECT COUNT(*) c FROM events").c, 0);
});

test("a restored backup quarantines unfinished jobs instead of sending them again", async (t) => {
  const dir = tmpDir();
  const store = await Store.open({ dir });
  const service = new DotService({ store, adapter: new FakeDotAdapter() });
  const scope = scopeOf();
  const submitted = service.submit({ scope, idempotency_key: "k1", messages: userMsg("one") });
  const backupDir = tmpDir();
  const backup = path.join(backupDir, "backup.db");
  store.exec("VACUUM INTO '" + backup.replace(/'/g, "''") + "'");
  service.submit({ scope: scopeOf("s2"), idempotency_key: "k2", messages: userMsg("two") });
  const incarnation = store.incarnation;
  store.close();
  fs.copyFileSync(backup, path.join(dir, "magpie-dot.db"));
  fs.rmSync(path.join(dir, "magpie-dot.db-wal"), { force: true });
  fs.rmSync(path.join(dir, "magpie-dot.db-shm"), { force: true });
  const restored = await Store.open({ dir });
  t.after(() => { restored.close(); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(backupDir, { recursive: true, force: true }); });
  assert.notEqual(restored.incarnation, incarnation);
  const job = restored.get("SELECT * FROM jobs WHERE id=?", submitted.job_id);
  assert.equal(job.state, "uncertain");
  assert.equal(job.error_code, "restore_quarantine");
});

test("two hosts compete for one job: only one of them wins", async (t) => {
  const dir = tmpDir();
  const storeA = await Store.open({ dir });
  const storeB = await Store.open({ dir });
  t.after(() => { storeA.close(); storeB.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const svcA = new DotService({ store: storeA, adapter: new FakeDotAdapter() });
  const svcB = new DotService({ store: storeB, adapter: new FakeDotAdapter() });
  svcA.submit({ scope: scopeOf(), idempotency_key: "k", messages: userMsg("x") });
  const a = svcA.claimNextJob();
  const b = svcB.claimNextJob();
  assert.ok(a);
  assert.equal(b, null);
});

test("the worker lease: progress is not completion and a stale generation is refused", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  const scope = scopeOf();
  h.service.registerWorker({ worker_id: "w1" });
  const request = h.service.nextBindingRequest(scope);
  const binding = h.service.claimBinding({ ticket: request.ticket, worker_id: "w1" });
  assert.equal(binding.state, "verified");
  assert.throws(() => h.service.claimBinding({ ticket: request.ticket, worker_id: "w1" }), (err) => err.code === "invalid_args");
  const submitted = h.service.submit({ scope, idempotency_key: "k", messages: userMsg("please work") });
  const task = h.service.nextTask({ worker_id: "w1" });
  assert.equal(task.job_id, submitted.job_id);
  assert.equal(h.service.nextTask({ worker_id: "w1" }), null);
  const ctx = h.service.readContext({ worker_id: "w1", job_id: task.job_id, cursor: 0 });
  assert.match(ctx.content, /please work/);
  const hb = h.service.heartbeat({ worker_id: "w1", job_id: task.job_id, attempt: task.attempt, generation: task.lease_generation, progress: "half way" });
  assert.equal(hb.progress_accepted, true);
  assert.equal(h.store.get("SELECT state FROM jobs WHERE id=?", task.job_id).state, "dispatching");
  assert.throws(
    () => h.service.completeTask({ worker_id: "w1", job_id: task.job_id, attempt: task.attempt, generation: task.lease_generation - 1, result: { text: "x" } }),
    (err) => err.code === "lease_invalid",
  );
  const first = h.service.completeTask({ worker_id: "w1", job_id: task.job_id, attempt: task.attempt, generation: task.lease_generation, result: { text: "done" } });
  assert.equal(first.idempotent_replay, false);
  const again = h.service.completeTask({ worker_id: "w1", job_id: task.job_id, attempt: task.attempt, generation: task.lease_generation, result: { text: "done" } });
  assert.equal(again.idempotent_replay, true);
  assert.throws(
    () => h.service.completeTask({ worker_id: "w1", job_id: task.job_id, attempt: task.attempt, generation: task.lease_generation, result: { text: "other" } }),
    (err) => err.code === "result_conflict",
  );
});

test("a waiting job can be resumed once, with the same operation id", async (t) => {
  const h = await makeService({ inspectStatus: "waiting_input" });
  t.after(() => h.cleanup());
  const { submitted, job } = await dispatchJob(h, {});
  await h.service.poll(job.id);
  assert.equal(h.store.get("SELECT state FROM jobs WHERE id=?", job.id).state, "waiting_input");
  const first = h.service.resume(scopeOf(), submitted.job_id, { operation_id: "op-1", reply: "the answer" });
  assert.equal(first.state, "queued");
  const replay = h.service.resume(scopeOf(), submitted.job_id, { operation_id: "op-1", reply: "the answer" });
  assert.equal(replay.idempotent_replay, true);
  assert.equal(replay.job_id, submitted.job_id);
  assert.throws(
    () => h.service.resume(scopeOf(), submitted.job_id, { operation_id: "op-1", reply: "another answer" }),
    (err) => err.code === "operation_conflict",
  );
});

test("a job waiting for approval needs a real approval, not a model claim", async (t) => {
  const h = await makeService({ inspectStatus: "needs_approval" });
  t.after(() => h.cleanup());
  const { submitted, job } = await dispatchJob(h, {});
  await h.service.poll(job.id);
  assert.equal(h.store.get("SELECT state FROM jobs WHERE id=?", job.id).state, "waiting_approval");
  assert.throws(
    () => h.service.resume(scopeOf(), submitted.job_id, { operation_id: "op-1" }),
    (err) => err.code === "resume_not_authorized" && err.status === 403,
  );
  const now = Date.now();
  h.store.run(
    "INSERT INTO approvals(id, scope, job_id, action_digest, expires_at, used_at, created_at) VALUES(?,?,?,?,?,NULL,?)",
    "apr_1", scopeKey(scopeOf()), submitted.job_id, "digest", now + 60_000, now,
  );
  const resumed = h.service.resume(scopeOf(), submitted.job_id, { operation_id: "op-2", approval_ref: "apr_1" });
  assert.equal(resumed.state, "queued");
  const burned = h.store.get("SELECT used_at FROM approvals WHERE id=?", "apr_1");
  assert.ok(burned.used_at, "the approval is consumed by the resume it authorized");
  assert.throws(
    () => h.service.resume(scopeOf(), submitted.job_id, { operation_id: "op-3", approval_ref: "apr_1" }),
    (err) => err.code === "job_not_resumable",
  );
  assert.equal(h.store.get("SELECT state FROM jobs WHERE id=?", submitted.job_id).state, "queued");
});

test("an idempotency record survives the purge of the result", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  const { submitted, job } = await dispatchJob(h, {});
  await h.service.poll(job.id);
  h.service.purge(0);
  const job2 = h.store.get("SELECT * FROM jobs WHERE id=?", submitted.job_id);
  assert.equal(job2.purged, 1);
  assert.equal(job2.result, null);
  assert.throws(
    () => h.service.submit({ scope: scopeOf(), idempotency_key: "k1", messages: userMsg("hello") }),
    (err) => err.code === "idempotency_record_expired",
  );
});
test("a restarted broker never resends an unfinished task and keeps finished results", async (t) => {
  const dir = tmpDir("magpie-dot-restart-");
  const scope = scopeOf("s-restart");
  const store1 = await Store.open({ dir });
  const adapter1 = new FakeDotAdapter();
  const service1 = new DotService({ store: store1, adapter: adapter1 });
  const done = service1.submit({ scope, idempotency_key: "k-done", messages: userMsg("first") });
  const jobDone = service1.claimNextJob();
  await service1.dispatch(jobDone);
  await service1.poll(jobDone.id);
  assert.equal(service1.status(scope, done.job_id).state, "completed");
  const open = service1.submit({ scope, idempotency_key: "k-open", messages: userMsg("still open") });
  const jobOpen = service1.claimNextJob();
  await service1.dispatch(jobOpen);
  assert.equal(adapter1.calls.filter((c) => c[0] === "submit").length, 2);
  store1.close(); // the broker dies here

  const store2 = await Store.open({ dir });
  const adapter2 = new FakeDotAdapter();
  const service2 = new DotService({ store: store2, adapter: adapter2 });
  t.after(() => {
    store2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const res = service2.result(scope, done.job_id, 0);
  assert.equal(res.status, "committed");
  assert.match(res.result.text, /fake reply/);
  const st = service2.status(scope, open.job_id);
  assert.equal(st.state, "running");
  assert.equal(adapter2.calls.filter((c) => c[0] === "submit").length, 0, "a restart never resends");
});
