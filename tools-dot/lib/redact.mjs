// magpie-dot — log redaction (spec 1117 §29).
//
// A log line may carry a redacted scope, job/attempt identity, a generation, a
// state change, a latency and an error class. It may never carry a prompt, a
// full reply, a cookie, an OAuth token, a lease token or any credential.
//
// The rule is an allowlist: a field that is not explicitly allowed never
// reaches a log line, so a new field cannot leak by accident.
import { createHash } from "node:crypto";

const ALLOWED_FIELDS = new Set([
  "event", "scope", "job_id", "attempt", "attempt_id", "lease_generation", "generation",
  "binding_id", "binding_version", "state", "before", "after", "reason", "duration_ms",
  "latency_ms", "error_code", "error_class", "queue_depth", "worker_state", "kind",
  "mode", "adapter", "id", "count", "port", "pid", "incarnation", "intake",
  "execution_state", "result_state", "resource_state", "owner", "ok", "limit", "bytes",
  "status", "code", "name", "lease_expires_at", "method", "route", "code_http",
]);

// Nested keys that must never survive, whatever the value looks like.
const SECRET_KEY = /token|secret|cookie|oauth|authorization|password|passphrase|credential|bearer|prompt|content|text|message|body|payload|reply|answer|snapshot|transcript|history|email/i;

const MAX_STRING = 120;

/** A scope becomes a short hash: the identity is traceable, the value is not readable. */
export function hashScope(scope) {
  const text = typeof scope === "string" ? scope : JSON.stringify(scope ?? null);
  return "sc_" + createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}

/** An error is logged as a class only — a message can carry user content. */
export function errorClass(err) {
  if (!err || typeof err !== "object") return null;
  const code = typeof err.code === "string" ? err.code : null;
  const name = typeof err.name === "string" ? err.name : "Error";
  return { code, name };
}

function scrub(value, depth) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") {
    return value.length > MAX_STRING ? value.slice(0, MAX_STRING) + "…" : value;
  }
  if (depth <= 0) return "[nested]";
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => scrub(v, depth - 1));
  if (typeof value === "object") {
    const out = {};
    for (const [key, v] of Object.entries(value)) {
      if (SECRET_KEY.test(key)) {
        out[key] = "[redacted]";
        continue;
      }
      out[key] = scrub(v, depth - 1);
    }
    return out;
  }
  return "[unsupported]";
}

/**
 * Project a log payload onto the allowed fields.
 * Everything else is dropped, not truncated — a dropped field cannot leak.
 */
export function redactLog(event, data) {
  const out = { event: typeof event === "string" ? event : "event" };
  if (!data || typeof data !== "object") return out;
  for (const [key, value] of Object.entries(data)) {
    if (!ALLOWED_FIELDS.has(key)) continue;
    if (key === "scope") {
      out.scope_hash = hashScope(value);
      continue;
    }
    out[key] = scrub(value, 2);
  }
  return out;
}
