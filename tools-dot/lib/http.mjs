// magpie-dot — tiny HTTP helpers (no framework, no dependency).
import { toErrorBody } from "./errors.mjs";

export function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body ?? null);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(text);
}

export function sendText(res, status, text, contentType = "text/plain; charset=utf-8") {
  res.writeHead(status, { "content-type": contentType, "cache-control": "no-store" });
  res.end(text);
}

export async function readJson(req, { limit = 8 * 1024 * 1024 } = {}) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const err = new Error("payload too large");
      err.code = "invalid_args";
      throw err;
    }
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const err = new Error("the request body is not valid JSON");
    err.code = "invalid_args";
    throw err;
  }
}

/** Bearer token from the Authorization header, or null. */
export function bearerToken(req) {
  const header = String(req.headers.authorization ?? "").trim();
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : null;
}

/**
 * Auth is a per-endpoint boundary. A browser page must not be able to drive
 * this API: only requests without an Origin header (local processes) or with
 * the sandboxed "null" origin (magpie plugin page frames) are allowed.
 */
export function originAllowed(req) {
  const origin = req.headers.origin;
  return !origin || origin === "null";
}

export function isLoopback(req) {
  const addr = String(req.socket?.remoteAddress ?? "");
  return addr === "" || addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

export function errorResponse(res, err) {
  const { status, body } = toErrorBody(err);
  // A full queue is retryable with the same idempotency key (spec 1117 §25).
  const headers = status === 429 ? { "retry-after": "1" } : {};
  sendJson(res, status, body, headers);
}
