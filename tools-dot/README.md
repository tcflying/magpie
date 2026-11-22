# magpie-dot

把当前 Magpie 会话的任务交给一个**专属的 ChatGPT 云端 Dot 子任务**执行，再把结果收回来。

插件 = 一个 Magpie 插件目录（工具 + 页面）+ 一个本机 broker 进程（队列、幂等、绑定、租约、结果账本、审批）。

## 0. 硬规则与数据目录

**硬规则：插件绝不修改 Magpie 本身。**
不改 Magpie 的 Go / JS / 内置 GUI；不注册聊天 provider；不注册 `dot` 模型；插件里没有 `/chat/completions` 或 `/responses` 路由。它只是被 Magpie 加载的一个插件目录（`index.mjs` 导出 `{id:"magpie-dot", server}`）。

| 项 | 值 |
|---|---|
| 数据目录 | `%USERPROFILE%\.magpie-dot`（`MAGPIE_DOT_DATA_DIR` 覆盖） |
| 数据库 | `<dataDir>\magpie-dot.db`（SQLite，WAL） |
| owner token | `<dataDir>\token`（24 字节随机 hex，0600；Windows 上用 `icacls` 收窄继承） |
| 目录权限 | 数据目录创建后收窄到当前用户（Windows `icacls /inheritance:r` + `/grant:r`；其它平台 `chmod 0700`），失败不阻断启动 |
| 运行信息 | `<dataDir>\runtime.json` = `{port,pid,incarnation,started_at}` |
| DB 指纹 | `<dataDir>\incarnation.json`（`max_seq` / `max_at`），用来发现"DB 被换成旧备份" |
| 监听 | `127.0.0.1`，默认端口 `39311`（`MAGPIE_DOT_PORT` 可改） |

其余不变量：超预算按实际字节数拒绝（不静默裁剪）；发送结果不确定时只查询、不重发；发送之前先落库。

## 1. 组件

| 组件 | 位置 | 职责 |
|---|---|---|
| broker | `providers/dots-broker.mjs`（独立 node 进程） | HTTP 控制面、队列、幂等、绑定证据、租约、结果账本、审批 |
| 服务层 | `providers/dots.mjs` | 状态机、会话/绑定账本、幂等、worker 工具实现 |
| worker MCP 面 | `providers/dots-mcp.mjs` | JSON-RPC 2.0（协议 `2025-06-18`），8 个 worker 工具 |
| 原生 adapter | `providers/dots-native.mjs` | 直接对 ChatGPT 桌面端建/读云端 Dot 线程 |
| 插件工具面 | `index.mjs` | 严格模式只暴露 `health`；本地属主模式暴露 5 个业务工具 |
| 操作页面 | `page/index.html`（Magpie 页面壳）+ `page/ui.html`（broker 提供的状态页） | 绑定、任务、worker、租约、审批 |

## 2. 控制面（HTTP）

### 2.1 路由

| 方法 | 路径 | 认证 | 说明 |
|---|---|---|---|
| GET | `/health`、`/healthz` | 无 | `{ok,pid,port,driver,incarnation,intake,lease,suspended}` |
| POST | `/mcp` | bearer（owner 或 scoped credential） | worker MCP 面，JSON-RPC 2.0 |
| POST | `/control/<op>` | bearer | 控制面，op 见 §2.2 |
| GET | `/control/status` | **仅 owner token** | broker 总览 `{ok,pid,port,driver,incarnation,intake,lease,suspended,owner,dispatch_mode}` |
| GET | `/control/version` | **仅 owner token** | `{name:"magpie-dot",version:"0.1.0",incarnation}` |
| GET | `/control/snapshot` | **仅 owner token** | 调试快照，见 §11.4 |
| GET | `/api/state` | 仅 loopback + 同源，**不需要 token** | 与 `/control/snapshot` 同内容的 HTTP 版，页面用 |
| POST | `/api/release` | 仅 loopback + 同源 | 释放绑定资源：`{scope, reason}` |
| POST | `/api/approve` | 仅 loopback + 同源 | 生成审批：`{scope, job_id, action_digest, ttl_ms?}` |
| GET | `/`、`/index.html` | 无 | `page/ui.html` 状态页，每 2s 拉 `/api/state` |
| 其它 | — | — | 404 `not_found` |

### 2.2 `POST /control/<op>` 的完整 op 列表

| op | 作用 | 仅 owner | scoped credential 可用 |
|---|---|---|---|
| `submit` | 提交任务 | 否 | 只能提交自己的 scope |
| `status` | 查任务状态 | 否 | 只能查自己的 scope |
| `result` | 取结果（分页） | 否 | 只能取自己的 scope |
| `cancel` | 记录取消意图 | 否 | 只能取消自己的 scope |
| `resume` | 等待输入/审批后续问（`operation_id` 幂等） | 否 | 只能续自己的 scope |
| `lease_renew` | 插件生命租约续期 | 是 | 403 `credential_scope_mismatch` |
| `approve` | 生成审批记录 | 是 | 403 |
| `credential` | 签发 scope 凭据 | 是 | 403 |
| `release_binding` | 释放绑定资源 | 是 | 403 |
| `revoke_account` | 撤销一个 Dot 账号：撤销后该账号不能提交 / 领取 / 读取 | 是 | 403 `credential_scope_mismatch` |
| `unrevoke_account` | 撤销一次账号撤销，恢复该账号被隔离的绑定 | 是 | 403 `credential_scope_mismatch` |
| `status_broker` | broker 总览 | 是 | 403 |
| `version` | 版本 | 是 | 403 |
| `stop` | 关闭接单入口（持久化回执） | 是 | 403 |
| `start` | 重开接单入口 | 是 | 403 |

未知 op → 400 `invalid_args`（`unknown control operation: <op>`）。

### 2.3 两种凭据

| 凭据 | 存放 | 权限 |
|---|---|---|
| owner token | `<dataDir>\token` | 全部控制面 + `/mcp`。它代表"broker 自己"：**证明来源，不证明身份** |
| scoped credential | `credentials` 表（只存 token_hash） | 只能操作一个 scope（`principal`、`account`、`session` 三段用 `\|` 拼接）；由 `POST /control/credential` 签发，默认 24h 过期 |

