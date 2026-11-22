# Dot worker 契约（worker 侧）

worker = 外部 MCP 客户端。它领走 broker 已经落库、还没做完的任务，用自己的方式执行，再把结果交回 broker。

实现见 `providers/dots.mjs`（账本与状态机）、`providers/dots-mcp.mjs`（MCP 面）、`providers/dots-broker.mjs`（HTTP 面）。

## 1. 怎么接

| 项 | 值 |
|---|---|
| 端点 | `POST http://127.0.0.1:<port>/mcp`（broker 默认端口 39311） |
| 协议 | JSON-RPC 2.0，MCP protocolVersion `2025-06-18` |
| 认证 | `Authorization: Bearer <token>`：owner token 或 scoped credential |
| 跨站 | 请求带 `Origin` 且不为 `null` → 403 `cross_origin_denied`。**不要带 Origin 头** |
| 批量 | body 可以是 JSON 数组；`notifications/*` 不回包（整批只有通知 → HTTP 202 空 body） |

握手：`initialize` → `{protocolVersion:"2025-06-18", capabilities:{tools:{listChanged:false}}, serverInfo:{name:"magpie-dot",version:"0.1.0"}}`。
之后 `tools/list` → 8 个工具；`tools/call` → `{name, arguments}`。

结果一律是**版本化 JSON 文本**，没有 `structuredContent`：

```json
{"schema_version":1,"tool":"next_task","result":{ "...": "..." }}
```

失败是 `isError:true`，text 里是 `{"schema_version":1,"tool":"...","error":{"code":"...","message":"...","details":{...}}}`。

最小客户端（只用 Node 标准库）：

