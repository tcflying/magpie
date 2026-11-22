// magpie-dot — native adapter (ChatGPT desktop "Dot" cloud tasks over the app pipe).
//
// Contract (spec 1117 §21/§22):
//   capabilities() bind() submit() inspect() cancel() readResult()
// Every call re-discovers the pipe. Receipts are graded; a missing receipt means
// "unknown", never "not sent". A sender thread is never fabricated.
import { createHash } from "node:crypto";

import { callAppTool, parseToolJson, requestNative, trustedPipe, discoverEnvelopeThreadId } from "../lib/pipe.mjs";

export const EVIDENCE_VERSION = "native-pipe-v1";

/** Digest of the message a binding already delivered, so it is never sent twice. */
export function deliveryDigest(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex").slice(0, 32);
}

function jobMarker(job) {
  return `[magpie-dot-job:${job.id}]`;
}

function wirePrompt(job, prompt) {
  return `${jobMarker(job)}\n\n${prompt}`;
}

/** The first words of a prompt: enough to prove a thread is really ours. */
export function promptHead(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
}

/** Delivery marker stored on the binding: "<digest>|<head>". */
export function deliveryContext(text) {
  return `delivered:${deliveryDigest(text)}|${promptHead(text)}`;
}

/** Read back the delivery marker of a binding. */
export function parseDelivery(contextId) {
  const raw = String(contextId ?? "");
  if (!raw.startsWith("delivered:")) return null;
  const rest = raw.slice("delivered:".length);
  const cut = rest.indexOf("|");
  if (cut < 0) return { digest: rest, head: "" };
  return { digest: rest.slice(0, cut), head: rest.slice(cut + 1) };
}

/** Pull candidate chat messages out of an unknown-shaped app payload. */
export function extractMessages(body) {
  const out = [];
  const seen = new Set();
  const walk = (node, depth) => {
    if (!node || depth > 9 || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    const text = typeof node.text === "string" ? node.text
      : typeof node.body === "string" ? node.body
      : typeof node.content === "string" ? node.content : null;
    const role = node.role ?? node.author?.role ?? node.sender ?? node.kind ?? node.type ?? null;
    if (text && role && text.length) {
      const key = `${role}|${text.slice(0, 120)}`;
      if (!seen.has(key)) { seen.add(key); out.push({ role: String(role), text }); }
    }
    for (const value of Object.values(node)) walk(value, depth + 1);
  };
  walk(body, 0);
  return out;
}

/** Find a status-ish word in an unknown-shaped payload. */
export function extractStatus(body) {
  const words = new Set();
  const walk = (node, depth) => {
    if (!node || depth > 9 || typeof node !== "object") return;
    if (Array.isArray(node)) { for (const item of node) walk(item, depth + 1); return; }
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === "string" && /status|state/i.test(key)) words.add(value.toLowerCase());
      walk(value, depth + 1);
    }
  };
  walk(body, 0);
  const joined = [...words].join(" ");
  if (/completed|complete|done|succeeded|success/.test(joined)) return "completed";
  if (/fail|error|cancel/.test(joined)) return "failed";
  if (/attention|input|approval|question/.test(joined)) return "waiting_input";
  if (/run|progress|inprogress|busy|pending/.test(joined)) return "running";
  return "unknown";
}

/** The real app shape: turns[].items[] with userMessage / agentMessage. */
export function threadTurns(body) {
  const turns = Array.isArray(body?.turns) ? body.turns : [];
  return turns.map((turn) => {
    const items = Array.isArray(turn?.items) ? turn.items : [];
    const user = items
      .filter((item) => item?.type === "userMessage")
      .map((item) => (item.content ?? []).map((part) => part?.text ?? "").join(""))
      .filter(Boolean)
      .join("\n");
    const assistant = items
      .filter((item) => item?.type === "agentMessage" && typeof item.text === "string")
      .map((item) => item.text);
    return { status: String(turn?.status ?? "").toLowerCase(), user, assistant };
  });
}

/** Status of the newest turn (the app returns turns newest first). */
export function newestTurnStatus(body) {
  const turns = threadTurns(body);
  if (!turns.length) return "unknown";
  const status = turns[0].status;
  if (/completed|complete|succeeded|done/.test(status)) return "completed";
  if (/fail|error/.test(status)) return "failed";
  if (/cancel|interrupt|abort/.test(status)) return "stopped";
  if (/in_progress|running|active|pending|queued|started|waiting/.test(status)) return "running";
  return "unknown";
}

export class NativeDotAdapter {
  constructor({ envelopeThreadId = null, target = "chatgptWorkCloud", call = callAppTool } = {}) {
    this.call = call;
    this.name = "native";
    this.kind = "chatgpt_work_cloud";
    this.target = target;
    this.envelopeThreadId = envelopeThreadId;
    this.created = new Map(); // client thread id -> { createdAt, head }
  }

