import test from "node:test";
import assert from "node:assert/strict";
import { NativeDotAdapter } from "../providers/dots-native.mjs";
import { dispatchJob, makeService, scopeOf } from "./helpers.mjs";

test("a native binding reads each job's own answer even when prompts repeat", async () => {
  const h = await makeService();
  const turns = [];
  const pending = [];
  h.service.adapter = new NativeDotAdapter({ envelopeThreadId: "transport", async call(tool, args) {
    if (tool === "create_thread") {
      turns.push(turn(args.prompt, "first answer"));
      return { success: true, raw: { clientThreadId: "temporary-thread" } };
    }
    if (tool === "list_threads") {
      return { success: true, raw: { threads: [{ id: "native-thread", kind: "chatgpt", updatedAt: Date.now() / 1000 }] } };
    }
    if (tool === "send_message_to_thread") {
      pending.push(args.prompt);
      return { success: true, raw: { threadId: "native-thread" } };
    }
    assert.equal(tool, "read_thread");
    return { success: true, raw: { thread: { id: "native-thread", status: { type: "idle" } }, turns } };
  } });
  function turn(prompt, text, status = "completed") {
    return { status, items: [{ type: "userMessage", content: [{ text: prompt }] }, { type: "agentMessage", text }] };
  }
  const scope = scopeOf();
  try {
    const first = await dispatchJob(h, { scope, key: "first", text: "identical input" });
    await h.service.poll(first.job.id);
    const firstRow = h.store.get("SELECT state, binding_id, result FROM jobs WHERE id=?", first.job.id);
    assert.equal(firstRow.state, "completed");
    assert.equal(JSON.parse(firstRow.result).text, "first answer");
    assert.equal(pending.length, 0);

    const second = await dispatchJob(h, { scope, key: "second", text: "identical input" });
    const readSecond = () => h.store.get("SELECT state, binding_id, result FROM jobs WHERE id=?", second.job.id);
    assert.equal(readSecond().binding_id, firstRow.binding_id);
    assert.equal(pending.length, 1);
    await h.service.poll(second.job.id);
    assert.equal(readSecond().state, "running");
    turns.unshift(turn(pending[0], "partial answer", "in_progress"));
    await h.service.poll(second.job.id);
    assert.equal(readSecond().state, "running");
    turns[0] = turn(pending[0], "second answer");
    turns.unshift(turn(pending[0], "ambiguous answer"));
    await h.service.poll(second.job.id);
    assert.equal(readSecond().state, "running");
    turns.shift();
    await h.service.poll(second.job.id);
    assert.equal(readSecond().state, "completed");
    assert.equal(JSON.parse(readSecond().result).text, "second answer");
  } finally {
    h.cleanup();
  }
});
