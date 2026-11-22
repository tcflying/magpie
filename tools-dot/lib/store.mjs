// magpie-dot — persistent state (SQLite) for jobs, bindings, events, operations.
//
// One schema, two thin drivers: node:sqlite (broker + tests run under Node) and
// bun:sqlite (Magpie's Bun plugin host). Booleans are stored as 0/1 because
// neither driver accepts JS booleans as bind parameters.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";

let whoamiCache = null;

/**
 * §29 the data dir holds the transcripts, the results and the owner token.
 * Only the current user may read it. Best effort: when the platform refuses
 * the change the default permissions stay in place.
 */
export function restrictDataDir(dir) {
  try {
    if (process.platform === "win32") {
      if (whoamiCache === null) {
        whoamiCache = execFileSync("whoami", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      }
      execFileSync("icacls", [dir, "/inheritance:r", "/grant:r", `${whoamiCache}:(OI)(CI)F`], { stdio: "ignore" });
    } else {
      fs.chmodSync(dir, 0o700);
    }
  } catch {
    // the platform refused the change: keep the platform default
  }
}

const SCHEMA = `
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS sessions(
  scope TEXT PRIMARY KEY, principal TEXT NOT NULL, account TEXT NOT NULL, session_id TEXT NOT NULL,
  epoch INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS bindings(
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, epoch INTEGER NOT NULL, adapter TEXT NOT NULL,
  remote_kind TEXT NOT NULL, remote_id TEXT, remote_context_id TEXT, native_task_id TEXT,
  binding_version INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL,
  capabilities TEXT NOT NULL DEFAULT '{}', evidence_version TEXT, verified_at INTEGER,
  freeze_reason TEXT, resource_state TEXT NOT NULL DEFAULT 'idle',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS bindings_scope_epoch ON bindings(scope, epoch);

CREATE TABLE IF NOT EXISTS jobs(
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, epoch INTEGER NOT NULL,
  idempotency_key TEXT NOT NULL, content_digest TEXT NOT NULL, input_digest TEXT NOT NULL,
  snapshot_id TEXT, parent_revision INTEGER, revision INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0,
  lease_generation INTEGER NOT NULL DEFAULT 0, lease_expires_at INTEGER,
  remote_id TEXT, remote_kind TEXT, binding_id TEXT,
  result TEXT, result_state TEXT NOT NULL DEFAULT 'none',
  cancel_intent TEXT, cancel_reason TEXT, remote_stopped TEXT,
  progress TEXT, next_action TEXT, error_code TEXT, error_detail TEXT,
  adapter_mode TEXT,
  purged INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS jobs_idem ON jobs(scope, idempotency_key);
CREATE INDEX IF NOT EXISTS jobs_state ON jobs(state);
CREATE INDEX IF NOT EXISTS jobs_scope ON jobs(scope);

CREATE TABLE IF NOT EXISTS events(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT, binding_id TEXT, scope TEXT,
  before_state TEXT, after_state TEXT, reason TEXT, evidence_digest TEXT, at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS owners(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 1,
  renewed_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, incarnation TEXT);

CREATE TABLE IF NOT EXISTS operations(
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, idempotency_key TEXT NOT NULL, kind TEXT NOT NULL,
  param_digest TEXT NOT NULL, send_state TEXT NOT NULL, receipt TEXT, job_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS operations_idem ON operations(scope, idempotency_key);

CREATE TABLE IF NOT EXISTS snapshots(
  id TEXT PRIMARY KEY, job_id TEXT, bytes INTEGER NOT NULL, digest TEXT NOT NULL,
  content TEXT NOT NULL, source_digest TEXT, created_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS context_layers(
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, epoch INTEGER NOT NULL, kind TEXT NOT NULL,
  content TEXT NOT NULL, digest TEXT NOT NULL, replaced_from TEXT, replaced_to TEXT,
  created_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS approvals(
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, job_id TEXT, action_digest TEXT NOT NULL,
  expires_at INTEGER NOT NULL, used_at INTEGER, created_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS binding_requests(
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, epoch INTEGER NOT NULL, state TEXT NOT NULL,
  ticket TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, created_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS credentials(
  id TEXT PRIMARY KEY, scope TEXT, principal TEXT, account TEXT, session TEXT,
  token_hash TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'session',
  expires_at INTEGER, revoked_at INTEGER, last_used_at INTEGER, created_at INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS credentials_hash ON credentials(token_hash);

CREATE TABLE IF NOT EXISTS workers(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, state TEXT NOT NULL,
  last_heartbeat INTEGER NOT NULL, capabilities TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL);

-- A revoked account may not claim or read that account's data (spec 1117 §15/§29).
CREATE TABLE IF NOT EXISTS revoked_accounts(
  account TEXT PRIMARY KEY, scope TEXT, reason TEXT, revoked_at INTEGER NOT NULL);
`;

async function loadDriver() {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    return {
      kind: "node",
      open(file) {
        const db = new DatabaseSync(file);
        return {
          raw: db,
          exec: (sql) => db.exec(sql),
          prepare: (sql) => {
            const st = db.prepare(sql);
            return { run: (...a) => st.run(...a), get: (...a) => st.get(...a), all: (...a) => st.all(...a) };
          },
          close: () => db.close(),
        };
      },
    };
  } catch {
    const { Database } = await import("bun:sqlite");
    return {
      kind: "bun",
      open(file) {
        const db = new Database(file, { create: true });
        return {
          raw: db,
          exec: (sql) => db.exec(sql),
          prepare: (sql) => {
            const st = db.query(sql);
            return { run: (...a) => st.run(...a), get: (...a) => st.get(...a), all: (...a) => st.all(...a) };
          },
          close: () => db.close(),
        };
      },
    };
  }
}

