// magpie-dot — CDP compatibility adapter (postponed path; OFF by default).
//
// Spec 1117 §23 "CDP 兼容方式的约束". This path is a compatibility option, not
// an automatic fallback when the MCP path fails. It is not wired into the
// broker: the lead decides the wiring later.
//
// The rules below are the contract; test/cdp.test.mjs proves each one with an
// observable outcome (a refusal code, a recorded reason, a call log), never
// with a bare "the export exists" check.
//
//  1. capabilities() reports the CDP capability as false by default and carries
//     a reason string.
//  2. The adapter acts only on an explicitly chosen account, page, remote
//     session and task view. It never searches for "the latest non-self
//     message": the transport contract has no discovery call at all.
//  3. Before every send it verifies page identity, account identity, remote
//     session identity, binding version and composer state. Any mismatch
//     refuses the send.
//  4. A user draft in the composer stops the adapter with user_draft_present.
//     The draft is never cleared and never typed over.
//  5. A manual new message, an account switch, a navigation or a UI mismatch
//     freezes the binding with the reason recorded; nothing is sent.
//  6. Only processes this adapter created are closed, and only after an exact
//     process identity check.
//  7. The cross-process resource lock is taken before any navigation, focus or
//     composer write. It is keyed by the real page resource, so two nominal
//     accounts that share one page share one lock.
//  8. A terminal state comes only from a validated sample set. Without one the
//     adapter reports itself experimental and refuses to complete a job.
//
// Every dependency (transport, clock, lock registry, process registry) is
// injected, so the whole contract is testable without a browser and without
// network access.

export const CDP_EVIDENCE_VERSION = "cdp-compat-v1";

/** Stable machine codes. Callers and tests match on these strings. */
export const CDP_CODE = {
  disabled: "cdp_compatibility_path_disabled_by_default",
  noTarget: "cdp_target_not_explicitly_chosen",
  draft: "user_draft_present",
  frozen: "binding_frozen",
  pageIdentity: "page_identity_mismatch",
  accountIdentity: "account_identity_mismatch",
  sessionIdentity: "remote_session_identity_mismatch",
  bindingVersion: "binding_version_mismatch",
  taskView: "task_view_identity_mismatch",
  composer: "composer_state_mismatch",
  lockBusy: "resource_lock_held",
  lockMissing: "resource_lock_registry_missing",
  experimental: "experimental_no_validated_terminal_state",
  transport: "cdp_transport_missing",
  emptyPrompt: "cdp_empty_prompt",
};

/** The frozen reasons this adapter can record. */
export const CDP_FREEZE = {
  manualNewMessage: "manual_new_message",
  accountSwitched: "account_switched",
  navigation: "navigation",
  uiMismatch: "ui_mismatch",
};

/**
 * What the CDP path may claim. Nothing, by default.
 *
 * A capability is only ever claimed from evidence that was handed in; the
 * adapter never promotes itself.
 */
export function capabilities(options = {}) {
  const evidence = options.evidence ?? null;
  const claimed = (key) => evidence?.[key] === true;
  const claims = {
    identity: claimed("identity"),
    conversation_separation: claimed("conversation_separation"),
    accept: claimed("accept"),
    query: claimed("query"),
    complete: claimed("complete"),
    cancel: claimed("cancel"),
  };
  const enabled = options.enabled === true;
  const proven = Object.values(claims).some(Boolean);
  return {
    adapter: "cdp",
    enabled: enabled && proven,
    ...claims,
    experimental: true,
    reason: !enabled
      ? CDP_CODE.disabled
      : proven
        ? "cdp_capability_claimed_from_evidence"
        : "cdp_capability_unverified",
    evidence_version: CDP_EVIDENCE_VERSION,
    verified_at: proven ? (evidence?.verified_at ?? null) : null,
  };
}

/**
 * The cross-process resource lock key.
 *
 * The resource is the real page, not the nominal account: two accounts that
 * drive the same page share one lock.
 */
