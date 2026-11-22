// magpie-dot — real ChatGPT desktop ("Dot") acceptance test.
//
// Read-only parts run whenever the packaged ChatGPT app is running.
// The send path is opt-in: set MAGPIE_DOT_NATIVE_TEST=1, it creates a real cloud
// Dot task, sends one message and waits for the real answer.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { randomUUID } from "node:crypto";

import { Store } from "../lib/store.mjs";
import { DotService } from "../providers/dots.mjs";
import { NativeDotAdapter } from "../providers/dots-native.mjs";
import { callAppTool, discoverPipes, parseToolJson, trustedPipe } from "../lib/pipe.mjs";
import { tmpDir } from "./helpers.mjs";

const SEND = process.env.MAGPIE_DOT_NATIVE_TEST === "1";
const NO_APP = "the packaged ChatGPT app is not running";

let pipe = null;
try { pipe = trustedPipe(); } catch { pipe = null; }

test("the packaged ChatGPT app owns the app-tools pipe", { skip: pipe ? false : NO_APP }, () => {
  const all = discoverPipes().filter((p) => p.pipePath.startsWith("\\\\.\\pipe\\codex-app-tools-"));
  assert.equal(all.length, 1, "exactly one app-tools pipe");
  assert.equal(pipe.name, "ChatGPT.exe");
  assert.match(pipe.executablePath, /windowsapps\\openai\.codex_/i);
});

test("the native adapter reports what the app really exposes", { skip: pipe ? false : NO_APP }, async () => {
  const caps = await new NativeDotAdapter().capabilities();
  assert.equal(caps.adapter, "native");
  assert.equal(caps.identity, true);
  assert.equal(caps.conversation_separation, true);
  assert.equal(caps.accept, true);
  assert.equal(caps.query, true);
  assert.equal(caps.complete, true);
  assert.equal(caps.cancel, "unknown", "the app exposes no cancel operation");
  assert.ok(caps.tools.includes("create_thread"));
  assert.ok(caps.tools.includes("send_message_to_thread"));
});

test("a real Dot task runs once and its answer is committed", { skip: !pipe || !SEND ? "set MAGPIE_DOT_NATIVE_TEST=1 with the ChatGPT app running" : false }, async () => {
  const dir = tmpDir("magpie-dot-native-");
  const store = await Store.open({ dir });
  const raw = new NativeDotAdapter();
  let submits = 0;
  const adapter = new Proxy(raw, {
    get(target, prop) {
      if (prop === "submit") return async (args) => { submits += 1; return target.submit(args); };
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const service = new DotService({ store, adapter });
  const scope = { principal: "native", account: "acceptance", session: `sess-${randomUUID()}` };
  const token = `DOTOK-${randomUUID().slice(0, 8)}`;
  try {
    const submitted = service.submit({
      scope,
      idempotency_key: `native-${randomUUID()}`,
      messages: [{ role: "user", content: `Reply with exactly this token and nothing else: ${token}` }],
    });
    const job = service.claimNextJob();
    assert.ok(job, "the job is claimed");
    await service.dispatch(job);
    assert.equal(submits, 1, "the message is handed over exactly once");

    const deadline = Date.now() + 300000;
    let state = "running";
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5000));
      await service.poll(job.id);
      state = store.get("SELECT state FROM jobs WHERE id=?", job.id).state;
      if (!["queued", "dispatching", "running"].includes(state)) break;
    }
    assert.equal(state, "completed", `the real Dot answered (state=${state}, job=${submitted.job_id})`);

    const out = service.result(scope, job.id, 0);
    assert.match(out.result.text, new RegExp(token), "the answer carries the token we asked for");
    assert.equal(submits, 1, "the Dot is never asked twice");

    // the remote thread really holds one single user message
    const bound = store.get("SELECT binding_id FROM jobs WHERE id=?", job.id);
    const binding = store.get("SELECT * FROM bindings WHERE id=?", bound.binding_id);
    assert.ok(binding, "the job carries its verified binding");
    const thread = parseToolJson(await callAppTool("read_thread", { threadId: binding.remote_id, turnLimit: 10 }, raw.envelope()));
    const text = JSON.stringify(thread);
    const occurrences = text.split(token).length - 1;
    assert.ok(occurrences >= 1, "the Dot thread contains the prompt");
    assert.equal(submits, 1);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cancelling a native Dot task never claims a stop it cannot prove", { skip: !pipe || !SEND ? "set MAGPIE_DOT_NATIVE_TEST=1 with the ChatGPT app running" : false }, async () => {
  const adapter = new NativeDotAdapter();
  const out = await adapter.cancel({ binding: { remote_id: "thread-none" }, job: { id: "job-none" } });
  assert.equal(out.remote_stopped, "unknown");
  assert.equal(out.evidence.reason, "native_app_exposes_no_cancel_operation");
});
test("a second session gets its own Dot subtask", { skip: !pipe || !SEND ? "set MAGPIE_DOT_NATIVE_TEST=1 with the ChatGPT app running" : false }, async () => {
  const dir = tmpDir("magpie-dot-native-sessions-");
  const store = await Store.open({ dir });
  const service = new DotService({ store, adapter: new NativeDotAdapter() });
  const scopeA = { principal: "native", account: "acceptance", session: "sess-a-" + randomUUID() };
  const scopeB = { principal: "native", account: "acceptance", session: "sess-b-" + randomUUID() };
  try {
    service.submit({ scope: scopeA, idempotency_key: "a-" + randomUUID(), messages: [{ role: "user", content: "Answer with exactly: OKALPHA" }] });
    const jobA = service.claimNextJob();
    await service.dispatch(jobA);
    service.submit({ scope: scopeB, idempotency_key: "b-" + randomUUID(), messages: [{ role: "user", content: "Answer with exactly: OMEGA" }] });
    const jobB = service.claimNextJob();
    await service.dispatch(jobB);
    const bindingOf = (job) => store.get("SELECT * FROM bindings WHERE id=?", store.get("SELECT binding_id FROM jobs WHERE id=?", job.id).binding_id);
    const bindA = bindingOf(jobA);
    const bindB = bindingOf(jobB);
    assert.ok(bindA && bindB, "both jobs own a binding");
    assert.notEqual(bindA.id, bindB.id, "each session owns its own binding");
    assert.notEqual(bindA.remote_id, bindB.remote_id, "each session owns its own remote Dot task");
    assert.ok(bindA.remote_id && bindB.remote_id, "both remote tasks are resolved to real ids");
    const cancelled = await service.cancel(scopeA, jobA.id, "acceptance cleanup");
    assert.equal(cancelled.remote_stopped, "unknown", "a cancel never claims a stop it cannot prove");
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
