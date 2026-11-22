// magpie-dot — the Dot task queue.
//
// Extracted from magpie-cloud-agents@0.2.0 (MIT): providers/dots-queue.mjs at
// commit 3c1f4acbe1159e48c6fab424ce215eb23cda85e7. The upstream public names
// (mintToken, equalSecret, DotsQueue) and the upstream call shape (list /
// claim / complete / release) are kept.
//
// Patched for this plugin (spec 1117 section 30):
//   * the in-memory Map is the plugin's SQLite store: a task survives a
//     restart and is recovered from the ledger instead of being lost;
//   * scope, binding and idempotency are part of the row, so one key never
//     produces a second task;
//   * an expired lease NEVER re-queues the task. It becomes uncertain and
//     has to be reconciled against the remote before anything is sent again;
//   * cancel records the intent; it never claims the remote stopped.
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto"

import { scopeKey } from "../lib/transcript.mjs"
export const mintToken = () => randomBytes(24).toString("base64url")
export function equalSecret(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false
  const a = Buffer.from(left), b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Terminal states: the row is kept for the retention window, then dropped. */
const TERMINAL = ["completed", "failed", "cancelled", "expired"]
/** States the ledger still owns: pickable, running, or to be reconciled. */
const ACTIVE = ["queued", "running", "uncertain", "cancel_requested"]

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS dot_queue_tasks(",
  "  id TEXT PRIMARY KEY,",
  "  queue TEXT NOT NULL DEFAULT 'dot',",
  "  scope TEXT NOT NULL DEFAULT '',",
  "  binding_id TEXT,",
  "  job_id TEXT,",
  "  idempotency_key TEXT,",
  "  content_digest TEXT,",
  "  prompt TEXT NOT NULL,",
  "  instructions TEXT,",
  "  payload TEXT,",
  "  status TEXT NOT NULL,",
  "  revision INTEGER NOT NULL DEFAULT 1,",
  "  attempts INTEGER NOT NULL DEFAULT 0,",
  "  lease_token TEXT,",
  "  lease_expires_at INTEGER,",
  "  expires_at INTEGER NOT NULL,",
  "  created_at INTEGER NOT NULL,",
  "  updated_at INTEGER NOT NULL,",
  "  finished_at INTEGER,",
  "  result TEXT,",
  "  error TEXT,",
  "  cancel_reason TEXT,",
  "  remote_stopped INTEGER",
 ");",
  "CREATE UNIQUE INDEX IF NOT EXISTS dot_queue_idem",
  "  ON dot_queue_tasks(scope, idempotency_key) WHERE idempotency_key IS NOT NULL;",
].join("\n")

function queueError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/** The ledger key of a scope: the same key the store uses. */
function scopeOf(scope) {
  if (scope == null || scope === "") return ""
  return typeof scope === "string" ? scope : scopeKey(scope)
}

function toTask(row) {
  if (!row) return null
  return {
    id: row.id,
    task_id: row.id,
    queue: row.queue,
    scope: row.scope,
    binding_id: row.binding_id ?? null,
    job_id: row.job_id ?? null,
    idempotency_key: row.idempotency_key ?? null,
    prompt: row.prompt,
    instructions: row.instructions,
    payload: row.payload ? JSON.parse(row.payload) : null,
    status: row.status,
    created_at: new Date(row.created_at).toISOString(),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revision: row.revision,
    attempts: row.attempts,
    lease: row.lease_token ? { token: row.lease_token, expiresAt: row.lease_expires_at } : null,
    result: row.result ? JSON.parse(row.result) : null,
    error: row.error ?? null,
    cancel_reason: row.cancel_reason ?? null,
    remote_stopped: row.remote_stopped == null ? null : Boolean(row.remote_stopped),
    finished_at: row.finished_at ?? null,
  }
}

export class DotsQueue {
  constructor({ store, policy = {}, now = Date.now, ttlMs, leaseMs, retentionMs, capacity } = {}) {
    if (!store) throw queueError("invalid_args", "DotsQueue needs a store")
    this.store = store
    this.now = now
    this.ttlMs = ttlMs ?? policy.ttlMs ?? 1800000
    this.leaseMs = leaseMs ?? policy.leaseMs ?? 300000
    this.retentionMs = retentionMs ?? policy.retentionMs ?? 600000
    this.capacity = capacity ?? policy.capacity ?? policy.maxQueue ?? 200
    this.listeners = new Set()
    this.mintToken = mintToken
    this.equalSecret = equalSecret
    store.exec(SCHEMA)
  }

  #patch(id, fields) {
    const entries = Object.entries(fields).filter(([, value]) => value !== undefined)
    const touched = entries.find(([key]) => key === "updated_at")
    const rest = entries.filter(([key]) => key !== "updated_at")
    if (!rest.length) return
    const sql = "UPDATE dot_queue_tasks SET "
      + rest.map(([key]) => key + " = ?").join(", ")
      + ", updated_at = ? WHERE id = ?"
    this.store.run(sql, ...rest.map(([, value]) => value), touched ? touched[1] : this.now(), id)
  }

  #row(id) { return this.store.get("SELECT * FROM dot_queue_tasks WHERE id = ?", id) }

  onAvailable(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  available(task) { for (const listener of this.listeners) listener(this.public(task)) }
  public(task) { const { lease, ...row } = task; return structuredClone(row) }

  maintain() {
    const now = this.now()
    for (const row of this.store.all("SELECT * FROM dot_queue_tasks")) {
      if (TERMINAL.includes(row.status)) {
        if (row.finished_at != null && now >= row.finished_at + this.retentionMs) {
          this.store.run("DELETE FROM dot_queue_tasks WHERE id = ?", row.id)
        }
        continue
      }
      if (now >= row.expires_at) {
        this.#patch(row.id, { status: "expired", finished_at: now, lease_token: null, lease_expires_at: null, revision: row.revision + 1 })
        continue
      }
      if (row.status === "running" && row.lease_expires_at != null && now >= row.lease_expires_at) {
        // An expired lease is not permission to send the task again: the remote
        // may already hold it. The task becomes uncertain and is reconciled
        // against the remote before anything is sent.
        this.#patch(row.id, { status: "uncertain", lease_token: null, lease_expires_at: null, error: "lease_expired", revision: row.revision + 1 })
      }
    }
  }

  enqueue(prompt, options = {}) {
    this.maintain()
    const {
      scope = "", bindingId = null, jobId = null, idempotencyKey = null,
      contentDigest = null, instructions = null, payload = null, queue = "dot",
    } = options
    const key = scopeOf(scope)
    if (idempotencyKey) {
      const existing = this.store.get(
        "SELECT * FROM dot_queue_tasks WHERE scope = ? AND idempotency_key = ?",
        key, idempotencyKey,
      )
      if (existing) {
        if (contentDigest && existing.content_digest && existing.content_digest !== contentDigest) {
          throw queueError("idempotency_conflict", "Idempotency key already used with different content")
        }
        return this.public(toTask(existing))
      }
    }
    const active = this.store.get(
      "SELECT COUNT(*) AS n FROM dot_queue_tasks WHERE status NOT IN ('completed','failed','cancelled','expired')",
    )
    if ((active?.n ?? 0) >= this.capacity) throw queueError("queue_full", "Task queue is full")
    const now = this.now()
    const id = "task_" + randomUUID()
    const body = payload ?? { messages: [{ role: "user", content: prompt }] }
    const columns = {
      id, queue, scope: key, binding_id: bindingId, job_id: jobId,
      idempotency_key: idempotencyKey, content_digest: contentDigest,
      prompt: String(prompt ?? ""), instructions: instructions ?? String(prompt ?? ""),
      payload: JSON.stringify(body), status: "queued", revision: 1, attempts: 0,
      lease_token: null, lease_expires_at: null, expires_at: now + this.ttlMs,
      created_at: now, updated_at: now, finished_at: null, result: null, error: null,
      cancel_reason: null, remote_stopped: null,
    }
    const names = Object.keys(columns)
    const sql = "INSERT INTO dot_queue_tasks (" + names.join(", ") + ") VALUES ("
      + names.map(() => "?").join(", ") + ")"
    this.store.run(sql, ...names.map((name) => columns[name]))
    const task = toTask(this.#row(id))
    this.available(task)
    return this.public(task)
  }

  get(id) {
    this.maintain()
    const row = this.#row(id)
    return row ? this.public(toTask(row)) : undefined
  }

  list({ queue = "dot", status, scope } = {}) {
    this.maintain()
    const tasks = this.store.all("SELECT * FROM dot_queue_tasks WHERE queue = ? ORDER BY created_at ASC, id ASC", queue)
      .map(toTask)
      .filter((task) => (scope == null || task.scope === scope)
        && (status ? task.status === status : ACTIVE.includes(task.status)))
      .map((task) => this.public(task))
    return { tasks, next_cursor: null }
  }

  claim(id, options = {}) {
    this.maintain()
    const { scope = null } = options
    const row = id
      ? this.#row(id)
      : this.store.get("SELECT * FROM dot_queue_tasks WHERE status = 'queued' ORDER BY created_at ASC, id ASC LIMIT 1")
    if (!row || row.status !== "queued") throw queueError("lease_invalid", "Task is not available")
    if (scope != null && row.scope !== scope) throw queueError("lease_invalid", "Task is not available")
    const now = this.now()
    const token = mintToken()
    this.#patch(row.id, {
      status: "running", attempts: row.attempts + 1, revision: row.revision + 1,
      lease_token: token, lease_expires_at: Math.min(now + this.leaseMs, row.expires_at),
    })
    const task = toTask(this.#row(row.id))
    return { task: this.public(task), lease_token: token }
  }

  leased(id, token) {
    this.maintain()
    const row = this.#row(id)
    if (!row || !row.lease_token || !equalSecret(row.lease_token, token)) {
      throw queueError("lease_invalid", "Lease is no longer valid")
    }
    if (row.lease_expires_at != null && this.now() >= row.lease_expires_at) {
      throw queueError("lease_invalid", "Lease is no longer valid")
    }
    return toTask(row)
  }

  complete(id, token, result) {
    const task = this.leased(id, token)
    if (task.status === "completed" && JSON.stringify(task.result) === JSON.stringify(result)) {
      return { task: this.public(task) }
    }
    if (task.status !== "running") throw queueError("lease_invalid", "Lease is no longer valid")
    this.#patch(id, {
      status: "completed", result: JSON.stringify(result ?? null),
      finished_at: this.now(), revision: task.revision + 1,
    })
    return { task: this.public(toTask(this.#row(id))) }
  }

  release(id, token, retry = true, error = "") {
    const task = this.leased(id, token)
    if (task.status !== "running") throw queueError("lease_invalid", "Lease is no longer valid")
    if (retry) {
      // An explicit hand-back by the holder, not a lapsed lease: the task may
      // go back to the queue.
      this.#patch(id, { status: "queued", error, lease_token: null, lease_expires_at: null, revision: task.revision + 1 })
    } else {
      this.#patch(id, {
        status: "failed", error, lease_token: null, lease_expires_at: null,
        finished_at: this.now(), revision: task.revision + 1,
      })
    }
    const updated = toTask(this.#row(id))
    if (retry) this.available(updated)
    return { task: this.public(updated) }
  }

  cancel(id, options = {}) {
    this.maintain()
    const row = this.#row(id)
    if (!row) return undefined
    if (TERMINAL.includes(row.status)) return this.public(toTask(row))
    // The remote may still be running the task: record the intent, never claim
    // that it stopped.
    this.#patch(id, {
      status: "cancel_requested", cancel_reason: options.reason ?? null,
      remote_stopped: null, lease_token: null, lease_expires_at: null, revision: row.revision + 1,
    })
    return this.public(toTask(this.#row(id)))
  }

  clear() { this.store.run("DELETE FROM dot_queue_tasks"); this.listeners.clear() }
}

/** The queue the service layer calls: the upstream shape over the SQLite store. */
export function createQueue({ store, policy = {}, ...rest } = {}) {
  return new DotsQueue({ store, policy, ...rest })
}
