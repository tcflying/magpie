// magpie-dot — the service core: jobs, bindings, scheduling, idempotency.
//
// Guarantees implemented here (spec 1117):
//  * a job is persisted before anything is sent (no half job)
//  * idempotency is keyed on scope + idempotency_key and compares content
//  * expected_revision is a CAS on the session revision
//  * a lease that expired is never re-queued automatically
//  * cancelling records intent; "did the remote stop" stays a separate fact
//  * an uncertain job is only resolved by reconciliation, never by a blind resend
import { randomBytes, randomUUID } from "node:crypto";
import { fail } from "../lib/errors.mjs";
import { applyCheckpoint, needsContext, writeOriginalLayer, writeSnapshotLayer } from "../lib/context.mjs";
import { errorClass } from "../lib/redact.mjs";
import { digest, nowMs } from "../lib/store.mjs";
import {
  BUDGET_BYTES,
  MAX_ID_LEN,
  buildEnvelope,
  contentDigest,
  normalizeMessages,
  normalizeScope,
  renderPrompt,
  scopeKey,
} from "../lib/transcript.mjs";

export const STATES = [
  "queued", "dispatching", "running", "waiting_input", "waiting_approval",
  "completed", "failed", "cancel_requested", "uncertain", "cancelled",
];

export const TRANSITIONS = {
  queued: ["dispatching", "failed", "cancel_requested", "cancelled"],
  dispatching: ["running", "uncertain", "failed", "cancel_requested", "queued"],
  running: ["waiting_input", "waiting_approval", "completed", "failed", "cancel_requested", "uncertain"],
  waiting_input: ["queued", "cancelled", "failed", "cancel_requested"],
  waiting_approval: ["queued", "cancelled", "failed", "cancel_requested"],
  completed: [],
  failed: [],
  cancel_requested: ["cancelled", "completed", "failed", "uncertain"],
  uncertain: ["running", "waiting_input", "waiting_approval", "completed", "failed"],
  cancelled: [],
};

export const ACTIVE_STATES = ["queued", "dispatching", "running", "waiting_input", "waiting_approval", "cancel_requested", "uncertain"];

/**
 * A "turn" is a job that already started. A job that is still queued is not an
 * unfinished turn, so it must not block its own siblings (spec 1117 §18).
 */
export const TURN_STATES = ["dispatching", "running", "waiting_input", "waiting_approval", "cancel_requested", "uncertain"];
const TURN_PLACEHOLDERS = TURN_STATES.map((s) => `'${s}'`).join(",");

export const DEFAULT_POLICY = {
  maxQueue: 16,
  perSessionTurns: 1,
  leaseMs: 300_000,
  retentionMs: 24 * 60 * 60 * 1000,
  // §29 three retention windows: the results, the original text and the
  // idempotency tombstones do not die at the same time.
  contentRetentionMs: 7 * 24 * 60 * 60 * 1000,
  digestRetentionMs: 30 * 24 * 60 * 60 * 1000,
  // §18 a Dot account runs one task at a time until the remote tasks of the
  // same account are proven to be independent.
  accountRetryMs: 1_000,
  pluginLeaseRenewMs: 5_000,
  pluginLeaseExpireMs: 15_000,
  pollMs: 2_000,
  bindingTicketMs: 5 * 60_000,
};

const ACTIVE_PLACEHOLDERS = ACTIVE_STATES.map((s) => `'${s}'`).join(",");

/** The scope key is principal|account|session. */
const accountOfScope = (scopeK) => {
  const parts = String(scopeK ?? "").split("|");
  return parts.length >= 2 ? parts[1] : null;
};

export class DotService {
  constructor({ store, adapter, policy = {}, logger = () => {}, now = nowMs, dispatchMode = "native" }) {
    this.store = store;
    this.adapter = adapter;
    this.policy = { ...DEFAULT_POLICY, ...policy };
    this.logger = logger;
    this.now = now;
    this.dispatchMode = dispatchMode;
    this.paused = false;
    this.capabilitiesCache = null;
  }

  // ---------------------------------------------------------------- helpers

  nowIso() { return new Date(this.now()).toISOString(); }

  event(jobId, bindingId, scope, before, after, reason, evidence) {
    this.store.run(
      "INSERT INTO events(job_id, binding_id, scope, before_state, after_state, reason, evidence_digest, at) VALUES(?,?,?,?,?,?,?,?)",
      jobId ?? null, bindingId ?? null, scope ?? null, before ?? null, after ?? null,
      reason ?? null, evidence ? digest(JSON.stringify(evidence)) : null, this.now(),
    );
  }

  assertTransition(from, to) {
    const allowed = TRANSITIONS[from] ?? [];
    if (!allowed.includes(to)) {
      throw fail("invalid_state_transition", `cannot move a job from ${from} to ${to}`, { from, to, allowed }, 409);
    }
  }

  ensureSession(scope, scopeK) {
    let row = this.store.get("SELECT * FROM sessions WHERE scope=?", scopeK);
    if (!row) {
      const now = this.now();
      this.store.run(
        "INSERT INTO sessions(scope, principal, account, session_id, epoch, revision, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)",
        scopeK, scope.principal, scope.account, scope.session, 1, 1, now, now,
      );
      row = this.store.get("SELECT * FROM sessions WHERE scope=?", scopeK);
    }
    return row;
  }

  jobInScope(scopeK, jobId) {
    const job = this.store.get("SELECT * FROM jobs WHERE id=?", jobId);
    if (!job || job.scope !== scopeK) {
      throw fail("job_not_found", "no such job in this session", { job_id: jobId }, 404);
    }
    // §29 a revoked account may not read or act on its own data any more.
    this.assertAccountUsable(accountOfScope(scopeK));
    return job;
  }

  /** §20 the newest revision of this session the remote confirmed. */
  confirmedRevision(job) {
    const row = this.store.get(
      "SELECT MAX(revision) r FROM jobs WHERE scope=? AND result_state='committed'",
      job.scope,
    );
    return row?.r ?? null;
  }

  // ------------------------------------------------------------ revocation

  /** §29 a revoked account may not submit, claim, read or resume anything. */
  isAccountRevoked(account) {
    if (!account) return null;
    return this.store.get("SELECT * FROM revoked_accounts WHERE account=?", account) ?? null;
  }

  assertAccountUsable(account) {
    const revoked = this.isAccountRevoked(account);
    if (!revoked) return null;
    throw fail("account_revoked", "this Dot account was revoked", {
      account: revoked.account, reason: revoked.reason ?? null, revoked_at: revoked.revoked_at ?? null,
    }, 403);
  }

  /** Owner action: revoke an account and freeze the bindings it owns. */
  revokeAccount(account, reason) {
    const key = typeof account === "string" ? account.trim() : "";
    if (!key) throw fail("invalid_args", "account is required", { field: "account" });
    const now = this.now();
    const why = typeof reason === "string" && reason.trim() ? reason.trim().slice(0, 300) : "revoked by the owner";
    return this.store.tx(() => {
      this.store.run(
        "INSERT INTO revoked_accounts(account, scope, reason, revoked_at) VALUES(?,?,?,?) " +
        "ON CONFLICT(account) DO UPDATE SET scope=excluded.scope, reason=excluded.reason, revoked_at=excluded.revoked_at",
        key, null, why, now,
      );
      this.store.run(
        "UPDATE bindings SET state='quarantined', freeze_reason='account_revoked', updated_at=? WHERE account_id=? AND state<>'quarantined'",
        now, key,
      );
      this.event(null, null, null, null, "account_revoked", "account revoked", { account: key, reason: why });
      return { account: key, revoked: true, reason: why, revoked_at: now };
    });
  }

  /** Owner action: lift a revocation and unfreeze only the bindings it froze. */
  unrevokeAccount(account) {
    const key = typeof account === "string" ? account.trim() : "";
    if (!key) throw fail("invalid_args", "account is required", { field: "account" });
    const now = this.now();
    return this.store.tx(() => {
      this.store.run("DELETE FROM revoked_accounts WHERE account=?", key);
      this.store.run(
        "UPDATE bindings SET state='verified', freeze_reason=NULL, updated_at=? WHERE account_id=? AND freeze_reason='account_revoked'",
        now, key,
      );
      this.event(null, null, null, "account_revoked", null, "account unrevoked", { account: key });
      return { account: key, revoked: false, unrevoked_at: now };
    });
  }

  /**
   * §18 a Dot account runs one task at a time until the remote tasks of that
   * account are proven to be independent. Independence = a different remote id.
   * Without that proof the turn waits; it is never failed and never merged.
   */
  accountConflict(job, binding) {
    const account = job.account_id ?? accountOfScope(job.scope);
    if (!account) return null;
    const mine = binding?.remote_id ?? null;
    const rows = this.store.all(
      `SELECT id, binding_id, remote_id FROM jobs WHERE account_id=? AND id<>? AND state IN (${TURN_PLACEHOLDERS})`,
      account, job.id,
    );
    for (const row of rows) {
      const other = row.binding_id ? this.store.get("SELECT * FROM bindings WHERE id=?", row.binding_id) : null;
      const otherRemote = other?.remote_id ?? row.remote_id ?? null;
      if (!mine || !otherRemote || mine === otherRemote) {
        return { job_id: row.id, account, remote_id: mine, other_remote_id: otherRemote };
      }
    }
    return null;
  }

