// magpie-dot — native ChatGPT/Codex desktop pipe client.
//
// Discipline taken from the codex-dot-bus skill and the 1117 spec:
//  * the pipe is rediscovered on every call (its uuid changes on app restart)
//  * only a pipe owned by the packaged ChatGPT app is used
//  * a receipt grades SUBMITTED / DELIVERED / REPLIED; no receipt means unknown
//  * a sender thread is never fabricated; the transport envelope is an existing
//    codex thread id that we only use as RPC context
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const MAX_FRAME = 8 * 1024 * 1024;

function encodeFrame(message) {
  const payload = Buffer.from(JSON.stringify(message), "utf8");
  if (payload.length > MAX_FRAME) throw new Error("FRAME_TOO_LARGE");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

function decodeFrames(buffer) {
  const messages = [];
  let rest = buffer;
  while (rest.length >= 4) {
    const length = rest.readUInt32LE(0);
    if (length > MAX_FRAME) throw new Error("FRAME_TOO_LARGE");
    if (rest.length < length + 4) break;
    messages.push(JSON.parse(rest.subarray(4, length + 4).toString("utf8")));
    rest = rest.subarray(length + 4);
  }
  return { messages, rest };
}

/** Enumerate codex-app-tools pipes with their server owner info. */
export function discoverPipes() {
  const script = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "pipe-owner.ps1");
  let raw;
  try {
    raw = execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-Discover"], {
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      cwd: os.tmpdir(),
      env: { ...process.env, TEMP: os.tmpdir(), TMP: os.tmpdir() },
    });
  } catch (err) {
    const fallback = process.env.MAGPIE_DOT_PIPE_OWNER_SCRIPT;
    if (!fallback) throw new Error(`PIPE_DISCOVERY_FAILED: ${err.message}`);
    raw = execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", fallback, "-Discover"], {
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      cwd: os.tmpdir(),
      env: { ...process.env, TEMP: os.tmpdir(), TMP: os.tmpdir() },
    });
  }
  const owners = JSON.parse(raw);
  if (!Array.isArray(owners)) throw new Error("PIPE_DISCOVERY_FAILED");
  return owners.filter((o) => /^\\\\\.\\pipe\\codex-app-tools-[A-Za-z0-9-]+$/.test(o.pipePath));
}

/** Refuse pipes whose server is not the packaged ChatGPT desktop app. */
export function assertTrustedOwner(owner) {
  const exe = (owner.executablePath || "").replace(/\//g, "\\");
  const name = (owner.name || "").toLowerCase();
  if (name !== "chatgpt.exe" || !/windowsapps\\openai\.codex_/i.test(exe)) {
    throw new Error(`PIPE_IDENTITY_FAILED: server ${name} ${exe} is not the packaged ChatGPT app`);
  }
  return true;
}

/** One JSON-RPC call over the pipe. */
export function requestNative(pipePath, method, params = undefined, timeoutMs = 20000) {
  const id = randomUUID();
  const frame = encodeFrame({ id, jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(pipePath);
    let pending = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(() => finish(new Error(`PIPE_TIMEOUT after ${timeoutMs}ms`)), timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      socket.removeAllListeners();
      if (!socket.destroyed) socket.destroy();
    }
    function finish(err, value) {
      if (settled) return;
      settled = true;
      cleanup();
      err ? reject(err) : resolve(value);
    }
    socket.once("connect", () => socket.write(frame));
    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      let decoded;
      try { decoded = decodeFrames(pending); } catch (error) { return finish(new Error(`INVALID_PIPE_RESPONSE: ${error.message}`)); }
      pending = decoded.rest;
      for (const message of decoded.messages) {
        if (message.id !== id) continue;
        if (message.error) return finish(new Error(`APP_RPC_ERROR: ${message.error.message} (code=${JSON.stringify(message.error.code)})`));
        return finish(null, message.result);
      }
    });
    socket.once("error", (error) => finish(new Error(`PIPE_ERROR: ${error.message}`)));
    socket.once("close", () => finish(new Error("PIPE_CLOSED before response")));
  });
}

/** Discover a trusted pipe, refusing to guess when several exist. */
export function trustedPipe() {
  const pipes = discoverPipes();
  const trusted = pipes.filter((p) => { try { assertTrustedOwner(p); return true; } catch { return false; } });
  if (trusted.length === 0) throw new Error("NO_TRUSTED_APP_TOOLS_PIPE");
  if (trusted.length > 1) {
    throw new Error(`AMBIGUOUS_APP_TOOLS_PIPE: ${trusted.length} trusted pipes, refusing to pick one`);
  }
  return trusted[0];
}

export function buildCallParams(tool, args, envelopeThreadId) {
  return {
    arguments: args ?? {},
    callId: `magpie-dot-${randomUUID()}`,
    namespace: "codex_app",
    threadId: envelopeThreadId,
    tool,
    turnId: `magpie-dot-${randomUUID()}`,
    callerSource: "codex",
  };
}

/** Call one app tool; the envelope thread must be an existing codex thread. */
export async function callAppTool(tool, args, envelopeThreadId, { timeoutMs = 60000 } = {}) {
  const owner = trustedPipe();
  const result = await requestNative(owner.pipePath, "tools/call", buildCallParams(tool, args, envelopeThreadId), timeoutMs);
  const text = result?.contentItems?.find((c) => typeof c?.text === "string")?.text;
  return { success: result?.success === true, text, raw: result, pipe: owner.pipePath, pid: owner.processId };
}

/** Parse the JSON body the app returns inside contentItems[0].text. */
export function parseToolJson(res) {
  if (res?.text) {
    try { return JSON.parse(res.text); } catch { return { raw_text: res.text }; }
  }
  return res?.raw ?? {};
}

function codexSessionRoots() {
  const roots = [];
  if (process.env.MAGPIE_DOT_CODEX_SESSIONS) roots.push(process.env.MAGPIE_DOT_CODEX_SESSIONS);
  const home = os.homedir();
  roots.push(path.join(home, ".codex", "sessions"));
  roots.push("G:/CodexData/home/sessions");
  return roots.filter((p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } });
}

/** Find an existing codex thread id on disk (used only as RPC transport context). */
export function discoverEnvelopeThreadId({ maxDepth = 6 } = {}) {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const files = [];
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.name.startsWith("rollout-")) {
        try { files.push({ p, mtime: fs.statSync(p).mtimeMs }); } catch { /* ignore */ }
      }
    }
  };
  for (const root of codexSessionRoots()) walk(root, 0);
  files.sort((a, b) => b.mtime - a.mtime);
  for (const f of files) {
    const m = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+?)(?:\.jsonl(?:\.zst)?)$/.exec(path.basename(f.p));
    if (!m) continue;
    const base = m[1].split("_")[0];
    if (uuid.test(base)) return base;
  }
  return null;
}
