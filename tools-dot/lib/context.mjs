// magpie-dot — context layers and the explicit checkpoint (spec 1117 §19, §20).
//
// Three layer kinds live side by side in context_layers and never overwrite
// each other:
//   original  the untouched transcript of one session+epoch
//   snapshot  the immutable send snapshot (id, bytes, turn/revision, digests)
//   summary   an explicit checkpoint/summary written by the caller
//
// Hard rules:
//   * no automatic summary model: this module never calls a model and never
//     rewrites text. A summary exists only if the caller wrote it.
//   * nothing is truncated: a payload over the transport budget is refused
//     with budget_exceeded and the real byte count (§19, §33).
//   * a checkpoint declares the history it replaces and keeps the reference to
//     the original layer; the original layer is never mutated or deleted.
import { fail } from "./errors.mjs";
import { digest, nowMs } from "./store.mjs";
import {
  BUDGET_BYTES,
  normalizeScope,
  scopeKey as scopeKeyOf,
  utf8Bytes,
} from "./transcript.mjs";

export const LAYER_KIND = Object.freeze({ ORIGINAL: "original", SNAPSHOT: "snapshot", SUMMARY: "summary" });

/** Canonical JSON: object keys sorted, so a digest does not depend on key order. */
function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
}

function layerId(kind, key) {
  return "layer_" + kind + "_" + key;
}

/** The transport budget is the only size limit. Over budget is refused, never cut. */
function assertBudget(text, where) {
  return assertByteBudget(utf8Bytes(text), where);
}

/** A byte count over the transport budget is refused, never cut. */
function assertByteBudget(bytes, where) {
  if (bytes > BUDGET_BYTES) {
    throw fail(
      "budget_exceeded",
      `${where} is ${bytes} UTF-8 bytes, the transport budget is ${BUDGET_BYTES}`,
      {
        where,
        bytes,
        limit: BUDGET_BYTES,
        not_sent: true,
        next_step: "split the request, or send an explicit checkpoint layer instead of the full transcript",
      },
      413,
    );
  }
  return bytes;
}

function resolveScopeKey(scope, scopeKey) {
  if (scope && typeof scope === "object") {
    const normalized = normalizeScope(scope);
    const key = scopeKeyOf(normalized);
    if (typeof scopeKey === "string" && scopeKey.length > 0 && scopeKey !== key) {
      throw fail("invalid_args", "scopeKey does not match the scope", { scope_key: key, given: scopeKey });
    }
    return key;
  }
  if (typeof scopeKey === "string" && scopeKey.length > 0) return scopeKey;
  throw fail("invalid_args", "scope is required", { field: "scope" });
}

function requireInt(value, field, min = 1) {
  if (!Number.isInteger(value) || value < min) {
    throw fail("invalid_args", field + " must be an integer >= " + min, { field, value: value ?? null });
  }
  return value;
}

function requireText(value, field) {
  if (typeof value !== "string" || value.length === 0) {
    throw fail("invalid_args", field + " is required", { field });
  }
  return value;
}

/**
 * Normalize and validate the checkpoint the caller submits. Nothing is
 * generated here: the text is the caller's own. The defaults are factual, not
 * invented — the coverage of a checkpoint is the history it replaces, the
 * generator is the caller (this version has no summary model) and the version
 * is the checkpoint format version.
 */
