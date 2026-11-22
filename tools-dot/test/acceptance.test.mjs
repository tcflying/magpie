// magpie-dot — acceptance tests for §18, §19/§20, §25 and §29.
// Every claim is checked against the ledger, not against the UI.
import assert from "node:assert/strict";
import test from "node:test";

import { scopeKey } from "../lib/transcript.mjs";
import { makeService, scopeOf, userMsg, dispatchJob } from "./helpers.mjs";

test("§19 the original transcript and the sent snapshot are two separate layers", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  const r = h.service.submit({ scope: scopeOf(), idempotency_key: "k1", messages: userMsg("keep this exact text") });
  assert.match(r.context.original_layer, /^layer_orig_/);
  assert.match(r.context.snapshot_layer, /^layer_snap_/);
  const layers = h.store.all(
    "SELECT id, kind, content FROM context_layers WHERE scope=? ORDER BY rowid",
    scopeKey(scopeOf()),
  );
  assert.deepEqual(layers.map((l) => l.kind), ["original", "snapshot"]);
  const original = JSON.parse(layers[0].content);
  assert.equal(original.messages[0].content, "keep this exact text");
  const snapshot = JSON.parse(layers[1].content);
  assert.equal(snapshot.snapshot_id, r.snapshot_id);
  assert.ok(snapshot.sent_digest);
  assert.ok(snapshot.source_digest);
});

test("§19 the original layer keeps a long transcript byte for byte", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  const text = "中".repeat(30000) + "😀".repeat(50);
  const r = h.service.submit({ scope: scopeOf(), idempotency_key: "long", messages: userMsg(text) });
  const row = h.store.get("SELECT content FROM context_layers WHERE id=?", r.context.original_layer);
  const original = JSON.parse(row.content);
  assert.equal(original.messages[0].content, text);
});

test("§20 an incremental continuation without a confirmed remote context needs a checkpoint", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  assert.throws(
    () => h.service.submit({
      scope: scopeOf(),
      idempotency_key: "inc",
      messages: userMsg("x"),
      context: { mode: "incremental", remote_session_id: "remote-1", binding_version: 1, confirmed_revision: 1 },
    }),
    (err) => {
      assert.equal(err.code, "needs_context");
      assert.equal(err.status, 409);
      assert.ok(err.details.problems.includes("no_binding"));
      assert.ok(err.details.required_checkpoint);
      assert.equal(err.details.required_checkpoint.generator, "caller");
      assert.equal(err.details.required_checkpoint.requires_new_binding, true);
      return true;
    },
  );
  assert.equal(h.store.get("SELECT COUNT(*) c FROM jobs").c, 0);
});

test("§20 an explicit checkpoint replaces the history but keeps the original layer", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  const first = h.service.submit({ scope: scopeOf(), idempotency_key: "c1", messages: userMsg("first history") });
  // the first turn is finished: the session may take the next one
  const claimed = h.service.claimNextJob();
  await h.service.dispatch(claimed);
  await h.service.poll(claimed.id);
  const second = h.service.submit({
    scope: scopeOf(),
    idempotency_key: "c2",
    messages: userMsg("second history"),
    checkpoint: {
      epoch: 1,
      revision: 2,
      replaces: { from_revision: 1, to_revision: 2 },
      references: [first.context.original_layer],
      content: "the caller replaced the history with this explicit summary",
    },
  });
  assert.ok(second.job_id);
  const kinds = h.store
    .all("SELECT kind FROM context_layers WHERE scope=? ORDER BY rowid", scopeKey(scopeOf()))
    .map((row) => row.kind);
  assert.ok(kinds.includes("original"));
  assert.ok(kinds.includes("summary"));
  const original = h.store.get("SELECT content FROM context_layers WHERE id=?", first.context.original_layer);
  assert.ok(original, "the original transcript survives the checkpoint");
  assert.match(original.content, /first history/);
});

test("§25 the execution state follows the job and the replay repeats it", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  const { submitted } = await dispatchJob(h, {});
  const st = h.service.status(scopeOf(), submitted.job_id);
  assert.equal(st.execution_state, "accepted");
  const replay = h.service.submit({ scope: scopeOf(), idempotency_key: "k1", messages: userMsg("hello") });
  assert.equal(replay.idempotent_replay, true);
  assert.equal(replay.execution_state, "accepted");
});

test("§25 an unknown send answers only with the original task", async (t) => {
  const h = await makeService({ failSubmit: "unknown" });
  t.after(() => h.cleanup());
  const { submitted } = await dispatchJob(h, {});
  const st = h.service.status(scopeOf(), submitted.job_id);
  assert.equal(st.state, "uncertain");
  assert.equal(st.execution_state, "unknown");
  assert.match(st.next_action, /query the original task/);
  assert.doesNotMatch(st.next_action, /resubmit|submit again|retry the send|start a new job/i);
});

