// magpie-dot — the magpie plugin.
//
// Five business tools (magpie exposes them as dot_submit / dot_status /
// dot_result / dot_cancel / dot_resume) plus the life lease that keeps the
// broker alive. This plugin registers NO chat provider and NO model: it only
// lets the current model session drive a dedicated ChatGPT Dot subtask.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PORT = 39311;
const LEASE_RENEW_MS = 5000;
// The host gives one plugin load 20s (host.go pluginLoadWait). The broker
// start is bounded well under that: a running broker is reused, a spawn that
// fails is given 2.5s, the whole search 6s.
const BROKER_START_BUDGET_MS = 6000;
const BROKER_CANDIDATE_MS = 2500;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function dataDir() {
  return process.env.MAGPIE_DOT_DATA_DIR || path.join(os.homedir(), ".magpie-dot");
}

async function brokerAlive(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(700) });
    if (!res.ok) return false;
    const body = await res.json();
    return body?.ok === true;
  } catch {
    return false;
  }
}

function runtimeFile(dir) {
  return path.join(dir, "runtime.json");
}

// The broker that owns this data dir records the port it serves on, so a
// plugin load finds that one instead of racing a second broker for the same
// store: the owner lock would refuse the second one and the load would wait
// for a broker that never comes.
function readRuntimePort(dir) {
  try {
    const value = JSON.parse(readFileSync(runtimeFile(dir), "utf8"));
    return Number.isInteger(value?.port) && value.port > 0 ? value.port : null;
  } catch {
    return null;
  }
}

// The first port that answers /health, in the order given.
async function firstAlive(ports) {
  const hits = await Promise.all(ports.map(async (port) => ((await brokerAlive(port)) ? port : null)));
  return hits.find((port) => port !== null) ?? null;
}

async function ensureBroker(dir, wantedPorts) {
  const ports = [...new Set(wantedPorts.filter((port) => Number.isInteger(port) && port > 0 && port < 65536))];
  const runtimePort = readRuntimePort(dir);
  const probe = runtimePort && !ports.includes(runtimePort) ? [runtimePort, ...ports] : ports;
  const alive = await firstAlive(probe);
  if (alive) return { port: alive, reused: true };

  const script = path.join(PLUGIN_DIR, "bin", "magpie-dot.mjs");
  if (!existsSync(script)) throw new Error(`magpie-dot: broker script missing at ${script}`);
  // The broker is a plain node script. The host's PATH does not always carry
  // node, so try the known runtimes in order and fail fast when none works.
  const candidates = [
    process.env.MAGPIE_DOT_NODE,
    "node",
    process.execPath && process.execPath.endsWith("bun.exe") ? process.execPath : null,
    "bun",
  ].filter(Boolean);
  const deadline = Date.now() + BROKER_START_BUDGET_MS;
  let lastError = "no node runtime found";
  for (const bin of candidates) {
    for (const port of (ports.length ? ports : [DEFAULT_PORT])) {
      const child = spawn(bin, [script, "broker", "--port", String(port), "--data-dir", dir], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      let spawnError = null;
      let exited = false;
      child.on("error", (err) => { spawnError = err; });
      child.on("exit", () => { exited = true; });
      child.unref();
      const until = Math.min(Date.now() + BROKER_CANDIDATE_MS, deadline);
      while (Date.now() < until) {
        await sleep(150);
        if (spawnError) { lastError = spawnError.message; break; }
        if (exited) { lastError = `the broker on port ${port} exited`; break; }
        if (await brokerAlive(port)) return { port, reused: false, pid: child.pid, runtime: bin };
      }
      if (!spawnError && !exited && await brokerAlive(port)) return { port, reused: false, pid: child.pid, runtime: bin };
      try { child.kill(); } catch { /* it never started */ }
      if (Date.now() >= deadline) break;
    }
    if (Date.now() >= deadline) break;
  }
  throw new Error(`magpie-dot: the broker did not come up on 127.0.0.1:${ports[0] ?? DEFAULT_PORT} (${lastError})`);
}

async function readToken(dir) {
  const file = path.join(dir, "token");
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      const token = readFileSync(file, "utf8").trim();
      if (token) return token;
    }
    await sleep(200);
  }
  throw new Error("magpie-dot: the broker token file never appeared");
}

