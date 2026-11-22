// magpie-dot — the migration path and the restore quarantine (spec 1117 §28).
//
// The steps are driven with fakes: a fake old configuration, a fake old task
// list, a fake stop request and a throwaway Store. Nothing here touches the
// live data dir, Magpie or the old package.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { Store } from "../lib/store.mjs";
import { DotService } from "../providers/dots.mjs";
import { FakeDotAdapter } from "../providers/dots-fake.mjs";
import {
  MIGRATION_ORDER,
  bindNewPlugin,
  enterRestoreQuarantine,
  listOldUnfinishedTasks,
  reconcileRestoredJob,
  recordOldConfiguration,
  requestOldSendEntryStop,
  restoreQuarantineStatus,
  rollbackNotes,
  runMigration,
  singleSessionAcceptance,
} from "../lib/migrate.mjs";
import { tmpDir } from "./helpers.mjs";

const scopeOf = (session = "s1", principal = "p1", account = "a1") => ({ principal, account, session });

async function tempStore(t) {
  const dir = tmpDir("magpie-dot-migrate-");
  const store = await Store.open({ dir });
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store };
}

const OLD_CONFIG = {
  plugin: "magpie-cloud-agents",
  version: "0.2.0",
  data_dir: "C:/Users/fixture/.config/magpie-dot",
  dots: { taskTtlMinutes: 30, dot_token: "super-secret-token" },
  dotsApp: { reattachPorts: [9222] },
};

const OLD_ACCOUNTS = [
  { account_id: "acct-1", principal_id: "local", label: "personal Dot", sessions: ["s1"] },
  { account_id: "acct-2", principal_id: "local", label: "work Dot", sessions: [] },
];

const OLD_TASKS = [
  { id: "old-1", state: "running", account_id: "acct-1", session_id: "s1", remote_task_id: "dot-1" },
  { id: "old-2", state: "queued", account_id: "acct-1", session_id: "s1" },
  { id: "old-3", state: "completed", account_id: "acct-1", session_id: "s1" },
];

test("§28 the migration runs in the order of the spec", async (t) => {
  const { store } = await tempStore(t);
  const calls = [];
  const result = await runMigration({
    store,
    oldConfig: OLD_CONFIG,
    accounts: OLD_ACCOUNTS,
    oldTasks: OLD_TASKS,
    requestStop: async () => {
      calls.push("stop");
      return { stoppable: true, stopped: true, verified: true, receipt: { stopped: true }, evidence: { endpoint: "old broker control" } };
    },
    scope: scopeOf("s1", "local", "acct-1"),
    account: "acct-1",
    remoteTaskId: "dot-task-42",
    evidence: { mode: "manual", verified_by: "operator" },
    acceptance: [
      { name: "submit_accepted", ok: true },
      { name: "result_committed", ok: true },
    ],
  });

  assert.equal(result.order, MIGRATION_ORDER);
  assert.deepEqual(result.executed, MIGRATION_ORDER);
  assert.equal(result.safe_to_continue, true);
  assert.deepEqual(calls, ["stop"]);

  // the record holds the old configuration and the account ownership
  assert.equal(result.record.old.config.dots.dot_token, "[redacted]");
  assert.equal(result.record.old.accounts.length, 2);
  assert.equal(result.record.old.accounts[0].owner, "old_plugin");
  assert.equal(result.record.new.modifies_magpie, false);
  assert.ok(!JSON.stringify(result.record).includes("super-secret-token"));

  // the old unfinished tasks are listed, the finished ones are not
  assert.equal(result.unfinished.count, 2);
  assert.deepEqual(result.unfinished.items.map((item) => item.id), ["old-1", "old-2"]);

  // the binding is explicit and lives in the store
  assert.equal(result.binding.remote_task_id, "dot-task-42");
  assert.equal(result.binding.state, "verified");
  const bindings = store.all("SELECT * FROM bindings");
  assert.equal(bindings.length, 1);
  assert.equal(bindings[0].remote_id, "dot-task-42");
  assert.equal(bindings[0].evidence_version, "migration-manual-v1");

  // the acceptance record
  assert.equal(result.acceptance.accepted, true);
  assert.equal(result.acceptance.checks.length, 2);

  // the operator steps and the rollback notes travel with the record
  assert.deepEqual(result.operator_steps.map((step) => step.id), MIGRATION_ORDER);
  assert.equal(result.rollback.steps.length, 4);

  // the record is persisted
  const stored = store.get("SELECT value FROM meta WHERE key='migration_record'");
  assert.ok(stored);
  assert.equal(JSON.parse(stored.value).old.plugin, "magpie-cloud-agents");
});

