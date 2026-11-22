// magpie-dot — contract test for the CDP compatibility adapter (spec 1117 §23).
//
// Every rule gets its own test, and every test asserts an observable outcome:
// a refusal code, a recorded reason, a call log, a returned status. Nothing
// here only checks that an export exists — remove a rule and the matching
// test fails.
//
// No browser and no network: transport, clock, lock registry and process
// registry are injected fakes.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CDP_CODE, CdpDotAdapter, capabilities, resourceLockKey } from "../providers/dots-cdp.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = fs.readFileSync(path.join(HERE, "..", "providers", "dots-cdp.mjs"), "utf8");

const TARGET = {
  accountId: "acc-1",
  pageId: "page-1",
  sessionId: "sess-1",
  taskViewId: "view-1",
  bindingVersion: "v1",
  composerElementId: "composer-1",
  url: "https://app.example/task/view-1",
};

function makeClock(start = 1000) {
  let current = start;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
      return current;
    },
  };
}

function makeTransport({ state = {}, messages = [], onFocus = null, log = null } = {}) {
  const calls = [];
  const push = (name, ...args) => {
    calls.push({ name, args });
    if (log) log.push(name);
  };
  const live = {
    pageId: "page-1",
    url: TARGET.url,
    accountId: "acc-1",
    sessionId: "sess-1",
    taskViewId: "view-1",
    bindingVersion: "v1",
    composer: { elementId: "composer-1", focused: true, hasUserDraft: false, text: "" },
    ui: { manualNewMessage: false, accountSwitched: false, navigated: false, mismatch: false },
    ...state,
  };
  const round = () => (typeof messages === "function" ? messages() : messages);
  return {
    calls,
    state: live,
    names: () => calls.map((call) => call.name),
    async pageState() {
      push("pageState");
      return live;
    },
    async sampleMessages() {
      push("sampleMessages");
      return { viewRevision: 1, messages: round() };
    },
    async navigate(target, url) {
      push("navigate", url);
    },
    async focusComposer() {
      push("focusComposer");
      if (onFocus) await onFocus();
    },
    async typeText(target, text) {
      push("typeText", text);
      live.composer.text = text;
    },
    async pressEnter() {
      push("pressEnter");
      return { messageId: "sent-1" };
    },
    // A discovery call the adapter must never make.
    async listTaskViews() {
      push("listTaskViews");
      return [];
    },
  };
}

function makeLocks(log = null) {
  const held = new Map();
  const requested = [];
  return {
    held,
    requested,
    async acquire(key, owner) {
      requested.push(key);
      if (log) log.push(`lock.acquire:${key}`);
      if (held.has(key)) return { ok: false, reason: `held by ${held.get(key)}` };
      held.set(key, owner);
      return {
        ok: true,
        async release() {
          if (log) log.push(`lock.release:${key}`);
          held.delete(key);
        },
      };
    },
  };
}

function makeProcesses() {
  let nextPid = 100;
  const identities = new Map();
  const spawned = [];
  const closed = [];
  return {
    spawned,
    closed,
    async spawn(spec) {
      const pid = String(nextPid++);
      const identity = `start-${pid}`;
      identities.set(pid, identity);
      spawned.push({ pid, identity, spec });
      return { pid, identity };
    },
    async identityOf(pid) {
      return identities.get(String(pid)) ?? null;
    },
    async close(pid, identity) {
      if (identities.get(String(pid)) !== identity) return false;
      closed.push(String(pid));
      identities.delete(String(pid));
      return true;
    },
    addForeign(pid) {
      identities.set(String(pid), `foreign-${pid}`);
      return { pid: String(pid), identity: `foreign-${pid}` };
    },
    recycle(pid, identity) {
      identities.set(String(pid), identity);
    },
  };
}

function adapterFor(overrides = {}) {
  return new CdpDotAdapter({
    target: TARGET,
    transport: makeTransport(),
    locks: makeLocks(),
    clock: makeClock(),
    ...overrides,
  });
}

// --------------------------------------------------------------- rule 1