403 规则（`credential_scope_mismatch`）：

| 触发条件 | 响应 |
|---|---|
| scoped credential 调用 owner-only op | 403 `credential_scope_mismatch` `{op}` |
| scoped credential 的 scope 与请求 scope 不一致 | 403 `credential_scope_mismatch` `{credential_scope, requested_scope}` |
| MCP 路径里 scoped credential 触碰别的 scope 的 job | 403 `credential_scope_mismatch` `{credential_scope, job_scope}` |

其它认证错误：没有 bearer → 401 `unauthorized`（"a bearer token is required"）；bearer 未知 → 401 `unauthorized`（"unknown bearer token"）；请求带 `Origin` 且不为 `null` → 403 `cross_origin_denied`（浏览器页面不能驱动 worker API）。

### 2.4 闸门

- `submit` / `resume` 需要活着的插件生命租约，否则 503 `broker_suspended` `{owner_id, retry_after_ms:15000}`。
- 接单入口已关闭时 `submit` → 503 `intake_closed` `{retry_scope:"same_idempotency_key"}`。
- 队列满 → 429 `queue_full` `{queue_depth,limit,retry_scope:"same_idempotency_key",retry_after_ms:1000}`，响应头带 `retry-after: 1`。
- 租约失效后，状态查询与已提交结果仍然可读。

## 3. 严格模式 vs 本地属主模式

| | 严格模式（默认） | 本地属主模式 |
|---|---|---|
| 开关 | 不设任何环境变量 | `MAGPIE_DOT_LOCAL_OWNER=1` |
| 暴露的工具 | **只有 `health`** 一个 | `submit` / `status` / `result` / `cancel` / `resume`（host 改名 `dot_submit` …） |
| health 返回 | `{strict_mode:true, local_owner:false, broker:{...}}` | — |
| 业务动作 | 走插件自己的认证入口（scoped credential） | 走 broker owner token |

为什么这样分：Magpie 原生插件工具拿到的是"一个 broker 服务令牌"，它证明来源、不证明身份（spec 1117 §24）。所以默认只暴露非私有的健康/连接信息；`submit` / `result` / `cancel` 必须走插件自己的认证端点并带上 principal、account、session。单主体快捷方式必须显式标成 local-owner，默认关闭。

本地属主模式的工具参数：

| 工具 | 必填 | 可选 |
|---|---|---|
| `dot_submit` | `scope{principal,account,session}`（或分开给 `principal`/`account`/`session`）、`idempotency_key`、`messages` | `expected_revision`（CAS）、`options` |
| `dot_status` | `scope`、`job_id` | — |
| `dot_result` | `scope`、`job_id` | `cursor`（分页） |
| `dot_cancel` | `scope`、`job_id` | `reason` |
| `dot_resume` | `scope`、`job_id`、`operation_id` | `expected_revision`、`reply`、`approval_ref` |

返回是版本化 JSON 文本 `{"schema_version":1,"tool":"dot_submit",...}`；失败是 `{"schema_version":1,"error":{"code","message","details"}}`。不使用 `structuredContent`。

## 4. Worker MCP 工具集

`POST http://127.0.0.1:<port>/mcp`，JSON-RPC 2.0，协议 `2025-06-18`，共 8 个工具：

| 工具 | 作用 | 需要活租约 |
|---|---|---|
| `register_worker` | 登记 worker | 否 |
| `next_binding_request` | 领一次性配对票据 | 否 |
| `claim_binding` | 用票据绑定会话 | **是** |
| `next_task` | 领一个任务 | **是** |
| `read_context` | 读不可变输入快照（分页 + digest） | 需已领任务 |
| `heartbeat` | 续租 + 报进度 | 是 |
| `complete_task` | 提交结果 | 是 |
| `report_state` | 回报 waiting_input / needs_approval / failed / stopped | 是 |

租约失效时 `claim_binding` / `next_task` 直接 503 `broker_suspended`：不发新的执行权。

**resource_state 规则：`complete_task` 提交成功 ≠ 绑定空闲。**
broker 把绑定的 `resource_state` 置为 `unknown`（不是 `idle`），任务的 `next_action` 变成 "the result is available, but the bound Dot resource is still busy: confirm it in the Dot app, then release the binding"。只有操作员在 Dot 端确认后调用 `release_binding` / `POST /api/release`，绑定才回到 `idle`（spec §13：单凭 `complete_task` 的一次回调不得把共享桌面资源标成空闲）。

字段级契约（请求/响应、租约、幂等、丢租约怎么办）见 [dot-worker.md](dot-worker.md)。

## 5. 状态机、幂等与限额

### 5.1 状态机

```
queued → dispatching → running → { waiting_input | waiting_approval | completed | failed | cancel_requested | uncertain }
waiting_input | waiting_approval → queued（恢复 / 验证过的审批后重排）
cancel_requested → { cancelled | completed | failed | uncertain }
uncertain → { running | completed | failed }      # 只由对账推进，不重发
```

- `queued` / `dispatching` / `running` / `waiting_*` / `cancel_requested` / `uncertain` 都不是成功完成。
- 超时或租约过期 → `uncertain`，**永不自动重排**。
- `completed` 只表示协议结果已提交，不表示绑定的 `resource_state` 已空闲。

### 5.2 幂等

| 情况 | 结果 |
|---|---|
| 同 `idempotency_key` + 同内容 | 返回同一个 `job_id`，`idempotent_replay:true` |
| 同 `idempotency_key` + 不同内容 | 409 `idempotency_conflict` |
| 键对应的结果已被清理（purge） | 409 `idempotency_record_expired` |
| 缺 `idempotency_key` | 400 `missing_idempotency_key`（不猜） |
| 键超过 200 字符 | 400 `invalid_args` |
| `resume` / `cancel` | `operations` 表按 `(scope, idempotency_key)` 唯一 + `param_digest`：同参重放 = 同回执，异参 → 409 `operation_conflict` |

### 5.3 限额