/** Stable content digest (sha256 hex) used for idempotency and snapshot identity. */
export function digest(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Columns that were added after the first release. CREATE TABLE IF NOT EXISTS
 * never changes an existing table, so an older database would miss them and
 * every write would fail with "no such column".
 */
const MIGRATIONS = [
  { table: "jobs", column: "adapter_mode", type: "TEXT" },
  // §25 execution state, §10 identity fields, §29 progress points and the
  // separate retention marks.
  { table: "jobs", column: "execution_state", type: "TEXT" },
  { table: "jobs", column: "attempt_id", type: "TEXT" },
  { table: "jobs", column: "principal_id", type: "TEXT" },
  { table: "jobs", column: "account_id", type: "TEXT" },
  { table: "jobs", column: "session_id", type: "TEXT" },
  { table: "jobs", column: "session_epoch", type: "INTEGER" },
  { table: "jobs", column: "mcp_session_id", type: "TEXT" },
  { table: "jobs", column: "openai_session_id", type: "TEXT" },
  { table: "jobs", column: "remote_context_id", type: "TEXT" },
  { table: "jobs", column: "parent_dot_id", type: "TEXT" },
  { table: "jobs", column: "binding_version", type: "INTEGER" },
  { table: "jobs", column: "queued_at", type: "INTEGER" },
  { table: "jobs", column: "dispatched_at", type: "INTEGER" },
  { table: "jobs", column: "claimed_at", type: "INTEGER" },
  { table: "jobs", column: "result_at", type: "INTEGER" },
  { table: "jobs", column: "content_purged_at", type: "INTEGER" },
  { table: "jobs", column: "result_purged_at", type: "INTEGER" },
  // §18 a deferred turn waits until the Dot account is free again
  { table: "jobs", column: "not_before", type: "INTEGER" },
  // §29 the account a binding belongs to; a revoked account may not be used
  { table: "bindings", column: "account_id", type: "TEXT" },
  // §29 the fourth progress point of a turn and the digest retention stamp
  { table: "jobs", column: "event_received_at", type: "INTEGER" },
  { table: "jobs", column: "digest_purged_at", type: "INTEGER" },
];

function migrateColumns(db) {
  for (const m of MIGRATIONS) {
    const columns = db.prepare(`PRAGMA table_info(${m.table})`).all().map((c) => c.name);
    if (!columns.includes(m.column)) {
      db.exec(`ALTER TABLE ${m.table} ADD COLUMN ${m.column} ${m.type}`);
    }
  }
}

export class Store {
  constructor(db, dir) {
    this.db = db;
    this.dir = dir;
    this.inTx = false;
  }

  static async open({ dir }) {
    fs.mkdirSync(dir, { recursive: true });
    restrictDataDir(dir);
    const driver = await loadDriver();
    const file = path.join(dir, "magpie-dot.db");
    let db;
    try {
      db = driver.open(file);
      db.exec(SCHEMA);
    } catch (err) {
      // A broken or unreadable database stops the intake; the file is kept as it
      // is so it can be inspected or restored (spec 1117 §15).
      try { db?.close?.(); } catch { /* ignore */ }
      const broken = new Error(
        `DB_UNREADABLE: the task database at ${file} cannot be opened or migrated: ${err.message}`,
      );
      broken.code = "db_unreadable";
      broken.file = file;
      throw broken;
    }
    const store = new Store(db, dir);
    store.driver = driver.kind;
    migrateColumns(db);
    store.incarnation = store.checkIncarnation();
    return store;
  }

  /**
   * One incarnation per data dir. The sidecar remembers how far this database has
   * ever advanced; a database that went backwards was replaced by an old backup,
   * so its unfinished jobs are quarantined instead of being sent again.
   */
  checkIncarnation() {
    let row = this.get("SELECT value FROM meta WHERE key='incarnation'");
    if (!row) {
      const id = randomUUID();
      this.run("INSERT INTO meta(key,value) VALUES('incarnation',?)", id);
      row = { value: id };
    }
    const max = this.get("SELECT COALESCE(MAX(seq),0) AS seq, COALESCE(MAX(at),0) AS at FROM events");
    const sidecar = path.join(this.dir, "incarnation.json");
    let side = null;
    try { side = JSON.parse(fs.readFileSync(sidecar, "utf8")); } catch { side = null; }
    if (side && (max.seq < side.max_seq || max.at < side.max_at)) {
      const id = randomUUID();
      this.run("UPDATE meta SET value=? WHERE key='incarnation'", id);
      const now = Date.now();
      const unfinished = this.all(
        "SELECT id FROM jobs WHERE state IN ('queued','dispatching','running','waiting_input','waiting_approval','cancel_requested','uncertain')",
      );
      for (const job of unfinished) {
        this.run(
          "UPDATE jobs SET state='uncertain', error_code='restore_quarantine', next_action=?, updated_at=? WHERE id=?",
          "the database was restored from an older backup: reconcile with the remote before sending again",
          now, job.id,
        );
      }
      this.run(
        "UPDATE bindings SET state='quarantined', freeze_reason='restore_quarantine', updated_at=? WHERE state='verified'",
        now,
      );
      this.run(
        "INSERT INTO events(scope, before_state, after_state, reason, at) VALUES(NULL,'restored','quarantined','restore_quarantine',?)",
        now,
      );
      this.writeSidecar();
      return id;
    }
    this.writeSidecar();
    return row.value;
  }

  /** Sidecar hint: how far this database has ever advanced. */
  writeSidecar() {
    try {
      const max = this.get("SELECT COALESCE(MAX(seq),0) AS seq, COALESCE(MAX(at),0) AS at FROM events");
      const inc = this.get("SELECT value FROM meta WHERE key='incarnation'");
      fs.writeFileSync(
        path.join(this.dir, "incarnation.json"),
        JSON.stringify({ incarnation: inc?.value ?? null, max_seq: max?.seq ?? 0, max_at: max?.at ?? 0 }),
      );
    } catch { /* the sidecar is a hint, never a hard failure */ }
  }

  exec(sql) { this.db.exec(sql); }

  run(sql, ...params) { return this.db.prepare(sql).run(...params); }
  get(sql, ...params) { return this.db.prepare(sql).get(...params) ?? null; }
  all(sql, ...params) { return this.db.prepare(sql).all(...params); }

  /** Synchronous transaction. Nested calls join the outer transaction. */
  tx(fn) {
    if (this.inTx) return fn();
    this.inTx = true;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      this.writeSidecar();
      return out;
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      throw err;
    } finally {
      this.inTx = false;
    }
  }

  close() { try { this.db.close(); } catch { /* ignore */ } }
}

export function nowMs() { return Date.now(); }
