// magpie-dot — session identity helpers.
//
// Extracted from magpie-cloud-agents@0.2.0 (MIT): lib/sessions.mjs at commit
// 3c1f4acbe1159e48c6fab424ce215eb23cda85e7. The upstream public names
// (SESSION_HEADER, sessionOf, canonical, joinKey, SessionMap) are kept.
//
// Patched for this plugin (spec 1117 section 30): session ids are refused,
// not silently clipped, and SessionMap stays what it always was - a
// performance cache. The ledger and the identity of a session live in the
// plugin's SQLite store, never in this map.
import { createHash } from "node:crypto"

import { fail } from "./errors.mjs"
import { MAX_ID_LEN } from "./transcript.mjs"

export const SESSION_HEADER = "x-magpie-cloud-agents-session"
/**
 * The session id of a conversation. Upstream cut the id at 128 characters,
 * which silently merged two different sessions; an id that is too long is
 * refused here instead.
 */
export function sessionOf(input) {
  const session = String(typeof input === "string" ? input : input?.sessionID ?? "").trim()
  if (!session || /^magpie-[0-9a-f]{24}$/.test(session)) return ""
  if (session.length > MAX_ID_LEN) throw fail("invalid_args", "session id is longer than " + MAX_ID_LEN + " characters")
  return session
}
export function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]"
  if (value && typeof value === "object") return "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}"
  return JSON.stringify(value)
}
export const joinKey = (provider, session, messages) => createHash("sha256").update(canonical([provider, session, messages])).digest("hex")

/**
 * A performance cache, nothing else. The ledger and the identity of a
 * session live in the plugin's SQLite store; this map only keeps hot
 * values so a lookup does not hit the database. Never read a session
 * identity from here. The oldest entry is dropped when the cache is full.
 */
export class SessionMap {
  constructor({ ttl = 86400000, cap = 200, now = Date.now } = {}) { Object.assign(this, { ttl, cap, now, entries: new Map() }) }
  get(key) {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    this.entries.delete(key)
    if (this.now() >= entry.expires) return undefined
    this.entries.set(key, entry)
    return entry.value
  }
  set(key, value) {
    this.entries.delete(key)
    this.entries.set(key, { value, expires: this.now() + this.ttl })
    for (const [storedKey, entry] of this.entries) if (this.now() >= entry.expires) this.entries.delete(storedKey)
    while (this.entries.size > this.cap) this.entries.delete(this.entries.keys().next().value)
    return this
  }
  delete(key) { return this.entries.delete(key) }
  get size() { return this.entries.size }
}