| 限额 | 值 | 超了怎么办 |
|---|---|---|
| 队列深度 | **16** | 429 `queue_full` + `retry-after: 1` + `retry_scope=same_idempotency_key` |
| 单次传输预算 | **256 KiB** UTF-8（含封装） | 413 `budget_exceeded` `{bytes,limit,not_sent:true,next_step}` |
| 单条消息 | 1 MiB | 413 `budget_exceeded` |
| 消息条数 | 200 | 400 `invalid_args` |
| 结果分页 | 20000 字符 | 分页，不截断 |
| 每 Dot 并发 | 1 | 绑定 `resource_state` 独占 |
| 每 Dot 账号并发 | 1 | §18：账号级串行在**派发时**判定；同账号另一活跃任务存在且未证明远端独立（`remote_id` 缺失或相同）→ 本任务回队等待（`not_before` +1 s），不丢任务；只有不同的 `remote_id` 才算独立 |
| 每 session 未完成 turn | 1 | 409 `session_turn_in_flight` |
| worker 任务租约 | 300 s | 过期 → `uncertain`，不重发 |

### 5.4 错误码（HTTP ↔ code）

| HTTP | code |
|---|---|
| 400 | `invalid_args`、`missing_idempotency_key` |
| 401 | `unauthorized` |
| 403 | `cross_origin_denied`、`credential_scope_mismatch`、`resume_not_authorized`、`account_revoked` |
| 404 | `job_not_found`、`not_found` |
| 409 | `session_revision_conflict`、`needs_context`、`idempotency_conflict`、`idempotency_record_expired`、`operation_conflict`、`session_turn_in_flight`、`session_not_bound`、`binding_not_verified`、`job_not_resumable`、`job_not_cancellable`、`already_completed`、`lease_invalid`、`lease_expired`、`result_conflict`、`invalid_state_transition`、`broker_already_running`、`restore_quarantine` |
| 413 | `budget_exceeded` |
| 422 | `invalid_args`（非文本内容 / 畸形内容块，附件直接拒绝，不做占位替换） |
| 429 | `queue_full` |
| 500 | `internal_error`、`db_unreadable` |
| 502 | `upstream_not_executed`、`uncertain_delivery`、`binding_creation_unknown`、`remote_failed` |
| 503 | `broker_suspended`、`adapter_unavailable`、`intake_closed` |

## 6. 基线（spec 1117 §3）

| 对象 | 已验证事实 | 证据边界 |
|---|---|---|
| 现有插件 | magpie-cloud-agents 0.2.0；8 个生产文件与上游 3c1f4acbe1159e48c6fab424ce215eb23cda85e7 的 blob 一致 | 不代表所有上游功能经过真实 Dot 验收 |
| 本机接入 | 当前使用 app-drive，目录声明并发 4、容量字段 0 | 容量 0 表示未知，不表示无限 |
| 桌面驱动 | 同一实例只有一个 active["dot"]；并发冲突返回 409 | 跨实例和跨进程没有统一保护 |
| Magpie | 本机版本 v0.1.3759-ultrafast.1；所查源码对普通 409 不重试、不继续分组回退 | 二进制未带完整 VCS revision；不是生产 409 实测 |
| 离线测试 | 9 个 transcript 测试和 3 个 app-drive 定向测试通过 | 证明本地行为，不证明官方容量或语义隔离 |

基线核查记录保留在本地。

## 7. 路线比较（spec 1117 §6）

| 路线 | 能解决什么 | 不能解决什么 | 决策 |
|---|---|---|---|
| 原插件并发改为 1 | 减少同时抢桌面 | 不解决跨 session、晚到回复、重启和静默裁剪 | 不能作为完整方案 |
| 继续共享主 Dot 页面并加 session 提示词 | 可以改善模型理解 | 提示词不能隔离页面、记忆或结果归属 | 不作为正式隔离方案 |
| 独立持久插件 + Dot 侧独立子任务 + worker MCP | Dot 使用自身委派能力；插件管理任务、绑定、去重与结果 | 委派工具和子任务身份必须实测，不能仅相信文字回执 | **主路线，先验证能力再开放** |
| 原生桌面 app-tools 适配器 | 发现工具、操作受支持线程、读回证据；可建 Work chat | 不自带 Dot room-send；Work chat 不等于个人 Dot | 辅助通道；Work 兼容能力单独标明 |
| 桌面 CDP 专用 adapter | 在没有公开生命周期 API 时提供受控兼容 | UI 漂移、手动操作、账号变化仍可能破坏绑定 | 后置、默认关闭、不自动接管主页面 |

## 8. 阶段计划（spec 1117 §37）

| 阶段 | 预计工作量 | 具体交付 | 前进条件 |
|---|---|---|---|
| 0：原生能力验证 | 0.5–1 个工作日 | 固定两个参考仓库版本，发现当前 pipe/schema，验证 Dot 原生委派、专用子任务及 worker 配对 | 能明确区分普通云聊天、个人 Dot、Dot 子任务；取得真实读回证据 |
| 1：持久 broker 与认证 MCP | 2–3 个工作日 | 存储、幂等、单会话绑定、取消意图、恢复、离线故障测试 | 不串结果、不盲目重发，重启可恢复 |
| 2：插件页面与单会话试用 | 1–2 个工作日 | 自有 scope、异步工具、Dot 侧委派协议、按需原生 adapter、迁移停发 | 未修改的 Magpie 上完成单会话闭环，旧入口不竞争 |
| 3：多会话隔离 | 1–3 个工作日，依赖阶段 0 | A/B 专用任务、先串行、权限撤销和账号变化验收 | 有远端绑定及结果证据；否则保持功能关闭 |
| 4：可选并行与发布 | 1–2 个工作日，依赖前序 | 真实兼容测试、安装/回滚证明，后置 MCP Events | 无模型入口、无需宿主补丁；所宣称能力逐项通过 |

总计约 6–11 个工作日，接口探索或上游限制可能延长。若阶段 0 无法证明远端隔离，不能靠继续写本地代码自动解决；应交付可靠单会话工具版，并明确多会话目标未完成。

