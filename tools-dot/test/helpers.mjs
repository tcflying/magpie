// magpie-dot — shared test helpers: a throwaway data dir, the fake adapter
// and a service instance that never touches the network.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Store } from "../lib/store.mjs";
import { DotService } from "../providers/dots.mjs";
import { FakeDotAdapter } from "../providers/dots-fake.mjs";

export function tmpDir(prefix = "magpie-dot-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export async function makeService(adapterOptions = {}, policy = {}) {
  const dir = tmpDir();
  const store = await Store.open({ dir });
  const adapter = new FakeDotAdapter(adapterOptions);
  const service = new DotService({ store, adapter, policy });
  return {
    dir,
    store,
    adapter,
    service,
    cleanup() {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const scopeOf = (session = "s1", principal = "p1", account = "a1") => ({
  principal,
  account,
  session,
});

export const userMsg = (text = "hello") => [{ role: "user", content: text }];

/** Submit, claim and dispatch in one go. */
export async function dispatchJob(h, { scope = scopeOf(), key = "k1", text = "hello" } = {}) {
  const submitted = h.service.submit({ scope, idempotency_key: key, messages: userMsg(text) });
  const job = h.service.claimNextJob();
  if (!job) throw new Error("nothing to claim");
  await h.service.dispatch(job);
  return { submitted, job };
}
