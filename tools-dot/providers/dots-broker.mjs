// magpie-dot — the broker: persistent store + scheduler + HTTP surfaces.
//
// The broker owns the durable state and the queue. The magpie plugin host is a
// thin client that renews a life lease (5s renew / 15s expiry). When the lease
// expires the broker is suspended: it hands out no new work and starts no new
// dispatch, but results of already dispatched work stay collectable (spec §24).
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Store } from "../lib/store.mjs";
import { DotService } from "./dots.mjs";
import { NativeDotAdapter } from "./dots-native.mjs";
import { FakeDotAdapter } from "./dots-fake.mjs";
import { createMcpHandler, LEASE_GATED_TOOLS } from "./dots-mcp.mjs";
// §30 the token minting and the timing safe compare are the upstream ones.
import { equalSecret, mintToken } from "./dots-queue.mjs";
import { fail } from "../lib/errors.mjs";
import { redactLog, errorClass } from "../lib/redact.mjs";
import { normalizeScope, scopeKey } from "../lib/transcript.mjs";
import { sendJson, sendText, readJson, bearerToken, originAllowed, isLoopback, errorResponse } from "../lib/http.mjs";

export const DEFAULT_PORT = 39311;
/** Control operations that only the owner token may run. */
const OWNER_ONLY_OPS = new Set([
  "status_broker", "version", "lease_renew", "approve", "credential", "release_binding", "stop", "start",
  "revoke_account", "unrevoke_account",
]);
const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function defaultDataDir() {
  return process.env.MAGPIE_DOT_DATA_DIR || path.join(os.homedir(), ".magpie-dot");
}

/** One token per data dir; the plugin host and every worker use the same one. */
export function readOrCreateToken(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, "token");
  if (existsSync(file)) {
    const existing = readFileSync(file, "utf8").trim();
    if (existing) return existing;
  }
  const token = mintToken();
  writeFileSync(file, token + "\n", { mode: 0o600 });
  restrictToOwner(file);
  return token;
}

/**
 * The credential file is readable by the current user only (spec 1117 §15/§29).
 * Best effort: a filesystem without POSIX ACLs still keeps the 0600 mode.
 */