export function resourceLockKey(target) {
  const pageId = String(target?.pageId ?? "").trim();
  if (!pageId) throw new Error(`CDP_TARGET_INCOMPLETE: ${CDP_CODE.noTarget}`);
  return `cdp:page:${pageId}`;
}

const TARGET_KEYS = ["accountId", "pageId", "sessionId", "taskViewId", "bindingVersion"];

export class CdpDotAdapter {
  constructor(options = {}) {
    this.name = "cdp";
    this.kind = "chatgpt_work_cloud";
    this.options = {
      enabled: false,
      evidence: null,
      target: null,
      transport: null,
      clock: null,
      locks: null,
      processes: null,
      helper: null,
      attach: null,
      minTerminalRounds: 2,
      ...options,
    };
    this.clock = this.options.clock ?? { now: () => Date.now() };
    this.transport = this.options.transport ?? null;
    this.locks = this.options.locks ?? null;
    this.processes = this.options.processes ?? null;
    this.target = this.options.target ?? null;
    this.ownerId = this.options.ownerId ?? `cdp-${Math.random().toString(36).slice(2, 10)}`;
    /** pid -> identity token of the processes this adapter created itself. */
    this.ownedProcesses = new Map();
    /** pids this adapter only attached to: they are never closed here. */
    this.borrowedProcesses = new Set();
    /** { reason, at, evidence } once the binding is frozen. */
    this.frozen = null;
    /** Sample rounds used to validate a terminal state. */
    this.rounds = [];
    /** The message this adapter sent, if any. */
    this.sent = null;
    /** Ordered trace of what the adapter did, for evidence. */
    this.trace = [];
  }

  async capabilities() {
    return capabilities({ enabled: this.options.enabled, evidence: this.options.evidence });
  }

  // ---------------------------------------------------------------- target

  /** A target is usable only when every part was chosen explicitly. */
  isCompleteTarget(target) {
    const chosen = target ?? {};
    return TARGET_KEYS.every((key) => String(chosen[key] ?? "").trim().length > 0);
  }

  /** Manual interference seen in the page: it freezes the binding. */
  interferenceReason(state, target) {
    const ui = state?.ui ?? {};
    if (ui.manualNewMessage) return CDP_FREEZE.manualNewMessage;
    if (ui.accountSwitched) return CDP_FREEZE.accountSwitched;
    if (ui.navigated) return CDP_FREEZE.navigation;
    if (ui.mismatch) return CDP_FREEZE.uiMismatch;
    if (target?.url && String(state?.url ?? "") !== String(target.url)) return CDP_FREEZE.navigation;
    return null;
  }

  /** The identity of the bound page must still be the identity we chose. */
  identityMismatch(state, target) {
    if (String(state?.pageId ?? "") !== String(target.pageId)) return CDP_CODE.pageIdentity;
    if (String(state?.accountId ?? "") !== String(target.accountId)) return CDP_CODE.accountIdentity;
    if (String(state?.sessionId ?? "") !== String(target.sessionId)) return CDP_CODE.sessionIdentity;
    if (String(state?.bindingVersion ?? "") !== String(target.bindingVersion)) return CDP_CODE.bindingVersion;
    if (String(state?.taskViewId ?? "") !== String(target.taskViewId)) return CDP_CODE.taskView;
    return null;
  }

  /** The composer must be the bound one, focused and free of a user draft. */
  composerMismatch(state, target) {
    const composer = state?.composer ?? {};
    if (composer.focused !== true) return CDP_CODE.composer;
    if (target?.composerElementId && composer.elementId !== target.composerElementId) {
      return CDP_CODE.composer;
    }
    return null;
  }

  freeze(reason, evidence = {}) {
    if (!this.frozen) {
      this.frozen = { reason, at: this.clock.now(), evidence };
      this.trace.push(`freeze:${reason}`);
    }
    return this.frozen;
  }