## 9. Gate 状态（spec 1117 §38）

| Gate | 当前状态 | 下一份必须取得的证据 |
|---|---|---|
| G1：可信调用方 scope | 自有认证 MCP 已设计，未实现 | 独立凭据/绑定测试；无身份的原生工具入口不能泄露任务 |
| G2：Dot worker 会话关联 | 官方存在匿名 session 字段，实际 Dot/子任务未测 | 真请求元数据及配对稳定性样本 |
| G3：原生独立线程与完整生命周期 | app-tools 有云任务创建/读取 schema；个人 Dot 子任务控制仍需验证 | 正式 ID 解析、任务类型/父关系、发送与恢复证据，取消单独验收 |
| G4：已接受任务禁止重放 | 不走模型网关；依赖插件持久幂等实现 | 创建/发送响应丢失、重启、重复 MCP 调用；无第二次发送 |
| G5：真实多会话验收 | 未开始 | A/B canary、取消、晚到结果、重启、人工干扰的完整记录 |

不允许通过"提示词写得更强""sleep 更久""token 窗口写更大""测试只检查返回 200"把任一 gate 标成通过。

## 10. 验收

### 10.1 离线测试（真实数字）

命令（在本插件目录 `tools-dot/` 下执行）：

```
node --test test/*.test.mjs
```

结果为 **tests 150 / pass 147 / fail 0 / skipped 3**，退出码 0（2026-11-21）。原生回归覆盖临时 ID 解析、同线程重复输入的逐任务读回、旧任务对账和空白答复。

| 测试文件 | 用例 | 通过 | 跳过 | 覆盖 |
|---|---|---|---|---|
| test/service.test.mjs | 27 | 27 | 0 | 先落库再发送；同键同内容→同 job、同键异内容→冲突、缺键拒绝；同一 parent revision 只有一个 turn 前进、每 session 一个未完成 turn；队列满带 retry scope 不裁剪；长消息逐字节保留、超预算带字节数拒绝、附件拒绝不替换；别的 principal 的 job 不可见；派发/轮询/结果后绑定回到 idle；长结果分页；上游拒绝→失败；发送后崩溃→uncertain 且不重发；无停止证据的取消只记意图；结果已提交后取消不改历史；无 conversation_separation 证据时只允许一个 session 绑定；历史变更→新 epoch 新 Dot 子任务；落库失败不留半条记录；恢复旧备份→隔离未完成任务；两个 host 抢同一个 job 只有一个赢；worker 租约：进度≠完成、旧代际被拒；等待任务用同一 operation id 只恢复一次；等待审批需要真实审批；幂等记录在结果 purge 后仍在；broker 重启不重发未完成任务且保留旧结果 |
| test/spec.test.mjs | 12 | 12 | 0 | §13 已提交结果不自动释放共享 worker 资源；§15 坏库停接单而不是被覆盖；§16 发送前取消的任务确实取消；§17 MCP 认领只是协议接受；§18 过期租约→uncertain 且不重排、队列在 session 间轮转公平；§21 一次尝试只用一种 adapter 模式并持久化；§24 控制面能停/开接单、G1 scoped credential 只到自己会话；§25 队列满是 429 + retry scope + Retry-After；§27 第二个 broker 拒绝接管同一数据目录；§29 状态页展示 worker、任务和需要人工处理的状态 |
| test/cdp.test.mjs | 33 | 33 | 0 | CDP 能力默认报 false 并给理由；没证据不宣称能力；未选 account/page/session/task view 拒绝动作；不搜索 task view，只发到选定目标；页面/账号/远端会话/绑定版本/task view/编辑器状态不匹配一律拒绝发送；用户草稿 → `user_draft_present` 且不清空不覆盖；手动新消息/切换账号/导航/UI 不匹配 → 冻结绑定；只关自己创建的进程，不关借来的进程、身份变了的进程；资源锁先于导航/聚焦/输入；两个名义账号共享一页共享一把锁；锁的键是真实页面资源；没有跨进程锁注册表就拒绝发送；终态必须来自验证过的样本集；文本不变不构成终态；非答案消息不作为终态；两条答案不取最新；无验证终态时自报 experimental 并拒绝完成；每轮样本集必须都出现同一 message id 与文本；取消不谎称已停；不需要浏览器也不需要网络；依赖全部注入（时钟可控） |
| test/context.test.mjs | 10 | 10 | 0 | §19 替换历史的检查点保留原层；摘要层记录覆盖度/生成器/版本/引用；§20 检查点摘要随 revision 或 epoch 变化；同一已验证远端会话增量续用；远端会话或绑定版本变化需要新上下文；§19 超预算拒绝不截断；发送快照层带证明且不再变化；§20 缺原始引用的检查点被拒；同一检查点幂等、新 revision 是新层；检查点不跨 session 混用 |
| test/reuse.test.mjs | 10 | 10 | 0 | 上游公开面仍存在；`mintToken`/`equalSecret` 与上游一致；队列 list/claim/complete/release 跑在持久存储上；租约过期不重排；取消只记意图不谎称远端已停；SessionMap 只是缓存（get/set/delete/size + TTL + 上限）；会话 id 过长拒绝而不是悄悄裁剪；DotsTunnel 离线构造并用自己的 state 目录；失败文案保留上游名字但去掉"重发"暗示；重启后任务从账本恢复而不是重发 |
| test/migrate.test.mjs | 11 | 11 | 0 | §28 迁移按规格顺序执行；旧入口停不下来就不安全继续；停请求失败同样阻断；回滚说明包含停接单、导出、不重放、WAL 快照；绑定不按标题/时间/最新任务推断；单会话验收要所有检查都过；旧未完任务清单只列没做完的；恢复隔离作废旧 epoch 并阻断恢复出来的队列；恢复的任务逐个对账后才允许再跑；恢复旧备份进隔离（新 incarnation、新 epoch、凭据失效）；恢复记录与旧配置记录是两件独立事实 |
| test/broker.test.mjs | 7 | 7 | 0 | broker 要 bearer token 且拒绝跨站写入；同幂等键不产生第二个 job；调度/轮询/提交结果；租约过期挂起新工作但结果可读；MCP 面说 JSON-RPC 并回版本化文本结果；页面只允许本地访问；只有 owner 能撤销账号：撤销后该账号提交被拒 403 `account_revoked`，scoped credential 调 owner-only op 得 403 `credential_scope_mismatch`，撤销撤销后恢复 |
| test/plugin.test.mjs | 4 | 4 | 0 | 插件恰好暴露五个 dot 业务工具；不注册聊天 provider 与模型；插件里任何地方都没有 chat completion 路由；工具通过 broker 的认证控制端口通信 |
| test/native.test.mjs | 5 | 2 | 3 | 真实 ChatGPT 桌面端：2 条离线可验，3 条需要 `MAGPIE_DOT_NATIVE_TEST=1` 且 ChatGPT 应用在跑（见下表） |
| test/acceptance.test.mjs | 11 | 11 | 0 | §19 原文层与发送快照层分离、长原文逐字节保留；§20 增量续用缺已确认远端上下文时 409 `needs_context` 且不建任务、显式检查点替换历史但保留原层；§25 执行状态跟随任务且重放复述、发送结果未知时只回答“查原任务”；§18 一个 Dot 账号在没有证明远端独立前只跑一个 turn；§29 状态页四个进度点与等待/执行耗时、撤销账号不能提交/领取/读取、结果先过期而原文与幂等摘要随后（只对已封存 epoch）、已封存 epoch 不再接受提交 |
| test/native-correlation.test.mjs | 1 | 1 | 0 | 临时线程 ID 解析，同线程同输入的逐 job 读回，拒绝过早或歧义结果 |
| test/native-recovery.test.mjs | 8 | 8 | 0 | 逐任务归属、空白答复、精确状态映射和 Work chat 续答保护 |
| test/lifecycle-recovery.test.mjs | 11 | 11 | 0 | 迟到回执与旧代次保护、待取消任务对账、租约过期后的失败、跨进程读回不重发 |
| **合计** | **150** | **147** | **3** | 13 个测试文件 + test/helpers.mjs |

