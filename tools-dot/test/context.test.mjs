// magpie-dot — context layer and explicit checkpoint tests (spec 1117 §19, §20).
//
// Every case here is a requirement the previous implementation would fail:
// silent 20000 character clipping, a summary that overwrites the original
// transcript, a checkpoint digest that ignores revision and epoch, and a
// context decision that retries without saying why.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { Store } from "../lib/store.mjs";
import { BUDGET_BYTES, scopeKey } from "../lib/transcript.mjs";
import { tmpDir, scopeOf } from "./helpers.mjs";
import {
  applyCheckpoint,
  checkpointDigest,
  needsContext,
  writeOriginalLayer,
  writeSnapshotLayer,
} from "../lib/context.mjs";

async function withStore(t) {
  const dir = tmpDir("magpie-dot-context-");
  const store = await Store.open({ dir });
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

test("§19 a checkpoint that replaces history leaves the original layer intact", async (t) => {
  const store = await withStore(t);
  const scope = scopeOf("s-ctx");
  const original = writeOriginalLayer(store, {
    scope,
    epoch: 1,
    revision: 1,
    messages: [
      { role: "user", content: "hello" },
      { role: "tool", content: "{}", tool_call_id: "call_1", source: "dot" },
    ],
  });
  const before = store.get("SELECT * FROM context_layers WHERE id=?", original.layer_id);
  assert.ok(before, "the original layer is stored");

  const applied = applyCheckpoint(store, {
    scope,
    epoch: 1,
    revision: 2,
    checkpoint: {
      epoch: 1,
      revision: 2,
      content: "the caller wrote this summary",
      replaces: { from_revision: 1, to_revision: 1 },
      references: [original.layer_id],
    },
  });

  const after = store.get("SELECT * FROM context_layers WHERE id=?", original.layer_id);
  assert.deepEqual(after, before);
  assert.equal(store.all("SELECT * FROM context_layers WHERE kind='original'").length, 1);
  assert.equal(store.all("SELECT * FROM context_layers WHERE kind='summary'").length, 1);
  assert.ok(applied.layer_id);
  const kept = JSON.parse(after.content);
  assert.equal(kept.messages[1].tool_call_id, "call_1");
});

test("§19 the summary layer stores coverage, generator, version and references", async (t) => {
  const store = await withStore(t);
  const scope = scopeOf("s-sum");
  const original = writeOriginalLayer(store, {
    scope,
    epoch: 2,
    revision: 1,
    messages: [{ role: "user", content: "x" }],
  });
  const applied = applyCheckpoint(store, {
    scope,
    epoch: 2,
    revision: 3,
    checkpoint: {
      epoch: 2,
      revision: 3,
      content: "summary text",
      replaces: { from_revision: 1, to_revision: 2 },
      coverage: { from_revision: 1, to_revision: 2, notes: "keeps the goal" },
      generator: "caller:manual",
      version: "2",
      references: [original.layer_id],
    },
  });
  const row = store.get("SELECT * FROM context_layers WHERE id=?", applied.layer_id);
  const stored = JSON.parse(row.content);
  assert.equal(stored.coverage.from_revision, 1);
  assert.equal(stored.coverage.to_revision, 2);
  assert.equal(stored.coverage.notes, "keeps the goal");
  assert.equal(stored.generator, "caller:manual");
  assert.equal(stored.version, "2");
  assert.deepEqual(stored.references, [original.layer_id]);
  assert.equal(row.replaced_from, "1");
  assert.equal(row.replaced_to, "2");
});

test("§20 the checkpoint digest changes when the revision or the epoch changes", () => {
  const base = {
    epoch: 1,
    revision: 4,
    content: "same text",
    replaces: { from_revision: 1, to_revision: 3 },
    references: ["layer_a"],
  };
  const d0 = checkpointDigest(base);
  assert.equal(d0, checkpointDigest({ ...base }));
  assert.notEqual(d0, checkpointDigest({ ...base, revision: 5 }));
  assert.notEqual(d0, checkpointDigest({ ...base, epoch: 2 }));
  assert.notEqual(d0, checkpointDigest({ ...base, content: "other text" }));
});

test("§20 the same verified remote session continues incrementally", () => {
  const r = needsContext({
    binding: { state: "verified", remote_id: "remote_1", binding_version: 3 },
    remoteSessionId: "remote_1",
    bindingVersion: 3,
    revision: 7,
    confirmedRevision: 7,
  });
  assert.equal(r.decision, "incremental");
  assert.equal(r.required_checkpoint, null);
  assert.deepEqual(r.problems, []);
});

test("§20 a changed remote session or binding version needs a new context", () => {
  const binding = { state: "verified", remote_id: "remote_1", binding_version: 3 };
  const sessionChanged = needsContext({
    binding,
    remoteSessionId: "remote_2",
    bindingVersion: 3,
    revision: 7,
    confirmedRevision: 7,
  });
  assert.equal(sessionChanged.decision, "needs_context");
  assert.match(sessionChanged.reason, /remote_session_changed/);
  assert.ok(sessionChanged.required_checkpoint, "the required checkpoint is named");
  assert.equal(sessionChanged.required_checkpoint.replaces.from_revision, 7);
  assert.equal(sessionChanged.required_checkpoint.replaces.to_revision, 7);
  assert.equal(sessionChanged.required_checkpoint.requires_new_binding, true);

  const versionChanged = needsContext({
    binding,
    remoteSessionId: "remote_1",
    bindingVersion: 4,
    revision: 7,
    confirmedRevision: 7,
  });
  assert.equal(versionChanged.decision, "needs_context");
  assert.match(versionChanged.reason, /binding_version_changed/);

  const unconfirmed = needsContext({
    binding,
    remoteSessionId: "remote_1",
    bindingVersion: 3,
    revision: 8,
    confirmedRevision: 7,
  });
  assert.equal(unconfirmed.decision, "needs_context");
  assert.match(unconfirmed.reason, /revision_not_confirmed/);
});

test("§19 no layer content is truncated: over budget is refused, not cut", async (t) => {
  const store = await withStore(t);
  const scope = scopeOf("s-budget");
  const huge = "x".repeat(BUDGET_BYTES + 1024);
  assert.throws(
    () =>
      writeOriginalLayer(store, {
        scope,
        epoch: 1,
        revision: 1,
        messages: [{ role: "user", content: huge }],
      }),
    (err) =>
      err.code === "budget_exceeded" &&
      err.status === 413 &&
      err.details.bytes > BUDGET_BYTES &&
      err.details.limit === BUDGET_BYTES &&
      err.details.not_sent === true,
  );
  assert.equal(store.all("SELECT * FROM context_layers").length, 0);
  assert.throws(
    () =>
      writeSnapshotLayer(store, {
        scope,
        epoch: 1,
        revision: 1,
        snapshot: {
          snapshot_id: "snap_over",
          bytes: BUDGET_BYTES + 1,
          turn_id: "job_over",
          source_digest: "src",
          sent_digest: "sent",
        },
      }),
    (err) => err.code === "budget_exceeded" && err.details.bytes === BUDGET_BYTES + 1,
  );
});

test("§19 the send snapshot layer carries its proof and never changes", async (t) => {
  const store = await withStore(t);
  const scope = scopeOf("s-snap");
  const layer = writeSnapshotLayer(store, {
    scope,
    epoch: 1,
    revision: 1,
    snapshot: {
      snapshot_id: "snap_1",
      bytes: 128,
      turn_id: "job_1",
      source_digest: "src",
      sent_digest: "sent",
    },
  });
  const row = store.get("SELECT * FROM context_layers WHERE id=?", layer.layer_id);
  const stored = JSON.parse(row.content);
  assert.equal(stored.snapshot_id, "snap_1");
  assert.equal(stored.bytes, 128);
  assert.equal(stored.turn_id, "job_1");
  assert.equal(stored.source_digest, "src");
  assert.equal(stored.sent_digest, "sent");
  assert.equal(stored.revision, 1);

  writeSnapshotLayer(store, {
    scope,
    epoch: 1,
    revision: 1,
    snapshot: {
      snapshot_id: "snap_1",
      bytes: 999,
      turn_id: "job_1",
      source_digest: "src",
      sent_digest: "sent",
    },
  });
  assert.deepEqual(store.get("SELECT * FROM context_layers WHERE id=?", layer.layer_id), row);
});

test("§20 a checkpoint without the original reference is refused", async (t) => {
  const store = await withStore(t);
  const scope = scopeOf("s-ref");
  assert.throws(
    () =>
      applyCheckpoint(store, {
        scope,
        epoch: 1,
        revision: 1,
        checkpoint: {
          epoch: 1,
          revision: 1,
          content: "x",
          replaces: { from_revision: 1, to_revision: 1 },
          references: [],
        },
      }),
    (err) => err.code === "invalid_args",
  );
  assert.throws(
    () =>
      applyCheckpoint(store, {
        scope,
        epoch: 1,
        revision: 1,
        checkpoint: {
          epoch: 1,
          revision: 1,
          content: "x",
          replaces: { from_revision: 1, to_revision: 1 },
          references: ["layer_missing"],
        },
      }),
    (err) => err.code === "invalid_args",
  );
  assert.equal(store.all("SELECT * FROM context_layers").length, 0);
});

test("§20 the same checkpoint is idempotent, a new revision is a new layer", async (t) => {
  const store = await withStore(t);
  const scope = scopeOf("s-idem");
  const original = writeOriginalLayer(store, {
    scope,
    epoch: 1,
    revision: 1,
    messages: [{ role: "user", content: "x" }],
  });
  const checkpoint = {
    epoch: 1,
    revision: 2,
    content: "summary",
    replaces: { from_revision: 1, to_revision: 1 },
    references: [original.layer_id],
  };
  const first = applyCheckpoint(store, { scope, epoch: 1, revision: 2, checkpoint });
  const second = applyCheckpoint(store, { scope, epoch: 1, revision: 2, checkpoint });
  assert.equal(second.layer_id, first.layer_id);
  assert.equal(second.idempotent_replay, true);
  assert.equal(store.all("SELECT * FROM context_layers WHERE kind='summary'").length, 1);

  const third = applyCheckpoint(store, {
    scope,
    epoch: 1,
    revision: 3,
    checkpoint: { ...checkpoint, revision: 3 },
  });
  assert.notEqual(third.layer_id, first.layer_id);
  assert.notEqual(third.digest, first.digest);
  assert.equal(store.all("SELECT * FROM context_layers WHERE kind='summary'").length, 2);
});

test("§20 the scope of a checkpoint never mixes sessions", async (t) => {
  const store = await withStore(t);
  const mine = writeOriginalLayer(store, {
    scope: scopeOf("s-mine"),
    epoch: 1,
    revision: 1,
    messages: [{ role: "user", content: "mine" }],
  });
  assert.throws(
    () =>
      applyCheckpoint(store, {
        scope: scopeOf("s-other"),
        epoch: 1,
        revision: 2,
        checkpoint: {
          epoch: 1,
          revision: 2,
          content: "x",
          replaces: { from_revision: 1, to_revision: 1 },
          references: [mine.layer_id],
        },
      }),
    (err) => err.code === "invalid_args",
  );
});