test("§28 the migration is not safe to continue when the old entry cannot be stopped", async (t) => {
  const { store } = await tempStore(t);
  let bindAttempts = 0;
  const result = await runMigration({
    store,
    oldConfig: OLD_CONFIG,
    accounts: OLD_ACCOUNTS,
    oldTasks: OLD_TASKS,
    requestStop: async () => {
      // the old seven-in-one package has no switch of its own for the Dot
      return { stoppable: false, stopped: false, reason: "the old package has no per-Dot switch" };
    },
    scope: scopeOf("s1", "local", "acct-1"),
    account: "acct-1",
    remoteTaskId: "dot-task-42",
    evidence: { mode: "manual" },
    acceptance: [{ name: "submit_accepted", ok: true }],
    onBind: () => { bindAttempts += 1; },
  });

  assert.equal(result.safe_to_continue, false);
  assert.deepEqual(result.executed, ["record", "drain", "stop"]);
  assert.equal(result.binding, null);
  assert.equal(result.acceptance, null);
  assert.equal(bindAttempts, 0);
  assert.equal(result.stop.stoppable, false);
  assert.equal(result.stop.verified, false);
  assert.match(result.stop.reason, /per-Dot switch/);
  assert.equal(result.stop.modifies_magpie, false);
  assert.equal(result.stop.other_providers, "untouched");
  assert.match(result.record.notes.join(" "), /not safe to continue/);

  // nothing was bound: the new plugin never claims the old entry is disabled
  assert.equal(store.all("SELECT * FROM bindings").length, 0);
  assert.equal(store.all("SELECT * FROM jobs").length, 0);
});

test("§28 a failing stop request blocks the migration too", async (t) => {
  const { store } = await tempStore(t);
  const result = await runMigration({
    store,
    oldConfig: OLD_CONFIG,
    accounts: OLD_ACCOUNTS,
    oldTasks: [],
    requestStop: async () => { throw new Error("the old broker did not answer"); },
    scope: scopeOf("s1", "local", "acct-1"),
    account: "acct-1",
    remoteTaskId: "dot-task-42",
    evidence: { mode: "manual" },
  });
  assert.equal(result.safe_to_continue, false);
  assert.deepEqual(result.executed, ["record", "drain", "stop"]);
  assert.match(result.stop.reason, /did not answer/);
  assert.equal(store.all("SELECT * FROM bindings").length, 0);
});

test("§28 the rollback notes say stop intake, export, never replay, snapshot with WAL", () => {
  const notes = rollbackNotes({ unfinished: { count: 3 } });
  const rules = Object.fromEntries(notes.steps.map((step) => [step.id, step.rule]));

  assert.match(rules.stop_intake, /stop the new intake/i);
  assert.match(rules.export_unfinished, /export the unfinished job list/i);
  assert.match(rules.no_replay, /never replay already sent tasks to the old plugin/i);
  assert.match(rules.ownership, /ownership/i);

  assert.match(notes.backup.rule, /consistent snapshot/i);
  assert.match(notes.backup.rule, /WAL/);
  assert.ok(notes.backup.methods.some((method) => method.includes("VACUUM INTO")));
  assert.ok(notes.forbidden.includes("copy only the main database file"));
  assert.equal(notes.unfinished_count, 3);
});

test("§28 a binding is never inferred from a title, a timestamp or the newest task", async (t) => {
  const { store } = await tempStore(t);
  assert.throws(
    () => bindNewPlugin({ store, scope: scopeOf("s1", "local", "acct-1"), account: "acct-1", remoteTaskId: "", evidence: { mode: "manual" } }),
    (err) => err.code === "binding_not_explicit",
  );
  assert.throws(
    () => bindNewPlugin({ store, scope: scopeOf("s1", "local", "acct-1"), account: "acct-1", remoteTaskId: "dot-1", evidence: { mode: "manual", inferred_from: "title" } }),
    (err) => err.code === "binding_not_explicit",
  );
  assert.throws(
    () => bindNewPlugin({ store, scope: scopeOf("s1", "local", "acct-1"), account: "acct-1", remoteTaskId: "dot-1", evidence: {} }),
    (err) => err.code === "binding_not_explicit",
  );
  assert.equal(store.all("SELECT * FROM bindings").length, 0);
});

