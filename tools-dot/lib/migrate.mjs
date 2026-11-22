// magpie-dot — the migration path away from the old seven-in-one plugin, and
// the restore quarantine (spec 1117 §28).
//
// Every step here is a pure function of injected inputs: the old configuration,
// the old task list, the stop request and the store. This file never talks to
// Magpie, to the old plugin or to the network; the operator supplies the
// boundary (the "requestStop" function) and this module records exactly what
// the boundary did — including "it could not".
import { randomUUID } from "node:crypto";

import { fail } from "./errors.mjs";
import { digest } from "./store.mjs";
import { normalizeScope, scopeKey } from "./transcript.mjs";

/** The order the migration follows (spec 1117 §28). */
export const MIGRATION_ORDER = ["record", "drain", "stop", "bind", "acceptance", "callers"];

/** A job in one of these states is finished; the rest is "unfinished". */
export const TERMINAL_JOB_STATES = ["completed", "failed", "cancelled", "canceled"];

/** Keys whose value never goes into a record (spec 1117 §29: no tokens in logs). */
const SECRET_KEY = /(token|secret|password|passwd|cookie|credential|api[-_]?key|authorization|private[-_]?key)/i;

const clock = (now) => (typeof now === "function" ? now() : typeof now === "number" ? now : Date.now());

/**
 * Copy a configuration without its secrets. The keys stay, the values do not:
 * the operator can still see that a token existed.
 */
export function redactConfig(value, path = "", found = []) {
  if (Array.isArray(value)) return value.map((item, i) => redactConfig(item, `${path}[${i}]`, found));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEY.test(key)) {
        out[key] = "[redacted]";
        found.push(path ? `${path}.${key}` : key);
        continue;
      }
      out[key] = redactConfig(item, path ? `${path}.${key}` : key, found);
    }
    return out;
  }
  return value;
}

// ---------------------------------------------------------------- step 1: record

/** Persist the migration record in the store's meta table. */
export function saveMigrationRecord(store, record) {
  store.run(
    "INSERT INTO meta(key,value) VALUES('migration_record',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    JSON.stringify(record),
  );
  return record;
}

/**
 * Step 1 — record the old plugin configuration and the account ownership.
 * The old configuration is redacted; the ownership says which account belongs
 * to the old plugin and that it has not been handed over yet.
 */
export function recordOldConfiguration({ store, oldConfig = {}, accounts = [], now = Date.now, id } = {}) {
  const at = clock(now);
  const redactedKeys = [];
  const config = redactConfig(oldConfig ?? {}, "", redactedKeys);
  const ownership = (Array.isArray(accounts) ? accounts : []).map((account) => ({
    account_id: String(account?.account_id ?? account?.account ?? "").trim(),
    principal_id: account?.principal_id ?? account?.principal ?? null,
    label: account?.label ?? null,
    sessions: Array.isArray(account?.sessions) ? account.sessions.map(String) : [],
    owner: "old_plugin",
    migrated_to: null,
  }));
  const record = {
    id: id ?? `mig_${randomUUID()}`,
    spec: "1117 \u00a728",
    created_at: at,
    old: {
      plugin: oldConfig?.plugin ?? oldConfig?.name ?? "magpie-cloud-agents",
      version: oldConfig?.version ?? null,
      data_dir: oldConfig?.data_dir ?? oldConfig?.home ?? null,
      config,
      accounts: ownership,
    },
    new: {
      plugin: "magpie-dot",
      data_dir: oldConfig?.new_data_dir ?? null,
      reuses_old_data_dir: false,
      reuses_old_credentials: false,
      registers_old_provider_id: false,
      modifies_magpie: false,
    },
    redacted_keys: redactedKeys,
    steps: [],
    notes: [],
    safe_to_continue: false,
  };
  if (store) saveMigrationRecord(store, record);
  return record;
}

// -------------------------------------------------------------- step 2: drain

