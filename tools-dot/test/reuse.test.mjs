// magpie-dot — the reused upstream surface still exists and still behaves.
//
// The modules under test are extracted from magpie-cloud-agents@0.2.0 (MIT),
// commit 3c1f4acbe1159e48c6fab424ce215eb23cda85e7 (providers/dots-queue.mjs,
// providers/dots-tunnel.mjs, lib/sessions.mjs). This file proves the upstream
// public names are still there and still mean what they meant upstream.
//
// Nothing here touches the network or a real data dir: the store lives in a
// throwaway directory under os.tmpdir().
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { Store } from "../lib/store.mjs"
import { mintToken, equalSecret, DotsQueue, createQueue } from "../providers/dots-queue.mjs"
import {
  CLOUDFLARED_VERSION, CLOUDFLARED_SHA256, CLOUDFLARED_URL, DOTS_FAILURES,
  dotsFailure, dotsStateDir, parseTunnelUrl, ensureTunnelBinary, healthCheck,
  dotsRecoveryCheck, DotsTunnel,
} from "../providers/dots-tunnel.mjs"
import { SESSION_HEADER, sessionOf, canonical, joinKey, SessionMap } from "../lib/sessions.mjs"

const tmpDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

test("upstream public surface still exists", () => {
  assert.equal(typeof mintToken, "function")
  assert.equal(typeof equalSecret, "function")
  assert.equal(typeof DotsQueue, "function")
  assert.equal(typeof createQueue, "function")
  assert.equal(typeof DotsTunnel, "function")
  assert.equal(typeof SessionMap, "function")
  assert.equal(typeof dotsFailure, "function")
  assert.equal(typeof dotsStateDir, "function")
  assert.equal(typeof parseTunnelUrl, "function")
  assert.equal(typeof ensureTunnelBinary, "function")
  assert.equal(typeof healthCheck, "function")
  assert.equal(typeof dotsRecoveryCheck, "function")
  assert.equal(typeof sessionOf, "function")
  assert.equal(typeof canonical, "function")
  assert.equal(typeof joinKey, "function")
  assert.equal(SESSION_HEADER, "x-magpie-cloud-agents-session")
  assert.match(CLOUDFLARED_URL, /cloudflared-windows-amd64\.exe$/)
  assert.match(CLOUDFLARED_SHA256, /^[a-f0-9]{64}$/)
  assert.equal(typeof CLOUDFLARED_VERSION, "string")
})

test("mintToken and equalSecret behave as upstream", () => {
  const token = mintToken()
  assert.equal(typeof token, "string")
  assert.equal(Buffer.from(token, "base64url").length, 24)
  assert.notEqual(token, mintToken())
  assert.equal(equalSecret(token, token), true)
  assert.equal(equalSecret(token, mintToken()), false)
  assert.equal(equalSecret(token, token + "x"), false)
  assert.equal(equalSecret(token, undefined), false)
  assert.equal(equalSecret(undefined, undefined), false)
})