  /**
   * Everything that must hold before a single character is typed.
   * Returns { ok: true, state } or { ok: false, code, reason, frozen_reason }.
   */
  async verifyForSend(target) {
    const state = await this.transport.pageState(target);
    this.trace.push("verify");

    const interference = this.interferenceReason(state, target);
    if (interference) {
      this.freeze(interference, { state });
      return {
        ok: false,
        code: CDP_CODE.frozen,
        reason: `the binding is frozen: ${interference}`,
        frozen_reason: interference,
      };
    }

    const mismatch = this.identityMismatch(state, target);
    if (mismatch) {
      return { ok: false, code: mismatch, reason: `refused: ${mismatch}` };
    }

    const composer = state?.composer ?? {};
    if (composer.hasUserDraft) {
      // The human owns the composer. We stop; we never clear it, never select
      // all, never type over it.
      return {
        ok: false,
        code: CDP_CODE.draft,
        reason: "the composer holds a user draft",
      };
    }

    const composerBad = this.composerMismatch(state, target);
    if (composerBad) {
      return { ok: false, code: composerBad, reason: `refused: ${composerBad}` };
    }

    return { ok: true, state };
  }

  // ------------------------------------------------------------------ lock

  async acquireLock(target) {
    if (!this.locks) {
      return { ok: false, code: CDP_CODE.lockMissing, reason: "no cross-process lock registry is injected" };
    }
    const key = resourceLockKey(target);
    this.trace.push(`lock:${key}`);
    const lease = await this.locks.acquire(key, this.ownerId);
    if (!lease || lease.ok !== true) {
      return {
        ok: false,
        code: CDP_CODE.lockBusy,
        reason: `the page resource is locked by another process (${key})`,
        key,
      };
    }
    return {
      ok: true,
      key,
      release: async () => {
        await lease.release?.();
      },
    };
  }

  // ----------------------------------------------------------------- bind

  /**
   * Claim and verify the explicitly chosen view. Nothing is sent here: the
   * CDP path delivers the first message through submit().
   */
  async bind({ scope, epoch, marker, firstMessage, target } = {}) {
    const chosen = target ?? this.target;
    if (!this.isCompleteTarget(chosen)) {
      const err = new Error(`CDP_TARGET_INCOMPLETE: ${CDP_CODE.noTarget}`);
      err.code = CDP_CODE.noTarget;
      err.provenNotExecuted = true;
      throw err;
    }
    if (!this.transport) {
      const err = new Error(CDP_CODE.transport);
      err.code = CDP_CODE.transport;
      err.provenNotExecuted = true;
      throw err;
    }
    this.target = chosen;

    const state = await this.transport.pageState(chosen);
    const interference = this.interferenceReason(state, chosen);
    if (interference) {
      this.freeze(interference, { state });
      const err = new Error(`CDP_BIND_FROZEN: ${interference}`);
      err.code = CDP_CODE.frozen;
      err.frozen_reason = interference;
      throw err;
    }
    const mismatch = this.identityMismatch(state, chosen);
    if (mismatch) {
      const err = new Error(`CDP_BIND_REFUSED: ${mismatch}`);
      err.code = mismatch;
      err.provenNotExecuted = true;
      throw err;
    }

    await this.ensureHelper();

    // Navigation touches the page resource: it happens under the lock.
    if (chosen.url && typeof this.transport.navigate === "function") {
      const lease = await this.acquireLock(chosen);
      if (!lease.ok) {
        const err = new Error(lease.reason);
        err.code = lease.code;
        err.provenNotExecuted = true;
        throw err;
      }
      try {
        this.trace.push("navigate");
        await this.transport.navigate(chosen, chosen.url);
      } finally {
        await lease.release();
      }
    }

    return {
      remote_id: chosen.sessionId,
      client_id: null,
      kind: "chatgpt",
      // The binding is claimed, not delivered: the first message still goes
      // through submit().
      grade: "SUBMITTED",
      sent: false,
      context_id: `cdp:${chosen.taskViewId}:${chosen.bindingVersion}`,
      receipt: {
        transport: "cdp",
        page_id: chosen.pageId,
        task_view: chosen.taskViewId,
      },
      evidence: {
        account_id: chosen.accountId,
        binding_version: chosen.bindingVersion,
        verified_at: this.clock.now(),
      },
    };
  }