test("the CDP capability is reported as false by default, with a reason", () => {
  const caps = capabilities();
  assert.equal(caps.adapter, "cdp");
  assert.equal(caps.enabled, false);
  assert.equal(caps.identity, false);
  assert.equal(caps.conversation_separation, false);
  assert.equal(caps.accept, false);
  assert.equal(caps.query, false);
  assert.equal(caps.complete, false);
  assert.equal(caps.cancel, false);
  assert.equal(caps.experimental, true);
  assert.equal(typeof caps.reason, "string");
  assert.ok(caps.reason.length > 0, "the refusal carries a reason");
  assert.equal(caps.reason, CDP_CODE.disabled);
});

test("no CDP capability is claimed when the path is merely enabled without evidence", async () => {
  const caps = capabilities({ enabled: true });
  assert.equal(caps.enabled, false);
  assert.equal(caps.accept, false);
  assert.equal(caps.complete, false);
  assert.equal(caps.reason, "cdp_capability_unverified");
  const adapter = new CdpDotAdapter({ enabled: true, target: TARGET, transport: makeTransport(), locks: makeLocks() });
  assert.deepEqual(await adapter.capabilities(), caps);
});

// --------------------------------------------------------------- rule 2

test("the adapter refuses to act unless account, page, session and task view were chosen", async () => {
  for (const key of ["accountId", "pageId", "sessionId", "taskViewId", "bindingVersion"]) {
    const target = { ...TARGET };
    delete target[key];
    const transport = makeTransport();
    const adapter = new CdpDotAdapter({ target, transport, locks: makeLocks(), clock: makeClock() });
    const out = await adapter.submit({ prompt: "hello" });
    assert.equal(out.sent, false, `${key} must be required`);
    assert.equal(out.code, CDP_CODE.noTarget);
  }
});

test("the adapter never searches for a task view: it sends to the chosen one", async () => {
  const transport = makeTransport();
  const adapter = new CdpDotAdapter({ target: TARGET, transport, locks: makeLocks(), clock: makeClock() });
  const out = await adapter.submit({ prompt: "hello" });
  assert.equal(out.sent, true);
  assert.equal(transport.names().includes("listTaskViews"), false, "no task view discovery call");
  assert.equal(transport.names().includes("typeText"), true);
});

test("binding refuses to claim a page without an explicit target", async () => {
  const adapter = new CdpDotAdapter({ transport: makeTransport(), locks: makeLocks(), clock: makeClock() });
  await assert.rejects(
    () => adapter.bind({ scope: { principal: "p", account: "a", session: "s" }, marker: "m" }),
    (err) => err.code === CDP_CODE.noTarget,
  );
});

// --------------------------------------------------------------- rule 3

test("a send is refused when the page identity does not match", async () => {
  const transport = makeTransport({ state: { pageId: "page-2" } });
  const adapter = new CdpDotAdapter({ target: TARGET, transport, locks: makeLocks(), clock: makeClock() });
  const out = await adapter.submit({ prompt: "hello" });
  assert.equal(out.sent, false);
  assert.equal(out.code, CDP_CODE.pageIdentity);
  assert.equal(transport.names().includes("focusComposer"), false, "nothing is typed");
});

test("a send is refused when the account identity does not match", async () => {
  const transport = makeTransport({ state: { accountId: "acc-2" } });
  const adapter = new CdpDotAdapter({ target: TARGET, transport, locks: makeLocks(), clock: makeClock() });
  const out = await adapter.submit({ prompt: "hello" });
  assert.equal(out.sent, false);
  assert.equal(out.code, CDP_CODE.accountIdentity);
  assert.equal(transport.names().includes("typeText"), false);
});

test("a send is refused when the remote session identity does not match", async () => {
  const transport = makeTransport({ state: { sessionId: "sess-2" } });
  const adapter = new CdpDotAdapter({ target: TARGET, transport, locks: makeLocks(), clock: makeClock() });
  const out = await adapter.submit({ prompt: "hello" });
  assert.equal(out.sent, false);
  assert.equal(out.code, CDP_CODE.sessionIdentity);
  assert.equal(transport.names().includes("typeText"), false);
});