test("§28 the single-session acceptance only passes when every check passed", () => {
  const binding = { id: "bind_1", epoch: 1, state: "verified", remote_id: "dot-1" };
  const good = singleSessionAcceptance({
    scope: scopeOf("s1", "local", "acct-1"),
    binding,
    checks: [{ name: "submit_accepted", ok: true }, { name: "result_committed", ok: true }],
  });
  assert.equal(good.accepted, true);

  const bad = singleSessionAcceptance({
    scope: scopeOf("s1", "local", "acct-1"),
    binding,
    checks: [{ name: "submit_accepted", ok: true }, { name: "result_committed", ok: false }],
  });
  assert.equal(bad.accepted, false);
  assert.match(bad.next_action, /do not switch|does not switch/i);
});

test("§28 the old unfinished task list only lists what is not finished", () => {
  const list = listOldUnfinishedTasks({ tasks: OLD_TASKS });
  assert.equal(list.count, 2);
  assert.deepEqual(list.by_state, { running: 1, queued: 1 });
  assert.equal(list.items[0].remote_task_id, "dot-1");
});

test("§28 the restore quarantine invalidates the old epoch and blocks the restored queue", async (t) => {
  const { store } = await tempStore(t);
  const service = new DotService({ store, adapter: new FakeDotAdapter() });

  const scopeA = scopeOf("s1", "p1", "a1");
  const scopeB = scopeOf("s2", "p1", "a1");

  // a scope with a claimed task (a live lease) and a scope with a queued task
  service.submit({ scope: scopeA, idempotency_key: "k1", messages: [{ role: "user", content: "one" }] });
  const claimed = service.claimNextJob();
  assert.equal(claimed.state, "dispatching");
  const oldAttempt = claimed.attempt;
  const oldGeneration = claimed.lease_generation;
  const oldEpoch = store.get("SELECT * FROM sessions WHERE scope=?", "p1|a1|s1").epoch;

  service.submit({ scope: scopeB, idempotency_key: "k2", messages: [{ role: "user", content: "two" }] });
  const queued = store.get("SELECT * FROM jobs WHERE scope=? AND state='queued'", "p1|a1|s2");
  assert.ok(queued);

  // a verified binding for the claimed scope and a credential of before the restore
  store.run(
    "INSERT INTO bindings(id, scope, epoch, adapter, remote_kind, remote_id, binding_version, state, capabilities, evidence_version, verified_at, resource_state, created_at, updated_at) VALUES('bind_old','p1|a1|s1',?,'native','dot_subtask','dot-old',1,'verified','{}','manual-v1',?,'idle',?,?)",
    oldEpoch, Date.now(), Date.now(), Date.now(),
  );
  const credential = service.issueCredential(scopeA);
  assert.ok(service.credentialFor(credential.token));

  const oldIncarnation = store.incarnation;
  const quarantine = enterRestoreQuarantine({ store, restoredFrom: "backup.db" });

  // a new random incarnation
  assert.notEqual(quarantine.incarnation, oldIncarnation);
  assert.equal(store.get("SELECT value FROM meta WHERE key='incarnation'").value, quarantine.incarnation);

  // a new binding epoch: the epoch of the backup is gone
  const session = store.get("SELECT * FROM sessions WHERE scope=?", "p1|a1|s1");
  assert.equal(session.epoch, oldEpoch + 1);

  // the binding of the backup is quarantined
  const binding = store.get("SELECT * FROM bindings WHERE id='bind_old'");
  assert.equal(binding.state, "quarantined");
  assert.equal(binding.freeze_reason, "restore_quarantine");

  // the restored queue is not schedulable
  const restoredJob = store.get("SELECT * FROM jobs WHERE id=?", queued.id);
  assert.notEqual(restoredJob.state, "queued");
  assert.equal(restoredJob.error_code, "restore_quarantine");
  assert.equal(service.claimNextJob(), null);

  // the lease of before the restore does not work any more
  const quarantined = store.get("SELECT * FROM jobs WHERE id=?", claimed.id);
  assert.equal(quarantined.lease_generation, oldGeneration + 1);
  assert.throws(
    () => service.assertLease(quarantined, oldAttempt, oldGeneration),
    (err) => err.code === "lease_invalid",
  );

  // the claim credential of before the restore does not work any more
  assert.equal(service.credentialFor(credential.token), null);

  // the quarantine says what still has to be reconciled
  const status = restoreQuarantineStatus(store);
  assert.equal(status.state, "restore_quarantine");
  assert.equal(status.pending_count, 2);
  assert.equal(status.schedulable, false);
});