  // --------------------------------------------------------------- submit

  /**
   * Send one message into the explicitly chosen composer.
   *
   * Refusals are returned, not thrown: the caller must be able to tell
   * "not sent, nothing happened" from "unknown".
   */
  async submit({ binding, prompt, job } = {}) {
    const target = this.target;
    if (!this.isCompleteTarget(target)) {
      return this.refuse(CDP_CODE.noTarget, "the CDP path acts only on an explicitly chosen account, page, session and task view");
    }
    if (this.frozen) {
      return this.refuse(CDP_CODE.frozen, `the binding is frozen: ${this.frozen.reason}`, {
        frozen_reason: this.frozen.reason,
      });
    }
    if (!this.transport) {
      return this.refuse(CDP_CODE.transport, "no CDP transport is injected");
    }
    const text = String(prompt ?? "");
    if (!text.trim()) {
      return this.refuse(CDP_CODE.emptyPrompt, "there is nothing to send");
    }

    const before = await this.verifyForSend(target);
    if (!before.ok) return this.refusal(before);

    // The lock is taken before any focus or composer write.
    const lease = await this.acquireLock(target);
    if (!lease.ok) return this.refusal(lease);

    try {
      // The page may have changed while we waited for the lock.
      const under = await this.verifyForSend(target);
      if (!under.ok) return this.refusal(under);

      this.trace.push("focus");
      await this.transport.focusComposer(target);
      this.trace.push("type");
      await this.transport.typeText(target, text);
      this.trace.push("enter");
      const receipt = await this.transport.pressEnter(target);

      this.sent = {
        messageId: receipt?.messageId ?? null,
        at: this.clock.now(),
        text,
      };
      this.rounds = []; // only samples taken after this send may end it
      return {
        accepted: true,
        sent: true,
        grade: "SUBMITTED",
        receipt: receipt ?? { transport: "cdp" },
        remote_id: target.sessionId,
        evidence: {
          page_id: target.pageId,
          task_view: target.taskViewId,
          account_id: target.accountId,
          binding_version: target.bindingVersion,
          lock_key: lease.key,
        },
      };
    } finally {
      await lease.release();
    }
  }

  // ----------------------------------------------------------------- read

  /**
   * The terminal state comes from a validated sample set only.
   *
   * A sample set is validated when the same task-answer message shows up,
   * with the same text, in at least minTerminalRounds independent rounds of
   * the bound task view. An unchanged text is never a terminal state: the
   * adapter never infers completion from a quiet composer.
   */
  async readResult({ binding, job } = {}) {
    const target = this.target;
    const experimental = (code, reason, evidence = {}) => ({
      status: "experimental",
      complete: false,
      experimental: true,
      code,
      reason,
      result: null,
      evidence: { basis: "none", ...evidence },
    });

    if (!this.isCompleteTarget(target)) {
      return experimental(CDP_CODE.noTarget, "the CDP path acts only on an explicitly chosen account, page, session and task view");
    }
    if (!this.transport) {
      return experimental(CDP_CODE.transport, "no CDP transport is injected");
    }

    const round = await this.transport.sampleMessages(target);
    this.rounds.push(round ?? { viewRevision: null, messages: [] });

    const validated = this.validatedTerminal();
    if (!validated) {
      return experimental(
        CDP_CODE.experimental,
        "no validated terminal sample set: completion is never inferred from an unchanged text",
        { rounds: this.rounds.length },
      );
    }
    return {
      status: "completed",
      complete: true,
      experimental: false,
      result: { text: validated.text },
      evidence: {
        basis: "validated_sample_set",
        samples: validated.samples,
        terminal_id: validated.id,
        view_revision: validated.revision,
      },
    };
  }

  async inspect({ binding, job } = {}) {
    return this.readResult({ binding, job });
  }