/**
 * Step 2 — list the old Dot tasks that are not finished yet, so they can be
 * waited for or handled before the new send entry starts.
 */
export function listOldUnfinishedTasks({ tasks, terminalStates = TERMINAL_JOB_STATES } = {}) {
  const raw = typeof tasks === "function" ? tasks() : tasks;
  const rows = Array.isArray(raw) ? raw : [];
  const items = [];
  for (const task of rows) {
    const state = String(task?.state ?? task?.status ?? "unknown");
    if (terminalStates.includes(state)) continue;
    items.push({
      id: task?.id ?? task?.job_id ?? null,
      state,
      account_id: task?.account_id ?? task?.account ?? null,
      session_id: task?.session_id ?? task?.session ?? null,
      remote_task_id: task?.remote_task_id ?? task?.remote_id ?? null,
      created_at: task?.created_at ?? null,
      lease_generation: task?.lease_generation ?? null,
    });
  }
  const by_state = {};
  for (const item of items) by_state[item.state] = (by_state[item.state] ?? 0) + 1;
  return { count: items.length, items, by_state, terminal_states: terminalStates };
}

// --------------------------------------------------------------- step 3: stop

/**
 * Step 3 — request the stop of the old Dot send entry.
 *
 * The migration does not modify Magpie and does not claim the old entry is
 * disabled: it reports exactly what the injected stop path did, and when the
 * old package cannot stop its Dot entry on its own the migration is marked
 * "not safe to continue".
 */
export async function requestOldSendEntryStop({ requestStop, now = Date.now } = {}) {
  const at = clock(now);
  const base = {
    requested_at: at,
    scope_of_stop: "dot_send_entry_only",
    other_providers: "untouched",
    modifies_magpie: false,
    receipt: null,
    evidence: {},
  };
  if (typeof requestStop !== "function") {
    return {
      ...base,
      requested: false,
      stoppable: false,
      stopped: false,
      verified: false,
      safe_to_continue: false,
      reason: "the old package cannot stop its Dot send entry on its own: no stop path was given",
      note: "add a minimal switch to the old community plugin (a separate delivery) or stop the migration",
    };
  }
  let outcome;
  try {
    outcome = await requestStop();
  } catch (err) {
    return {
      ...base,
      requested: true,
      stoppable: true,
      stopped: false,
      verified: false,
      safe_to_continue: false,
      reason: `the stop request failed: ${err?.message ?? String(err)}`,
      note: "the old entry is not proven to be disabled: the migration must not continue",
    };
  }
  const stoppable = outcome?.stoppable !== false;
  const stopped = outcome?.stopped === true;
  const verified = outcome?.verified === true || outcome?.receipt?.stopped === true;
  const safe = stoppable && stopped && verified;
  return {
    ...base,
    requested: true,
    stoppable,
    stopped,
    verified,
    safe_to_continue: safe,
    receipt: outcome?.receipt ?? null,
    evidence: outcome?.evidence ?? {},
    reason: outcome?.reason ?? (safe ? null : "the old send entry did not prove that it stopped"),
    note: safe ? null : "the old entry is not proven to be disabled: the migration must not continue",
  };
}

// --------------------------------------------------------------- step 4: bind

/**
 * Step 4 — bind the new plugin to an explicit account and an explicit remote
 * task. Nothing is inferred: a title, a timestamp or "the newest task" is
 * refused, and the binding is only "verified" with an explicit evidence mode.
 */