test("queue list/claim/complete/release run over the persistent store", async () => {
  const dir = tmpDir("magpie-dot-reuse-")
  const store = await Store.open({ dir })
  try {
    const queue = createQueue({ store, policy: { leaseMs: 60000, ttlMs: 600000 } })
    assert.ok(queue instanceof DotsQueue)

    const scope = { principal: "p1", account: "a1", session: "s1" }
    const task = queue.enqueue("hello dot", { scope, idempotencyKey: "k1", contentDigest: "d1" })
    assert.equal(task.status, "queued")
    assert.equal(task.queue, "dot")
    assert.equal(task.payload.messages[0].role, "user")
    assert.equal(task.payload.messages[0].content, "hello dot")

    // The same key in the same scope never produces a second task.
    const again = queue.enqueue("hello dot", { scope, idempotencyKey: "k1", contentDigest: "d1" })
    assert.equal(again.id, task.id)
    assert.equal(queue.list({ queue: "dot" }).tasks.length, 1)
    assert.throws(() => queue.enqueue("other", { scope, idempotencyKey: "k1", contentDigest: "d2" }), (error) => {
      assert.equal(error.code, "idempotency_conflict")
      return true
    })

    const listed = queue.list({ queue: "dot", status: "queued" })
    assert.equal(listed.next_cursor, null)
    assert.equal(listed.tasks[0].id, task.id)

    const claimed = queue.claim(task.id)
    assert.equal(claimed.task.status, "running")
    assert.equal(typeof claimed.lease_token, "string")
    assert.equal("lease" in claimed.task, false, "the lease token is not published in the public task")

    const done = queue.complete(task.id, claimed.lease_token, { content: "hi" })
    assert.equal(done.task.status, "completed")
    assert.deepEqual(done.task.result, { content: "hi" })
    assert.equal(queue.list({ queue: "dot" }).tasks.length, 0)

    // A held-back task can go back to the queue; a refused one fails.
    const second = queue.enqueue("second", { scope, idempotencyKey: "k2" })
    const held = queue.claim(second.id)
    const released = queue.release(second.id, held.lease_token, true, "")
    assert.equal(released.task.status, "queued")
    const reheld = queue.claim(second.id)
    const failed = queue.release(second.id, reheld.lease_token, false, "no answer")
    assert.equal(failed.task.status, "failed")
    assert.equal(failed.task.error, "no answer")
  } finally {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("an expired lease never re-queues the task", async () => {
  const dir = tmpDir("magpie-dot-reuse-")
  const store = await Store.open({ dir })
  try {
    let clock = 1000
    const queue = createQueue({ store, policy: { leaseMs: 100, ttlMs: 600000 }, now: () => clock })
    const task = queue.enqueue("keep", { scope: { principal: "p1", account: "a1", session: "s1" } })
    queue.claim(task.id)
    clock += 500
    queue.maintain()
    const after = queue.get(task.id)
    assert.equal(after.status, "uncertain")
    assert.equal(after.error, "lease_expired")
    assert.equal(queue.list({ queue: "dot", status: "queued" }).tasks.length, 0)
    // The task is still known: it is reconciled, not lost and not resent.
    assert.equal(queue.list({ queue: "dot" }).tasks.length, 1)
  } finally {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("cancel records the intent and never claims the remote stopped", async () => {
  const dir = tmpDir("magpie-dot-reuse-")
  const store = await Store.open({ dir })
  try {
    const queue = createQueue({ store })
    const task = queue.enqueue("cancel me", { scope: { principal: "p1", account: "a1", session: "s1" } })
    const cancelled = queue.cancel(task.id, { reason: "user asked" })
    assert.equal(cancelled.status, "cancel_requested")
    assert.equal(cancelled.cancel_reason, "user asked")
    assert.equal(cancelled.remote_stopped, null)
  } finally {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("SessionMap stays a cache: get/set/delete/size with TTL and a cap", () => {
  let clock = 0
  const map = new SessionMap({ ttl: 100, cap: 2, now: () => clock })
  assert.equal(map.size, 0)
  assert.equal(map.get("missing"), undefined)
  map.set("a", 1).set("b", 2)
  assert.equal(map.size, 2)
  assert.equal(map.get("a"), 1)
  map.set("c", 3)
  assert.equal(map.size, 2)
  assert.equal(map.get("b"), undefined, "the oldest entry is dropped when the cache is full")
  assert.equal(map.get("a"), 1)
  clock = 500
  assert.equal(map.get("a"), undefined, "an entry past its ttl is gone")
  assert.equal(map.delete("c"), true)
  assert.equal(map.size, 0)
})

test("session ids are refused, not silently clipped", () => {
  assert.equal(sessionOf(""), "")
  assert.equal(sessionOf("magpie-" + "a".repeat(24)), "")
  assert.equal(sessionOf("s-1"), "s-1")
  assert.throws(() => sessionOf("x".repeat(500)), (error) => {
    assert.equal(error.code, "invalid_args")
    return true
  })
  assert.equal(typeof canonical([1, { b: 2, a: 1 }]), "string")
  assert.equal(joinKey("dot", "s1", [{ role: "user", content: "x" }]).length, 64)
})

test("DotsTunnel is constructed without network and uses our own state dir", () => {
  const dir = tmpDir("magpie-dot-reuse-")
  try {
    const tunnel = new DotsTunnel({ localUrl: "http://127.0.0.1:8787", directory: dir })
    assert.equal(tunnel.state, "stopped")
    assert.equal(tunnel.publicUrl, null)
    assert.equal(tunnel.directory, dir)
    assert.throws(() => new DotsTunnel({ localUrl: "http://example.com:80" }), /loopback/)
    assert.throws(() => new DotsTunnel({ localUrl: "http://127.0.0.1:8787", command: "cloudflared" }), /argv array/)
    assert.throws(() => new DotsTunnel({ localUrl: "http://127.0.0.1:8787", publicUrl: "http://x.example" }), /Invalid public URL/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
  const stateDir = dotsStateDir({ MAGPIE_DOT_DATA_DIR: dir })
  assert.equal(stateDir, path.join(dir, "tunnel"))
  assert.ok(!/cloud-agents/.test(stateDir))
  assert.equal(dotsStateDir({ HOME: "/home/x" }), path.join("/home/x", ".magpie-dot", "tunnel"))
})

test("the tunnel failure texts keep the upstream names and drop the resend hint", () => {
  for (const kind of ["download", "down", "unreachable", "rotated", "lapsed", "noDot", "restarted"]) {
    assert.equal(typeof DOTS_FAILURES[kind], "string")
    const error = dotsFailure(kind)
    assert.equal(error.message, DOTS_FAILURES[kind])
    assert.ok(error.status >= 400 && error.status <= 599)
    assert.equal(typeof error.code, "string")
  }
  assert.ok(!/asking again sends it as a new task/.test(DOTS_FAILURES.restarted))
  assert.match(DOTS_FAILURES.restarted, /reconcil/i)
  assert.equal(parseTunnelUrl("https://abc-def.trycloudflare.com"), "https://abc-def.trycloudflare.com")
  assert.equal(parseTunnelUrl("nothing here"), null)
})

test("after a restart the task is recovered from the ledger, never resent", async () => {
  const dir = tmpDir("magpie-dot-reuse-")
  const store = await Store.open({ dir })
  try {
    const scope = { principal: "p1", account: "a1", session: "s1" }
    const before = createQueue({ store }).enqueue("survive", { scope, idempotencyKey: "k1" })
    // A new queue over the same store is what a restarted bridge sees.
    const after = createQueue({ store })
    const check = dotsRecoveryCheck(after, before.id)
    assert.equal(check.recovered, true)
    assert.equal(check.task.id, before.id)
    // One task in the ledger: the restart did not create a second one.
    assert.equal(store.all("SELECT COUNT(*) AS n FROM dot_queue_tasks")[0].n, 1)
  } finally {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