跳过的 3 条（全部在 `test/native.test.mjs`）：

| 用例 | 触发条件 |
|---|---|
| a real Dot task runs once and its answer is committed | `MAGPIE_DOT_NATIVE_TEST=1` + ChatGPT 应用在跑 |
| cancelling a native Dot task never claims a stop it cannot prove | 同上 |
| a second session gets its own Dot subtask | 同上 |

复现命令：`MAGPIE_DOT_NATIVE_TEST=1 node --test test/native.test.mjs`

离线用例不访问真实账号、不写真实 HOME。首轮冷启动出现过一次 `test/broker.test.mjs:93` 偶发 503（该用例的租约窗口只有 60 ms），复跑两次均为 130/127/0/3。

### 10.2 发布证明（spec 1117 §36：分项记录，缺项写"未验收"）

spec §36：发布证明必须分别记录本地测试、实际包安装、host 真实加载、连接器握手、真实任务完成、跨会话/取消/重启验收；任何缺项写"未验收"，不以 installed、HTTP 200 或文档代替生产闭环。

| 验收项 | 状态 | 证据 / 复现命令 |
|---|---|---|
| 本地测试 | 通过（本会话） | `node --test test/*.test.mjs` → tests 150 / pass 147 / fail 0 / skipped 3，退出码 0（2026-11-21） |
| 实际包安装 | 通过（本机复跑） | `magpie plugin list` 显示本地插件已启用，已加载 `dot_health` 和 Dot tasks 页面 |
| host 真实加载 | 通过（本会话） | 同上；插件严格模式只暴露 `dot_health`；本机 broker 拉起并续生命租约（`/health` → `lease.valid=true`） |
| 连接器握手 | 通过（离线用例 + 真实 HTTP） | `test/broker.test.mjs` 的 MCP 握手用例；真实 broker：`/health` 200 → 无 token 401 → owner token 200 → 撤销后 403（见 §10.3） |
| 真实任务完成 | 通过（Work chat） / 个人 Dot 子任务未验收 | 已登录桌面账号运行 A1 → B1 → A2，三轮读回均与提交对应，见 §10.3 |
| 跨会话隔离 | 通过（Work chat 输入与结果路由） / 个人 Dot 子任务未验收 | A、B 使用不同正式线程，A2 复用 A1 线程且命中自身结果，见 §10.3 |
| 取消 | 未验收 | `cancel` 只记 `cancel_intent`，`remote_stopped=unknown`：桌面端没有可证明的 cancel |
| 重启（broker 层） | 通过（本会话，协议层） | 杀掉 broker 再拉起：不重发未完成任务、旧结果仍可读（`test/service.test.mjs`） |
| 重启（真实任务层） | 未验收 | 真实桌面重启后找回同一 job 待验证。离线回归确认，缺少逐任务标记的旧任务留在 `uncertain`，等待对账 |

### 10.2.1 分节验收（spec 1117 全部章节）