  envelope() {
    if (!this.envelopeThreadId) {
      this.envelopeThreadId = discoverEnvelopeThreadId();
      if (!this.envelopeThreadId) {
        throw new Error("NO_TRANSPORT_ENVELOPE_THREAD: set MAGPIE_DOT_ENVELOPE_THREAD or keep a local codex session");
      }
    }
    return this.envelopeThreadId;
  }

  async capabilities() {
    const owner = trustedPipe();
    const listed = await requestNative(owner.pipePath, "tools/list", { threadStartKind: "all" }, 15000);
    const names = (listed?.tools ?? []).map((t) => t.name);
    return {
      adapter: "native",
      identity: names.includes("create_thread"),
      conversation_separation: names.includes("create_thread") && names.includes("send_message_to_thread"),
      accept: names.includes("send_message_to_thread"),
      query: names.includes("read_thread"),
      complete: names.includes("wait_threads"),
      cancel: "unknown",
      evidence_version: EVIDENCE_VERSION,
      verified_at: Date.now(),
      pipe: owner.pipePath,
      pid: owner.processId,
      tools: names,
    };
  }

  /** Create the dedicated Dot subtask for one (principal, account, session, epoch). */
  async bind({ scope, epoch, marker, firstMessage, job }) {
    firstMessage = wirePrompt(job, firstMessage);
    const createdAt = Date.now() / 1000;
    const res = await this.call("create_thread", {
      target: { type: this.target },
      title: marker,
      prompt: firstMessage,
    }, this.envelope());
    const body = parseToolJson(res);
    const threadId = body.threadId ?? body.thread?.id ?? body.id ?? null;
    const clientThreadId = body.clientThreadId ?? body.client_thread_id ?? null;
    const contextId = deliveryContext(firstMessage);
    if (threadId) {
      return { remote_id: threadId, client_id: clientThreadId, receipt: body, grade: "DELIVERED", kind: "chatgpt", context_id: contextId };
    }
    if (clientThreadId) {
      // The cloud task gets a local id first. It is NOT sendable: the real
      // catalog id shows up in list_threads a moment later.
      this.created.set(clientThreadId, { createdAt, head: promptHead(firstMessage) });
      return { remote_id: null, client_id: clientThreadId, receipt: body, grade: "SUBMITTED", kind: "chatgpt", context_id: contextId };
    }
    const err = new Error("NATIVE_BIND_NO_THREAD_ID");
    err.evidence = { body };
    throw err;
  }

  /** Does this thread really carry our prompt? Never guess another thread. */
  async threadHasPrompt(threadId, head) {
    if (!head) return false;
    try {
      const res = await this.call("read_thread", { threadId, turnLimit: 3 }, this.envelope());
      const body = parseToolJson(res);
      return threadTurns(body).some((turn) => promptHead(turn.user) === head);
    } catch {
      return false;
    }
  }

  /** Resolve the local client id into the real catalog thread id. */
  async resolveClientId(clientId, marker, contextId) {
    const delivery = parseDelivery(contextId);
    const info = this.created.get(clientId);
    const head = delivery?.head || info?.head || "";
    const since = (info?.createdAt ?? 0) - 120;
    for (let i = 0; i < 15; i++) {
      const res = await this.call("list_threads", { mode: "recent", limit: 50 }, this.envelope());
      const body = parseToolJson(res);
      const threads = [...(body.threads ?? []), ...(body.pinnedThreads ?? [])]
        .filter((t) => t.kind === "chatgpt")
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      const exact = threads.find((t) => t.id === clientId);
      if (exact) return exact.id;
      const candidates = threads.filter((t) => (t.updatedAt ?? 0) >= since).slice(0, 6);
      for (const candidate of candidates) {
        if (await this.threadHasPrompt(candidate.id, head)) return candidate.id;
      }
      if (!head) return null; // no proof to correlate on: never take a foreign thread
      await new Promise((r) => setTimeout(r, 2000));
    }
    return null;
  }

  /** Verify a candidate binding by reading the remote thread back. */
  async verify(binding) {
    if (!binding.remote_id) {
      const clientId = binding.client_id ?? binding.native_task_id ?? null;
      const resolved = clientId
        ? await this.resolveClientId(clientId, binding.marker, binding.remote_context_id)
        : null;
      if (!resolved) return { verified: false, evidence: { reason: "client_id_not_resolved" } };
      binding.remote_id = resolved;
    }
    const res = await this.call("read_thread", { threadId: binding.remote_id, turnLimit: 3 }, this.envelope());
    const body = parseToolJson(res);
    const ok = res.success !== false && (!!body.threadId || !!body.thread?.id || !!body.id || !!body.turns);
    return {
      verified: ok,
      remote_id: binding.remote_id,
      evidence: { thread_id: binding.remote_id, kind: body.thread?.kind ?? "chatgpt", turns: threadTurns(body).length },
    };
  }