test("a send is refused when the binding version does not match", async () => {
  const transport = makeTransport({ state: { bindingVersion: "v2" } });
  const adapter = new CdpDotAdapter({ target: TARGET, transport, locks: makeLocks(), clock: makeClock() });
  const out = await adapter.submit({ prompt: "hello" });
  assert.equal(out.sent, false);
  assert.equal(out.code, CDP_CODE.bindingVersion);
  assert.equal(transport.names().includes("typeText"), false);
});

test("a send is refused when the task view does not match", async () => {
  const transport = makeTransport({ state: { taskViewId: "view-2" } });
  const adapter = new CdpDotAdapter({ target: TARGET, transport, locks: makeLocks(), clock: makeClock() });
  const out = await adapter.submit({ prompt: "hello" });
  assert.equal(out.sent, false);
  assert.equal(out.code, CDP_CODE.taskView);
  assert.equal(transport.names().includes("typeText"), false);
});

test("a send is refused when the composer state does not match", async () => {
  const transport = makeTransport({
    state: { composer: { elementId: "composer-1", focused: false, hasUserDraft: false, text: "" } },
  });
  const adapter = new CdpDotAdapter({ target: TARGET, transport, locks: makeLocks(), clock: makeClock() });
  const out = await adapter.submit({ prompt: "hello" });
  assert.equal(out.sent, false);
  assert.equal(out.code, CDP_CODE.composer);
  assert.equal(transport.names().includes("typeText"), false);
});

test("a send is refused when the page holds a different composer than the bound one", async () => {
  const transport = makeTransport({
    state: { composer: { elementId: "composer-other", focused: true, hasUserDraft: false, text: "" } },
  });
  const adapter = new CdpDotAdapter({ target: TARGET, transport, locks: makeLocks(), clock: makeClock() });
  const out = await adapter.submit({ prompt: "hello" });
  assert.equal(out.sent, false);
  assert.equal(out.code, CDP_CODE.composer);
  assert.equal(transport.names().includes("typeText"), false);
});

// --------------------------------------------------------------- rule 4

test("a user draft stops the adapter with user_draft_present and is never cleared or typed over", async () => {
  const transport = makeTransport({
    state: {
      composer: { elementId: "composer-1", focused: true, hasUserDraft: true, text: "half written sentence" },
    },
  });
  const adapter = new CdpDotAdapter({ target: TARGET, transport, locks: makeLocks(), clock: makeClock() });
  const out = await adapter.submit({ prompt: "hello" });
  assert.equal(out.sent, false);
  assert.equal(out.code, CDP_CODE.draft);
  assert.equal(out.code, "user_draft_present");
  assert.equal(transport.state.composer.text, "half written sentence", "the user draft survives");
  const names = transport.names();
  assert.equal(names.includes("typeText"), false, "nothing is typed over the draft");
  assert.equal(names.includes("pressEnter"), false, "nothing is sent");
  assert.equal(names.includes("clearComposer"), false, "the draft is never cleared");
  assert.equal(names.includes("selectAll"), false, "the draft is never selected");
});

// --------------------------------------------------------------- rule 5

test("a manual new message freezes the binding and sends nothing", async () => {
  const transport = makeTransport({
    state: { ui: { manualNewMessage: true, accountSwitched: false, navigated: false, mismatch: false } },
  });
  const clock = makeClock(4242);
  const adapter = new CdpDotAdapter({ target: TARGET, transport, locks: makeLocks(), clock });
  const first = await adapter.submit({ prompt: "hello" });
  assert.equal(first.sent, false);
  assert.equal(first.code, CDP_CODE.frozen);
  assert.equal(first.frozen_reason, "manual_new_message");
  assert.equal(adapter.frozen.reason, "manual_new_message", "the frozen reason is recorded");
  assert.equal(adapter.frozen.at, 4242, "the frozen record uses the injected clock");
  const second = await adapter.submit({ prompt: "hello again" });
  assert.equal(second.code, CDP_CODE.frozen, "a frozen binding stays frozen");
  assert.equal(second.frozen_reason, "manual_new_message");
  assert.equal(transport.names().includes("typeText"), false, "nothing was ever typed");
});