function normalizeCheckpoint(checkpoint) {
  if (!checkpoint || typeof checkpoint !== "object" || Array.isArray(checkpoint)) {
    throw fail("invalid_args", "checkpoint must be an object", { field: "checkpoint" });
  }
  const epoch = requireInt(checkpoint.epoch, "checkpoint.epoch");
  const revision = requireInt(checkpoint.revision, "checkpoint.revision");
  const replaces = checkpoint.replaces;
  if (!replaces || typeof replaces !== "object") {
    throw fail("invalid_args", "checkpoint.replaces must declare the history the checkpoint replaces", {
      field: "checkpoint.replaces",
    });
  }
  const from = requireInt(replaces.from_revision, "checkpoint.replaces.from_revision", 0);
  const to = requireInt(replaces.to_revision, "checkpoint.replaces.to_revision", 0);
  if (from > to) {
    throw fail("invalid_args", "checkpoint.replaces.from_revision must not be above to_revision", {
      from_revision: from,
      to_revision: to,
    });
  }
  if (!Array.isArray(checkpoint.references) || checkpoint.references.length === 0) {
    throw fail("invalid_args", "checkpoint.references must keep the reference to the original layer", {
      field: "checkpoint.references",
    });
  }
  const references = checkpoint.references.map((id, i) => requireText(id, "checkpoint.references[" + i + "]"));
  const content = requireText(checkpoint.content, "checkpoint.content");
  const coverage =
    checkpoint.coverage && typeof checkpoint.coverage === "object"
      ? checkpoint.coverage
      : { from_revision: from, to_revision: to };
  const generator =
    typeof checkpoint.generator === "string" && checkpoint.generator.length > 0 ? checkpoint.generator : "caller";
  const version = typeof checkpoint.version === "string" && checkpoint.version.length > 0 ? checkpoint.version : "1";
  return {
    kind: LAYER_KIND.SUMMARY,
    epoch,
    revision,
    content,
    coverage,
    generator,
    version,
    references,
    replaces: { from_revision: from, to_revision: to },
  };
}

/**
 * Stable digest over a checkpoint. The session revision and the epoch are part
 * of the digest, so the same text under a new revision or a new epoch is a
 * different idempotency key (§20).
 */
export function checkpointDigest(checkpoint) {
  return digest(canonical(normalizeCheckpoint(checkpoint)));
}

/**
 * Store the original transcript of one session+epoch. The layer is immutable
 * and keeps role, tool linkage, structure and source exactly as given.
 */
export function writeOriginalLayer(store, { scope, scopeKey, epoch, revision, messages, source } = {}) {
  if (!store || typeof store.get !== "function") {
    throw fail("invalid_args", "a store is required", { field: "store" });
  }
  const key = resolveScopeKey(scope, scopeKey);
  requireInt(epoch, "epoch");
  requireInt(revision, "revision");
  if (!Array.isArray(messages) || messages.length === 0) {
    throw fail("invalid_args", "messages must be a non-empty array", { field: "messages" });
  }
  messages.forEach((m, i) => {
    if (!m || typeof m !== "object" || typeof m.role !== "string" || m.role.length === 0) {
      throw fail("invalid_args", "messages[" + i + "].role is required", { where: "messages[" + i + "]" });
    }
  });
  const payload = { kind: LAYER_KIND.ORIGINAL, epoch, revision, messages, source: source ?? null };
  const content = JSON.stringify(payload);
  const bytes = assertBudget(content, "the original transcript layer");
  const layerDigest = digest(canonical(payload));
  const id = layerId("orig", layerDigest);
  const existing = store.get("SELECT * FROM context_layers WHERE id=?", id);
  if (existing) {
    return {
      layer_id: id,
      kind: LAYER_KIND.ORIGINAL,
      digest: existing.digest,
      bytes: utf8Bytes(existing.content),
      epoch,
      revision,
      idempotent_replay: true,
    };
  }
  store.run(
    "INSERT INTO context_layers(id, scope, epoch, kind, content, digest, replaced_from, replaced_to, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
    id, key, epoch, LAYER_KIND.ORIGINAL, content, layerDigest, null, null, nowMs(),
  );
  return { layer_id: id, kind: LAYER_KIND.ORIGINAL, digest: layerDigest, bytes, epoch, revision, idempotent_replay: false };
}

/**
 * Store the immutable send snapshot as a context layer: the snapshot id, the
 * bytes on the wire, the covered turn/revision, the source digest and the
 * digest of what was actually sent. A snapshot is never rewritten.
 */
