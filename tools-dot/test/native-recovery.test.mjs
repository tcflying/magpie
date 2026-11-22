import test from "node:test";
import assert from "node:assert/strict";
import { NativeDotAdapter } from "../providers/dots-native.mjs";
import { dispatchJob, makeService, scopeOf } from "./helpers.mjs";

test("reconciliation keeps a legacy Work chat job without a turn marker uncertain", async () => {
  const h = await makeService();
  try {
    const { job } = await dispatchJob(h, { text: "legacy request" });
    const saved = h.store.get("SELECT binding_id, remote_id FROM jobs WHERE id=?", job.id);
    h.store.run("UPDATE bindings SET remote_kind='chatgpt' WHERE id=?", saved.binding_id);
    h.store.run("UPDATE jobs SET lease_expires_at=0 WHERE id=?", job.id);
    assert.equal(h.service.expireLeases().expired, 1);

    const calls = [];
    h.service.adapter = new NativeDotAdapter({
      envelopeThreadId: "fixture",
      async call(tool) {
        calls.push(tool);
        return { success: true, raw: {
          thread: { id: saved.remote_id, status: { type: "idle" } },
          turns: [{ status: "completed", items: [
            { type: "userMessage", content: [{ text: "legacy request" }] },
            { type: "agentMessage", text: "legacy answer" },
          ] }],
        } };
      },
    });
    await h.service.reconcile(job.id);
    const recovered = h.store.get("SELECT state, result FROM jobs WHERE id=?", job.id);
    assert.equal(recovered.state, "uncertain");
    assert.equal(recovered.result, null);
    assert.deepEqual(calls, ["read_thread"]);
  } finally {
    h.cleanup();
  }
});

test("a completed Work chat turn waits for nonblank answer text", async () => {
  const job = { id: "job_current" };
  const binding = { remote_id: "work-chat", remote_kind: "chatgpt" };
  const adapter = new NativeDotAdapter({
    envelopeThreadId: "fixture",
    async call() {
      return { success: true, raw: { turns: [{ status: "completed", items: [
        { type: "userMessage", content: [{ text: "[magpie-dot-job:job_current]\n\nrequest" }] },
        { type: "agentMessage", text: " \n" },
      ] }] } };
    },
  });
  const view = await adapter.inspect({ binding, job });
  assert.equal(view.status, "running");
  assert.equal(view.result, null);
});

for (const [remote, expected] of [
  ["waiting_input", "waiting_input"], ["waiting_approval", "unknown"],
  ["cancelled", "stopped"], ["failed", "failed"], ["future_state", "unknown"],
]) {
  test(`matched Work chat turn maps ${remote} conservatively`, async () => {
    const adapter = new NativeDotAdapter({ envelopeThreadId: "fixture", async call() {
      return { success: true, raw: { turns: [{ status: remote, items: [
        { type: "userMessage", content: [{ text: "[magpie-dot-job:job_current]\n\nrequest" }] },
      ] }] } };
    } });
    const view = await adapter.inspect({ binding: { remote_id: "thread" }, job: { id: "job_current" } });
    assert.equal(view.status, expected);
    assert.equal(view.result, null);
  });
}

test("Work chat waiting state exposes its original thread and never requeues the original prompt", async (t) => {
  const h = await makeService({ inspectStatus: "waiting_input" });
  t.after(() => h.cleanup());
  const { job } = await dispatchJob(h);
  const stored = h.store.get("SELECT binding_id FROM jobs WHERE id=?", job.id);
  h.store.run("UPDATE bindings SET remote_kind='chatgpt' WHERE id=?", stored.binding_id);
  await h.service.poll(job.id);
  const waiting = h.service.status(scopeOf(), job.id);
  assert.equal(waiting.state, "waiting_input");
  assert.match(waiting.next_action, /original Work chat thread/);
  assert.throws(() => h.service.resume(scopeOf(), job.id, { operation_id: "reply", reply: "yes" }),
    { code: "native_resume_unavailable" });
  assert.equal(h.service.claimNextJob(), null);
  assert.equal(h.adapter.calls.filter(([call]) => call === "submit").length, 1);
});
