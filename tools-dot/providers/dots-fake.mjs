// magpie-dot — fake adapter used by the offline test suite.
//
// It models the awkward parts on purpose: receipts that only say SUBMITTED, a
// remote that stops (or does not stop) on cancel, crashes between send and
// acceptance, and results that arrive twice.
export class FakeDotAdapter {
  constructor(options = {}) {
    this.name = "fake";
    this.kind = "fake_dot";
    this.options = {
      conversation_separation: true,
      cancelStopsRemote: true,
      failSubmit: null,          // "not_executed" | "unknown"
      bindFails: false,
      verificationFails: false,
      resolveClientId: true,
      inspectStatus: null,       // "running" | "waiting_input" | "needs_approval" | "failed" | "completed"
      resultText: null,
      sharedRemote: false,       // true: every bind returns one remote id (a shared Dot resource)
      ...options,
    };
    this.threads = new Map();   // remote_id -> { messages: [], stopped: false }
    this.counter = 0;
    this.calls = [];
  }

  async capabilities() {
    return {
      adapter: "fake",
      identity: true,
      conversation_separation: this.options.conversation_separation,
      accept: true,
      query: true,
      complete: true,
      cancel: this.options.cancelStopsRemote ? "confirmed" : "unknown",
      evidence_version: "fake-v1",
      verified_at: Date.now(),
      tools: ["create_thread", "send_message_to_thread", "read_thread"],
    };
  }

  async bind({ scope, epoch, marker, firstMessage }) {
    this.calls.push(["bind", scope, epoch, marker]);
    if (this.options.bindFails) throw new Error("FAKE_BIND_FAILED");
    const remoteId = this.options.sharedRemote ? "fake-remote-shared" : `fake-remote-${++this.counter}`;
    this.threads.set(remoteId, { messages: firstMessage ? [{ role: "user", text: firstMessage }] : [], stopped: false });
    return { remote_id: remoteId, receipt: { threadId: remoteId }, grade: "DELIVERED", kind: "fake" };
  }

  async verify(binding) {
    this.calls.push(["verify", binding.remote_id]);
    if (this.options.verificationFails) return { verified: false, evidence: { reason: "fake_verify_failed" } };
    if (!binding.remote_id) return { verified: false, evidence: { reason: "no_remote_id" } };
    return { verified: true, remote_id: binding.remote_id, evidence: { remote_id: binding.remote_id } };
  }

  async submit({ binding, prompt, job }) {
    this.calls.push(["submit", binding.remote_id, prompt]);
    if (this.options.failSubmit === "not_executed") {
      const err = new Error("FAKE_UPSTREAM_REJECTED");
      err.provenNotExecuted = true;
      err.evidence = { source: "fake_upstream" };
      throw err;
    }
    if (this.options.failSubmit === "unknown") {
      const err = new Error("FAKE_TIMEOUT_AFTER_SEND");
      throw err;
    }
    const thread = this.threads.get(binding.remote_id);
    if (thread) thread.messages.push({ role: "user", text: prompt });
    return { accepted: true, grade: "SUBMITTED", receipt: { threadId: binding.remote_id }, remote_id: binding.remote_id };
  }

  async inspect({ binding, job }) {
    const thread = this.threads.get(binding.remote_id);
    if (!thread) return { status: "unknown", result: null, evidence: { reason: "unknown_thread" } };
    if (thread.stopped) return { status: "failed", result: null, evidence: { reason: "stopped" } };
    const last = thread.messages[thread.messages.length - 1];
    const forced = typeof this.options.inspectStatus === "function"
      ? this.options.inspectStatus({ binding, job, thread })
      : this.options.inspectStatus;
    const status = forced ?? (this.options.completeImmediately !== false ? "completed" : "running");
    if (status === "completed") {
      const text = typeof this.options.resultText === "function"
        ? this.options.resultText({ binding, job, thread })
        : (this.options.resultText ?? `fake reply for ${job?.id ?? "job"}`);
      thread.messages.push({ role: "assistant", text });
      return {
        status: "completed",
        result: { text },
        evidence: {
          remote_id: binding.remote_id,
          remote_idle: true,
          resource_release: {
            released: true,
            basis: "the fake remote is fully observable and holds no delegated work",
            mode: "fake",
          },
        },
      };
    }
    if (status === "waiting_input" || status === "needs_approval") {
      return { status, result: null, evidence: { remote_id: binding.remote_id, prompt: "the remote needs the user" } };
    }
    if (status === "failed") return { status: "failed", result: null, evidence: { reason: "remote_failure" } };
    if (status === "unknown") return { status, result: null, evidence: { remote_id: binding.remote_id } };
    return { status: last ? "running" : "running", result: null, evidence: { remote_id: binding.remote_id } };
  }

  async readResult({ binding, job }) {
    return this.inspect({ binding, job });
  }

  async cancel({ binding, job }) {
    this.calls.push(["cancel", binding.remote_id]);
    const thread = this.threads.get(binding.remote_id);
    if (this.options.cancelStopsRemote && thread) {
      thread.stopped = true;
      return { remote_stopped: "confirmed", evidence: { remote_id: binding.remote_id, stopped: true } };
    }
    return { remote_stopped: "unknown", evidence: { reason: "fake_remote_ignores_cancel", remote_id: binding.remote_id } };
  }
}