test("an account switch freezes the binding", async () => {
  const transport = makeTransport({
    state: { ui: { manualNewMessage: false, accountSwitched: true, navigated: false, mismatch: false } },
  });
  const adapter = new CdpDotAdapter({ target: TARGET, transport, locks: makeLocks(), clock: makeClock() });
  const out = await adapter.submit({ prompt: "hello" });
  assert.equal(out.sent, false);
  assert.equal(out.code, CDP_CODE.frozen);
  assert.equal(out.frozen_reason, "account_switched");
  assert.equal(transport.names().includes("typeText"), false);
});

test("a navigation freezes the binding", async () => {
  const transport = makeTransport({
    state: { ui: { manualNewMessage: false, accountSwitched: false, navigated: true, mismatch: false } },
  });
  const adapter = new CdpDotAdapter({ target: TARGET, transport, locks: makeLocks(), clock: makeClock() });
  const out = await adapter.submit({ prompt: "hello" });
  assert.equal(out.sent, false);
  assert.equal(out.code, CDP_CODE.frozen);
  assert.equal(out.frozen_reason, "navigation");
  assert.equal(transport.names().includes("typeText"), false);
});

test("a UI mismatch freezes the binding", async () => {
  const transport = makeTransport({
    state: { ui: { manualNewMessage: false, accountSwitched: false, navigated: false, mismatch: true } },
  });
  const adapter = new CdpDotAdapter({ target: TARGET, transport, locks: makeLocks(), clock: makeClock() });
  const out = await adapter.submit({ prompt: "hello" });
  assert.equal(out.sent, false);
  assert.equal(out.code, CDP_CODE.frozen);
  assert.equal(out.frozen_reason, "ui_mismatch");
  assert.equal(transport.names().includes("typeText"), false);
});

// --------------------------------------------------------------- rule 6

test("the adapter closes only the process it created itself", async () => {
  const processes = makeProcesses();
  const adapter = new CdpDotAdapter({
    target: TARGET,
    transport: makeTransport(),
    locks: makeLocks(),
    clock: makeClock(),
    processes,
    helper: { command: "cdp-helper" },
  });
  await adapter.bind({ scope: { principal: "p", account: "acc-1", session: "s" }, marker: "m" });
  assert.equal(processes.spawned.length, 1, "the adapter created exactly one helper");
  const foreign = processes.addForeign(222);
  const out = await adapter.close();
  assert.deepEqual(out.closed, [processes.spawned[0].pid]);
  assert.equal(processes.closed.includes(String(foreign.pid)), false, "a foreign process is never closed");
});

test("a borrowed process is never closed by the adapter", async () => {
  const processes = makeProcesses();
  const adapter = new CdpDotAdapter({
    target: TARGET,
    transport: makeTransport(),
    locks: makeLocks(),
    clock: makeClock(),
    processes,
    helper: { command: "cdp-helper" },
  });
  await adapter.bind({ scope: { principal: "p", account: "acc-1", session: "s" }, marker: "m" });
  processes.addForeign(333);
  adapter.attachProcess("333", "foreign-333");
  const out = await adapter.close();
  assert.equal(processes.closed.includes("333"), false, "an attached process belongs to somebody else");
  assert.deepEqual(out.borrowed, ["333"]);
});

test("a process whose identity changed is not closed", async () => {
  const processes = makeProcesses();
  const adapter = new CdpDotAdapter({
    target: TARGET,
    transport: makeTransport(),
    locks: makeLocks(),
    clock: makeClock(),
    processes,
    helper: { command: "cdp-helper" },
  });
  await adapter.bind({ scope: { principal: "p", account: "acc-1", session: "s" }, marker: "m" });
  const pid = processes.spawned[0].pid;
  processes.recycle(pid, "start-somebody-else"); // the pid was recycled
  const out = await adapter.close();
  assert.deepEqual(out.closed, [], "a recycled pid is not killed");
  assert.equal(out.skipped[0].reason, "process_identity_changed");
  assert.equal(processes.closed.length, 0);
});

// --------------------------------------------------------------- rule 7