| spec 节 | 状态 | 证据 / 缺口 |
|---|---|---|
| §1 交付范围 | 通过 | 插件目录 `tools-dot` + 本机 broker；未改 Magpie 源码（`test/plugin.test.mjs`） |
| §2 "支持完善"的可检验定义 | 部分通过 | 队列/幂等/绑定/状态机/上下文分层可验；真实 Dot 子任务控制未验收 |
| §3 基线版本与证据等级 | 通过 | README §6 与本地保留的基线核查记录 |
| §4 要修复的根因 | 通过 | 静默裁剪、内存 session、共享页面 → 见 §19/§20/§18 的实现与回归用例 |
| §5 官方能力与未证明的能力 | 通过 | `providers/dots-native.mjs` / `providers/dots-cdp.mjs` 能力默认 false 并给理由，不猜 API 路径 |
| §6 路线比较与选择 | 通过 | README §7 |
| §7 首版边界 | 通过 | 未证明 conversation_separation 前第二个 session 绑定被拒（`session_not_bound`） |
| §8 组件关系 | 通过 | README §1 |
| §9 三种隔离声明 | 通过 | 绑定证据 / 资源状态 / 远端会话分别存在 `bindings` 表，互不冒充 |
| §10 身份字段 | 通过 | scope = `principal\|account\|session`；任务行写 `principal_id`/`account_id`/`session_id`/`session_epoch` |
| §11 MCP 元数据可信边界 | 通过 | 候选文字 ID 不升级为已验证身份；绑定状态机 `candidate → verified` 需 adapter 证据 |
| §12 主入口：异步任务工具 | 通过 | `submit` 返回 `job_id` + `revision` + `retry_scope`，不阻塞等结果 |
| §13 Dot 消费侧：受限 worker MCP | 通过 | 8 个 worker 工具；`complete_task` 不自动把共享资源置空闲（`resource_state='unknown'`） |
| §14 取消经 Magpie 的模型兼容入口 | 通过 | `cancel` 只记意图，不谎称已停 |
| §15 最小存储结构 | 通过 | SQLite 账本：jobs / snapshots / bindings / context_layers / sessions / events / credentials |
| §16 任务状态机 | 通过 | `queued→dispatching→running→…`；不确定区间只对账不重发 |
| §17 发送、重试与崩溃恢复 | 通过 | 先落库再发送；崩溃后 `uncertain` 且不重发 |
| §18 调度与背压 | 部分通过 | 队列 16、单传输 256 KiB、按 session 轮转公平、每 session 一个未完成 turn 均有回归用例；**每 Dot 账号并发 1** 在派发时判定（remote_id 相同或缺失即回队排队），真实桌面并发未验收 |
| §19 原文、快照与摘要分层 | 通过 | `context_layers` 分 original / snapshot 层；超预算按实际字节拒绝，没有 20000 字符裁剪 |
| §20 压缩、续问和换绑规则 | 部分通过 | 检查点 + `needs_context` 409 + epoch 封存有回归用例；v1 明确不做自动摘要模型；客户端 compaction/edit/branch/reorder 的真实行为未验收 |
| §21 MCP worker 与原生任务配合 | 通过 | 一次尝试只用一种模式并持久化 `adapter_mode`；MCP Events 仅作可选唤醒（未实现） |
| §22 原生任务 adapter 内部契约 | 部分通过 | capabilities/bind/submit/inspect/cancel/readResult 齐备且能力默认 false；真实 Dot 子任务的能力证据未验收 |
| §22.2 子任务映射 | Work chat 映射已验收 / Dot 子任务未验收 | A1、A2 复用 TA，B1 使用 TB。两个正式线程和三轮结果可读回。Dot task ID 与父 Dot 关系未验收，见 §10.3 |
| §23 CDP 兼容方式的约束 | 通过（离线） | `providers/dots-cdp.mjs` + `test/cdp.test.mjs` 33 条；桌面手动干扰的真实操作未验收 |
| §24 插件与配套程序各自负责什么 | 通过 | 插件严格模式只暴露 health；控制面走 bearer / scoped credential |
| §25 HTTP 状态与是否允许换执行者 | 部分通过 | 429+Retry-After、409 分类、`execution_state` 列与"只查原任务"有回归用例；真实上游拒绝的分类证据未验收 |
| §26 容量、超时与授权 | 部分通过 | 队列/字节/审批记录都在 broker（`action_digest` + 过期 + 重放保护）；真实端到端审批动作未验收 |
| §27 双进程、重载和人工操作 | 通过 | 第二个 broker 409 `broker_already_running`；owner 被抢占 → `uncertain`（`owner_takeover`） |
| §28 从七合一插件迁移 | 通过（离线） | `lib/migrate.mjs` + `test/migrate.test.mjs` 11 条；真实迁移演练未验收 |
| §29 可观测性与数据保留 | 部分通过 | 四个进度点 / 等待与执行耗时 / 需要人工 / 三种留存窗口 / 撤销账号拦截 / 目录权限均有回归用例；真实多账号运行记录未验收 |
| §30 复用清单 | 通过 | `dots-mcp.mjs`/`dots-tunnel.mjs`/`dots-queue.mjs`/`lib/sessions.mjs`/`lib/transcript.mjs` 保留并有 `test/reuse.test.mjs` |
| §31 拟议最小目录 | 通过 | 目录见 §1 |
| §32 实施边界 | 通过 | 无 Magpie 源码改动（`test/plugin.test.mjs` 断言插件里没有 chat completion 路由） |
| §33 会话和内容测试 | 部分通过 | 五类场景均有离线用例。Work chat 的 A1 → B1 → A2 真机 canary 通过，个人 Dot 子任务场景未验收 |
| §34 故障和重试测试 | 部分通过 | 故障注入用例齐；真实桌面故障未验收 |
| §35 官方与桌面真实验收 | 部分通过（Work chat） | 两个正式 Work chat thread ID、逐轮结果和空闲状态已验收。Dot task ID、类型与父 Dot、实际远端停止、MCP 委派配对元数据、真实事件去重、CDP 手动干扰及重启长任务均未验收 |
| §36 工程检查和完成门槛 | 部分通过 | 本节即为分项记录；缺项已写"未验收" |
| §37 分阶段交付 | 通过（计划已落地） | README §8；阶段 2/3 的真实闭环未验收 |
| §38 能力 gate 清单 | 未验收 | G2/G3/G5 仍缺真实 Dot 证据；G1/G4 由离线用例与本机运行记录覆盖 |
| §39 固定源码与官方资料 | 通过 | README §6 的引用 |
| §40 下一张纸 | 部分通过 | 能力矩阵见 §10.4；**"个人 Dot 多任务"目标未完成** |

### 10.3 本机运行记录（2026-11-19）

#### 本地控制面（fake adapter）

命令：`node bin/magpie-dot.mjs broker --port <port> --data-dir <临时目录> --adapter fake --self-lease`，控制面用 owner token。

