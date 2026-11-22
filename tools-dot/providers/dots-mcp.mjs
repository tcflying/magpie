// magpie-dot — worker-facing MCP surface (Streamable HTTP, JSON-RPC 2.0).
//
// The Dot worker speaks MCP to the broker. Every tool result is versioned JSON
// *text* — workers must not depend on structuredContent (spec 1117 §12/§13).
import { toErrorBody } from "../lib/errors.mjs";
import { sendJson, readJson, bearerToken, originAllowed } from "../lib/http.mjs";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const RESULT_VERSION = 1;

/** Tools that hand out NEW executable work or create a binding need a live plugin lease. */
export const LEASE_GATED_TOOLS = new Set(["next_task", "claim_binding"]);

export const TOOLS = [
  {
    name: "register_worker",
    description: "Register this worker so it can claim tasks. Call once per session.",
    inputSchema: {
      type: "object",
      properties: {
        worker_id: { type: "string" },
        kind: { type: "string", default: "mcp" },
        capabilities: { type: "object" },
      },
      required: ["worker_id"],
    },
    handler: (args, ctx) => ctx.service.registerWorker(args),
  },
  {
    name: "next_binding_request",
    description: "Issue a one-time pairing ticket for principal/account/session.",
    inputSchema: {
      type: "object",
      properties: {
        principal: { type: "string" },
        account: { type: "string" },
        session: { type: "string" },
      },
      required: ["principal", "account", "session"],
    },
    handler: (args, ctx) => ctx.service.nextBindingRequest(args),
  },
  {
    name: "claim_binding",
    description: "Claim a session binding with a pairing ticket (single use).",
    inputSchema: {
      type: "object",
      properties: {
        ticket: { type: "string" },
        worker_id: { type: "string" },
        capabilities: { type: "object" },
      },
      required: ["ticket", "worker_id"],
    },
    handler: (args, ctx) => ctx.service.claimBinding(args),
  },
  {
    name: "next_task",
    description: "Claim exactly one task. Returns null when the queue is empty.",
    inputSchema: {
      type: "object",
      properties: { worker_id: { type: "string" } },
      required: ["worker_id"],
    },
    handler: (args, ctx) => ctx.service.nextTask({ ...args, credential_scope: ctx.credential_scope }),
  },
  {
    name: "read_context",
    description: "Read the immutable input snapshot of a claimed task (paged).",
    inputSchema: {
      type: "object",
      properties: {
        worker_id: { type: "string" },
        job_id: { type: "string" },
        cursor: { type: "integer", minimum: 0 },
      },
      required: ["worker_id", "job_id"],
    },
    handler: (args, ctx) => ctx.service.readContext({ ...args, credential_scope: ctx.credential_scope }),
  },
  {
    name: "heartbeat",
    description: "Renew the lease, report progress (progress is not completion).",
    inputSchema: {
      type: "object",
      properties: {
        worker_id: { type: "string" },
        job_id: { type: "string" },
        attempt: { type: "integer" },
        generation: { type: "integer" },
        progress: { type: "string" },
      },
      required: ["worker_id", "job_id", "attempt", "generation"],
    },
    handler: (args, ctx) => ctx.service.heartbeat({ ...args, credential_scope: ctx.credential_scope }),
  },
  {
    name: "complete_task",
    description: "Commit the result of a task. Same payload twice is a replay; a different payload conflicts.",
    inputSchema: {
      type: "object",
      properties: {
        worker_id: { type: "string" },
        job_id: { type: "string" },
        attempt: { type: "integer" },
        generation: { type: "integer" },
        result: { type: "object" },
      },
      required: ["worker_id", "job_id", "attempt", "generation"],
    },
    handler: (args, ctx) => ctx.service.completeTask({ ...args, credential_scope: ctx.credential_scope }),
  },
  {
    name: "report_state",
    description: "Report waiting_input / needs_approval / failed / stopped with evidence.",
    inputSchema: {
      type: "object",
      properties: {
        worker_id: { type: "string" },
        job_id: { type: "string" },
        attempt: { type: "integer" },
        generation: { type: "integer" },
        state: { type: "string", enum: ["waiting_input", "needs_approval", "failed", "stopped"] },
        evidence: { type: "object" },
      },
      required: ["worker_id", "job_id", "attempt", "generation", "state"],
    },
    handler: (args, ctx) => ctx.service.reportState({ ...args, credential_scope: ctx.credential_scope }),
  },
];

async function handleOne(msg, ctx) {
  const { id, method, params = {} } = msg ?? {};
  if (typeof method === "string" && method.startsWith("notifications/")) return null;
  try {
    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "magpie-dot", version: "0.1.0" },
        },
      };
    }
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (method === "resources/list") return { jsonrpc: "2.0", id, result: { resources: [] } };
    if (method === "prompts/list") return { jsonrpc: "2.0", id, result: { prompts: [] } };
    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
        },
      };
    }
    if (method === "tools/call") {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) {
        return { jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool: ${params?.name}` } };
      }
      const gate = ctx.requireLease?.(tool.name);
      if (gate) throw gate;
      const value = await tool.handler(params.arguments ?? {}, { ...ctx, credential_scope: ctx.credential?.scope ?? null });
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                schema_version: RESULT_VERSION,
                tool: tool.name,
                result: value ?? null,
              }),
            },
          ],
          isError: false,
        },
      };
    }
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } };
  } catch (err) {
    const { body } = toErrorBody(err);
    return {
      jsonrpc: "2.0",
      id,
      result: {
        content: [
          { type: "text", text: JSON.stringify({ schema_version: RESULT_VERSION, tool: params?.name ?? null, ...body }) },
        ],
        isError: true,
      },
    };
  }
}

/**
 * Streamable HTTP MCP handler. Auth is a bearer token; cross-site origins are
 * refused so a browser page cannot drive the worker API.
 */
export function createMcpHandler({ service, token, logger = () => {}, requireLease = () => null }) {
  return async function handleMcp(req, res) {
    const bearer = bearerToken(req);
    if (!token || !bearer) {
      return sendJson(res, 401, { error: { code: "unauthorized", message: "a bearer token is required" } });
    }
    // The owner token is the broker itself; a scoped credential may only work
    // inside its own session (spec 1117 §24, gate G1).
    const credential = bearer === token ? { kind: "owner", scope: null } : service.credentialFor(bearer);
    if (!credential) {
      return sendJson(res, 401, { error: { code: "unauthorized", message: "unknown bearer token" } });
    }
    if (!originAllowed(req)) {
      return sendJson(res, 403, {
        error: { code: "cross_origin_denied", message: "cross-site MCP requests are refused" },
      });
    }
    let payload;
    try {
      payload = await readJson(req);
    } catch (err) {
      return sendJson(res, 400, { error: { code: "invalid_args", message: err.message } });
    }
    const batch = Array.isArray(payload);
    const messages = batch ? payload : [payload];
    const out = [];
    for (const msg of messages) {
      const answer = await handleOne(msg, { service, requireLease, logger, credential });
      if (answer) out.push(answer);
    }
    if (!out.length) {
      res.writeHead(202).end();
      return undefined;
    }
    sendJson(res, 200, batch ? out : out[0]);
    return undefined;
  };
}