async function call(port, token, route, payload, timeoutMs = 8000) {
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(payload ?? {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw Object.assign(new Error(`magpie-dot broker unreachable: ${err.message}`), {
      code: "broker_unreachable",
      details: { port },
    });
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw Object.assign(new Error(body?.error?.message ?? `broker returned ${res.status}`), {
      code: body?.error?.code ?? "internal_error",
      details: body?.error?.details ?? {},
      status: res.status,
    });
  }
  return body;
}

function invalid(field, message) {
  return Object.assign(new Error(message ?? `${field} is required`), {
    code: "invalid_args",
    details: { field },
  });
}

function resolveScope(args) {
  const raw = args?.scope && typeof args.scope === "object" ? args.scope : args ?? {};
  const scope = {
    principal: raw.principal,
    account: raw.account,
    session: raw.session,
  };
  for (const key of ["principal", "account", "session"]) {
    if (typeof scope[key] !== "string" || !scope[key].trim()) throw invalid(key, `${key} is required (scope = principal|account|session)`);
  }
  return scope;
}

function ok(tool, payload) {
  return JSON.stringify({ schema_version: 1, tool, ...payload });
}

function failed(err) {
  return JSON.stringify({
    schema_version: 1,
    error: {
      code: err?.code ?? "internal_error",
      message: err?.message ?? String(err),
      details: err?.details ?? {},
    },
  });
}

const SCOPE_PROPS = {
  principal: { type: "string", description: "calling principal (the user/agent identity)" },
  account: { type: "string", description: "the Dot account that owns the subtask" },
  session: { type: "string", description: "the local session id" },
};

/**
 * The native plugin tool shell has no caller identity: Magpie hands every
 * request the same broker token (spec 1117 §24). It is therefore only allowed
 * to expose health and connection information, never private task content,
 * and only when the operator opted in (local-owner).
 */
export function localOwnerEnabled() {
  return process.env.MAGPIE_DOT_LOCAL_OWNER === "1";
}

export function buildTools(port, token) {
  return {
    submit: {
      description:
        "Submit a task to a dedicated ChatGPT Dot (cloud) subtask from the current model session. " +
        "Scope is principal|account|session. idempotency_key is REQUIRED: retrying with the same key and the same content returns the same job, " +
        "the same key with different content is a conflict. The job is persisted before anything is sent; " +
        "input over the transport budget is rejected with the exact byte count instead of being silently trimmed.",
      args: {
        type: "object",
        properties: {
          ...SCOPE_PROPS,
          scope: { type: "object", properties: SCOPE_PROPS },
          idempotency_key: { type: "string", description: "caller supplied key, unique per logical task" },
          expected_revision: { type: "integer", description: "optimistic concurrency check against the session revision" },
          messages: {
            type: "array",
            description: "the transcript to send: [{role: user|assistant|system|tool, content: string}]",
            items: { type: "object" },
          },
          options: { type: "object", description: "adapter options (metadata only)" },
        },
        required: ["idempotency_key", "messages"],
      },
      execute: async (args) => {
        try {
          const payload = {
            scope: resolveScope(args),
            idempotency_key: args?.idempotency_key,
            messages: args?.messages,
            options: args?.options ?? {},
          };
          if (typeof payload.idempotency_key !== "string" || !payload.idempotency_key.trim()) {
            throw invalid("idempotency_key");
          }
          if (!Array.isArray(payload.messages) || payload.messages.length === 0) {
            throw invalid("messages", "messages must be a non-empty array");
          }
          if (args?.expected_revision !== undefined) payload.expected_revision = args.expected_revision;
          return ok("submit", await call(port, token, "/control/submit", payload));
        } catch (err) {
          return failed(err);
        }
      },
    },
    status: {
      description:
        "Read the state of one of your jobs: state, attempt, lease generation, progress evidence, next action, cancel intent. " +
        "Jobs of other sessions are not readable.",
      args: {
        type: "object",
        properties: { ...SCOPE_PROPS, scope: { type: "object", properties: SCOPE_PROPS }, job_id: { type: "string" } },
        required: ["job_id"],
      },
      execute: async (args) => {
        try {
          const payload = { scope: resolveScope(args), job_id: args?.job_id };
          if (typeof payload.job_id !== "string" || !payload.job_id.trim()) throw invalid("job_id");
          return ok("status", await call(port, token, "/control/status", payload));
        } catch (err) {
          return failed(err);
        }
      },
    },
    result: {
      description:
        "Fetch the committed result of a finished job. Results are paged (20000 characters per page); pass the returned next_cursor to continue.",
      args: {
        type: "object",
        properties: {
          ...SCOPE_PROPS,
          scope: { type: "object", properties: SCOPE_PROPS },
          job_id: { type: "string" },
          cursor: { type: "integer" },
        },
        required: ["job_id"],
      },
      execute: async (args) => {
        try {
          const payload = { scope: resolveScope(args), job_id: args?.job_id };
          if (typeof payload.job_id !== "string" || !payload.job_id.trim()) throw invalid("job_id");
          if (args?.cursor !== undefined) payload.cursor = args.cursor;
          return ok("result", await call(port, token, "/control/result", payload));
        } catch (err) {
          return failed(err);
        }
      },
    },
    cancel: {
      description:
        "Record a cancellation intent for one of your jobs. The remote stop is reported separately: remote_stopped is 'confirmed' only when the remote really stopped, " +
        "otherwise it stays 'unknown' and the job stays cancel_requested.",
      args: {
        type: "object",
        properties: {
          ...SCOPE_PROPS,
          scope: { type: "object", properties: SCOPE_PROPS },
          job_id: { type: "string" },
          reason: { type: "string" },
        },
        required: ["job_id"],
      },
      execute: async (args) => {
        try {
          const payload = { scope: resolveScope(args), job_id: args?.job_id, reason: args?.reason ?? "cancelled by the model" };
          if (typeof payload.job_id !== "string" || !payload.job_id.trim()) throw invalid("job_id");
          return ok("cancel", await call(port, token, "/control/cancel", payload));
        } catch (err) {
          return failed(err);
        }
      },
    },
    resume: {
      description:
        "Resume a job that is waiting for input or approval. Use reply for waiting_input, approval_ref for waiting_approval. " +
        "operation_id is REQUIRED for idempotency (the same operation_id is applied once); resume never creates a new job.",
      args: {
        type: "object",
        properties: {
          ...SCOPE_PROPS,
          scope: { type: "object", properties: SCOPE_PROPS },
          job_id: { type: "string" },
          operation_id: { type: "string" },
          expected_revision: { type: "integer" },
          reply: { type: "string", description: "the answer for waiting_input" },
          approval_ref: { type: "string", description: "the approval id issued by the Dot page for waiting_approval" },
        },
        required: ["job_id", "operation_id"],
      },
      execute: async (args) => {
        try {
          const payload = {
            scope: resolveScope(args),
            job_id: args?.job_id,
            operation_id: args?.operation_id,
            reply: args?.reply,
            approval_ref: args?.approval_ref,
          };
          if (typeof payload.job_id !== "string" || !payload.job_id.trim()) throw invalid("job_id");
          if (typeof payload.operation_id !== "string" || !payload.operation_id.trim()) throw invalid("operation_id");
          if (args?.expected_revision !== undefined) payload.expected_revision = args.expected_revision;
          return ok("resume", await call(port, token, "/control/resume", payload));
        } catch (err) {
          return failed(err);
        }
      },
    },
  };
}

export default {
  id: "magpie-dot",
  server: async (_input, options) => {
    // Strict mode: the plugin shell carries no caller identity, so the task
    // tools stay hidden unless the operator explicitly enables the
    // single-owner shortcut (spec 1117 §24).
    const strict = !localOwnerEnabled();
    const dir = dataDir();
    // The host hands the plugin the port its page service must serve on. That
    // port moves when the host serves no pages (host.go hostOptions), so it is
    // a candidate, not the truth: the broker that owns this data dir is the
    // one to talk to, and it is reused as it is.
    const wanted = Number(options?.port);
    let broker = null;
    let brokerError = null;
    try {
      broker = await ensureBroker(dir, [DEFAULT_PORT, wanted]);
    } catch (err) {
      brokerError = err;
    }
    const port = broker?.port ?? (Number.isInteger(wanted) && wanted > 0 ? wanted : DEFAULT_PORT);
    let token = "";
    try {
      token = await readToken(dir);
    } catch (err) {
      if (!brokerError) brokerError = err;
    }
    // A broker that is briefly unreachable must not stop the plugin from
    // loading: the lease is renewed again on the next tick (spec 1117 §24).
    if (token) {
      try {
        await call(port, token, "/control/lease_renew", { owner_id: "plugin" }, 3000);
      } catch { /* the broker will be picked up again by the renew timer */ }
      const timer = setInterval(() => {
        call(port, token, "/control/lease_renew", { owner_id: "plugin" }, 3000).catch(() => {});
      }, LEASE_RENEW_MS);
      if (typeof timer.unref === "function") timer.unref();
    }
    const tools = buildTools(port, token);
    if (strict) {
      return {
        tool: {
          health: {
            description:
              "Health and connection information for the magpie-dot broker. " +
              "Task submission is only available through the authenticated MCP endpoint " +
              "because the native plugin tool shell carries no caller identity.",
            args: { type: "object", properties: {} },
            execute: async () => {
              if (!token) {
                return failed({
                  code: "broker_unreachable",
                  message: brokerError?.message ?? "the magpie-dot broker is not running",
                  details: { port },
                });
              }
              try {
                const body = await call(port, token, "/control/status_broker", {});
                return ok("health", { strict_mode: true, local_owner: false, broker: body });
              } catch (err) {
                return failed(err);
              }
            },
          },
        },
      };
    }
    return { tool: tools };
  },
};