| 步骤 | 结果 |
|---|---|
| `GET /health` | 200 `{ok:true,pid,port,driver,incarnation,intake:"open",lease.valid:true,suspended:false}` |
| `POST /control/submit` | 200 `{job_id,state:"queued",execution_state:"not_started",revision,idempotent_replay:false,bytes,snapshot_id,context:{original_layer,snapshot_layer,epoch,revision},budget_limit,retry_scope:"same_idempotency_key"}` |
| 派发后 `POST /control/status` | 200 `state:"completed"`、`execution_state:"accepted"`、四个 `progress_points` 全部有值、`wait_ms:1895`、`execution_ms:3`、`needs_user_action:false`、`remote_context{remote_session_id,binding_version,confirmed_revision}`、6 条事件 |
| `POST /control/revoke_account` | 200 `{revoked:true}` |
| 撤销后 `POST /control/submit`（同账号另一 session） | 403 `account_revoked` `{account,reason,revoked_at}` |
| 撤销后 `POST /control/status` | 403 `account_revoked` |
| `POST /control/unrevoke_account` | 200 `{revoked:false}` |
| 撤销撤销后 `POST /control/submit` | 200（重新排队） |
| `GET /api/state` | 含 `revoked_accounts`、绑定行、任务行（`execution_state`/`progress_points`/`wait_ms`/`execution_ms`/`needs_user_action`/`next_action`） |
| `GET /` | 7422 字节状态页，含"队列接收 / 事件收件 / worker 领取 / 结果提交"、等待与执行耗时、"已撤销账号"区块 |

本机常驻实例：`127.0.0.1:39311`（更新后重新验证）；`magpie plugin list` 显示本插件 `on`。旧插件 `magpie-dot-plugin` 的 broker 仍在 `127.0.0.1:39877` 运行——双路并存的迁移风险仍未关闭（见 §11.5）。

#### 已登录桌面账号（native adapter）

在隔离 broker 数据目录中按 A1 → B1 → A2 串行提交合成任务。三个 job 均为 `completed`，随后用原生 `read_thread` 直接读取以下正式线程并核对逐轮 job 标记和回复。等待与执行时间来自 broker 状态，单位为毫秒。

| 轮次 | 正式线程 | 结果核对 | 等待 / 执行 ms |
|---|---|---|---|
| A1 | 线程 A | 两行回复与预期一致 | 966 / 4173 |
| B1 | 线程 B | 两行回复与预期一致 | 1985 / 4012 |
| A2 | 线程 A | 两行回复与预期一致 | 1867 / 64591 |

A1、A2 共用一个绑定，B1 使用另一个绑定。末次读回两个线程均为 `idle`，broker 两条绑定也为 `resource_state=idle`，三个 job 均无待处理提示。

两个桌面回执均为 `kind=chatgpt`。线程元数据包含 `id, kind, title, preview, status, cwd, createdAt, updatedAt`，未提供 Dot task ID 或 parent 字段。§22.2 的个人 Dot 子任务映射及 §35 的父 Dot 关系、远端停止仍未验收。

本轮另行启用 `MAGPIE_DOT_NATIVE_TEST=1`，桌面测试 5 项通过。Work chat 原生续答和审批仍缺少可验证的桌面协议；遇到结构化 `waiting_input` 时显示等待，`dot_resume` 返回 `native_resume_unavailable`，以免重发原始任务。取消后读取同一任务的结果与跨进程恢复已通过本地账本回归。

### 10.4 能力矩阵（spec §40）

| 能力 | 类型 | 证据 | 状态 |
|---|---|---|---|
| 队列化异步任务 + 幂等 + 持久账本 | 插件自有 | §10.3 运行记录 + `test/service.test.mjs` | 已验收（离线 + 本机） |
| Dot 子任务创建 / 读回 | 官方 Dot | 仍缺个人 Dot 正式 task ID 和 parent 证据 | 未验收 |
| A/B 子任务区分与结果归属 | 官方 Dot | §10.3 已覆盖 Work chat 路由，个人 Dot 子任务关系未验收 | 未验收 |
| 远端停止确认 | 官方 Dot | 桌面端没有 cancel 操作 | 未验收 |
| Work chat 兼容发送与读回 | 官方 Work | §10.3 正式线程 A/B 与三轮逐 job 读回 | 已验收（本机桌面） |
| CDP 手动兼容发送 | 桌面 CDP | `test/cdp.test.mjs` 33 条离线用例 | 已验收（离线）/ 真实桌面未验收 |
| 上下文分层与检查点续用 | 插件自有 | `test/context.test.mjs` + `test/acceptance.test.mjs` | 已验收（离线） |

结论：本地任务队列、认证控制面、状态页、上下文分层和 Work chat 多轮路由已有验收记录。个人 Dot 多任务尚未达到发布门槛，缺少 §22.2 / §35 要求的正式子任务、父 Dot 和实际停止证据。
## 11. 运维手册

### 11.1 启动 / 停止

```
node bin/magpie-dot.mjs broker --port 39311 --data-dir %USERPROFILE%\.magpie-dot --adapter native
node bin/magpie-dot.mjs stop     # POST /control/stop  -> 关闭接单入口（持久化）
node bin/magpie-dot.mjs start    # POST /control/start -> 重开接单入口
node bin/magpie-dot.mjs status   # GET /control/status
node bin/magpie-dot.mjs token    # 打印 owner token
```

- 插件被 Magpie 加载时会自动拉起 broker（优先复用 `runtime.json` 里活着的 broker，不会起第二个）。手工起 broker 时加 `--self-lease` 才能在没有插件的情况下自己续租。
- `stop` 返回回执 `{stopped:true,intake,note,in_flight:[{id,state}]}`：入口关闭，**已派发的工作保持真实状态**；`start` 重开入口。
- 一个数据目录只能有一个 broker owner：第二个实例 → 409 `broker_already_running`。owner 被抢占时，`dispatching`/`running` 的任务变 `uncertain`（`error_code=owner_takeover`），`next_action` 写明"先与远端对账，不要盲目重发"。
- broker 的 tick 周期 2 s：租约有效且入口开着才派发；同时清理过期租约、轮询 ≤20 个运行中任务、对账 ≤5 个不确定任务。

### 11.2 token 与 runtime.json 在哪