test("§18 one Dot account runs one turn at a time until the remote tasks are proven independent", async (t) => {
  const shared = await makeService({ sharedRemote: true });
  t.after(() => shared.cleanup());
  const first = await dispatchJob(shared, { scope: scopeOf("s1"), key: "k1" });
  assert.equal(shared.store.get("SELECT state FROM jobs WHERE id=?", first.job.id).state, "running");
  const second = await dispatchJob(shared, { scope: scopeOf("s2"), key: "k2" });
  const row = shared.store.get(
    "SELECT state, next_action, execution_state, not_before FROM jobs WHERE id=?",
    second.job.id,
  );
  assert.equal(row.state, "queued");
  assert.match(row.next_action, /busy/);
  assert.equal(row.execution_state, "not_started");
  assert.ok(row.not_before > 0);

  const independent = await makeService();
  t.after(() => independent.cleanup());
  await dispatchJob(independent, { scope: scopeOf("s1"), key: "k1" });
  const other = await dispatchJob(independent, { scope: scopeOf("s2"), key: "k2" });
  assert.equal(independent.store.get("SELECT state FROM jobs WHERE id=?", other.job.id).state, "running");
});

test("§29 the status shows the four progress points and the durations", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  const { submitted, job } = await dispatchJob(h, {});
  const st = h.service.status(scopeOf(), submitted.job_id);
  assert.ok(st.progress_points.queued_at);
  assert.ok(st.progress_points.claimed_at);
  assert.ok(st.progress_points.event_received_at);
  assert.equal(st.progress_points.result_submitted_at, null);
  assert.ok(st.wait_ms >= 0);
  assert.equal(st.needs_user_action, false);
  await h.service.poll(job.id);
  const done = h.service.status(scopeOf(), submitted.job_id);
  assert.ok(done.progress_points.result_submitted_at);
  assert.ok(done.execution_ms >= 0);
});

test("§29 a revoked account may not submit, claim or read", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  const r = h.service.submit({ scope: scopeOf(), idempotency_key: "k1", messages: userMsg("x") });
  h.service.revokeAccount("a1", "the owner revoked it");
  assert.throws(
    () => h.service.submit({ scope: scopeOf(), idempotency_key: "k2", messages: userMsg("x") }),
    (err) => err.code === "account_revoked" && err.status === 403,
  );
  assert.equal(h.service.claimNextJob(), null);
  assert.throws(
    () => h.service.status(scopeOf(), r.job_id),
    (err) => err.code === "account_revoked",
  );
  assert.throws(
    () => h.service.result(scopeOf(), r.job_id, 0),
    (err) => err.code === "account_revoked",
  );
  h.service.unrevokeAccount("a1");
  assert.ok(h.service.claimNextJob());
});

test("§29 the result dies first, the original text and the digest follow the sealed epoch", async (t) => {
  const h = await makeService({}, { contentRetentionMs: 0, digestRetentionMs: 0 });
  t.after(() => h.cleanup());
  const { submitted, job } = await dispatchJob(h, {});
  await h.service.poll(job.id);
  assert.equal(h.service.status(scopeOf(), submitted.job_id).result_state, "committed");
  // the epoch is still live: its text and its digest must survive
  const live = h.service.purge(0);
  assert.ok(live.purged >= 1);
  assert.equal(live.content_purged, 0);
  assert.equal(live.digests_expired, 0);
  assert.equal(h.store.get("SELECT COUNT(*) c FROM snapshots WHERE job_id=?", submitted.job_id).c, 1);
  // sealing the epoch frees the detailed records of the old one
  h.service.rotateEpoch(scopeOf(), "history compacted");
  const out = h.service.purge(0);
  assert.ok(out.content_purged >= 1);
  assert.ok(out.digests_expired >= 1);
  assert.equal(h.store.get("SELECT COUNT(*) c FROM snapshots WHERE job_id=?", submitted.job_id).c, 0);
  assert.equal(h.store.get("SELECT COUNT(*) c FROM context_layers WHERE scope=?", scopeKey(scopeOf())).c, 0);
  const row = h.store.get(
    "SELECT purged, result, content_digest, input_digest FROM jobs WHERE id=?",
    submitted.job_id,
  );
  assert.equal(row.purged, 1);
  assert.equal(row.result, null);
  assert.match(row.content_digest, /^expired:/);
  assert.match(row.input_digest, /^expired:/);
  assert.throws(
    () => h.service.submit({ scope: scopeOf(), idempotency_key: "k1", messages: userMsg("hello") }),
    (err) => err.code === "idempotency_record_expired",
  );
});

test("§29 a sealed epoch may not be submitted to any more", async (t) => {
  const h = await makeService();
  t.after(() => h.cleanup());
  const first = h.service.submit({ scope: scopeOf(), idempotency_key: "k1", messages: userMsg("x") });
  const claimed = h.service.claimNextJob();
  await h.service.dispatch(claimed);
  await h.service.poll(claimed.id);
  h.service.rotateEpoch(scopeOf(), "history compacted");
  assert.throws(
    () => h.service.submit({ scope: scopeOf(), idempotency_key: "k2", messages: userMsg("x"), epoch: 1 }),
    (err) => err.code === "session_revision_conflict" && err.status === 409,
  );
  assert.ok(h.service.submit({ scope: scopeOf(), idempotency_key: "k2", messages: userMsg("x"), epoch: 2 }).job_id);
  assert.ok(first.job_id);
});
