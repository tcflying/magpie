// magpie-dot — the magpie plugin surface: exactly five business tools, no chat
// provider, no model registration, no gateway route.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import plugin, { buildTools } from "../index.mjs";
import { startBroker } from "../providers/dots-broker.mjs";
import { FakeDotAdapter } from "../providers/dots-fake.mjs";
import { tmpDir, scopeOf, userMsg } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("the plugin exposes exactly the five dot business tools", () => {
  const tools = buildTools(1, "token");
  assert.deepEqual(Object.keys(tools).sort(), ["cancel", "result", "resume", "status", "submit"]);
  for (const [name, tool] of Object.entries(tools)) {
    assert.equal(typeof tool.execute, "function", name);
    assert.ok(tool.description.length > 20, name);
    assert.equal(tool.args.type, "object", name);
  }
});

test("the plugin registers no chat provider and no model", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.provider, undefined);
  assert.equal(pkg.models, undefined);
  assert.equal(pkg.magpie?.provider, undefined);
  assert.equal(pkg.magpie?.model, undefined);
  assert.equal(plugin.provider, undefined);
  assert.equal(plugin.model, undefined);
  assert.equal(plugin.chat, undefined);
});

test("no chat completion route exists anywhere in the plugin", () => {
  const files = ["index.mjs", "providers/dots-broker.mjs", "providers/dots-mcp.mjs", "providers/dots.mjs"];
  for (const file of files) {
    const src = fs.readFileSync(path.join(ROOT, file), "utf8");
    assert.ok(!src.includes("/chat/completions"), file);
    assert.ok(!src.includes("/responses"), file);
  }
});

test("the tools talk to the broker over its authenticated control port", async (t) => {
  const dir = tmpDir();
  const broker = await startBroker({ port: 0, dataDir: dir, adapter: new FakeDotAdapter(), selfLease: true });
  t.after(() => broker.close());
  const tools = buildTools(broker.port, broker.token);
  const scope = scopeOf();

  const submitted = JSON.parse(await tools.submit.execute({ scope, idempotency_key: "k1", messages: userMsg("hi") }));
  assert.equal(submitted.tool, "submit");
  assert.equal(submitted.error, undefined);
  assert.ok(submitted.job_id);

  const again = JSON.parse(await tools.submit.execute({ scope, idempotency_key: "k1", messages: userMsg("hi") }));
  assert.equal(again.job_id, submitted.job_id);
  assert.equal(again.idempotent_replay, true);

  const status = JSON.parse(await tools.status.execute({ scope, job_id: submitted.job_id }));
  assert.equal(status.tool, "status");
  assert.equal(status.state, "queued");

  const noKey = JSON.parse(await tools.submit.execute({ scope, messages: userMsg("hi") }));
  assert.equal(noKey.error.code, "invalid_args");

  const missing = JSON.parse(await tools.status.execute({ scope, job_id: "job_nope" }));
  assert.equal(missing.error.code, "job_not_found");

  const noScope = JSON.parse(await tools.status.execute({ job_id: submitted.job_id }));
  assert.equal(noScope.error.code, "invalid_args");
});