test("the resource lock is taken before any navigation, focus or composer write", async () => {
  const log = [];
  const transport = makeTransport({ log });
  const locks = makeLocks(log);
  const adapter = new CdpDotAdapter({ target: TARGET, transport, locks, clock: makeClock() });
  await adapter.bind({ scope: { principal: "p", account: "acc-1", session: "s" }, marker: "m" });
  const out = await adapter.submit({ prompt: "hello" });
  assert.equal(out.sent, true);

  const acquire = `lock.acquire:${resourceLockKey(TARGET)}`;
  const nav = log.indexOf("navigate");
  const focus = log.indexOf("focusComposer");
  const type = log.indexOf("typeText");
  const enter = log.indexOf("pressEnter");
  assert.ok(nav >= 0 && focus >= 0 && type >= 0 && enter >= 0, "the whole path ran");
  assert.ok(log.indexOf(acquire) < nav, "navigation happens under the lock");
  assert.ok(log.lastIndexOf(acquire) < focus, "focus happens under the lock");
  assert.ok(focus < type && type < enter, "the composer is written before the send");
  assert.equal(locks.held.size, 0, "the lock is released again");
});

test("two nominal accounts that share one page share one lock", async () => {
  const locks = makeLocks();
  let second = null;
  let adapterB = null;
  const transportA = makeTransport({
    onFocus: async () => {
      second = await adapterB.submit({ prompt: "from b" });
    },
  });
  const adapterA = new CdpDotAdapter({
    target: { ...TARGET, accountId: "acc-1" },
    transport: transportA,
    locks,
    clock: makeClock(),
  });
  adapterB = new CdpDotAdapter({
    target: { ...TARGET, accountId: "acc-2" },
    transport: makeTransport({ state: { accountId: "acc-2" } }),
    locks,
    clock: makeClock(),
  });

  const outA = await adapterA.submit({ prompt: "from a" });
  assert.equal(outA.sent, true);
  assert.equal(second.sent, false, "the second account cannot drive the same page");
  assert.equal(second.code, CDP_CODE.lockBusy);
  assert.deepEqual(locks.requested, [resourceLockKey(TARGET), resourceLockKey(TARGET)]);
  assert.equal(locks.requested[0], locks.requested[1], "one page, one lock");
});

test("the resource lock key is the real page resource, not the nominal account", () => {
  assert.equal(
    resourceLockKey({ accountId: "acc-1", pageId: "page-9" }),
    resourceLockKey({ accountId: "acc-2", pageId: "page-9" }),
    "two accounts on one page share one lock",
  );
  assert.notEqual(
    resourceLockKey({ accountId: "acc-1", pageId: "page-9" }),
    resourceLockKey({ accountId: "acc-1", pageId: "page-8" }),
    "two pages do not share one lock",
  );
});

test("a send without a cross-process lock registry is refused", async () => {
  const transport = makeTransport();
  const adapter = new CdpDotAdapter({ target: TARGET, transport, clock: makeClock() });
  const out = await adapter.submit({ prompt: "hello" });
  assert.equal(out.sent, false);
  assert.equal(out.code, CDP_CODE.lockMissing);
  assert.equal(transport.names().includes("typeText"), false);
});

// --------------------------------------------------------------- rule 8

test("a terminal state comes from a validated sample set", async () => {
  const transport = makeTransport({
    messages: () => [
      { id: "m1", role: "assistant", text: "the answer", isTaskAnswer: true },
    ],
  });
  const adapter = new CdpDotAdapter({ target: TARGET, transport, locks: makeLocks(), clock: makeClock() });
  await adapter.submit({ prompt: "hello" });
  const first = await adapter.readResult({});
  assert.equal(first.status, "experimental", "one round is not a sample set");
  assert.equal(first.complete, false);
  const second = await adapter.readResult({});
  assert.equal(second.status, "completed");
  assert.equal(second.complete, true);
  assert.equal(second.result.text, "the answer");
  assert.equal(second.evidence.basis, "validated_sample_set");
  assert.equal(second.evidence.samples, 2);
});