export function bindNewPlugin({
  store,
  scope,
  account,
  remoteTaskId,
  remoteKind = "dot_subtask",
  evidence = {},
  now = Date.now,
} = {}) {
  const at = clock(now);
  const s = normalizeScope(scope);
  const accountId = typeof account === "string" ? account.trim() : "";
  if (!accountId) {
    throw fail("binding_not_explicit", "the account must be named explicitly", { field: "account" });
  }
  if (accountId !== s.account) {
    throw fail("binding_scope_mismatch", "the binding account must be the account of the scope", {
      account: accountId,
      scope_account: s.account,
    });
  }
  if (evidence?.inferred_from) {
    throw fail(
      "binding_not_explicit",
      "a binding is never inferred from a title, a timestamp or the newest task",
      { field: "inferred_from", inferred_from: evidence.inferred_from },
    );
  }
  const task = typeof remoteTaskId === "string" ? remoteTaskId.trim() : "";
  if (!task) {
    throw fail("binding_not_explicit", "the remote task must be named explicitly", { field: "remote_task_id" });
  }
  const mode = String(evidence?.mode ?? "").trim();
  if (!["native_receipt", "manual"].includes(mode)) {
    throw fail(
      "binding_not_explicit",
      "the binding needs an explicit evidence mode: native_receipt or manual",
      { field: "evidence.mode", mode: mode || null },
    );
  }
  const key = scopeKey(s);
  return store.tx(() => {
    let session = store.get("SELECT * FROM sessions WHERE scope=?", key);
    if (!session) {
      store.run(
        "INSERT INTO sessions(scope, principal, account, session_id, epoch, revision, created_at, updated_at) VALUES(?,?,?,?,1,1,?,?)",
        key, s.principal, s.account, s.session, at, at,
      );
      session = store.get("SELECT * FROM sessions WHERE scope=?", key);
    }
    const epoch = session.epoch;
    const existing = store.get("SELECT * FROM bindings WHERE scope=? AND epoch=?", key, epoch);
    let bindingId = existing?.id ?? `bind_${randomUUID()}`;
    const capabilities = JSON.stringify(evidence?.capabilities ?? {});
    const evidenceVersion = `migration-${mode}-v1`;
    if (existing) {
      store.run(
        "UPDATE bindings SET adapter='native', remote_kind=?, remote_id=?, native_task_id=?, binding_version=binding_version+1, state='verified', capabilities=?, evidence_version=?, verified_at=?, freeze_reason=NULL, resource_state='idle', updated_at=? WHERE id=?",
        remoteKind, task, task, capabilities, evidenceVersion, at, at, existing.id,
      );
    } else {
      store.run(
        "INSERT INTO bindings(id, scope, epoch, adapter, remote_kind, remote_id, native_task_id, binding_version, state, capabilities, evidence_version, verified_at, resource_state, created_at, updated_at) VALUES(?,?,?,'native',?,?,?,1,'verified',?,?,?,'idle',?,?)",
        bindingId, key, epoch, remoteKind, task, task, capabilities, evidenceVersion, at, at, at,
      );
    }
    store.run(
      "INSERT INTO events(binding_id, scope, before_state, after_state, reason, evidence_digest, at) VALUES(?,?,?,?,?,?,?)",
      bindingId, key, existing ? existing.state : "unbound", "verified", "migration binding",
      digest(JSON.stringify({ task, mode, by: evidence?.verified_by ?? null })), at,
    );
    const binding = store.get("SELECT * FROM bindings WHERE id=?", bindingId);
    return {
      binding_id: binding.id,
      scope: key,
      account: s.account,
      epoch: binding.epoch,
      state: binding.state,
      remote_kind: binding.remote_kind,
      remote_task_id: binding.remote_id,
      evidence_mode: mode,
      evidence_version: binding.evidence_version,
      binding_version: binding.binding_version,
      verified_at: binding.verified_at,
    };
  });
}

// -------------------------------------------------------- step 5: acceptance

/**
 * Step 5 — the single-session acceptance record: one session, one submission,
 * one committed result. It only passes when every check passed and the binding
 * is verified.
 */