```js
// worker.mjs
const PORT = Number(process.env.MAGPIE_DOT_PORT ?? 39311);
const TOKEN = process.env.MAGPIE_DOT_TOKEN;      // owner token 或 scoped credential
let seq = 0;

export async function call(tool, args = {}) {
  const res = await fetch(`http://127.0.0.1:${PORT}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({
      jsonrpc: "2.0", id: ++seq, method: "tools/call",
      params: { name: tool, arguments: args },
    }),
  });
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  const msg = await res.json();
  if (msg.error) throw Object.assign(new Error(msg.error.message), msg.error);
  const payload = JSON.parse(msg.result.content[0].text);
  if (msg.result.isError) throw Object.assign(new Error(payload.error.message), payload.error);
  return payload.result;      // 可能是 null（例如队列空）
}
```

未知 method → JSON-RPC 错误 `-32601`；未知 tool → `-32602`。

## 2. 凭据范围

| 凭据 | scope | 能力 |
|---|---|---|
| owner token | `null`（代表 broker 自己） | 所有工具、所有 scope |
| scoped credential | 一个 `principal`、`account`、`session` 三段 scope | `next_task` 只领该 scope 的任务；`read_context` / `heartbeat` / `complete_task` / `report_state` 只能碰同 scope 的 job |

跨 scope 的 job 对 scoped credential **不可见**：访问 → 403 `credential_scope_mismatch` `{credential_scope, job_scope}`。
scope 内但没绑定的 job → 409 `session_not_bound`。
另一 principal 的 job → 404 `job_not_found`（不泄漏存在性）。

## 3. 绑定（三步）

| 步骤 | 请求 | 返回 |
|---|---|---|
| `register_worker` | `{worker_id}`（`kind` 默认 `"mcp"`，`capabilities` 可选对象） | `{worker_id, kind, state:"online"}` |
| `next_binding_request` | `{principal, account, session}` | `{request_id:"req_<uuid>", ticket:"<uuid>", scope:{principal,account,session}, expires_at}`（默认 300 s 过期） |
| `claim_binding` | `{ticket, worker_id}`（`capabilities` 可选对象） | `{binding_id, scope:"<principal>\|<account>\|<session>", epoch, state:"verified", worker_id}` |

- 票据一次性：未知 / 已用 / 过期 → 403 `invalid_args` `{field:"ticket"}`（"the pairing ticket is unknown, used or expired"）。
- 绑定键是 scope + epoch：同一 scope 同一 epoch 只有一个绑定；历史变更 → epoch+1 → 新绑定、旧绑定冻结。
- `claim_binding` 与 `next_task` 需要活着的插件租约，否则 503 `broker_suspended`。

## 4. 五个任务工具

### 4.1 next_task — 领一个任务

请求：`{worker_id}`

返回（领到）：

```json
{
  "job_id": "job_...",
  "scope": "principal|account|session",
  "epoch": 3,
  "attempt": 1,
  "lease_generation": 1,
  "lease_expires_at": 1760000000000,
  "bytes": 1234,
  "digest": "sha256:...",
  "state": "dispatching",
  "requires_confirmation": "report_state(started)"
}
```

返回（队列空）：`null`。

- `worker_id` 没登记 → 403 `invalid_args`（"unknown worker; call register_worker first"）。
- 只领满足全部条件的任务：绑定 `state="verified"` 且 `adapter="mcp"`、绑定 `resource_state="idle"`、凭据 scope 匹配、该 scope 未完成 turn 少于 1。
- 领取副作用：`attempt+1`、`lease_generation+1`、`lease_expires_at=now+300000`、job `state="dispatching"`、`adapter_mode="worker"`、绑定的 `resource_state` 变 `"busy"`。
- `requires_confirmation` 告诉你下一步：先 `report_state` 用 `started` 确认交接。
- `bytes` / `digest` 是不可变输入快照的大小与摘要。

### 4.2 read_context — 读不可变输入快照

请求：`{worker_id, job_id, cursor?}`（`cursor` 整数，≥ 0，默认 0）

返回：

```json
{
  "job_id": "job_...",
  "digest": "sha256:...",
  "bytes": 1234,
  "content": "<本页文本>",
  "offset": 0,
  "next_cursor": 20000,
  "lease_expires_at": 1760000000000
}
```

- 每页最多 20000 字符；`next_cursor: null` 表示读完。**分页，不是截断**。
- `digest` 与 `next_task` 给的一致，用来自证没拿到被改过的内容。
- 前置：任务必须已被 `next_task` 领过（`lease_generation>0`），否则 409 `lease_invalid`（"claim the task with next_task before reading its context"）。
- 其它错误：job 不存在 → 404 `job_not_found`；worker 未登记 → 403 `invalid_args`；绑定与 job scope 不符 → 409 `session_not_bound`。

### 4.3 heartbeat — 续租 + 报进度

请求：`{worker_id, job_id, attempt, generation, progress}`

返回：

```json
{
  "job_id": "job_...",
  "lease_expires_at": 1760000300000,
  "progress_accepted": true,
  "cancel_requested": false,
  "pause_requested": false
}
```

- `attempt` / `generation` 必须与当前租约一致，否则 409 `lease_invalid`；租约已过期 → 409 `lease_expired`。
- 续租：`lease_expires_at = now + 300000`；`progress` 存成 `{progress, at}`。
- `cancel_requested:true` 表示上游已经记录了取消意图 → 停止执行并回报状态。
- **进度不是完成**：只有 `complete_task` 才提交结果。

### 4.4 complete_task — 提交结果

请求：`{worker_id, job_id, attempt, generation, result}`（`result` 是对象）

返回：`{job_id, state:"completed", idempotent_replay:false}`

幂等规则：

| 情况 | 返回 |
|---|---|
| 首次提交 | `{job_id, state:"completed", idempotent_replay:false}` |
| 同一 job 再提交**完全相同**的 result | `{job_id, state, idempotent_replay:true}`（安全重放） |
| 同一 job 提交**不同**的 result | 409 `result_conflict` `{job_id}`（"a different result was already committed for this job"） |

- 比较的是 result 的 JSON 内容（`JSON.stringify(result)`），不是 worker_id。
- 提交后 job `state="completed"`、`result_state="committed"`。
- **提交结果不会让绑定空闲**：绑定的 `resource_state` 变 `unknown`，job 的 `next_action` 变成 "the result is available, but the bound Dot resource is still busy: confirm it in the Dot app, then release the binding"。释放要由操作员在 Dot 端确认后调 `release_binding` / `POST /api/release`。
- 这个 job 是原生 adapter 领的（`adapter_mode` 不是 `"worker"`）→ 409 `invalid_state_transition` `{job_id, adapter_mode}`。
- 租约不对 → 409 `lease_invalid` / `lease_expired`；scope 不对 → 403 `credential_scope_mismatch`。

### 4.5 report_state — 回报状态

请求：`{worker_id, job_id, attempt, generation, state, evidence}`

| `state` | job 状态 | 返回 |
|---|---|---|
| `started` | `dispatching` → `running`（交接确认） | `{job_id, state:"running"}` |
| `waiting_input` | `waiting_input` | `{job_id, state:"waiting_input"}` |
| `needs_approval` | `waiting_approval` | `{job_id, state:"waiting_approval"}` |
| `failed` | `failed` | `{job_id, state:"failed"}` |
| `stopped` | `cancel_requested` | `{job_id, state:"cancel_requested"}` |

- 只有已领的任务能 `started`：其它状态 → 409 `invalid_state_transition`（"only a claimed task can be started"）。
- 其它 `state` → 400 `invalid_args` `{field:"state"}`（"state must be started, waiting_input, needs_approval, failed or stopped"）。
- 不能跨 job 重绑：绑定 scope 与 job scope 不符 → 409 `session_not_bound`。
- `evidence` 是可选对象，会随状态一起存档（`failed` / `stopped` 时用来放停止证据）。
- **注意**：MCP 的 `inputSchema` 里 `state` 的 enum 只列了 `waiting_input|needs_approval|failed|stopped`，而 broker 的服务层另外接受 `started`（`next_task` 返回的 `requires_confirmation` 就是 `report_state(started)`）。按 schema 严格校验的客户端要放行 `"started"`。

## 5. 租约与代际

| 规则 | 值 |
|---|---|
| 领取时 | `attempt+1`、`lease_generation+1`、`lease_expires_at = now + 300000`（policy.leaseMs） |
| 后续调用 | 必须回传同一对 `(attempt, generation)` |
| `attempt` 或 `generation` 不匹配 | 409 `lease_invalid` `{job_id, expected_attempt, expected_generation}` |
| `lease_expires_at <= now` | 409 `lease_expired` `{job_id}` |
| 续租 | 只有 `heartbeat` 能续 |
| 过期之后 | job → `uncertain`；**永不自动重排**；新 owner 先对账再决定，不因为过期就重发 |

两个 host 抢同一个 job 时只有一个能推进（第二个拿到的是另一对 attempt/generation，旧代际的结果被拒）。

## 6. 丢租约 / 不确定任务时怎么办

| 情况 | 该做什么 | 不该做什么 |
|---|---|---|
| 409 `lease_invalid` | 停止对该 job 的所有写操作；重新 `next_task` 领新的活 | 不要用旧的 attempt/generation 重试 |
| 409 `lease_expired` | 同上；这个 job 已经进入 `uncertain` | 不要重发内容；不要重新提交 result |
| 409 `session_not_bound` | 说明 job 不在你的绑定 scope 上 | 不要去碰别的 scope 的 job |
| 409 `result_conflict` | 你已经提交过别的 result；查状态确认 | 不要覆盖已提交的结果 |
| 503 `broker_suspended` | 插件租约失效，broker 不发新的执行权 | 不要绕过租约 |
| 任务状态 `uncertain` | 只查询（`status` / `result`）或等 broker 对账 | **不要盲目重发** |

"不盲目重发"是硬规则：一次投递是否真的到达远端无法证明时（发送后崩溃、回执丢失、owner 被抢占），broker 把任务标成 `uncertain` 并写明 `next_action`（例如 "the previous broker owner is gone: reconcile with the remote, do not resend blindly"）。worker 的对应动作是**查同一个 job**，不是建新任务。

## 7. 限额

| 限额 | 值 |
|---|---|
| 队列深度 | 16（满了是 broker 侧 429 `queue_full`） |
| 单次传输预算 | 256 KiB UTF-8（含封装） |
| 结果分页 | 20000 字符/页 |
| 每 session 未完成 turn | 1 |
| 每 Dot 并发 | 1（绑定 `resource_state` 独占：idle → busy → unknown → idle） |
| 任务租约 | 300 s |
| 配对票据 | 300 s |

## 8. 一次完整流程

```
1. register_worker      {worker_id:"w1"}
2. next_binding_request {principal:"p", account:"a", session:"s"}
   claim_binding        {ticket, worker_id:"w1"}          -> binding_id
3. next_task            {worker_id:"w1"}                 -> job_id, attempt, lease_generation
4. report_state         {worker_id:"w1", job_id, attempt, generation, state:"started", evidence:{}}
5. read_context         {worker_id:"w1", job_id, cursor:0} -> {content, next_cursor}
   read_context         {worker_id:"w1", job_id, cursor:<next_cursor>}  直到 next_cursor === null
6. heartbeat            {worker_id:"w1", job_id, attempt, generation, progress:"..."}   （循环）
7. complete_task        {worker_id:"w1", job_id, attempt, generation, result:{...}}
```

每一步的 `attempt` / `generation` 都用 `next_task` 给的那一对；`heartbeat` 返回新的 `lease_expires_at`，用它判断要不要继续。

绑定不空闲时（`resource_state="unknown"`），由操作员在 Dot 端确认后调 `release_binding` / `POST /api/release`，worker 不需要也不能自己释放。