  /**
   * A new epoch means a new context: the history was compressed, edited or
   * reordered. The old binding is quarantined so the next turn gets its own
   * Dot subtask instead of continuing a context that no longer exists.
   */
  rotateEpoch(scopeInput, reason = "history changed") {
    const scope = normalizeScope(scopeInput);
    const scopeK = scopeKey(scope);
    return this.store.tx(() => {
      const session = this.ensureSession(scope, scopeK);
      const epoch = session.epoch + 1;
      const now = this.now();
      this.store.run(
        "UPDATE sessions SET epoch=?, revision=revision+1, updated_at=? WHERE scope=?",
        epoch, now, scopeK,
      );
      this.store.run(
        "UPDATE bindings SET state='quarantined', freeze_reason=?, updated_at=? WHERE scope=? AND epoch=?",
        reason, now, scopeK, session.epoch,
      );
      this.event(null, null, scopeK, `epoch:${session.epoch}`, `epoch:${epoch}`, reason, { epoch });
      return { epoch, revision: session.revision + 1 };
    });
  }

  // ------------------------------------------------------------------ lease

  /** The plugin host renews a life lease; when it expires the broker suspends. */
  renewLease(ownerId = "plugin") {
    const now = this.now();
    const expires = now + this.policy.pluginLeaseExpireMs;
    const row = this.store.get("SELECT * FROM owners WHERE id=?", ownerId);
    if (row) {
      this.store.run("UPDATE owners SET renewed_at=?, expires_at=?, generation=generation+1 WHERE id=?", now, expires, ownerId);
    } else {
      this.store.run(
        "INSERT INTO owners(id, kind, generation, renewed_at, expires_at, incarnation) VALUES(?,?,?,?,?,?)",
        ownerId, "plugin", 1, now, expires, randomUUID(),
      );
    }
    return { owner: ownerId, expires_at: expires, renew_ms: this.policy.pluginLeaseRenewMs, expire_ms: this.policy.pluginLeaseExpireMs };
  }

  leaseValid(ownerId = "plugin") {
    const row = this.store.get("SELECT * FROM owners WHERE id=?", ownerId);
    return !!row && row.expires_at > this.now();
  }

  leaseInfo(ownerId = "plugin") {
    const row = this.store.get("SELECT * FROM owners WHERE id=?", ownerId);
    return {
      present: !!row,
      expires_at: row?.expires_at ?? null,
      valid: !!row && row.expires_at > this.now(),
      renew_ms: this.policy.pluginLeaseRenewMs,
      expire_ms: this.policy.pluginLeaseExpireMs,
    };
  }

  /**
   * The intake is the broker's execution entry point. "stop" closes it durably:
   * new work is refused, results stay collectable (spec 1117 §24).
   */
  intakeState() {
    const row = this.store.get("SELECT value FROM meta WHERE key='intake'");
    return row?.value ?? "open";
  }

  setIntake(state) {
    const next = state === "closed" ? "closed" : "open";
    this.store.run(
      "INSERT INTO meta(key,value) VALUES('intake',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      next,
    );
    this.event(null, null, null, this.intakeState(), next, "intake " + next, {});
    return { intake: next, at: this.now() };
  }

  /** Issue a session-scoped credential (spec 1117 §24, gate G1). */
  issueCredential(scopeInput, { ttlMs = 24 * 3600_000, kind = "session" } = {}) {
    const scope = normalizeScope(scopeInput);
    const scopeK = scopeKey(scope);
    const secret = randomBytes(24).toString("hex");
    const now = this.now();
    const id = `cred_${randomUUID()}`;
    this.store.run(
      "INSERT INTO credentials(id, scope, principal, account, session, token_hash, kind, expires_at, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
      id, scopeK, scope.principal, scope.account, scope.session, digest(secret), kind, now + ttlMs, now,
    );
    return {
      credential_id: id,
      scope: { principal: scope.principal, account: scope.account, session: scope.session },
      token: secret,
      expires_at: now + ttlMs,
    };
  }

  /** Resolve a bearer token to a credential scope; null means "not a credential". */
  credentialFor(token) {
    if (!token) return null;
    const row = this.store.get("SELECT * FROM credentials WHERE token_hash=? AND revoked_at IS NULL", digest(token));
    if (!row) return null;
    if (row.expires_at && row.expires_at <= this.now()) return null;
    this.store.run("UPDATE credentials SET last_used_at=? WHERE id=?", this.now(), row.id);
    return {
      id: row.id, kind: row.kind, scope: row.scope,
      principal: row.principal, account: row.account, session: row.session,
    };
  }

  /** A scoped credential may only touch its own session. */
  assertCredentialScope(credentialScope, job) {
    if (!credentialScope) return;
    if (job.scope !== credentialScope) {
      throw fail("credential_scope_mismatch", "this credential is not valid for that session", {
        credential_scope: credentialScope, job_scope: job.scope,
      }, 403);
    }
  }

  // --------------------------------------------------------------- commands