export function singleSessionAcceptance({ scope, binding, checks = [], now = Date.now } = {}) {
  const at = clock(now);
  const s = normalizeScope(scope);
  const list = (Array.isArray(checks) ? checks : []).map((check) => ({
    name: String(check?.name ?? "check"),
    ok: check?.ok === true,
    detail: check?.detail ?? null,
  }));
  const bindingId = binding?.id ?? binding?.binding_id ?? null;
  const accepted = list.length > 0 && list.every((check) => check.ok) && binding?.state === "verified";
  return {
    spec: "1117 \u00a728",
    scope: s,
    scope_key: scopeKey(s),
    binding_id: bindingId,
    epoch: binding?.epoch ?? null,
    remote_task_id: binding?.remote_id ?? binding?.remote_task_id ?? null,
    checks: list,
    accepted,
    at,
    next_action: accepted
      ? "the callers may switch to the new task tool"
      : "the single-session acceptance did not pass: the callers do not switch",
  };
}

// ------------------------------------------------- step 6: operator guidance

/** The operator's checklist, in the order of the spec. */
export function operatorMigrationSteps({ unfinished = null } = {}) {
  const count = unfinished?.count ?? 0;
  return [
    {
      order: 1,
      id: "record",
      title: "Record the old configuration and the account ownership",
      detail: "the record holds the redacted old configuration, the accounts and their owner; it never holds a token",
    },
    {
      order: 2,
      id: "drain",
      title: "Wait for or handle the old unfinished Dot tasks",
      detail: `${count} unfinished task(s) are listed in the record; settle them before the new send entry starts`,
    },
    {
      order: 3,
      id: "stop",
      title: "Stop the old Dot send entry",
      detail: "the receipt is in the record; without a proof that the entry stopped the migration stops here",
    },
    {
      order: 4,
      id: "bind",
      title: "Bind the new plugin to an explicit account and an explicit remote task",
      detail: "the account and the remote task are named by the operator; nothing is inferred from a title or a timestamp",
    },
    {
      order: 5,
      id: "acceptance",
      title: "Single-session acceptance",
      detail: "one session, one submission, one committed result",
    },
    {
      order: 6,
      id: "callers",
      title: "Callers switch to the new task tool",
      detail: "the old tool and the old model alias stay off; the same request is never handled by both",
    },
  ];
}

/** What the operator does when the migration has to be undone. */
export function rollbackNotes({ unfinished = null } = {}) {
  return {
    steps: [
      {
        id: "stop_intake",
        rule: "stop the new intake first: no new work is accepted while the rollback runs",
      },
      {
        id: "export_unfinished",
        rule: "export the unfinished job list before anything else changes",
      },
      {
        id: "no_replay",
        rule: "never replay already sent tasks to the old plugin: the remote already has them",
      },
      {
        id: "ownership",
        rule: "before the old plugin is restored, confirm the resource ownership and the remote state",
      },
    ],
    backup: {
      rule: "back up with a consistent snapshot that includes the WAL: copying only the main database file is not a backup",
      methods: [
        "VACUUM INTO 'backup.db' (a consistent snapshot of the live database)",
        "or copy magpie-dot.db, magpie-dot.db-wal and magpie-dot.db-shm together while no write is in flight",
      ],
    },
    forbidden: [
      "copy only the main database file",
      "replay a task that was already sent to the old plugin",
      "run the old and the new send entry at the same time",
    ],
    unfinished_count: unfinished?.count ?? 0,
  };
}

// --------------------------------------------------------- the whole migration

/**
 * Run the migration in the order of the spec. The steps that need the outside
 * world (the old configuration, the old task list, the stop request) are
 * injected; the rest only touch the store.
 */
