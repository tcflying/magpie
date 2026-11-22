#!/usr/bin/env node
// magpie-dot — command line entry: run the broker, read the token, call the API.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

import { DEFAULT_PORT, defaultDataDir, readOrCreateToken, startBroker } from "../providers/dots-broker.mjs";
import { NativeDotAdapter } from "../providers/dots-native.mjs";
import { FakeDotAdapter } from "../providers/dots-fake.mjs";

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) out[key] = true;
      else { out[key] = next; i++; }
    } else out._.push(arg);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const command = args._[0] ?? "help";
const dataDir = path.resolve(args["data-dir"] ?? defaultDataDir());
const port = Number(args.port ?? process.env.MAGPIE_DOT_PORT ?? DEFAULT_PORT);

if (command === "broker") {
  const adapter = args.adapter === "fake" ? new FakeDotAdapter() : new NativeDotAdapter({});
  const broker = await startBroker({
    port,
    dataDir,
    adapter,
    selfLease: args["self-lease"] === true || args["self-lease"] === "true",
    logger: (event, data) => console.error("[magpie-dot]", event, JSON.stringify(data ?? {})),
  });
  console.log(JSON.stringify({ ok: true, port: broker.port, data_dir: broker.dataDir, pid: process.pid }));
} else if (command === "token") {
  console.log(readOrCreateToken(dataDir));
} else if (command === "status" || command === "version") {
  const token = readOrCreateToken(dataDir);
  const url = command === "version"
    ? `http://127.0.0.1:${port}/control/version`
    : `http://127.0.0.1:${port}/control/status`;
  try {
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
    console.log(JSON.stringify({ status: res.status, body: await res.json() }, null, 2));
  } catch (err) {
    console.log(JSON.stringify({ status: 0, error: `the broker is not reachable on 127.0.0.1:${port}` }, null, 2));
  }
} else if (command === "stop" || command === "start") {
  const token = readOrCreateToken(dataDir);
  const res = await fetch(`http://127.0.0.1:${port}/control/${command}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({}),
  });
  console.log(JSON.stringify({ status: res.status, body: await res.json() }, null, 2));
} else if (command === "release") {
  const op = args._[1];
  const payload = args._[2] ? JSON.parse(args._[2]) : {};
  const token = readOrCreateToken(dataDir);
  const res = await fetch(`http://127.0.0.1:${port}/control/release_binding`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  console.log(JSON.stringify({ status: res.status, body: await res.json() }, null, 2));
} else if (command === "credential") {
  const op = args._[1];
  const payload = args._[2] ? JSON.parse(args._[2]) : {};
  const token = readOrCreateToken(dataDir);
  const res = await fetch(`http://127.0.0.1:${port}/control/credential`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  console.log(JSON.stringify({ status: res.status, body: await res.json() }, null, 2));
} else if (command === "call") {
  const op = args._[1];
  const payload = args._[2] ? JSON.parse(args._[2]) : {};
  const token = readOrCreateToken(dataDir);
  const res = await fetch(`http://127.0.0.1:${port}/control/${op}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  console.log(JSON.stringify({ status: res.status, body: await res.json() }, null, 2));
} else if (command === "mcp-call") {
  const tool = args._[1];
  const toolArgs = args._[2] ? JSON.parse(args._[2]) : {};
  const token = readOrCreateToken(dataDir);
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: tool, arguments: toolArgs },
    }),
  });
  console.log(JSON.stringify({ status: res.status, body: await res.json() }, null, 2));
} else {
  console.log(
    [
      "magpie-dot <command>",
      "",
      "  broker          run the broker (persistent store, scheduler, MCP + control API)",
      "  token           print the shared bearer token",
      "  status          show the broker status (intake, lease, incarnation)",
      "  version         show the broker version and incarnation",
      "  start | stop    open or close the broker intake (a stop needs an explicit start)",
      "  release <json>  release a stuck binding as operator evidence",
      "  credential <json> issue a session-scoped credential",
      "  call <op> <json> call a control operation (submit/status/result/cancel/resume/approve)",
      "  mcp-call <tool> <json>  call an MCP worker tool (next_task/read_context/...)",
      "",
      "flags: --port <n> --data-dir <dir> --adapter native|fake --self-lease",
    ].join("\n"),
  );
}