  submit(input) {
    const scope = normalizeScope(input?.scope);
    const scopeK = scopeKey(scope);
    // §29 a revoked account may not submit, read or resume anything.
    this.assertAccountUsable(scope.account);
    const key = input?.idempotency_key;
    if (typeof key !== "string" || key.trim().length === 0) {
      throw fail("missing_idempotency_key", "idempotency_key is required for dot_submit", { field: "idempotency_key" });
    }
    if (key.length > MAX_ID_LEN) {
      throw fail("invalid_args", `idempotency_key is longer than ${MAX_ID_LEN} characters`, { field: "idempotency_key", limit: MAX_ID_LEN });
    }
    const messages = normalizeMessages(input?.messages);
    const { envelope, bytes } = buildEnvelope({ messages, options: input?.options });
    const cDigest = digest(contentDigest(messages));

    return this.store.tx(() => {
      const existing = this.store.get("SELECT * FROM jobs WHERE scope=? AND idempotency_key=?", scopeK, key);
      if (existing) {
        if (existing.purged) {
          throw fail("idempotency_record_expired", "this idempotency key is past its retention window", { job_id: existing.id }, 409);
        }
        if (existing.content_digest !== cDigest) {
          throw fail("idempotency_conflict", "idempotency_key was already used with different content", {
            job_id: existing.id, expected_digest: existing.content_digest, received_digest: cDigest,
          }, 409);
        }
        return {
          job_id: existing.id, state: existing.state, revision: existing.revision,
          idempotent_replay: true, bytes, snapshot_id: existing.snapshot_id,
          execution_state: existing.execution_state ?? "not_started",
          retry_scope: "same_idempotency_key",
        };
      }

      const session = this.ensureSession(scope, scopeK);
      // §29 a sealed epoch may not be submitted to any more.
      const declaredEpoch = input?.epoch;
      if (declaredEpoch !== undefined && declaredEpoch !== null && declaredEpoch !== session.epoch) {
        throw fail("session_revision_conflict", "this epoch was sealed; submit into the current epoch", {
          current_epoch: session.epoch, requested_epoch: declaredEpoch,
        }, 409);
      }
      const expected = input?.expected_revision;
      if (expected !== undefined && expected !== null && expected !== session.revision) {
        throw fail("session_revision_conflict", "expected_revision does not match the current session revision", {
          current_revision: session.revision, expected_revision: expected,
        }, 409);
      }

      // §20 an incremental continuation is only allowed on the same verified
      // remote session, with the same binding version and a revision the remote
      // confirmed. Everything else needs an explicit checkpoint and a new
      // remote binding — nothing is sent in that case.
      const ctx = input?.context;
      if (ctx && typeof ctx === "object" && ctx.mode === "incremental") {
        const binding = this.bindingFor(scopeK, session.epoch);
        // The caller states which remote session and which binding version it
        // continues; the service compares that with the verified binding.
        const verdict = needsContext({
          binding,
          remoteSessionId: ctx.remote_session_id,
          bindingVersion: ctx.binding_version,
          revision: session.revision,
          confirmedRevision: ctx.confirmed_revision,
        });
        if (verdict.decision === "needs_context") {
          throw fail("needs_context",
            "the remote context cannot be continued: write an explicit checkpoint and bind a new remote context",
            { reason: verdict.reason, problems: verdict.problems, required_checkpoint: verdict.required_checkpoint },
            409);
        }
      }

      // §20 the caller may replace history with an explicit checkpoint. The
      // checkpoint keeps the reference to the original layer; the original is
      // never deleted and nothing is summarized automatically.
      if (input?.checkpoint) {
        applyCheckpoint(this.store, {
          scope, scopeKey: scopeK, epoch: session.epoch, revision: session.revision,
          checkpoint: input.checkpoint,
        });
      }

      const active = this.store.get(
        `SELECT id FROM jobs WHERE scope=? AND state IN (${ACTIVE_PLACEHOLDERS}) ORDER BY created_at LIMIT 1`,
        scopeK,
      );
      if (active && this.policy.perSessionTurns === 1) {
        throw fail("session_turn_in_flight", "this session already has an unfinished turn", { blocking_job_id: active.id }, 409);
      }

      const depth = this.store.get(`SELECT COUNT(*) c FROM jobs WHERE state IN ('queued','dispatching')`);
      if (depth.c >= this.policy.maxQueue) {
        throw fail("queue_full", "the dot queue is full", {
          queue_depth: depth.c, limit: this.policy.maxQueue, retry_scope: "same_idempotency_key", retry_after_ms: 1000,
        }, 429);
      }

      const now = this.now();
      const jobId = `job_${randomUUID()}`;
      const snapshotId = `snap_${randomUUID()}`;
      const snapshotText = JSON.stringify(envelope);
      this.store.run(
        `INSERT INTO jobs(id, scope, epoch, idempotency_key, content_digest, input_digest, snapshot_id,
           parent_revision, revision, state, attempt, lease_generation, result_state,
           execution_state, principal_id, account_id, session_id, session_epoch,
           queued_at, created_at, updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        jobId, scopeK, session.epoch, key, cDigest, digest(snapshotText), snapshotId,
        session.revision, session.revision + 1, "queued", 0, 0, "none", "not_started",
        scope.principal, scope.account, scope.session, session.epoch,
        now, now, now,
      );
      this.store.run(
        "INSERT INTO snapshots(id, job_id, bytes, digest, content, source_digest, created_at) VALUES(?,?,?,?,?,?,?)",
        snapshotId, jobId, bytes, digest(snapshotText), snapshotText, cDigest, now,
      );
      // §19 the untouched transcript of this session+epoch and the immutable
      // send snapshot are two separate layers. The original is never rewritten
      // and the snapshot is never edited.
      const originalLayer = writeOriginalLayer(this.store, {
        scope, scopeKey: scopeK, epoch: session.epoch, revision: session.revision,
        messages, source: { channel: "dot_submit", idempotency_key: key },
      });
      const snapshotLayer = writeSnapshotLayer(this.store, {
        scope, scopeKey: scopeK, epoch: session.epoch, revision: session.revision,
        snapshot: {
          snapshot_id: snapshotId, bytes, source_digest: cDigest,
          sent_digest: digest(snapshotText), turn_id: jobId, revision: session.revision,
        },
      });
      this.event(jobId, null, scopeK, null, "queued", "submitted", { bytes, digest: cDigest });
      this.store.run("UPDATE sessions SET revision=revision+1, updated_at=? WHERE scope=?", now, scopeK);

      return {
        job_id: jobId, state: "queued", revision: session.revision + 1,
        idempotent_replay: false, bytes, snapshot_id: snapshotId, budget_limit: BUDGET_BYTES,
        execution_state: "not_started",
        context: {
          original_layer: originalLayer.layer_id,
          snapshot_layer: snapshotLayer.layer_id,
          epoch: session.epoch,
          revision: session.revision,
        },
        retry_scope: "same_idempotency_key",
      };
    });
  }

  status(scopeInput, jobId) {
    const scope = normalizeScope(scopeInput);
    const job = this.jobInScope(scopeKey(scope), jobId);
    const events = this.store.all(
      "SELECT seq, before_state, after_state, reason, at FROM events WHERE job_id=? ORDER BY seq",
      jobId,
    );
    const binding = job.binding_id ? this.store.get("SELECT * FROM bindings WHERE id=?", job.binding_id) : null;
    return {
      job_id: job.id,
      state: job.state,
      revision: job.revision,
      attempt: job.attempt,
      lease_generation: job.lease_generation,
      created_at: job.created_at,
      updated_at: job.updated_at,
      progress: job.progress ? JSON.parse(job.progress) : null,
      next_action: job.next_action ?? null,
      error: job.error_code ? { code: job.error_code, detail: job.error_detail } : null,
      cancel_intent: job.cancel_intent ?? null,
      remote_stopped: job.remote_stopped ?? null,
      result_state: job.result_state,
      remote: job.remote_id ? { kind: job.remote_kind, id: job.remote_id } : null,
      binding: binding ? {
        id: binding.id, state: binding.state, resource_state: binding.resource_state,
        binding_version: binding.binding_version, evidence_version: binding.evidence_version,
      } : null,
      // §25 the execution state is a fact about the job, not about the queue.
      execution_state: job.execution_state ?? "not_started",
      // §29 the four progress points of a turn. A point that did not happen
      // stays null — it is never guessed.
      progress_points: {
        queued_at: job.queued_at ?? null,
        event_received_at: job.event_received_at ?? null,
        claimed_at: job.claimed_at ?? null,
        result_submitted_at: job.result_at ?? null,
      },
      wait_ms: job.queued_at && job.claimed_at ? job.claimed_at - job.queued_at : null,
      execution_ms: job.dispatched_at && job.result_at ? job.result_at - job.dispatched_at : null,
      needs_user_action: ["waiting_input", "waiting_approval"].includes(job.state),
      remote_context: {
        remote_session_id: binding?.remote_context_id ?? binding?.remote_id ?? null,
        binding_version: binding?.binding_version ?? null,
        confirmed_revision: this.confirmedRevision(job),
      },
      events: events.map((e) => ({
        seq: e.seq, from: e.before_state, to: e.after_state, reason: e.reason, at: e.at,
      })),
    };
  }

  result(scopeInput, jobId, cursor) {
    const scope = normalizeScope(scopeInput);
    const job = this.jobInScope(scopeKey(scope), jobId);
    if (job.result_state !== "committed") {
      return {
        status: job.result_state === "none" ? "pending" : job.result_state,
        state: job.state,
        next_action: job.next_action ?? "poll dot_status until the job reaches a terminal state",
      };
    }
    const payload = JSON.parse(job.result ?? "{}");
    const text = typeof payload.text === "string" ? payload.text : "";
    const offset = Number.isInteger(cursor) && cursor > 0 ? cursor : 0;
    const chunk = 20000;
    const slice = text.slice(offset, offset + chunk);
    return {
      status: "committed",
      state: job.state,
      result: {
        text: slice,
        offset,
        next_cursor: offset + slice.length < text.length ? offset + slice.length : null,
        truncated: offset + slice.length < text.length,
      },
      summary: payload.summary ?? null,
      context_version: payload.context_version ?? job.snapshot_id,
      committed_at: job.updated_at,
    };
  }

  async cancel(scopeInput, jobId, reason) {
    const scope = normalizeScope(scopeInput);
    const scopeK = scopeKey(scope);
    const why = typeof reason === "string" && reason.trim() ? reason.trim().slice(0, 500) : "unspecified";

    const prepared = this.store.tx(() => {
      const job = this.jobInScope(scopeK, jobId);
      if (job.state === "completed") {
        return { done: true, job, response: {
          job_id: job.id, state: "completed", already_completed: true,
          cancel_intent: job.cancel_intent ?? null, remote_stopped: job.remote_stopped ?? "not_applicable",
          note: "the result was already committed, history is not rewritten",
        } };
      }
      if (job.state === "cancelled") {
        return { done: true, job, response: {
          job_id: job.id, state: "cancelled", already_cancelled: true,
          cancel_intent: job.cancel_intent, remote_stopped: job.remote_stopped,
        } };
      }
      if (job.state === "failed") {
        throw fail("job_not_cancellable", "the job already failed", { job_id: job.id, state: job.state }, 409);
      }
      if (job.state === "queued") {
        // Nothing was sent yet: this is a real cancellation, not an intent.
        this.assertTransition("queued", "cancelled");
        this.store.run(
          "UPDATE jobs SET state='cancelled', cancel_intent='requested', cancel_reason=?, remote_stopped='not_applicable', updated_at=? WHERE id=?",
          why, this.now(), jobId,
        );
        this.event(jobId, job.binding_id, scopeK, "queued", "cancelled", "cancelled before sending", { reason: why });
        const fresh = this.store.get("SELECT * FROM jobs WHERE id=?", jobId);
        return { done: true, job: fresh, response: {
          job_id: fresh.id, state: "cancelled", cancel_intent: "requested",
          remote_stopped: "not_applicable", note: "the job was cancelled before anything was sent",
        } };
      }
      const before = job.state;
      this.assertTransition(before, "cancel_requested");
      this.store.run(
        "UPDATE jobs SET state='cancel_requested', cancel_intent='requested', cancel_reason=?, remote_stopped='unknown', next_action=?, updated_at=? WHERE id=?",
        why, "check the original remote task for its final state", this.now(), jobId,
      );
      this.event(jobId, job.binding_id, scopeK, before, "cancel_requested", "cancel requested", { reason: why });
      return { done: false, job: this.store.get("SELECT * FROM jobs WHERE id=?", jobId) };
    });

    if (prepared.done) return prepared.response;

    // The stop is attempted outside the transaction: it is a remote fact and it
    // may fail. The intent is already durable at this point.
    let stop = { remote_stopped: "unknown", evidence: { reason: "no binding to stop" } };
    try {
      const binding = prepared.job.binding_id ? this.store.get("SELECT * FROM bindings WHERE id=?", prepared.job.binding_id) : null;
      if (binding?.remote_id) stop = await this.adapter.cancel({ binding, job: prepared.job });
    } catch (err) {
      stop = { remote_stopped: "unknown", evidence: { error_class: errorClass(err)?.name ?? "Error" } };
    }

    const final = this.store.tx(() => {
      const job = this.store.get("SELECT * FROM jobs WHERE id=?", jobId);
      if (stop.remote_stopped === "confirmed" && job.state === "cancel_requested") {
        this.assertTransition("cancel_requested", "cancelled");
        this.store.run(
          "UPDATE jobs SET state='cancelled', remote_stopped='confirmed', next_action=NULL, updated_at=? WHERE id=?",
          this.now(), jobId,
        );
        this.event(jobId, job.binding_id, scopeK, "cancel_requested", "cancelled", "remote stop confirmed", stop.evidence ?? {});
        const fresh = this.store.get("SELECT * FROM jobs WHERE id=?", jobId);
        return {
          job_id: fresh.id, state: fresh.state, cancel_intent: "requested",
          remote_stopped: "confirmed", remote_stop_evidence: stop.evidence ?? {},
          next_action: null,
        };
      }
      if (job.state !== "cancel_requested") {
        return { job_id: job.id, state: job.state, cancel_intent: "requested", remote_stopped: job.remote_stopped };
      }
      this.store.run("UPDATE jobs SET remote_stopped=?, updated_at=? WHERE id=?", stop.remote_stopped ?? "unknown", this.now(), jobId);
      return {
        job_id: job.id, state: job.state, cancel_intent: "requested",
        remote_stopped: stop.remote_stopped ?? "unknown", remote_stop_evidence: stop.evidence ?? {},
        next_action: "the remote stop is unproven; confirm it in the Dot app, then dot_result will show the final state",
      };
    });
    return final;
  }

  resume(scopeInput, jobId, options = {}) {
    const scope = normalizeScope(scopeInput);
    const scopeK = scopeKey(scope);
    const operationId = options.operation_id;
    if (typeof operationId !== "string" || !operationId.trim()) {
      throw fail("invalid_args", "operation_id is required for dot_resume", { field: "operation_id" });
    }
    const reply = typeof options.reply === "string" ? options.reply : null;
    const approvalRef = typeof options.approval_ref === "string" ? options.approval_ref : null;
    const paramDigest = digest(JSON.stringify({ reply, approval_ref: approvalRef }));
    const opKey = `resume:${operationId}`;

    return this.store.tx(() => {
      const job = this.jobInScope(scopeK, jobId);
      const existing = this.store.get("SELECT * FROM operations WHERE scope=? AND idempotency_key=?", scopeK, opKey);
      if (existing) {
        if (existing.param_digest !== paramDigest) {
          throw fail("operation_conflict", "this operation_id was already used with different parameters", {
            operation_id: operationId, job_id: existing.job_id,
          }, 409);
        }
        return { ...JSON.parse(existing.receipt ?? "{}"), idempotent_replay: true };
      }
      if (!["waiting_input", "waiting_approval"].includes(job.state)) {
        throw fail("job_not_resumable", "only a job waiting for input or approval can be resumed", {
          job_id: job.id, state: job.state,
        }, 409);
      }
      const binding = job.binding_id ? this.store.get("SELECT remote_kind FROM bindings WHERE id=?", job.binding_id) : null;
      if (["chatgpt", "chatgpt_work_cloud"].includes(binding?.remote_kind)) {
        throw fail("native_resume_unavailable", "continue the task in its original Work chat thread", { job_id: job.id }, 409);
      }
      if (options.expected_revision !== undefined && options.expected_revision !== null
          && options.expected_revision !== job.revision) {
        throw fail("session_revision_conflict", "expected_revision does not match the job revision", {
          current_revision: job.revision, expected_revision: options.expected_revision,
        }, 409);
      }
      if (job.state === "waiting_approval") {
        if (!approvalRef) {
          throw fail("resume_not_authorized", "an approval reference is required to resume a job waiting for approval", {
            job_id: job.id,
          }, 403);
        }
        const approval = this.store.get("SELECT * FROM approvals WHERE id=?", approvalRef);
        const ok = approval && approval.scope === scopeK
          && (!approval.job_id || approval.job_id === job.id)
          && approval.used_at === null
          && approval.expires_at > this.now();
        if (!ok) {
          throw fail("resume_not_authorized", "the approval reference is not valid for this job", {
            job_id: job.id, approval_ref: approvalRef,
          }, 403);
        }
        this.store.run("UPDATE approvals SET used_at=? WHERE id=?", this.now(), approvalRef);
      }
      if (job.state === "waiting_input" && !reply) {
        throw fail("invalid_args", "reply is required to resume a job waiting for input", { field: "reply" });
      }

      const previous = this.store.get("SELECT * FROM snapshots WHERE id=?", job.snapshot_id);
      const envelope = previous ? JSON.parse(previous.content) : { messages: [], options: {} };
      const messages = [...envelope.messages];
      if (reply) messages.push({ role: "user", content: reply });
      const { envelope: nextEnvelope, bytes } = buildEnvelope({ messages, options: envelope.options });

      const now = this.now();
      const snapshotId = `snap_${randomUUID()}`;
      const snapshotText = JSON.stringify(nextEnvelope);
      this.store.run(
        "INSERT INTO snapshots(id, job_id, bytes, digest, content, source_digest, created_at) VALUES(?,?,?,?,?,?,?)",
        snapshotId, job.id, bytes, digest(snapshotText), snapshotText, job.content_digest, now,
      );
      this.store.run(
        "UPDATE jobs SET state='queued', revision=revision+1, snapshot_id=?, lease_generation=lease_generation+1, updated_at=? WHERE id=?",
        snapshotId, now, job.id,
      );
      this.event(job.id, job.binding_id, scopeK, job.state, "queued", "resumed", { operation_id: operationId, bytes });
      const receipt = {
        operation_id: operationId, job_id: job.id, state: "queued",
        revision: job.revision + 1, applied: true, bytes,
      };
      this.store.run(
        "INSERT INTO operations(id, scope, idempotency_key, kind, param_digest, send_state, receipt, job_id, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
        `op_${randomUUID()}`, scopeK, opKey, "resume", paramDigest, "sent", JSON.stringify(receipt), job.id, now, now,
      );
      return { ...receipt, idempotent_replay: false };
    });
  }

  /**
   * Spec 1117 §13: a committed result does not prove the shared remote resource
   * is free. The binding is released only when the adapter proves that no
   * delegated work is left ("delegated_children === 0" and the remote is idle).
   * Otherwise the binding stays "unknown" and the next task waits for an
   * operator release, which is recorded as human evidence.
   */
  settleResource(bindingId, { released, evidence = {}, reason = "" } = {}) {
    // Only the adapter may claim that the shared resource is free.
    if (!bindingId) return null;
    const now = this.now();
    if (released) {
      this.store.run("UPDATE bindings SET resource_state='idle', freeze_reason=NULL, updated_at=? WHERE id=?", now, bindingId);
      this.store.run(
        "UPDATE jobs SET next_action=NULL, updated_at=? WHERE binding_id=? AND state IN ('running','completed')",
        now, bindingId,
      );
      return "idle";
    }
    this.store.run(
      "UPDATE bindings SET resource_state='unknown', freeze_reason=?, updated_at=? WHERE id=?",
      reason || "the delegated work of the remote task is not proven to be finished", now, bindingId,
    );
    this.store.run(
      "UPDATE jobs SET next_action=?, updated_at=? WHERE binding_id=? AND state IN ('running','completed')",
      "the result is available, but the bound Dot resource is still busy: confirm it in the Dot app, then release the binding",
      now, bindingId,
    );
    return "unknown";
  }

  /** Operator release of a stuck binding: human evidence, never an automatic guess. */
  releaseBinding(scopeInput, reason = "operator release") {
    const scope = normalizeScope(scopeInput);
    const scopeK = scopeKey(scope);
    const why = typeof reason === "string" && reason.trim() ? reason.trim().slice(0, 300) : "operator release";
    return this.store.tx(() => {
      const session = this.ensureSession(scope, scopeK);
      const binding = this.store.get(
        "SELECT * FROM bindings WHERE scope=? AND epoch=? AND state='verified'",
        scopeK, session.epoch,
      );
      if (!binding) {
        throw fail("job_not_found", "no verified binding for this session", { scope: scopeK }, 404);
      }
      const now = this.now();
      this.store.run(
        "UPDATE bindings SET resource_state='idle', freeze_reason=NULL, updated_at=? WHERE id=?",
        now, binding.id,
      );
      this.store.run(
        "UPDATE jobs SET next_action=NULL, updated_at=? WHERE binding_id=? AND state IN ('running','completed','queued')",
        now, binding.id,
      );
      this.event(null, binding.id, scopeK, binding.resource_state, "idle", "binding released by operator", { reason: why });
      return { binding_id: binding.id, scope: scopeK, resource_state: "idle", evidence: "operator_confirmation", reason: why };
    });
  }

  // ---------------------------------------------------------------- binding

  async capabilities() {
    if (!this.capabilitiesCache) {
      try {
        this.capabilitiesCache = await this.adapter.capabilities();
      } catch (err) {
        this.capabilitiesCache = {
          adapter: this.adapter.name, identity: false, conversation_separation: false,
          accept: false, query: false, complete: false, cancel: "unknown",
          evidence_version: "none", verified_at: null, error: errorClass(err),
        };
      }
    }
    return this.capabilitiesCache;
  }

  bindingFor(scopeK, epoch) {
    return this.store.get("SELECT * FROM bindings WHERE scope=? AND epoch=?", scopeK, epoch);
  }

  /** Every new binding of a scope gets the next version: a version is a fact. */
  nextBindingVersion(scopeK) {
    const row = this.store.get("SELECT COALESCE(MAX(binding_version),0) v FROM bindings WHERE scope=?", scopeK);
    return (row?.v ?? 0) + 1;
  }

  /** Sessions may only bind when the adapter proved conversation separation. */
  async assertBindAllowed(scopeK) {
    const caps = await this.capabilities();
    if (caps.conversation_separation) return caps;
    const bound = this.store.get("SELECT COUNT(*) c FROM bindings WHERE state='verified'");
    if (bound.c === 0) return caps;
    throw fail("session_not_bound",
      "the adapter has no verified conversation-separation evidence, so only one session may be bound",
      { adapter: caps.adapter, evidence_version: caps.evidence_version }, 409);
  }

  async ensureBinding(job) {
    const scopeK = job.scope;
    const epoch = job.epoch;
    let binding = this.bindingFor(scopeK, epoch);
    if (binding && binding.state === "verified") return binding;

    if (binding && ["creation_dispatched", "candidate"].includes(binding.state)) {
      // Reconcile: the remote thread may exist even though we never saw the
      // receipt. Never create a second one.
      try {
        const check = await this.adapter.verify(binding);
        if (check.verified) {
          this.store.run(
            "UPDATE bindings SET state='verified', remote_id=COALESCE(?,remote_id), evidence_version=?, verified_at=?, updated_at=? WHERE id=?",
            check.remote_id ?? null, check.evidence_version ?? "adapter", this.now(), this.now(), binding.id,
          );
          this.event(job.id, binding.id, scopeK, binding.state, "verified", "binding reconciled", check.evidence ?? {});
          return this.store.get("SELECT * FROM bindings WHERE id=?", binding.id);
        }
      } catch (err) {
        this.store.run(
          "UPDATE bindings SET state='creation_unknown', freeze_reason=?, updated_at=? WHERE id=?",
          `bind_failed:${errorClass(err)?.name ?? "Error"}`, this.now(), binding.id,
        );
      }
      return null;
    }
    if (binding && binding.state === "creation_unknown") return null;
    if (binding && binding.state === "quarantined") {
      throw fail("binding_not_verified", "the binding for this session is quarantined", {
        reason: binding.freeze_reason,
      }, 409);
    }

    await this.assertBindAllowed(scopeK);
    const bindingId = this.store.tx(() => {
      if (!this.sameAttempt(job)) return null;
      const now = this.now();
      const id = `bind_${randomUUID()}`;
      this.store.run(
        "INSERT INTO bindings(id, scope, epoch, adapter, remote_kind, state, resource_state, account_id, binding_version, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        id, scopeK, epoch, this.adapter.name, this.adapter.kind, "creation_dispatched", "busy",
        job.account_id ?? accountOfScope(scopeK), this.nextBindingVersion(scopeK), now, now,
      );
      this.store.run("UPDATE jobs SET binding_id=? WHERE id=?", id, job.id);
      this.event(job.id, id, scopeK, null, "creation_dispatched", "binding created", { epoch });
      return id;
    });
    if (!bindingId) return null;

    const snapshot = this.store.get("SELECT * FROM snapshots WHERE id=?", job.snapshot_id);
    const envelope = snapshot ? JSON.parse(snapshot.content) : { messages: [], options: {} };
    const marker = `magpie-dot:${job.scope.split("|").pop()}:${epoch}:${job.id.slice(-8)}`;
    let bound;
    try {
      bound = await this.adapter.bind({
        scope: scopeK, epoch, marker, firstMessage: renderPrompt(envelope), job,
      });
    } catch (err) {
      this.store.run(
        "UPDATE bindings SET state='creation_unknown', freeze_reason=?, updated_at=? WHERE id=?",
        `bind_failed:${errorClass(err)?.name ?? "Error"}`, this.now(), bindingId,
      );
      this.event(job.id, bindingId, scopeK, "creation_dispatched", "creation_unknown", "bind failed", { error_class: errorClass(err)?.name ?? "Error" });
      return null;
    }
    this.store.run(
      "UPDATE bindings SET state='candidate', remote_id=?, remote_kind=?, native_task_id=?, remote_context_id=COALESCE(?,remote_context_id), updated_at=? WHERE id=?",
      bound.remote_id ?? null, bound.kind ?? this.adapter.kind, bound.client_id ?? null, bound.context_id ?? null, this.now(), bindingId,
    );
    const candidate = this.store.get("SELECT * FROM bindings WHERE id=?", bindingId);
    const check = await this.adapter.verify(candidate).catch((err) => ({ verified: false, evidence: { error_class: errorClass(err)?.name ?? "Error" } }));
    if (!check.verified) {
      this.store.run(
        "UPDATE bindings SET state='creation_unknown', freeze_reason=?, updated_at=? WHERE id=?",
        JSON.stringify(check.evidence ?? {}), this.now(), bindingId,
      );
      this.event(job.id, bindingId, scopeK, "candidate", "creation_unknown", "verification failed", check.evidence ?? {});
      return null;
    }
    const caps = await this.capabilities();
    this.store.run(
      "UPDATE bindings SET state='verified', remote_id=COALESCE(?,remote_id), capabilities=?, evidence_version=?, verified_at=?, updated_at=? WHERE id=?",
      check.remote_id ?? null, JSON.stringify(caps), caps.evidence_version ?? "adapter", this.now(), this.now(), bindingId,
    );
    this.event(job.id, bindingId, scopeK, "candidate", "verified", "binding verified", check.evidence ?? {});
    return this.store.get("SELECT * FROM bindings WHERE id=?", bindingId);
  }

  // -------------------------------------------------------------- scheduler

  /**
   * Queue order: sessions rotate fairly (the scope with the fewest live turns
   * goes first) and inside one session the submission order is kept
   * (spec 1117 §18).
   */
  queuedJobsFair(limit = 20) {
    const rows = this.store.all("SELECT * FROM jobs WHERE state='queued' ORDER BY created_at ASC LIMIT 200");
    const groups = new Map();
    for (const job of rows) {
      const list = groups.get(job.scope) ?? [];
      list.push(job);
      groups.set(job.scope, list);
    }
    const scopes = [...groups.keys()].sort((a, b) => {
      // Fair rotation counts the live turns of a session, not its queued rows:
      // a session that just ran goes behind (spec 1117 §18).
      const liveA = this.store.get(`SELECT COUNT(*) c FROM jobs WHERE scope=? AND state IN (${TURN_PLACEHOLDERS})`, a).c;
      const liveB = this.store.get(`SELECT COUNT(*) c FROM jobs WHERE scope=? AND state IN (${TURN_PLACEHOLDERS})`, b).c;
      if (liveA !== liveB) return liveA - liveB;
      const lastA = this.store.get(`SELECT MAX(updated_at) t FROM jobs WHERE scope=? AND state<>'queued'`, a).t ?? 0;
      const lastB = this.store.get(`SELECT MAX(updated_at) t FROM jobs WHERE scope=? AND state<>'queued'`, b).t ?? 0;
      if (lastA !== lastB) return lastA - lastB;
      return groups.get(a)[0].created_at - groups.get(b)[0].created_at;
    });
    const out = [];
    for (const scope of scopes) {
      for (const job of groups.get(scope)) {
        out.push(job);
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  /** Claim one queued job for dispatch (native mode). */
  claimNextJob() {
    return this.store.tx(() => {
      const rows = this.queuedJobsFair(20);
      for (const job of rows) {
        const live = this.store.get(
          `SELECT COUNT(*) c FROM jobs WHERE scope=? AND state IN (${TURN_PLACEHOLDERS}) AND id<>?`,
          job.scope, job.id,
        ).c;
        if (live >= this.policy.perSessionTurns) continue;
        if (job.not_before && job.not_before > this.now()) continue; // §18 the account was busy
        if (this.isAccountRevoked(job.account_id ?? accountOfScope(job.scope))) continue; // §29 revoked
        const binding = this.bindingFor(job.scope, job.epoch);
        if (binding) {
          if (binding.state !== "verified") continue;
          if (binding.resource_state !== "idle") continue; // per-Dot execution concurrency 1
        }
        const now = this.now();
        const generation = job.lease_generation + 1;
        this.store.run(
          "UPDATE jobs SET state='dispatching', attempt=attempt+1, lease_generation=?, lease_expires_at=?, binding_id=COALESCE(?,binding_id), adapter_mode=COALESCE(adapter_mode,'native'), claimed_at=?, updated_at=? WHERE id=?",
          generation, now + this.policy.leaseMs, binding?.id ?? null, now, now, job.id,
        );
        if (binding) this.store.run("UPDATE bindings SET resource_state='busy', updated_at=? WHERE id=?", now, binding.id);
        this.event(job.id, binding?.id ?? null, job.scope, "queued", "dispatching", "claimed", { attempt: job.attempt + 1 });
        return this.store.get("SELECT * FROM jobs WHERE id=?", job.id);
      }
      return null;
    });
  }

  /** Dispatch a claimed job through the adapter. */
  async dispatch(job) {
    if (!this.sameAttempt(job)) return;
    let binding;
    try {
      binding = await this.ensureBinding(job);
    } catch (err) {
      this.store.tx(() => {
        if (!this.sameAttempt(job, binding?.id, Boolean(binding))) return;
        this.store.run(
          "UPDATE jobs SET state='failed', error_code=?, error_detail=?, next_action=?, updated_at=? WHERE id=?",
          err.code ?? "internal_error", err.message,
          "this session may not bind a Dot subtask: provide the isolation evidence, then submit again with a new idempotency_key",
          this.now(), job.id,
        );
        this.event(job.id, null, job.scope, "dispatching", "failed", "binding refused", { code: err.code ?? "internal_error" });
      });
      return;
    }
    if (!this.sameAttempt(job, binding?.id, Boolean(binding))) return;
    if (!binding) {
      this.store.tx(() => {
        if (!this.sameAttempt(job, binding?.id, Boolean(binding))) return;
        this.store.run(
          "UPDATE jobs SET state='failed', error_code='binding_creation_unknown', error_detail=?, next_action=?, updated_at=? WHERE id=?",
          "the Dot subtask could not be created or verified",
          "reconcile the binding in the Dot app, then submit again with a new idempotency_key",
          this.now(), job.id,
        );
        this.event(job.id, binding?.id ?? null, job.scope, "dispatching", "failed", "binding not usable", {});
      });
      return;
    }
    // The binding may have just been created by this dispatch: remember it so
    // the poller and the reconciler can find the remote task.
    this.store.run("UPDATE jobs SET binding_id=?, updated_at=? WHERE id=?", binding.id, this.now(), job.id);

    // §18 one Dot account executes one task at a time until the remote tasks of
    // that account are proven to be independent (a different remote id).
    // A busy account makes the turn wait — it is never failed and never merged.
    const conflict = this.accountConflict(job, binding);
    if (conflict) {
      this.store.tx(() => {
        if (!this.sameAttempt(job, binding?.id, Boolean(binding))) return;
        this.assertTransition("dispatching", "queued");
        this.store.run(
          "UPDATE jobs SET state='queued', lease_expires_at=NULL, not_before=?, next_action=?, execution_state='not_started', updated_at=? WHERE id=?",
          this.now() + this.policy.accountRetryMs,
          "the Dot account is busy with another turn: wait for it to finish, then this task is sent",
          this.now(), job.id,
        );
        if (binding) {
          const other = this.store.get(
            `SELECT COUNT(*) c FROM jobs WHERE binding_id=? AND id<>? AND state IN (${TURN_PLACEHOLDERS})`,
            binding.id, job.id,
          ).c;
          if (!other) this.store.run("UPDATE bindings SET resource_state='idle', updated_at=? WHERE id=?", this.now(), binding.id);
        }
        this.event(job.id, binding.id, job.scope, "dispatching", "queued", "the dot account is busy", {
          account: conflict.account, other_job_id: conflict.job_id,
        });
      });
      return;
    }
    const snapshot = this.store.get("SELECT * FROM snapshots WHERE id=?", job.snapshot_id);
    const envelope = snapshot ? JSON.parse(snapshot.content) : { messages: [], options: {} };
    let submitted;
    try {
      submitted = await this.adapter.submit({ binding, prompt: renderPrompt(envelope), job, snapshot: envelope });
    } catch (err) {
      const proven = err.provenNotExecuted === true;
      this.store.tx(() => {
        if (!this.sameAttempt(job, binding?.id, Boolean(binding))) return;
        if (proven) {
          this.store.run(
            "UPDATE jobs SET state='failed', error_code='upstream_not_executed', error_detail=?, updated_at=? WHERE id=?",
            err.message, this.now(), job.id,
          );
          this.event(job.id, binding.id, job.scope, "dispatching", "failed", "upstream rejected, nothing was executed", err.evidence ?? { error: err.message });
        } else {
          this.store.run(
            "UPDATE jobs SET state='uncertain', error_code='uncertain_delivery', error_detail=?, next_action=?, execution_state='unknown', updated_at=? WHERE id=?",
            err.message,
            "the outcome is unknown: query the original task and check its receipt, do not send it again",
            this.now(), job.id,
          );
          this.event(job.id, binding.id, job.scope, "dispatching", "uncertain", "no acceptance proof", { error: err.message });
        }
      });
      return;
    }
    if (!submitted?.accepted) {
      this.store.tx(() => {
        if (!this.sameAttempt(job, binding?.id, Boolean(binding))) return;
        this.store.run(
          "UPDATE jobs SET state='uncertain', error_code='uncertain_delivery', error_detail=?, next_action=?, execution_state='unknown', updated_at=? WHERE id=?",
          "the adapter returned no acceptance proof",
          "the outcome is unknown: query the original task and check its receipt, do not send it again",
          this.now(), job.id,
        );
        this.event(job.id, binding.id, job.scope, "dispatching", "uncertain", "no acceptance proof", submitted ?? {});
      });
      return;
    }
    this.store.tx(() => {
      if (!this.sameAttempt(job, binding.id)) return;
      const acceptedAt = this.now();
      this.store.run(
        "UPDATE jobs SET state='running', remote_id=?, remote_kind=?, progress=?, execution_state='accepted', dispatched_at=?, event_received_at=?, updated_at=? WHERE id=?",
        submitted.remote_id ?? binding.remote_id ?? null, binding.remote_kind,
        JSON.stringify({ accepted: true, receipt_grade: submitted.grade ?? "SUBMITTED" }),
        acceptedAt, acceptedAt, acceptedAt, job.id,
      );
      this.event(job.id, binding.id, job.scope, "dispatching", "running", "accepted by the remote", {
        grade: submitted.grade ?? "SUBMITTED",
      });
    });
  }

  sameAttempt(job, bindingId = job.binding_id, checkBinding = true) {
    const current = this.store.get("SELECT state, lease_generation, binding_id FROM jobs WHERE id=?", job.id);
    return current?.state === job.state && current.lease_generation === job.lease_generation
      && (!checkBinding || current.binding_id === bindingId);
  }

  /** Read a bound native attempt and apply its observation under the same guard. */
  async poll(jobId, states = ["running"]) {
    const job = this.store.get("SELECT * FROM jobs WHERE id=?", jobId);
    if (!job || !states.includes(job.state) || (job.adapter_mode && job.adapter_mode !== "native")) return;
    const binding = job.binding_id ? this.store.get("SELECT * FROM bindings WHERE id=?", job.binding_id) : null;
    if (!binding?.remote_id || binding.state !== "verified") return;
    let view;
    try {
      view = await this.adapter.inspect({ binding, job });
    } catch (err) {
      this.logger?.("poll failed", { job_id: jobId, error_code: err?.code ?? "internal_error", error_class: errorClass(err)?.name ?? "Error" });
    }
    this.store.tx(() => {
      if (!this.sameAttempt(job)) return;
      const current = this.store.get("SELECT state, remote_id, binding_version FROM bindings WHERE id=?", binding.id);
      if (current?.state !== "verified" || current.remote_id !== binding.remote_id || current.binding_version !== binding.binding_version) return;
      const now = this.now();
      // Rotate bounded scans even if a read yields no usable evidence.
      if (job.state === "running" && view) {
        this.store.run("UPDATE jobs SET lease_expires_at=?, updated_at=? WHERE id=?", now + this.policy.leaseMs, now, jobId);
      } else {
        this.store.run("UPDATE jobs SET updated_at=? WHERE id=?", now, jobId);
      }
      const evidence = view?.evidence ?? {};
      const status = view?.status;
      let next;
      let reason;
      if (status === "completed") {
        const result = view.result ?? {};
        const payload = {
          text: typeof result.text === "string" ? result.text : JSON.stringify(result),
          summary: result.summary ?? null,
          context_version: job.snapshot_id,
        };
        this.store.run(
          "UPDATE jobs SET state='completed', result_state='committed', result=?, result_at=?, error_code=NULL, error_detail=NULL, next_action=NULL, updated_at=? WHERE id=?",
          JSON.stringify(payload), now, now, jobId,
        );
        next = "completed";
        reason = "result committed";
      } else if (status === "stopped" && job.state === "cancel_requested") {
        this.store.run(
          "UPDATE jobs SET state='cancelled', remote_stopped='confirmed', error_code=NULL, error_detail=NULL, next_action=NULL, updated_at=? WHERE id=?",
          now, jobId,
        );
        next = "cancelled";
        reason = "remote stop confirmed";
      } else if (status === "failed" || status === "stopped") {
        this.store.run(
          "UPDATE jobs SET state='failed', error_code='remote_failed', error_detail=?, next_action=NULL, updated_at=? WHERE id=?",
          JSON.stringify(evidence), now, jobId,
        );
        next = "failed";
        reason = "remote reported failure";
      } else if (job.state === "uncertain" && status === "running") {
        this.store.run(
          "UPDATE jobs SET state='running', lease_expires_at=?, error_code=NULL, error_detail=NULL, next_action=NULL, updated_at=? WHERE id=?",
          now + this.policy.leaseMs, now, jobId,
        );
        next = "running";
        reason = "reconciled with the remote";
      } else if (["running", "uncertain"].includes(job.state) && (status === "waiting_input" || status === "needs_approval")) {
        next = status === "needs_approval" ? "waiting_approval" : "waiting_input";
        const nextAction = ["chatgpt", "chatgpt_work_cloud"].includes(binding.remote_kind)
          ? "continue the task in its original Work chat thread"
          : next === "waiting_approval" ? "provide a valid approval reference" : "provide a reply to continue";
        this.store.run("UPDATE jobs SET state=?, error_code=NULL, error_detail=NULL, next_action=?, updated_at=? WHERE id=?", next, nextAction, now, jobId);
        reason = "remote needs the caller";
      } else {
        return;
      }
      if (["completed", "cancelled", "failed"].includes(next)) {
        this.settleResource(binding.id, {
          released: evidence.resource_release?.released === true,
          evidence,
          reason: evidence.resource_release?.basis,
        });
      }
      this.assertTransition(job.state, next);
      this.event(jobId, binding.id, job.scope, job.state, next, reason, evidence);
    });
  }

  /**
   * A lost worker or an expired lease never re-queues the job: it becomes
   * uncertain and only reconciliation can resolve it (spec 1117 §17/§18).
   */
  expireLeases() {
    const now = this.now();
    const rows = this.store.all(
      "SELECT id FROM jobs WHERE state IN ('dispatching','running') AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?",
      now,
    );
    for (const row of rows) {
      this.store.tx(() => {
        const job = this.store.get("SELECT * FROM jobs WHERE id=?", row.id);
        if (!job || !["dispatching", "running"].includes(job.state)) return;
        this.assertTransition(job.state, "uncertain");
        this.store.run(
          "UPDATE jobs SET state='uncertain', error_code='lease_expired', error_detail=?, next_action=?, updated_at=? WHERE id=?",
          "the lease expired without a confirmed handover or a committed result",
          "reconcile with the remote task, do not resend blindly",
          now, job.id,
        );
        this.event(job.id, job.binding_id, job.scope, job.state, "uncertain", "lease expired", {});
      });
    }
    return { expired: rows.length };
  }

  /** Reconciliation reads the bound remote without dispatching. */
  async reconcile(jobId) {
    return this.poll(jobId, ["uncertain", "cancel_requested"]);
  }

  // ------------------------------------------------------------ worker ops

  registerWorker({ worker_id, kind = "mcp", capabilities = {} }) {
    const id = typeof worker_id === "string" && worker_id.trim() ? worker_id.trim() : `worker_${randomUUID()}`;
    const now = this.now();
    this.store.run(
      "INSERT INTO workers(id, kind, state, last_heartbeat, capabilities, created_at) VALUES(?,?,?,?,?,?) " +
      "ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, state=excluded.state, last_heartbeat=excluded.last_heartbeat, capabilities=excluded.capabilities",
      id, kind, "online", now, JSON.stringify(capabilities ?? {}), now,
    );
    return { worker_id: id, kind, state: "online" };
  }

  /** One-time short-lived pairing ticket, scoped to principal/account/session. */
  nextBindingRequest(scopeInput) {
    const scope = normalizeScope(scopeInput);
    const scopeK = scopeKey(scope);
    const session = this.ensureSession(scope, scopeK);
    const now = this.now();
    const id = `req_${randomUUID()}`;
    const ticket = randomUUID();
    this.store.run(
      "INSERT INTO binding_requests(id, scope, epoch, state, ticket, expires_at, created_at) VALUES(?,?,?,?,?,?,?)",
      id, scopeK, session.epoch, "issued", ticket, now + this.policy.bindingTicketMs, now,
    );
    return { request_id: id, ticket, scope: { principal: scope.principal, account: scope.account, session: scope.session }, expires_at: now + this.policy.bindingTicketMs };
  }

  /** Claim a binding with a pairing ticket (single use). */
  claimBinding({ ticket, worker_id, capabilities = {} }) {
    return this.store.tx(() => {
      const request = this.store.get("SELECT * FROM binding_requests WHERE ticket=?", ticket);
      if (!request || request.used_at !== null || request.expires_at <= this.now()) {
        throw fail("invalid_args", "the pairing ticket is unknown, used or expired", { field: "ticket" }, 403);
      }
      const scopeK = request.scope;
      const now = this.now();
      this.store.run("UPDATE binding_requests SET state='claimed', used_at=? WHERE id=?", now, request.id);
      let binding = this.store.get("SELECT * FROM bindings WHERE scope=? AND epoch=?", scopeK, request.epoch);
      if (!binding) {
        const id = `bind_${randomUUID()}`;
        this.store.run(
          "INSERT INTO bindings(id, scope, epoch, adapter, remote_kind, state, capabilities, evidence_version, verified_at, resource_state, account_id, binding_version, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          id, scopeK, request.epoch, "mcp", "mcp_worker", "verified", JSON.stringify(capabilities ?? {}),
          "worker-ticket-v1", now, "idle", accountOfScope(scopeK), this.nextBindingVersion(scopeK), now, now,
        );
        binding = this.store.get("SELECT * FROM bindings WHERE id=?", id);
      } else {
        this.store.run("UPDATE bindings SET state='verified', capabilities=?, verified_at=?, updated_at=? WHERE id=?", JSON.stringify(capabilities ?? {}), now, now, binding.id);
        binding = this.store.get("SELECT * FROM bindings WHERE id=?", binding.id);
      }
      this.store.run("UPDATE workers SET last_heartbeat=?, state='online' WHERE id=?", now, worker_id);
      this.event(null, binding.id, scopeK, "creation_dispatched", "verified", "worker claimed the binding", { worker_id });
      return { binding_id: binding.id, scope: scopeK, epoch: binding.epoch, state: binding.state, worker_id };
    });
  }

  /** Worker claims exactly one task (transactional). */
  nextTask({ worker_id, credential_scope }) {
    return this.store.tx(() => {
      const now = this.now();
      const worker = this.store.get("SELECT * FROM workers WHERE id=?", worker_id);
      if (!worker) throw fail("invalid_args", "unknown worker; call register_worker first", { worker_id }, 403);
      const rows = this.queuedJobsFair(20);
      for (const job of rows) {
        if (job.not_before && job.not_before > now) continue; // §18 the account was busy
        if (this.isAccountRevoked(job.account_id ?? accountOfScope(job.scope))) continue; // §29 revoked
        const binding = this.bindingFor(job.scope, job.epoch);
        if (!binding || binding.state !== "verified" || binding.adapter !== "mcp") continue;
        if (credential_scope && binding.scope !== credential_scope) continue;
        if (binding.resource_state !== "idle") continue;
        const live = this.store.get(
          `SELECT COUNT(*) c FROM jobs WHERE scope=? AND state IN (${TURN_PLACEHOLDERS}) AND id<>?`,
          job.scope, job.id,
        ).c;
        if (live >= this.policy.perSessionTurns) continue;
        const snapshot = this.store.get("SELECT * FROM snapshots WHERE id=?", job.snapshot_id);
        const generation = job.lease_generation + 1;
        this.store.run(
          "UPDATE jobs SET state='dispatching', attempt=attempt+1, lease_generation=?, lease_expires_at=?, binding_id=?, adapter_mode='worker', claimed_at=?, updated_at=? WHERE id=?",
          generation, now + this.policy.leaseMs, binding.id, now, now, job.id,
        );
        this.store.run("UPDATE bindings SET resource_state='busy', updated_at=? WHERE id=?", now, binding.id);
        this.event(job.id, binding.id, job.scope, "queued", "dispatching", "worker claimed the task", { worker_id });
        return {
          job_id: job.id,
          scope: job.scope,
          epoch: job.epoch,
          attempt: job.attempt + 1,
          lease_generation: generation,
          lease_expires_at: now + this.policy.leaseMs,
          bytes: snapshot?.bytes ?? null,
          digest: snapshot?.digest ?? null,
          state: "dispatching",
          requires_confirmation: "report_state(started)",
        };
      }
      return null;
    });
  }

  assertLease(job, attempt, generation) {
    if (job.attempt !== attempt || job.lease_generation !== generation) {
      throw fail("lease_invalid", "this worker does not hold the current lease for the job", {
        job_id: job.id, expected_attempt: job.attempt, expected_generation: job.lease_generation,
      }, 409);
    }
    if ((job.lease_expires_at ?? 0) <= this.now()) {
      throw fail("lease_expired", "the lease for this job expired", { job_id: job.id }, 409);
    }
  }

  readContext({ worker_id, job_id, cursor = 0, credential_scope }) {
    const job = this.store.get("SELECT * FROM jobs WHERE id=?", job_id);
    if (!job) throw fail("job_not_found", "no such job", { job_id }, 404);
    // A scoped credential only reaches its own session (spec 1117 §24, G1).
    this.assertCredentialScope(credential_scope, job);
    const worker = this.store.get("SELECT * FROM workers WHERE id=?", worker_id);
    if (!worker) throw fail("invalid_args", "unknown worker", { worker_id }, 403);
    const binding = job.binding_id ? this.store.get("SELECT * FROM bindings WHERE id=?", job.binding_id) : null;
    if (!binding || binding.scope !== job.scope) {
      throw fail("session_not_bound", "this job is not bound to your binding", { job_id }, 409);
    }
    if (job.lease_generation <= 0) {
      throw fail("lease_invalid", "claim the task with next_task before reading its context", { job_id }, 409);
    }
    const snapshot = this.store.get("SELECT * FROM snapshots WHERE id=?", job.snapshot_id);
    const text = snapshot?.content ?? "";
    const offset = Number.isInteger(cursor) && cursor > 0 ? cursor : 0;
    const chunk = 20000;
    const slice = text.slice(offset, offset + chunk);
    return {
      job_id: job.id,
      digest: snapshot?.digest ?? null,
      bytes: snapshot?.bytes ?? null,
      content: slice,
      offset,
      next_cursor: offset + slice.length < text.length ? offset + slice.length : null,
      lease_expires_at: job.lease_expires_at,
    };
  }

  heartbeat({ worker_id, job_id, attempt, generation, progress, credential_scope }) {
    const job = this.store.get("SELECT * FROM jobs WHERE id=?", job_id);
    if (!job) throw fail("job_not_found", "no such job", { job_id }, 404);
    this.assertLease(job, attempt, generation);
    this.assertCredentialScope(credential_scope, job);
    const now = this.now();
    this.store.run(
      "UPDATE jobs SET lease_expires_at=?, progress=?, updated_at=? WHERE id=?",
      now + this.policy.leaseMs, JSON.stringify({ progress: progress ?? null, at: now }), now, job_id,
    );
    this.store.run("UPDATE workers SET last_heartbeat=?, state='online' WHERE id=?", now, worker_id);
    return {
      job_id: job.id,
      lease_expires_at: now + this.policy.leaseMs,
      progress_accepted: true,
      cancel_requested: job.cancel_intent === "requested",
      pause_requested: false,
    };
  }

  completeTask({ worker_id, job_id, attempt, generation, result, credential_scope }) {
    return this.store.tx(() => {
      const job = this.store.get("SELECT * FROM jobs WHERE id=?", job_id);
      if (!job) throw fail("job_not_found", "no such job", { job_id }, 404);
      const payload = JSON.stringify(result ?? {});
      if (job.result_state === "committed") {
        if (job.result !== payload) {
          throw fail("result_conflict", "a different result was already committed for this job", { job_id }, 409);
        }
        return { job_id: job.id, state: job.state, idempotent_replay: true };
      }
      this.assertLease(job, attempt, generation);
      this.assertCredentialScope(credential_scope, job);
      if (job.adapter_mode && job.adapter_mode !== "worker") {
        throw fail("invalid_state_transition", "this job runs on the native adapter, not on a worker", {
          job_id: job.id, adapter_mode: job.adapter_mode,
        }, 409);
      }
      const binding = job.binding_id ? this.store.get("SELECT * FROM bindings WHERE id=?", job.binding_id) : null;
      const now = this.now();
      this.store.run(
        "UPDATE jobs SET state='completed', result_state='committed', result=?, result_at=?, updated_at=? WHERE id=?",
        payload, now, now, job_id,
      );
      if (binding) {
        // A worker callback does not prove that the delegated work has ended
        // (spec 1117 §13): the binding stays busy until an operator releases it.
        this.settleResource(binding.id, {
          released: false,
          evidence: { worker_id },
          reason: "a worker callback does not prove that the delegated work has finished",
        });
      }
      this.event(job_id, binding?.id ?? null, job.scope, job.state, "completed", "worker completed the task", { worker_id });
      return { job_id: job.id, state: "completed", idempotent_replay: false };
    });
  }

  reportState({ worker_id, job_id, attempt, generation, state, evidence, credential_scope }) {
    const allowed = { waiting_input: "waiting_input", needs_approval: "waiting_approval", failed: "failed", stopped: "cancel_requested" };
    const next = allowed[state];
    if (!next && state !== "started") {
      throw fail("invalid_args", "state must be started, waiting_input, needs_approval, failed or stopped", { field: "state" });
    }
    return this.store.tx(() => {
      const job = this.store.get("SELECT * FROM jobs WHERE id=?", job_id);
      if (!job) throw fail("job_not_found", "no such job", { job_id }, 404);
      this.assertLease(job, attempt, generation);
      const binding = job.binding_id ? this.store.get("SELECT * FROM bindings WHERE id=?", job.binding_id) : null;
      this.assertCredentialScope(credential_scope, job);
      if (binding && binding.scope !== job.scope) {
        throw fail("session_not_bound", "this job is not bound to your binding", { job_id }, 409);
      }
      if (state === "started") {
        // The worker confirms the protocol handover: dispatching -> running.
        if (job.state !== "dispatching") {
          throw fail("invalid_state_transition", "only a claimed task can be started", {
            job_id: job.id, state: job.state,
          }, 409);
        }
        this.store.run("UPDATE jobs SET state='running', execution_state='accepted', dispatched_at=?, event_received_at=?, updated_at=? WHERE id=?", this.now(), this.now(), this.now(), job_id);
        this.event(job_id, binding?.id ?? null, job.scope, job.state, "running", "worker confirmed the handover", { worker_id, evidence });
        return { job_id: job.id, state: "running" };
      }
      this.store.run("UPDATE jobs SET state=?, error_detail=?, updated_at=? WHERE id=?", next, JSON.stringify(evidence ?? {}), this.now(), job_id);
      this.event(job_id, binding?.id ?? null, job.scope, job.state, next, "worker reported state", { worker_id, evidence });
      return { job_id: job.id, state: next };
    });
  }

  // -------------------------------------------------------------- page view

  async snapshot() {
    const bindings = this.store.all("SELECT * FROM bindings ORDER BY updated_at DESC LIMIT 100").map((b) => ({
      id: b.id, scope: b.scope, state: b.state, resource_state: b.resource_state,
      binding_version: b.binding_version, evidence_version: b.evidence_version,
      verified_at: b.verified_at, remote_kind: b.remote_kind, remote_id: b.remote_id,
      freeze_reason: b.freeze_reason,
    }));
    const jobs = this.store.all("SELECT * FROM jobs ORDER BY created_at DESC LIMIT 100").map((j) => ({
      id: j.id, scope: j.scope, state: j.state, revision: j.revision, attempt: j.attempt,
      created_at: j.created_at, updated_at: j.updated_at, error_code: j.error_code,
      cancel_intent: j.cancel_intent, remote_stopped: j.remote_stopped, result_state: j.result_state,
      execution_state: j.execution_state ?? "not_started",
      account_id: j.account_id ?? null,
      progress_points: {
        queued_at: j.queued_at ?? null,
        event_received_at: j.event_received_at ?? null,
        claimed_at: j.claimed_at ?? null,
        result_submitted_at: j.result_at ?? null,
      },
      wait_ms: j.queued_at && j.claimed_at ? j.claimed_at - j.queued_at : null,
      execution_ms: j.dispatched_at && j.result_at ? j.result_at - j.dispatched_at : null,
      needs_user_action: ["waiting_input", "waiting_approval"].includes(j.state),
      next_action: j.next_action ?? null,
    }));
    const revokedAccounts = this.store.all(
      "SELECT * FROM revoked_accounts ORDER BY revoked_at DESC LIMIT 50",
    ).map((r) => ({ account: r.account, reason: r.reason ?? null, revoked_at: r.revoked_at }));
    const workers = this.store.all("SELECT * FROM workers ORDER BY last_heartbeat DESC LIMIT 50").map((w) => ({
      id: w.id, kind: w.kind, state: w.state, last_heartbeat: w.last_heartbeat,
    }));
    const lease = this.leaseInfo();
    const caps = await this.capabilities();
    return {
      generated_at: this.now(),
      lease,
      capabilities: caps,
      dispatch_mode: this.dispatchMode,
      bindings,
      jobs,
      workers,
      revoked_accounts: revokedAccounts,
      queue_depth: this.store.get("SELECT COUNT(*) c FROM jobs WHERE state IN ('queued','dispatching')").c,
    };
  }

  /**
   * §29 three retention windows: the results, the original text and the
   * idempotency digests die at different times. The tombstone outlives the
   * payload, so an expired key still fails loudly instead of creating a second
   * job.
   */
  /**
   * §29 an epoch is sealed when the session moved on to a newer one. Only a
   * sealed epoch may lose its detail records; a live epoch keeps its digest.
   */
  epochSealed(scope, epoch) {
    const session = this.store.get("SELECT epoch FROM sessions WHERE scope=?", scope);
    if (!session) return true;
    return session.epoch > epoch;
  }

  purge(retentionMs = this.policy.retentionMs) {
    const now = this.now();
    const resultCutoff = now - retentionMs;
    const contentCutoff = now - Math.max(retentionMs, this.policy.contentRetentionMs);
    const digestCutoff = now - Math.max(retentionMs, this.policy.digestRetentionMs);
    const rows = this.store.all(
      "SELECT id FROM jobs WHERE state IN ('completed','failed','cancelled') AND updated_at <= ?",
      resultCutoff,
    );
    for (const row of rows) {
      this.store.run("UPDATE jobs SET result=NULL, result_purged_at=?, purged=1 WHERE id=?", now, row.id);
    }
    // The original text and the immutable snapshots go with their own window.
    const contentRows = this.store.all(
      "SELECT id, scope, epoch FROM jobs WHERE state IN ('completed','failed','cancelled') AND updated_at <= ? AND content_purged_at IS NULL",
      contentCutoff,
    );
    let contentPurged = 0;
    for (const row of contentRows) {
      // §29 only a sealed epoch may lose its detail records.
      if (!this.epochSealed(row.scope, row.epoch)) continue;
      const live = this.store.get(
        `SELECT COUNT(*) c FROM jobs WHERE scope=? AND state IN (${ACTIVE_PLACEHOLDERS})`,
        row.scope,
      ).c;
      if (live.c > 0) continue; // the scope still runs: keep its history
      this.store.run("DELETE FROM snapshots WHERE job_id=?", row.id);
      this.store.run("DELETE FROM context_layers WHERE scope=? AND epoch=?", row.scope, row.epoch);
      this.store.run("UPDATE jobs SET content_purged_at=? WHERE id=?", now, row.id);
      contentPurged += 1;
    }
    // The idempotency digest dies last: the tombstone still answers that the
    // key was used, it just cannot prove the content any more.
    const digestRows = this.store.all(
      "SELECT id, scope, epoch FROM jobs WHERE state IN ('completed','failed','cancelled') AND updated_at <= ? AND digest_purged_at IS NULL",
      digestCutoff,
    );
    let digestsExpired = 0;
    for (const row of digestRows) {
      // The digest of a live epoch survives: a retry must still be classified.
      if (!this.epochSealed(row.scope, row.epoch)) continue;
      this.store.run(
        "UPDATE jobs SET content_digest=?, input_digest=?, digest_purged_at=?, purged=1 WHERE id=?",
        `expired:${row.id}`, `expired:${row.id}`, now, row.id,
      );
      digestsExpired += 1;
    }
    return { purged: rows.length, content_purged: contentPurged, digests_expired: digestsExpired };
  }
}