| 文件 | 内容 |
|---|---|
| `<dataDir>\token` | owner token（CLI：`magpie-dot token`） |
| `<dataDir>\runtime.json` | `{port,pid,incarnation,started_at}`；插件靠它复用已运行的 broker |
| `<dataDir>\incarnation.json` | DB 指纹（`max_seq` / `max_at`） |
| `<dataDir>\magpie-dot.db` | SQLite 数据库（WAL） |

签发 scoped credential：`magpie-dot credential '{"scope":{"principal":"p","account":"a","session":"s"}}'` → `{credential_id,scope,token,expires_at}`。

### 11.3 撤销一个账号 / 凭据

**账号级撤销：已实现（owner only）。**

| 端点 | 请求 | 响应 |
|---|---|---|
| `POST /control/revoke_account` | `{account, reason}` | `{revoked:true}` |
| `POST /control/unrevoke_account` | `{account}` | `{revoked:false}` |

效果：

- 被撤销账号的任何 `submit` / `status` / `result` → 403 `account_revoked` `{account,reason,revoked_at}`；该账号的排队任务不再被领取（`claimNextJob` 跳过撤销账号）。
- 该账号已有的绑定被隔离：`state='quarantined'`、`freeze_reason='account_revoked'`；`unrevoke_account` 只恢复因这次撤销被冻结的绑定，不动别的冻结原因。
- scoped credential 调用这两个 op → 403 `credential_scope_mismatch`（owner-only）。
- 撤销只影响账号维度：`revoked_accounts` 表记 account / scope / reason / revoked_at，状态页有"已撤销账号"区块。

**凭据撤销：仍无端点（缺口）。**

- `credentials.revoked_at` 只在 `lib/migrate.mjs` 的 `enterRestoreQuarantine()` 里被写（恢复隔离时把所有凭据一次性置为失效）。
- `credentialFor()` 会忽略 `revoked_at` 非空和已过期的行。

可用做法：

| 方式 | 步骤 | 代价 |
|---|---|---|
| 轮换（推荐） | `POST /control/credential {"scope":{...}}` 签发新凭据；旧凭据等 `expires_at`（默认 24h）自然失效 | 旧凭据在过期前仍然有效 |
| 立即失效（手工） | 直接改库：`UPDATE credentials SET revoked_at=<now> WHERE id='<credential_id>'`（需 SQLite 客户端；broker 独占时先停 broker） | 没有 CLI 封装，属于运维手工操作 |
| 全量失效 | 走恢复隔离路径 `enterRestoreQuarantine()` | 代价大：所有凭据失效、所有未完成任务变 `uncertain`/`restore_quarantine`、绑定 `quarantined`，都要人工核对远端 |
### 11.4 导出调试状态

| 方式 | 命令 | 内容 |
|---|---|---|
| broker 快照 | `GET /control/snapshot`（owner token） | `{generated_at,lease,capabilities,dispatch_mode,bindings[],jobs[],workers[],queue_depth}`；绑定行含 `state`、`resource_state`、`binding_version`、`evidence_version`、`verified_at`、`remote_kind`、`remote_id`、`freeze_reason`；任务行含 `state`、`revision`、`attempt`、`execution_state`、`error_code`、`cancel_intent`、`remote_stopped`、`result_state`、`needs_user_action`、`progress_points`、`wait_ms`、`execution_ms`、`next_action`；快照另有 `revoked_accounts` 列表；worker 行含 `kind`、`state`、`last_heartbeat` |
| 页面版（无需 token） | `GET /api/state` | 同一份快照 |
| 可视化 | `GET http://127.0.0.1:39311/` | 状态页：租约、属主、队列深度、dispatch mode、adapter 能力、绑定表、任务表（带审批按钮）、worker 表；每 2 s 刷新 |

快照里没有凭据：`credentials` 表只存 `token_hash`，快照不读该表。日志里不含提示词、答案、cookie、OAuth token 或租约 token。

### 11.5 迁移

1. 停旧 Dot 发送入口（旧插件独立开关或旧配置）。**注意**：旧插件 `magpie-dot-plugin`（broker 端口 3478）与 `magpie-cloud-agents` 的 `dots` 模型入口默认仍是开启的，两路并存会重复处理同一个请求。 本机实测（2026-11-19）：旧插件的 broker 仍在 `127.0.0.1:39877` 运行，与本插件的 `127.0.0.1:39311` 并存——双路风险仍未关闭。
2. 不把旧内存 session 指针当可信远端绑定。
3. 新插件绑定明确的账号与远端任务，先做单会话验收。
4. 调用方改用工具入口。工具和旧 `dots/dot` 模型是两种入口，禁止双路处理同一请求。
5. 回滚：先停接单 → 导出未完任务清单 → 已发送任务不向旧插件重放 → 确认远端状态后再恢复旧插件。

## 12. 安装

```
magpie plugin add ./tools-dot
```

本地文件夹安装。文件夹名 `tools-dot` 决定工具前缀（host 规则：去掉一个 `tools-` 前缀）→ 暴露为 `dot_submit` 等。安装后 host 重启加载插件；插件首次被加载时自动拉起 broker。

## 13. 硬性限制

- 远端取消不可证明：`dot_cancel` 只记录意图，`remote_stopped` 报 `unknown`，不谎称已停。
- 云端 Dot 的完成信号以"线程里出现 assistant 消息"为准；app 会先把 turn 标成 completed 再补答案。
- 多会话隔离在拿到 conversation_separation 证据前保持关闭（第二个 session 绑定会被拒：`session_not_bound`）。
- 一个 Dot 账号同一时刻只跑一个 turn（§18）：账号级串行在**派发时**判定，同账号另一活跃任务存在且未证明远端独立（`remote_id` 相同或缺失）→ 本任务回队等待（`not_before` +1 s），不丢任务。
- 发送结果未知时只回答“查原任务”（§25）：`execution_state=unknown` 的任务不会重发，`next_action` 写明先与远端对账。
- 账号被撤销后（§29）：该账号不能提交、领取或读取任务，绑定被隔离；`unrevoke_account` 可恢复。

许可：MIT，见 [LICENSE](LICENSE)。