  /**
   * A validated terminal sample set.
   *
   * The bound task view must hold exactly one task-answer sample, and that
   * same message (same id, same text) must be present in at least
   * minTerminalRounds rounds. Two candidates are ambiguous and are not
   * resolved by taking the newest one.
   */
  validatedTerminal() {
    const min = Math.max(2, Number(this.options.minTerminalRounds) || 2);
    const rounds = this.rounds;
    if (rounds.length < min) return null;

    const last = rounds[rounds.length - 1];
    const selfId = this.sent?.messageId ?? null;
    const candidates = (last.messages ?? []).filter(
      (message) =>
        message?.isTaskAnswer === true &&
        message?.role !== "self" &&
        String(message?.id ?? "") !== String(selfId ?? "") &&
        String(message?.text ?? "").trim().length > 0,
    );
    if (candidates.length !== 1) return null; // ambiguous: never pick the latest

    const chosen = candidates[0];
    const agreeing = rounds.filter((round) =>
      (round.messages ?? []).some(
        (message) =>
          String(message?.id ?? "") === String(chosen.id) &&
          String(message?.text ?? "") === String(chosen.text),
      ),
    );
    if (agreeing.length < min) return null;

    return {
      id: chosen.id,
      text: String(chosen.text),
      samples: agreeing.length,
      revision: last.viewRevision ?? null,
    };
  }

  // ---------------------------------------------------------------- cancel

  async cancel({ binding, job } = {}) {
    // The CDP path has no remote stop operation. We do not claim one.
    return {
      remote_stopped: "unknown",
      evidence: {
        reason: "cdp_path_exposes_no_cancel_operation",
        remote_id: binding?.remote_id ?? null,
      },
    };
  }

  // -------------------------------------------------------------- process

  async ensureHelper() {
    if (!this.options.helper) return null;
    if (!this.processes) {
      const err = new Error("CDP_PROCESS_REGISTRY_MISSING");
      err.code = "cdp_process_registry_missing";
      throw err;
    }
    if (this.helperProcess) return this.helperProcess;
    const spawned = await this.processes.spawn(this.options.helper);
    if (!spawned?.pid) {
      const err = new Error("CDP_HELPER_SPAWN_FAILED");
      err.code = "cdp_helper_spawn_failed";
      throw err;
    }
    this.ownedProcesses.set(String(spawned.pid), String(spawned.identity ?? ""));
    this.helperProcess = spawned;
    return spawned;
  }

  /** Attach to a process somebody else started: it is never closed here. */
  attachProcess(pid, identity) {
    this.borrowedProcesses.add(String(pid));
    this.borrowedIdentity = String(identity ?? "");
    return { pid: String(pid), identity: String(identity ?? "") };
  }

  /**
   * Close the processes this adapter created itself, and only those: a
   * borrowed process and a process whose identity changed (a recycled pid)
   * are left alone.
   */
  async close() {
    const closed = [];
    const skipped = [];
    for (const [pid, identity] of this.ownedProcesses) {
      const current =
        this.processes && typeof this.processes.identityOf === "function"
          ? await this.processes.identityOf(pid)
          : null;
      if (current !== identity) {
        skipped.push({ pid, reason: "process_identity_changed" });
        continue;
      }
      const ok = this.processes ? await this.processes.close(pid, identity) : false;
      if (ok) closed.push(pid);
      else skipped.push({ pid, reason: "close_refused" });
    }
    this.ownedProcesses.clear();
    this.helperProcess = null;
    return { closed, skipped, borrowed: [...this.borrowedProcesses] };
  }

  // --------------------------------------------------------------- result

  refuse(code, reason, extra = {}) {
    return {
      accepted: false,
      sent: false,
      code,
      reason,
      provenNotExecuted: true,
      evidence: { trace: [...this.trace] },
      ...extra,
    };
  }

  refusal(verdict) {
    return this.refuse(verdict.code, verdict.reason, verdict.frozen_reason ? { frozen_reason: verdict.frozen_reason } : {});
  }
}