test("§28 a restored task only runs again after it is reconciled one by one", async (t) => {
  const { store } = await tempStore(t);
  const service = new DotService({ store, adapter: new FakeDotAdapter() });
  const scope = scopeOf("s2", "p1", "a1");

  service.submit({ scope, idempotency_key: "k2", messages: [{ role: "user", content: "two" }] });
  const sent = service.claimNextJob();
  assert.equal(sent.state, "dispatching");
  const job = store.get("SELECT * FROM jobs WHERE id=?", sent.id);
  enterRestoreQuarantine({ store });

  // a task that was sent before the restore is not resent blindly
  const refused = await reconcileRestoredJob({
    store,
    jobId: job.id,
    resolution: "not_sent_resend",
    inspectRemote: async () => ({ status: "unknown" }),
  });
  assert.equal(refused.reconciled, false);
  assert.equal(store.get("SELECT * FROM jobs WHERE id=?", job.id).state, "uncertain");

  // the remote proves that nothing exists: the task may run again, with a new
  // lease generation and on the new epoch
  const done = await reconcileRestoredJob({
    store,
    jobId: job.id,
    resolution: "not_sent_resend",
    inspectRemote: async () => ({ status: "not_found" }),
  });
  assert.equal(done.reconciled, true);
  assert.equal(done.state, "queued");
  const requeued = store.get("SELECT * FROM jobs WHERE id=?", job.id);
  assert.equal(requeued.state, "queued");
  assert.equal(requeued.epoch, 2);
  assert.ok(requeued.lease_generation > 0);

  // now it is schedulable again
  const reclaimed = service.claimNextJob();
  assert.ok(reclaimed);
  assert.equal(reclaimed.id, job.id);
  assert.equal(reclaimed.lease_generation, requeued.lease_generation + 1);
});

test("§28 a restored backup enters the quarantine: a new incarnation, a new epoch, dead credentials", async (t) => {
  const dir = tmpDir("magpie-dot-migrate-src-");
  const store = await Store.open({ dir });
  const service = new DotService({ store, adapter: new FakeDotAdapter() });
  const scope = scopeOf("s1", "p1", "a1");

  service.submit({ scope, idempotency_key: "k1", messages: [{ role: "user", content: "one" }] });
  const credential = service.issueCredential(scope);
  const oldIncarnation = store.incarnation;

  // a consistent snapshot: VACUUM INTO folds the WAL into the copy
  const restoreDir = tmpDir("magpie-dot-migrate-restore-");
  const snapshot = path.join(restoreDir, "magpie-dot.db");
  store.exec(`VACUUM INTO '${snapshot.replace(/\\/g, "/")}'`);

  // the operator replaces the data dir with the backup and starts again
  const restored = await Store.open({ dir: restoreDir });
  const restoredService = new DotService({ store: restored, adapter: new FakeDotAdapter() });
  t.after(() => {
    restored.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(restoreDir, { recursive: true, force: true });
  });

  // the backup still carries the claim credential of before the restore
  assert.ok(restoredService.credentialFor(credential.token));

  const quarantine = enterRestoreQuarantine({ store: restored, restoredFrom: snapshot });

  // a NEW random incarnation: the old one is not reused
  assert.notEqual(quarantine.incarnation, oldIncarnation);
  assert.equal(restored.get("SELECT value FROM meta WHERE key='incarnation'").value, quarantine.incarnation);

  // a NEW binding epoch
  const session = restored.get("SELECT * FROM sessions WHERE scope=?", "p1|a1|s1");
  assert.equal(session.epoch, 2);

  // the claim credential of before the restore does not work any more
  assert.equal(restoredService.credentialFor(credential.token), null);

  // the restored queue is not a ready-to-schedule recovery point
  const job = restored.get("SELECT * FROM jobs WHERE scope=?", "p1|a1|s1");
  assert.equal(job.state, "uncertain");
  assert.equal(job.error_code, "restore_quarantine");
  assert.equal(restoredService.claimNextJob(), null);
});

test("§28 the restore record and the old configuration record are separate facts", async (t) => {
  const { store } = await tempStore(t);
  const record = recordOldConfiguration({ store, oldConfig: OLD_CONFIG, accounts: OLD_ACCOUNTS });
  assert.equal(record.old.accounts[0].account_id, "acct-1");
  assert.equal(record.old.accounts[1].owner, "old_plugin");
  assert.equal(record.old.accounts[0].migrated_to, null);
  assert.deepEqual(record.redacted_keys, ["dots.dot_token"]);
});