export async function runMigration({
  store,
  oldConfig = {},
  accounts = [],
  oldTasks = [],
  requestStop,
  scope,
  account,
  remoteTaskId,
  remoteKind,
  evidence = {},
  acceptance = [],
  now = Date.now,
} = {}) {
  const record = recordOldConfiguration({ store, oldConfig, accounts, now });
  const executed = [];
  const steps = [];
  const mark = (id, status, detail) => {
    const at = clock(now);
    executed.push(id);
    const step = { id, status, at, detail };
    steps.push(step);
    record.steps.push(step);
  };

  mark("record", "done", "the old configuration and the account ownership are recorded");
  const unfinished = listOldUnfinishedTasks({ tasks: oldTasks });
  mark("drain", "listed", `${unfinished.count} old Dot task(s) are listed; wait for or handle them`);

  const stop = await requestOldSendEntryStop({ requestStop, now });
  mark(
    "stop",
    stop.safe_to_continue ? "done" : "blocked",
    stop.safe_to_continue
      ? "the old send entry proved that it stopped"
      : stop.reason ?? "the old send entry is not proven to be stopped",
  );

  let binding = null;
  let acceptanceRecord = null;
  if (stop.safe_to_continue) {
    binding = bindNewPlugin({ store, scope, account, remoteTaskId, remoteKind, evidence, now });
    mark("bind", "done", `bound to ${binding.remote_task_id} (${binding.evidence_mode})`);
    acceptanceRecord = singleSessionAcceptance({ scope, binding, checks: acceptance, now });
    mark(
      "acceptance",
      acceptanceRecord.accepted ? "done" : "failed",
      acceptanceRecord.accepted
        ? "the single session works end to end"
        : acceptanceRecord.next_action,
    );
    mark(
      "callers",
      acceptanceRecord.accepted ? "ready" : "blocked",
      acceptanceRecord.accepted
        ? "the callers may switch to the new task tool"
        : "the callers keep the old tool until the acceptance passes",
    );
  } else {
    record.notes.push(
      "the migration is not safe to continue: the old Dot send entry was not proven to be stopped",
    );
  }

  record.unfinished = unfinished;
  record.stop = stop;
  record.binding = binding;
  record.acceptance = acceptanceRecord;
  record.safe_to_continue = stop.safe_to_continue;
  record.operator_steps = operatorMigrationSteps({ unfinished });
  record.rollback = rollbackNotes({ unfinished });
  record.order = MIGRATION_ORDER;
  if (store) saveMigrationRecord(store, record);

  return {
    order: MIGRATION_ORDER,
    executed,
    steps,
    record,
    safe_to_continue: stop.safe_to_continue,
    unfinished,
    stop,
    binding,
    acceptance: acceptanceRecord,
    operator_steps: record.operator_steps,
    rollback: record.rollback,
  };
}

// ------------------------------------------------------- the restore quarantine

/**
 * A supported restore always ends in the quarantine (spec 1117 §28).
 *
 * The restored database gets a NEW random incarnation and a NEW binding epoch,
 * so the claim credentials of before the restore stop working. Every job that
 * came out of the backup is not schedulable until it is reconciled one by one:
 * a restored state is never a ready-to-schedule recovery point.
 */