  async submit({ binding, prompt, job }) {
    prompt = wirePrompt(job, prompt);
    // create_thread takes a prompt, so the first message is already delivered
    // when the binding is created. Never send it twice.
    const delivery = parseDelivery(binding?.remote_context_id);
    if (delivery && delivery.digest === deliveryDigest(prompt)) {
      return {
        accepted: true,
        grade: "DELIVERED",
        receipt: { delivery: "bind", thread_id: binding.remote_id },
        remote_id: binding.remote_id,
        evidence: { delivery: "bind" },
      };
    }
    const res = await this.call("send_message_to_thread", {
      threadId: binding.remote_id,
      prompt,
    }, this.envelope(), { timeoutMs: 60000 });
    const body = parseToolJson(res);
    if (res.success === false) {
      const err = new Error(`NATIVE_SUBMIT_REJECTED: ${String(res.text).slice(0, 200)}`);
      err.provenNotExecuted = true; // the app refused the call, nothing was queued
      err.evidence = { body };
      throw err;
    }
    return {
      accepted: true,
      grade: "SUBMITTED", // receipt only proves the app took the message
      receipt: body,
      remote_id: binding.remote_id,
      evidence: { receipt_digest: JSON.stringify(body).length },
    };
  }

  async inspect({ binding, job }) {
    let snapshot = {};
    if (binding?.remote_kind !== "chatgpt") {
      // wait_threads does not know cloud Dot threads, only codex ones.
      try {
        const res = await this.call("wait_threads", {
          targets: [{ threadId: binding.remote_id }],
          timeoutMs: 0,
        }, this.envelope(), { timeoutMs: 30000 });
        snapshot = parseToolJson(res);
      } catch (err) {
        snapshot = { error: err.message };
      }
    }
    let body = {};
    try {
      const res = await this.call("read_thread", {
        threadId: binding.remote_id,
        turnLimit: 5,
        includeOutputs: true,
        maxOutputCharsPerItem: 20000,
      }, this.envelope(), { timeoutMs: 60000 });
      body = parseToolJson(res);
    } catch (err) {
      body = { error: err.message };
    }
    const turns = threadTurns(body);
    const matches = job?.id ? turns.filter(turn => turn.user.split("\n", 1)[0].trimEnd() === jobMarker(job)) : [];
    const ours = matches.length === 1 ? matches[0] : null;
    // The app can mark a turn completed before it publishes the answer.
    const text = ours?.assistant.at(-1);
    const answered = Boolean(text?.trim() && /^(completed|complete|succeeded|done)$/.test(ours.status));
    const turnStatus = ours?.status;
    let status = "unknown";
    if (answered) status = "completed";
    else if (/^(failed|error)$/.test(turnStatus)) status = "failed";
    else if (/^(cancelled|canceled|interrupted|aborted)$/.test(turnStatus)) status = "stopped";
    else if (turnStatus === "waiting_input") status = "waiting_input";
    else if (/^(in_progress|inprogress|running|active|pending|queued|started|waiting|completed|complete|succeeded|done)$/.test(turnStatus)) status = "running";
    return {
      status,
      result: answered ? { text } : null,
      evidence: {
        remote_id: binding.remote_id,
        turns: turns.length,
        answered,
        ours: Boolean(ours),
        turn_status: ours?.status ?? null,
        remote_idle: body?.thread?.status?.type === "idle",
        // Work chat compatibility mode: the thread belongs to this session
        // alone and holds no shared Dot slot. The app says the thread is idle.
        // This is NOT a personal Dot subtask and carries no subtask guarantee.
        resource_release: {
          released: body?.thread?.status?.type === "idle",
          basis: "the dedicated Work chat thread of this session reports idle; no shared Dot slot is held",
          mode: "work_chat_compat",
          personal_dot_subtask: false,
        },
        delegation_surface: "the app-tools surface exposes no subtask list for this thread",
      },
    };
  }

  async readResult({ binding, job }) {
    return this.inspect({ binding, job });
  }

  async cancel({ binding, job }) {
    // The native app exposes no cancel operation for a cloud Dot task. We do
    // not pretend the task stopped: the stop stays unproven until an operator
    // confirms it in the app.
    const caps = await this.capabilities().catch(() => ({ tools: [] }));
    return {
      remote_stopped: "unknown",
      evidence: {
        reason: "native_app_exposes_no_cancel_operation",
        available_tools: (caps.tools ?? []).filter((t) => /cancel|stop|interrupt/i.test(t)),
        remote_id: binding?.remote_id ?? null,
      },
    };
  }
}