function restrictToOwner(file) {
  try {
    const who = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\undefined` : process.env.USERNAME;
    if (!who) return;
    execFileSync("icacls.exe", [file, "/inheritance:r", "/grant:r", `${who}:F`], { stdio: "ignore", windowsHide: true });
  } catch { /* keep the 0600 mode as the fallback */ }
}

/** Is that process still alive? A takeover needs proof, not a timeout. */
function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function serveUi(res) {
  const file = path.join(PLUGIN_DIR, "page", "ui.html");
  let html = "<!doctype html><meta charset=utf-8><title>magpie-dot</title><p>ui.html is missing";
  try {
    html = readFileSync(file, "utf8");
  } catch {}
  sendText(res, 200, html, "text/html; charset=utf-8");
}

export async function startBroker({
  port = DEFAULT_PORT,
  dataDir = defaultDataDir(),
  token,
  adapter,
  ownerId = "plugin",
  selfLease = false,
  policy = {},
  logger = () => {},
} = {}) {
  const dir = path.resolve(dataDir);
  const tok = token ?? readOrCreateToken(dir);
  const store = await Store.open({ dir });
  // One persistent broker owner per data dir (spec 1117 §27). The lock names the
  // owning process and a fresh owner instance. A takeover is only allowed once
  // the old owner is proven gone, and then every unfinished job is reconciled
  // instead of being resent.
  const ownerInstance = randomUUID();
  const lockRow = store.get("SELECT value FROM meta WHERE key='broker_owner'");
  let previousOwner = null;
  try { previousOwner = JSON.parse(lockRow?.value ?? "null"); } catch { previousOwner = null; }
  const ownerAlive = Boolean(previousOwner)
    && previousOwner.expires_at > Date.now()
    && processAlive(previousOwner.pid);
  if (ownerAlive) {
    store.close();
    throw fail("broker_already_running", "another broker owns this data directory", {
      data_dir: dir, owner_pid: previousOwner.pid, owner_instance: previousOwner.instance,
    }, 409);
  }
  const takeover = Boolean(previousOwner) && !ownerAlive;
  store.run(
    "INSERT INTO meta(key,value) VALUES('broker_owner',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    JSON.stringify({
      pid: process.pid, instance: ownerInstance, incarnation: store.incarnation,
      expires_at: Date.now() + 15000,
    }),
  );
  if (takeover) {
    // The old owner is gone, but its work may have reached the remote: the
    // unfinished jobs are reconciled, never resent blindly.
    const now = Date.now();
    for (const job of store.all("SELECT id, scope, state FROM jobs WHERE state IN ('dispatching','running')")) {
      store.run(
        "UPDATE jobs SET state='uncertain', error_code='owner_takeover', next_action=?, updated_at=? WHERE id=?",
        "the previous broker owner is gone: reconcile with the remote, do not resend blindly",
        now, job.id,
      );
      store.run(
        "INSERT INTO events(job_id, binding_id, scope, before_state, after_state, reason, at) VALUES(?,NULL,?,?,?,?,?)",
        job.id, job.scope, job.state, "uncertain", "owner takeover", now,
      );
    }
  }
  // One redacted logger for the whole broker: a log line may carry a scope
  // hash, an identity and an error class, never a prompt, a reply or a token
  // (spec 1117 §29). A broken log must never break the request.
  const log = (event, data) => {
    try { logger(redactLog(event, data)); } catch { /* never break the request because of a log */ }
  };
  const dot = adapter ?? new NativeDotAdapter({});
  const service = new DotService({ store, adapter: dot, policy, logger: log });
  const leaseOk = () => service.leaseValid(ownerId);
  // A self-leased broker (the plugin host is not there yet) must be usable the
  // moment it starts, not only after the first tick.
  if (selfLease) service.renewLease(ownerId);

  const requireLease = (toolName) => {
    if (!LEASE_GATED_TOOLS.has(toolName)) return null;
    if (leaseOk()) return null;
    return fail(
      "broker_suspended",
      "the magpie plugin lease expired: the broker hands out no new work while the plugin host is gone",
      { owner_id: ownerId, retry_after_ms: 15000 },
      503,
    );
  };

  const mcp = createMcpHandler({ service, token: tok, logger: log, requireLease });

  async function control(req, res, op) {
    // The owner token runs the broker; a scoped credential only reaches its own
    // session (spec 1117 §24, gate G1).
    const bearer = bearerToken(req);
    const isOwner = equalSecret(bearer, tok);
    const credential = isOwner ? null : service.credentialFor(bearer);
    if (!isOwner && !credential) {
      throw fail("unauthorized", "a bearer token is required", {}, 401);
    }
    if (!originAllowed(req)) {
      throw fail("cross_origin_denied", "cross-site requests are refused", {}, 403);
    }
    const body = await readJson(req);
    if (credential) {
      if (OWNER_ONLY_OPS.has(op)) {
        throw fail("credential_scope_mismatch", "this operation needs the owner token", { op }, 403);
      }
      let requested = null;
      try { requested = scopeKey(normalizeScope(body?.scope)); } catch { requested = null; }
      if (!requested || requested !== credential.scope) {
        throw fail("credential_scope_mismatch", "this credential is only valid for its own session", {
          credential_scope: credential.scope, requested_scope: requested,
        }, 403);
      }
    }
    if (op === "submit" || op === "resume") {
      if (!leaseOk()) {
        throw fail(
          "broker_suspended",
          "the magpie plugin lease expired: no new work is accepted while the plugin host is gone",
          { owner_id: ownerId, retry_after_ms: 15000 },
          503,
        );
      }
    }
    if (op === "status") return service.status(body.scope, body.job_id);
    if (op === "result") return service.result(body.scope, body.job_id, body.cursor);
    if (op === "cancel") return service.cancel(body.scope, body.job_id, body.reason);
    if (op === "resume") return service.resume(body.scope, body.job_id, body);
    if (op === "lease_renew") {
      service.renewLease(body.owner_id ?? ownerId);
      return { lease: service.leaseInfo(body.owner_id ?? ownerId) };
    }
    if (op === "approve") return approve(body);
    if (op === "status_broker") return brokerStatus();
    if (op === "version") return { name: "magpie-dot", version: "0.1.0", incarnation: service.store.incarnation };
    if (op === "credential") {
      // A session-scoped credential is issued by an operator, never by a model.
      return { credential: service.issueCredential(body.scope, { ttlMs: body.ttl_ms }) };
    }
    if (op === "release_binding") return service.releaseBinding(body.scope, body.reason);
    if (op === "revoke_account") {
      // A revoked account may not claim or read that account's data
      // (spec 1117 §15/§29).
      const account = String(body.account ?? "").trim();
      if (!account) throw fail("invalid_args", "account is required", { field: "account" });
      const reason = body.reason === undefined || body.reason === null ? undefined : String(body.reason);
      return service.revokeAccount(account, reason);
    }
    if (op === "unrevoke_account") {
      const account = String(body.account ?? "").trim();
      if (!account) throw fail("invalid_args", "account is required", { field: "account" });
      return service.unrevokeAccount(account);
    }
    if (op === "stop") {
      const state = service.setIntake("closed");
      const inFlight = service.store.all(
        "SELECT id, state FROM jobs WHERE state IN ('dispatching','running')",
      );
      return {
        stopped: true,
        intake: state.intake,
        note: "the execution entry is closed; already dispatched work keeps its real state",
        in_flight: inFlight,
      };
    }
    if (op === "start") {
      const state = service.setIntake("open");
      return { started: true, intake: state.intake };
    }
    if (op === "submit") {
      if (service.intakeState() === "closed") {
        throw fail("intake_closed", "the broker intake is closed; start it again before submitting", {
          retry_scope: "same_idempotency_key",
        }, 503);
      }
      return service.submit(body);
    }
    throw fail("invalid_args", `unknown control operation: ${op}`);
  }

  function brokerStatus() {
    return {
      ok: true,
      pid: process.pid,
      port: boundPort,
      driver: store.driver,
      incarnation: store.incarnation,
      intake: service.intakeState(),
      lease: service.leaseInfo(ownerId),
      suspended: !leaseOk(),
      owner: ownerId,
      dispatch_mode: service.dispatchMode,
    };
  }

  function approve(body) {
    const scope = normalizeScope(body.scope);
    const scopeK = scopeKey(scope);
    const actionDigest = String(body.action_digest ?? "").trim();
    if (!actionDigest) throw fail("invalid_args", "action_digest is required", { field: "action_digest" });
    const job = store.get("SELECT * FROM jobs WHERE id=? AND scope=?", String(body.job_id ?? ""), scopeK);
    if (!job) throw fail("job_not_found", "no such job in this scope", { job_id: body.job_id }, 404);
    const now = service.now();
    const ttl = Number.isFinite(body.ttl_ms) ? Math.min(Number(body.ttl_ms), 24 * 3600_000) : 15 * 60_000;
    const id = `apr_${randomUUID()}`;
    const expiresAt = now + ttl;
    store.run(
      "INSERT INTO approvals(id, scope, job_id, action_digest, expires_at, used_at, created_at) VALUES(?,?,?,?,?,NULL,?)",
      id, scopeK, job.id, actionDigest, expiresAt, now,
    );
    return { approval_ref: id, job_id: job.id, scope: scopeK, expires_at: expiresAt, action_digest: actionDigest };
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const route = `${req.method} ${url.pathname}`;
    try {
      if (route === "GET /health" || route === "GET /healthz") {
        return sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          port: boundPort,
          driver: store.driver,
          incarnation: store.incarnation,
          intake: service.intakeState(),
          lease: service.leaseInfo(ownerId),
          suspended: !leaseOk(),
        });
      }
      if (route === "POST /mcp") return await mcp(req, res);
      if (route.startsWith("POST /control/")) {
        const payload = await control(req, res, url.pathname.slice("/control/".length));
        return sendJson(res, 200, payload);
      }
      if (route === "GET /control/status") {
        if (!equalSecret(bearerToken(req), tok)) {
          return sendJson(res, 401, { error: { code: "unauthorized", message: "a bearer token is required" } });
        }
        return sendJson(res, 200, brokerStatus());
      }
      if (route === "GET /control/version") {
        if (!equalSecret(bearerToken(req), tok)) {
          return sendJson(res, 401, { error: { code: "unauthorized", message: "a bearer token is required" } });
        }
        return sendJson(res, 200, { name: "magpie-dot", version: "0.1.0", incarnation: store.incarnation });
      }
      if (route === "GET /control/snapshot") {
        if (!equalSecret(bearerToken(req), tok)) {
          return sendJson(res, 401, { error: { code: "unauthorized", message: "a bearer token is required" } });
        }
        return sendJson(res, 200, await service.snapshot());
      }
      if (route === "GET /api/state") {
        if (!isLoopback(req) || !originAllowed(req)) {
          return sendJson(res, 403, { error: { code: "cross_origin_denied", message: "the page view is local only" } });
        }
        return sendJson(res, 200, await service.snapshot());
      }
      if (route === "POST /api/release") {
        if (!isLoopback(req) || !originAllowed(req)) {
          return sendJson(res, 403, { error: { code: "cross_origin_denied", message: "the page view is local only" } });
        }
        return sendJson(res, 200, service.releaseBinding(body.scope, body.reason));
      }
      if (route === "POST /api/approve") {
        if (!isLoopback(req) || !originAllowed(req)) {
          return sendJson(res, 403, { error: { code: "cross_origin_denied", message: "the page view is local only" } });
        }
        return sendJson(res, 200, approve(await readJson(req)));
      }
      if (route === "GET /" || route === "GET /index.html") return serveUi(res);
      return sendJson(res, 404, { error: { code: "not_found", message: route } });
    } catch (err) {
      log("request failed", {
        route,
        error_code: err?.code ?? "internal_error",
        error_class: errorClass(err)?.name ?? "Error",
      });
      return errorResponse(res, err);
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const boundPort = server.address()?.port ?? port;
  // The bound port is written next to the store so a later plugin load can find
  // this broker instead of guessing a port and racing a second owner.
  try {
    writeFileSync(path.join(dir, "runtime.json"), JSON.stringify({
      port: boundPort, pid: process.pid, incarnation: store.incarnation, started_at: Date.now(),
    }) + "\n");
  } catch { /* the port file is a hint, not a requirement */ }

  let running = false;
  const ownerTimer = setInterval(() => {
    try {
      store.run(
        "UPDATE meta SET value=? WHERE key='broker_owner'",
        JSON.stringify({
          pid: process.pid, instance: ownerInstance, incarnation: store.incarnation,
          expires_at: Date.now() + 15000,
        }),
      );
    } catch { /* the store may be closed on shutdown */ }
  }, 5000);
  if (typeof ownerTimer.unref === "function") ownerTimer.unref();

  async function tick() {
    if (running) return;
    running = true;
    try {
      if (selfLease) service.renewLease(ownerId);
      if (leaseOk() && service.intakeState() === "open") {
        const job = service.claimNextJob();
        if (job) await service.dispatch(job);
      }
      service.expireLeases();
      const runningJobs = store.all("SELECT id FROM jobs WHERE state='running' ORDER BY updated_at ASC LIMIT 20");
      for (const row of runningJobs) await service.poll(row.id);
      for (const state of ["uncertain", "cancel_requested"]) {
        const pending = store.all(
          "SELECT j.id FROM jobs j JOIN bindings b ON b.id=j.binding_id WHERE j.state=? AND COALESCE(j.adapter_mode,'native')='native' AND b.state='verified' AND b.remote_id IS NOT NULL ORDER BY j.updated_at ASC, j.id ASC LIMIT 5",
          state,
        );
        for (const row of pending) await service.reconcile(row.id);
      }
    } catch (err) {
      log("tick failed", {
        error_code: err?.code ?? "internal_error",
        error_class: errorClass(err)?.name ?? "Error",
      });
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => {
    tick().catch(() => {});
  }, service.policy.pollMs ?? 2000);
  if (typeof timer.unref === "function") timer.unref();

  return {
    port: boundPort,
    token: tok,
    dataDir: dir,
    store,
    service,
    adapter: dot,
    server,
    tick,
    async close() {
      clearInterval(timer);
      clearInterval(ownerTimer);
      // A graceful shutdown hands the data dir back: the next broker may take
      // over without waiting for the lease to expire.
      try {
        const row = store.get("SELECT value FROM meta WHERE key='broker_owner'");
        const current = row ? JSON.parse(row.value) : null;
        if (current && current.instance === ownerInstance) {
          store.run("DELETE FROM meta WHERE key='broker_owner'");
        }
      } catch { /* the store may be closed already */ }
      await new Promise((resolve) => server.close(resolve));
      store.close();
    },
  };
}