export function enterRestoreQuarantine({
  store,
  reason = "the database was restored from a backup",
  restoredFrom = null,
  now = Date.now,
} = {}) {
  const at = clock(now);
  const previous = store.get("SELECT value FROM meta WHERE key='incarnation'")?.value ?? null;
  const incarnation = randomUUID();
  const outcome = store.tx(() => {
    store.run(
      "INSERT INTO meta(key,value) VALUES('incarnation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      incarnation,
    );
    // A new binding epoch: the bindings of the backup belong to an epoch that
    // no longer exists.
    const sessions = store.all("SELECT scope, epoch FROM sessions");
    for (const session of sessions) {
      store.run(
        "UPDATE sessions SET epoch=epoch+1, revision=revision+1, updated_at=? WHERE scope=?",
        at, session.scope,
      );
    }
    store.run(
      "UPDATE bindings SET state='quarantined', freeze_reason='restore_quarantine', resource_state='blocked', updated_at=? WHERE state<>'quarantined'",
      at,
    );
    // Nothing from the backup is schedulable: the queue is emptied into the
    // uncertain state and the lease generations are invalidated.
    const jobs = store.all(
      "SELECT id, scope, epoch, state, attempt, lease_generation, remote_id FROM jobs WHERE state NOT IN ('completed','failed','cancelled','canceled')",
    );
    for (const job of jobs) {
      store.run(
        "UPDATE jobs SET state='uncertain', error_code='restore_quarantine', error_detail=?, next_action=?, lease_generation=lease_generation+1, lease_expires_at=NULL, updated_at=? WHERE id=?",
        reason,
        "reconcile this task one by one with the remote before it is sent again",
        at, job.id,
      );
    }
    // The claim credentials of before the restore stop working.
    store.run("UPDATE credentials SET revoked_at=? WHERE revoked_at IS NULL", at);
    store.run(
      "INSERT INTO events(scope, before_state, after_state, reason, at) VALUES(NULL,'restored','quarantined','restore_quarantine',?)",
      at,
    );
    return { sessions, jobs };
  });
  store.incarnation = incarnation;
  return {
    state: "restore_quarantine",
    incarnation,
    previous_incarnation: previous,
    binding_epoch_rotated: outcome.sessions.map((session) => ({
      scope: session.scope,
      previous_epoch: session.epoch,
      epoch: session.epoch + 1,
    })),
    quarantined_jobs: outcome.jobs.map((job) => ({
      job_id: job.id,
      scope: job.scope,
      previous_state: job.state,
      previous_lease_generation: job.lease_generation,
      lease_generation: job.lease_generation + 1,
      was_sent: job.attempt > 0 || !!job.remote_id,
    })),
    revoked_credentials: true,
    schedulable: false,
    reason,
    restored_from: restoredFrom,
    at,
    next_action:
      "reconcile every restored task one by one; a restored state is never a ready-to-schedule recovery point",
  };
}

/**
 * Reconcile one restored task. The task leaves the quarantine only when the
 * remote proves what happened to it; a task that may have been sent is never
 * resent blindly.
 */