test("an unchanged text never becomes a terminal state, however long it stays unchanged", async () => {
  const clock = makeClock(0);
  const transport = makeTransport({
    messages: () => [{ id: "m1", role: "assistant", text: "still typing", isTaskAnswer: false }],
  });
  const adapter = new CdpDotAdapter({ target: TARGET, transport, locks: makeLocks(), clock });
  await adapter.submit({ prompt: "hello" });
  for (let i = 0; i < 5; i++) {
    clock.advance(3000); // "the text did not change for 3 seconds" would fire here
    const out = await adapter.readResult({});
    assert.equal(out.status, "experimental");
    assert.equal(out.complete, false);
  }
});

test("a message that is not a task answer is never used as the terminal state", async () => {
  const transport = makeTransport({
    messages: () => [{ id: "other-1", role: "user", text: "unrelated message", isTaskAnswer: false }],
  });
  const adapter = new CdpDotAdapter({ target: TARGET, transport, locks: makeLocks(), clock: makeClock() });
  await adapter.submit({ prompt: "hello" });
  await adapter.readResult({});
  const out = await adapter.readResult({});
  assert.equal(out.status, "experimental");
  assert.equal(out.complete, false);
});

test("two task answers are not resolved by taking the latest one", async () => {
  const transport = makeTransport({
    messages: () => [
      { id: "a1", role: "assistant", text: "first", isTaskAnswer: true },
      { id: "a2", role: "assistant", text: "second", isTaskAnswer: true },
    ],
  });
  const adapter = new CdpDotAdapter({ target: TARGET, transport, locks: makeLocks(), clock: makeClock() });
  await adapter.submit({ prompt: "hello" });
  await adapter.readResult({});
  const out = await adapter.readResult({});
  assert.equal(out.status, "experimental", "an ambiguous view is not a terminal state");
  assert.equal(out.complete, false);
});

test("without a validated terminal state the adapter reports itself experimental and refuses to complete", async () => {
  const transport = makeTransport({ messages: () => [] });
  const adapter = new CdpDotAdapter({ target: TARGET, transport, locks: makeLocks(), clock: makeClock() });
  await adapter.submit({ prompt: "hello" });
  const out = await adapter.readResult({});
  assert.equal(out.experimental, true);
  assert.equal(out.complete, false);
  assert.equal(out.status, "experimental");
  assert.equal(out.code, CDP_CODE.experimental);
  assert.equal(out.result, null, "no result is handed out");
});

test("the same message id and text must show up in every round of the sample set", async () => {
  let round = 0;
  const transport = makeTransport({
    messages: () => {
      round += 1;
      return [{ id: round === 1 ? "m1" : "m2", role: "assistant", text: "the answer", isTaskAnswer: true }];
    },
  });
  const adapter = new CdpDotAdapter({ target: TARGET, transport, locks: makeLocks(), clock: makeClock() });
  await adapter.submit({ prompt: "hello" });
  await adapter.readResult({});
  const out = await adapter.readResult({});
  assert.equal(out.status, "experimental", "a moving target is not validated");
  assert.equal(out.complete, false);
});

// -------------------------------------------------------------- extras

test("cancel never claims a stop it cannot prove", async () => {
  const out = await adapterFor().cancel({ binding: { remote_id: "sess-1" } });
  assert.equal(out.remote_stopped, "unknown");
  assert.equal(out.evidence.reason, "cdp_path_exposes_no_cancel_operation");
});

test("the adapter needs neither a browser nor the network", () => {
  assert.equal(/from\s+["']node:(http|https|net|tls|dgram)["']/.test(SOURCE), false, "no network module");
  assert.equal(/\bfetch\s*\(/.test(SOURCE), false, "no network call");
  assert.equal(/document\.|window\./.test(SOURCE), false, "no DOM access");
});

test("every dependency is injected: the clock is the one the adapter uses", async () => {
  const clock = makeClock(9000);
  const adapter = new CdpDotAdapter({
    target: TARGET,
    transport: makeTransport({ state: { ui: { manualNewMessage: true, accountSwitched: false, navigated: false, mismatch: false } } }),
    locks: makeLocks(),
    clock,
  });
  await adapter.submit({ prompt: "hello" });
  assert.equal(adapter.frozen.at, 9000);
});