export function writeSnapshotLayer(store, { scope, scopeKey, epoch, revision, snapshot } = {}) {
  if (!store || typeof store.get !== "function") {
    throw fail("invalid_args", "a store is required", { field: "store" });
  }
  const key = resolveScopeKey(scope, scopeKey);
  requireInt(epoch, "epoch");
  requireInt(revision, "revision");
  if (!snapshot || typeof snapshot !== "object") {
    throw fail("invalid_args", "snapshot is required", { field: "snapshot" });
  }
  const snapshotId = requireText(snapshot.snapshot_id, "snapshot.snapshot_id");
  const bytes = requireInt(snapshot.bytes, "snapshot.bytes", 0);
  const sourceDigest = requireText(snapshot.source_digest, "snapshot.source_digest");
  const sentDigest = requireText(snapshot.sent_digest, "snapshot.sent_digest");
  const turnId = typeof snapshot.turn_id === "string" && snapshot.turn_id.length > 0 ? snapshot.turn_id : null;
  const coveredRevision = Number.isInteger(snapshot.revision) ? snapshot.revision : revision;
  assertByteBudget(bytes, "the send snapshot");
  const payload = {
    kind: LAYER_KIND.SNAPSHOT,
    epoch,
    revision: coveredRevision,
    snapshot_id: snapshotId,
    bytes,
    turn_id: turnId,
    source_digest: sourceDigest,
    sent_digest: sentDigest,
  };
  const content = JSON.stringify(payload);
  const id = layerId("snap", snapshotId);
  const existing = store.get("SELECT * FROM context_layers WHERE id=?", id);
  if (existing) {
    return {
      layer_id: id,
      kind: LAYER_KIND.SNAPSHOT,
      digest: existing.digest,
      bytes,
      epoch,
      revision: coveredRevision,
      idempotent_replay: true,
    };
  }
  const layerDigest = digest(canonical(payload));
  store.run(
    "INSERT INTO context_layers(id, scope, epoch, kind, content, digest, replaced_from, replaced_to, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
    id, key, epoch, LAYER_KIND.SNAPSHOT, content, layerDigest, null, null, nowMs(),
  );
  return {
    layer_id: id,
    kind: LAYER_KIND.SNAPSHOT,
    digest: layerDigest,
    bytes,
    epoch,
    revision: coveredRevision,
    idempotent_replay: false,
  };
}

/**
 * Apply an explicit checkpoint the caller submitted.
 *
 * The checkpoint must declare the history it replaces and must keep the
 * reference to the original layer. The result is a new layer; existing layers
 * are never mutated and never deleted, so the original transcript survives a
 * checkpoint that replaces history (§19, §20).
 */
export function applyCheckpoint(store, { scope, scopeKey, epoch, revision, checkpoint } = {}) {
  if (!store || typeof store.get !== "function") {
    throw fail("invalid_args", "a store is required", { field: "store" });
  }
  const key = resolveScopeKey(scope, scopeKey);
  requireInt(epoch, "epoch");
  requireInt(revision, "revision");
  const normalized = normalizeCheckpoint(checkpoint);
  if (normalized.epoch !== epoch || normalized.revision !== revision) {
    throw fail(
      "session_revision_conflict",
      "the checkpoint was written for another session revision or epoch",
      {
        current: { epoch, revision },
        checkpoint: { epoch: normalized.epoch, revision: normalized.revision },
      },
      409,
    );
  }
  return store.tx(() => {
    const session = store.get("SELECT * FROM sessions WHERE scope=?", key);
    if (session && (session.revision !== revision || session.epoch !== epoch)) {
      throw fail(
        "session_revision_conflict",
        "the session moved on since the checkpoint was written",
        { current: { epoch: session.epoch, revision: session.revision }, checkpoint: { epoch, revision } },
        409,
      );
    }
    const referenced = normalized.references.map((id) => store.get("SELECT * FROM context_layers WHERE id=?", id));
    const missing = normalized.references.filter((id, i) => !referenced[i]);
    if (missing.length > 0) {
      throw fail("invalid_args", "checkpoint.references point at layers that do not exist", { missing });
    }
    const foreign = referenced.filter((row) => row.scope !== key || row.epoch !== epoch);
    if (foreign.length > 0) {
      throw fail("invalid_args", "checkpoint.references must stay inside the same session and epoch", {
        scope: key,
        epoch,
      });
    }
    if (!referenced.some((row) => row.kind === LAYER_KIND.ORIGINAL)) {
      throw fail("invalid_args", "checkpoint.references must keep the reference to the original layer", {
        references: normalized.references,
      });
    }
    const content = JSON.stringify(normalized);
    const bytes = assertBudget(content, "the checkpoint layer");
    const layerDigest = digest(canonical(normalized));
    const id = layerId("sum", layerDigest);
    const existing = store.get("SELECT * FROM context_layers WHERE id=?", id);
    if (existing) {
      return {
        layer_id: id,
        kind: LAYER_KIND.SUMMARY,
        digest: existing.digest,
        bytes: utf8Bytes(existing.content),
        epoch,
        revision,
        references: normalized.references,
        coverage: normalized.coverage,
        generator: normalized.generator,
        version: normalized.version,
        idempotent_replay: true,
      };
    }
    store.run(
      "INSERT INTO context_layers(id, scope, epoch, kind, content, digest, replaced_from, replaced_to, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
      id,
      key,
      epoch,
      LAYER_KIND.SUMMARY,
      content,
      layerDigest,
      String(normalized.replaces.from_revision),
      String(normalized.replaces.to_revision),
      nowMs(),
    );
    store.run(
      "INSERT INTO events(job_id, binding_id, scope, before_state, after_state, reason, evidence_digest, at) VALUES(NULL,NULL,?,NULL,?,?,?,?)",
      key,
      LAYER_KIND.SUMMARY,
      "context_checkpoint_applied",
      layerDigest,
      nowMs(),
    );
    return {
      layer_id: id,
      kind: LAYER_KIND.SUMMARY,
      digest: layerDigest,
      bytes,
      epoch,
      revision,
      references: normalized.references,
      coverage: normalized.coverage,
      generator: normalized.generator,
      version: normalized.version,
      idempotent_replay: false,
    };
  });
}