export async function reconcileRestoredJob({ store, jobId, resolution, inspectRemote, now = Date.now } = {}) {
  const at = clock(now);
  const job = store.get("SELECT * FROM jobs WHERE id=?", jobId);
  if (!job) throw fail("job_not_found", "no such job", { job_id: jobId }, 404);
  if (job.error_code !== "restore_quarantine") {
    throw fail("not_quarantined", "this task is not in the restore quarantine", {
      job_id: jobId,
      state: job.state,
    }, 409);
  }
  const choice = String(resolution ?? "").trim();
  if (!["remote_completed", "remote_failed", "not_sent_resend"].includes(choice)) {
    throw fail("invalid_args", "resolution must be remote_completed, remote_failed or not_sent_resend", {
      field: "resolution",
    });
  }
  const wasSent = job.attempt > 0 || !!job.remote_id;
  let view = null;
  const needsRemote = choice === "remote_completed" || choice === "remote_failed" || (choice === "not_sent_resend" && wasSent);
  if (needsRemote) {
    view = typeof inspectRemote === "function" ? await inspectRemote({ job }) : null;
    if (!view) {
      throw fail("remote_state_unknown", "the remote state is unknown: reconcile it manually before deciding", {
        job_id: jobId,
        resolution: choice,
      }, 409);
    }
  }

  if (choice === "remote_completed") {
    if (view?.status !== "completed") {
      return {
        job_id: jobId,
        reconciled: false,
        state: job.state,
        reason: `the remote reports "${view?.status ?? "unknown"}": the task stays uncertain`,
      };
    }
    store.tx(() => {
      store.run(
        "UPDATE jobs SET state='completed', result_state='committed', result=?, error_code=NULL, error_detail=NULL, next_action=NULL, updated_at=? WHERE id=?",
        JSON.stringify({ text: view.result?.text ?? "", source: "restore_reconcile" }),
        at, jobId,
      );
      store.run(
        "INSERT INTO events(job_id, scope, before_state, after_state, reason, at) VALUES(?,?,?,?,?,?)",
        jobId, job.scope, "uncertain", "completed", "restore reconciliation: the remote proved the result", at,
      );
    });
    return { job_id: jobId, reconciled: true, state: "completed", rescheduled: false };
  }

  if (choice === "remote_failed") {
    if (view?.status !== "failed") {
      return {
        job_id: jobId,
        reconciled: false,
        state: job.state,
        reason: `the remote reports "${view?.status ?? "unknown"}": the task stays uncertain`,
      };
    }
    store.tx(() => {
      store.run(
        "UPDATE jobs SET state='failed', error_code='restore_reconciled_failed', error_detail=NULL, next_action=NULL, updated_at=? WHERE id=?",
        at, jobId,
      );
      store.run(
        "INSERT INTO events(job_id, scope, before_state, after_state, reason, at) VALUES(?,?,?,?,?,?)",
        jobId, job.scope, "uncertain", "failed", "restore reconciliation: the remote proved the failure", at,
      );
    });
    return { job_id: jobId, reconciled: true, state: "failed", rescheduled: false };
  }

  // not_sent_resend: only a task the remote does not know may go back to the
  // queue, and it gets a fresh lease generation.
  const neverSent = !wasSent;
  if (!neverSent && view?.status !== "not_found") {
    return {
      job_id: jobId,
      reconciled: false,
      state: job.state,
      reason: "the remote may still hold this task: it is not resent",
    };
  }
  const session = store.get("SELECT * FROM sessions WHERE scope=?", job.scope);
  const epoch = session?.epoch ?? job.epoch;
  const generation = job.lease_generation + 1;
  store.tx(() => {
    store.run(
      "UPDATE jobs SET state='queued', epoch=?, attempt=0, lease_generation=?, lease_expires_at=NULL, error_code=NULL, error_detail=NULL, next_action=NULL, binding_id=NULL, remote_id=NULL, updated_at=? WHERE id=?",
      epoch, generation, at, jobId,
    );
    store.run(
      "INSERT INTO events(job_id, scope, before_state, after_state, reason, at) VALUES(?,?,?,?,?,?)",
      jobId, job.scope, "uncertain", "queued", "restore reconciliation: the remote proved that no work exists", at,
    );
  });
  return { job_id: jobId, reconciled: true, state: "queued", rescheduled: true, epoch, lease_generation: generation };
}

/** What is still waiting for a one-by-one reconciliation. */
export function restoreQuarantineStatus(store) {
  const jobs = store.all(
    "SELECT id, scope, state, attempt, lease_generation, remote_id, next_action FROM jobs WHERE error_code='restore_quarantine'",
  );
  const bindings = store.all("SELECT id, scope, epoch FROM bindings WHERE freeze_reason='restore_quarantine'");
  const incarnation = store.get("SELECT value FROM meta WHERE key='incarnation'")?.value ?? null;
  return {
    state: jobs.length || bindings.length ? "restore_quarantine" : "clean",
    incarnation,
    pending_count: jobs.length,
    pending_jobs: jobs.map((job) => ({
      job_id: job.id,
      scope: job.scope,
      state: job.state,
      attempt: job.attempt,
      lease_generation: job.lease_generation,
      remote_id: job.remote_id,
      next_action: job.next_action,
    })),
    quarantined_bindings: bindings.length,
    schedulable: false,
    next_action: "reconcile every pending task one by one",
  };
}

/** How a restore is done, in the order of the spec. */
export function restoreProcedureSteps() {
  return [
    { order: 1, id: "stop", rule: "stop the broker and the plugin host: no process may write while the files are replaced" },
    { order: 2, id: "snapshot", rule: "restore a consistent snapshot (the database file with its WAL), never the main database file alone" },
    { order: 3, id: "quarantine", rule: "enter the restore quarantine: a new incarnation and a new binding epoch" },
    { order: 4, id: "reconcile", rule: "reconcile every restored task one by one and look for remote work that was sent after the backup" },
    { order: 5, id: "rebind", rule: "bind again with an explicit account and an explicit remote task, then let the queue run" },
  ];
}
