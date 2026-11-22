// magpie-dot — input layering, byte budget, prompt rendering.
//
// Rules that matter:
//  * nothing is ever silently trimmed. A too-large input is rejected with the
//    real byte count, the limit, proof that nothing was sent, and a next step.
//  * the current send snapshot is immutable and digest-addressed.
//  * the raw transcript / explicit summary / key constraints are separate layers
//    and a summary never overwrites raw content.
import { fail } from "./errors.mjs";

export const BUDGET_BYTES = 256 * 1024; // single-send transport budget, UTF-8, envelope included
export const MAX_ID_LEN = 200;
export const MAX_MESSAGE_BYTES = 1024 * 1024;

export function utf8Bytes(text) {
  return Buffer.byteLength(typeof text === "string" ? text : JSON.stringify(text ?? null), "utf8");
}

const ROLES = new Set(["user", "assistant", "system", "tool"]);

function asText(content, where) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    // structured parts are allowed only as plain text parts; images/attachments
    // are rejected explicitly instead of being replaced by a placeholder.
    return content.map((part, i) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && typeof part.text === "string") return part.text;
      if (part && typeof part === "object" && part.type && part.type !== "text") {
        throw fail("invalid_args", `unsupported content part (${part.type}) in ${where}`, { where, part_type: part.type }, 422);
      }
      throw fail("invalid_args", `malformed content part in ${where}`, { where }, 422);
    }).join("\n");
  }
  throw fail("invalid_args", `content must be a string in ${where}`, { where }, 422);
}

/** Validate + normalize messages. Never truncates, never rewrites content. */
export function normalizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw fail("invalid_args", "messages must be a non-empty array", { field: "messages" });
  }
  if (messages.length > 200) {
    throw fail("invalid_args", "too many messages (max 200)", { field: "messages", count: messages.length });
  }
  return messages.map((m, i) => {
    const where = `messages[${i}]`;
    if (typeof m === "string") return { role: "user", content: m };
    if (!m || typeof m !== "object") throw fail("invalid_args", `${where} must be an object or string`, { where });
    const role = typeof m.role === "string" ? m.role : "user";
    if (!ROLES.has(role)) throw fail("invalid_args", `${where}.role is not allowed`, { where, role, allowed: [...ROLES] });
    if (!("content" in m)) throw fail("invalid_args", `${where}.content is required`, { where });
    const content = asText(m.content, where);
    const bytes = utf8Bytes(content);
    if (bytes > MAX_MESSAGE_BYTES) {
      throw fail("budget_exceeded", `${where} is ${bytes} bytes, single message limit is ${MAX_MESSAGE_BYTES}`, {
        where, bytes, limit: MAX_MESSAGE_BYTES, not_sent: true,
      }, 413);
    }
    return { role, content };
  });
}

export function normalizeScope(scope) {
  if (!scope || typeof scope !== "object") throw fail("invalid_args", "scope is required", { field: "scope" });
  const out = {};
  for (const key of ["principal", "account", "session"]) {
    const value = scope[key];
    if (typeof value !== "string" || value.length === 0) {
      throw fail("invalid_args", `scope.${key} is required`, { field: `scope.${key}` });
    }
    if (value.length > MAX_ID_LEN) {
      throw fail("invalid_args", `scope.${key} is longer than ${MAX_ID_LEN} characters`, { field: `scope.${key}`, limit: MAX_ID_LEN });
    }
    out[key] = value;
  }
  return out;
}

export function scopeKey(scope) {
  return `${scope.principal}|${scope.account}|${scope.session}`;
}

/** The exact bytes that go on the wire for one submit, envelope included. */
export function buildEnvelope({ messages, options }) {
  const envelope = {
    messages,
    options: options && typeof options === "object" ? options : {},
  };
  const bytes = utf8Bytes(JSON.stringify(envelope));
  if (bytes > BUDGET_BYTES) {
    throw fail("budget_exceeded",
      `input is ${bytes} UTF-8 bytes including the envelope, the transport budget is ${BUDGET_BYTES}`,
      { bytes, limit: BUDGET_BYTES, not_sent: true, next_step: "split the request, or send an explicit summary layer instead of the full transcript" },
      413);
  }
  return { envelope, bytes };
}

/** Human readable prompt for the Dot side. Content is never altered, only framed. */
export function renderPrompt(envelope) {
  const parts = [];
  for (const m of envelope.messages) {
    if (m.role === "user") parts.push(m.content);
    else parts.push(`[${m.role}] ${m.content}`);
  }
  return parts.join("\n\n");
}

/** Normalized content identity used for idempotency (order + content matter). */
export function contentDigest(messages) {
  return JSON.stringify(messages.map((m) => [m.role, m.content]));
}