/**
 * Decide between an incremental continuation and a fresh context.
 *
 * Incremental is allowed only when the remote session is the same verified
 * one, the binding version is unchanged and the remote confirmed the history
 * up to this revision (§20). Everything else is needs_context: the caller
 * must write an explicit checkpoint and bind a new remote context. This
 * function never proposes a silent retry.
 */
export function needsContext({
  binding,
  remoteSessionId,
  bindingVersion,
  revision,
  confirmedRevision,
} = {}) {
  const bound = binding && typeof binding === "object" ? binding : null;
  const verified = !!bound && bound.state === "verified";
  const boundSession = bound ? bound.remote_context_id || bound.remote_id || null : null;
  const rev = Number.isInteger(revision) ? revision : null;
  const confirmed = Number.isInteger(confirmedRevision) ? confirmedRevision : null;
  const revisionConfirmed = rev !== null && confirmed !== null && confirmed >= rev;

  const problems = [];
  if (!bound) {
    problems.push("no_binding");
  } else {
    if (!verified) problems.push("binding_not_verified");
    if (typeof remoteSessionId !== "string" || remoteSessionId.length === 0) {
      problems.push("remote_session_unknown");
    } else if (boundSession !== remoteSessionId) {
      problems.push("remote_session_changed");
    }
    if (!Number.isInteger(bindingVersion) || bound.binding_version !== bindingVersion) {
      problems.push("binding_version_changed");
    }
  }
  if (!revisionConfirmed) problems.push("revision_not_confirmed");

  if (problems.length === 0) {
    return {
      decision: "incremental",
      reason: null,
      problems,
      remote_session_id: remoteSessionId ?? null,
      binding_version: bindingVersion ?? null,
      revision: rev,
      required_checkpoint: null,
    };
  }
  return {
    decision: "needs_context",
    reason: problems.join(", "),
    problems,
    remote_session_id: remoteSessionId ?? null,
    binding_version: bindingVersion ?? null,
    revision: rev,
    required_checkpoint: {
      replaces: { from_revision: confirmed ?? null, to_revision: rev ?? null },
      coverage: { from_revision: confirmed ?? null, to_revision: rev ?? null },
      generator: "caller",
      version: "1",
      references: [],
      content: null,
      requires_new_binding: true,
      requires_new_epoch: true,
    },
  };
}
