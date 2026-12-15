# 个人 Agent Harness 轻量级子代理协作与产物交换方案（v2.0）

> 修订说明：本方案由原“智能邮差（Broker）”需求撮合方案重构而来。结合个人单用户、本地优先的实际场景，**移除静态能力注册表、Demand Ticket 隐式派生与 6 状态撮合机**，保留最具工程价值的**控制面/数据面分离（Artifact Store）、显式主控编排与确定性熔断护栏**，并与《个人 Super Agent 技术方案》共享同一套 Runtime、SQLite 状态库与长期记忆证据体系。

---

## 1. 背景与定位

在个人 Agent Harness 中引入多子代理（Sub-Agent）协作时，真正高频的问题有三个：
1. **上下文膨胀与多跳失真**：子代理只返回纯文本总结会丢失细节，直接回传全文又会迅速撑爆主控上下文。
2. **失控循环与重复执行**：子代理递归套娃、编码与审查无限拉扯，或任务中断/重启后丢失中间进度。
3. **执行与长期记忆脱节**：子代理产出的分析、补丁与测试记录散落在临时对话里，几周后无法作为可核验依据回查。

本方案定位为 **Super Agent `Runtime` 内的轻量级多子代理协作子系统**，采用**“显式主控派发 + 共享产物库（Artifact Store）+ 确定性护栏”**模式：在保持极低工程复杂度的同时，支持并行分支协作、有限次闭环迭代、断点续跑以及证据直通长期记忆。

### 核心设计原则（四条约束）
1. **控制面与数据面分离**：主控与子代理之间仅流转轻量级的**产物信封（Artifact Envelope，含 URI、摘要、校验和与版本）**；大体积正文、代码补丁与测试日志统一落盘至共享产物区，按需只读拉取。
2. **主控显式派发，扁平有界**：统一由 `Main Orchestrator` 显式决定何时派发、并行还是串行、以及传入哪些上游产物；默认锁死 `max_depth = 1`（禁止子代理再派生孙代理），从根源消除递归死锁与环路。
3. **原子提交与只读版本化**：所有产物必须先写临时文件再原子重命名，且历史版本只读不覆盖；既防消费者读到半成品，又天然保留迭代轨迹供随时回滚与断点续跑。
4. **复用外层治理与记忆闭环**：不另起炉灶建独立调度系统；子代理的租约、暂停/取消、权限范围（`scope`）均继承自外层 `Runtime`，落盘产物直接作为长期记忆层的原始证据（`sources`）。

---

## 2. 总体架构

系统嵌入在 Super Agent 的单进程 `Runtime` 内部，分为 **主控编排层**、**轻量派发与护栏层**、**子代理执行适配器层** 与 **统一存储层（SQLite + Shared Workspace）**：

```text
+-----------------------------------------------------------------------+
|                    Super Agent Runtime (外层统一治理)                   |
|        (Router / Task 状态 / 租约 Lease / Scope 权限 / 暂停取消)         |
+-----------------------------------+-----------------------------------+
                                    | 领取任务 & 加载相关记忆
                                    v
+-----------------------------------------------------------------------+
|                       Main Orchestrator (主控)                         |
|           (拆解步骤 / 决定并行或串行 / 审查产物信封 / 汇总结果)           |
+-----------------------------------+-----------------------------------+
                                    | dispatch_subagent(role, goal, inputs)
                                    v
+-----------------------------------------------------------------------+
|               Sub-Agent Dispatcher & Guardrails (轻量控制面)            |
|  +------------------+  +------------------+  +---------------------+  |
|  | 深度与轮次熔断     |  | 幂等与断点跳过    |  | 取消级联与超时控制   |  |
|  | (max_depth = 1)  |  | (step_key 去重)  |  | (透传外层 Lease)     |  |
|  +------------------+  +------------------+  +---------------------+  |
+------------------+-----------------------------------+----------------+
                   | 传入目标 + 输入 URI + 只读权限       | 返回 Artifact Envelope
                   v                                   | (URI + 极简摘要 + 状态)
+------------------+-----------------------------------+----------------+
|                 Sub-Agent Execution Adapters (执行层)                  |
|   [ Researcher ]     [ Coder (可接 Claude/Codex CLI) ]   [ Reviewer ]  |
+------------------+-----------------------------------+----------------+
                   | 按 URI 只读拉取                     | .tmp -> sha256 -> rename
                   v                                   v
+-----------------------------------------------------------------------+
|                  Artifact Store & Unified State (数据面)               |
|  SQLite (tasks / runs / artifacts / event_logs)                       |
|  FS: workspace/{task_id}/artifacts/{name}_v{version}.{ext}            |
+-----------------------------------+-----------------------------------+
                                    | 任务结束后提取候选记忆 (sources)
                                    v
                       [ Super Agent 长期记忆系统 ]
```

* **控制面（复用 Super Agent SQLite）**：不新建独立数据库，直接在现有 SQLite 中维护子代理执行记录（`subagent_runs` 或 `runs.parent_run_id`）、产物信封索引（`artifacts`）及结构化审计日志。
* **数据面（本地文件系统）**：集中存放任务内全部结构化产物（Markdown 报告、Diff 补丁、JSON 测试结果等），避免大文本穿过主控上下文。
* **外部强执行器复用**：执行层通过 Adapter 接入，可直接复用现有成熟编程代理（如 Claude Code CLI / Codex CLI）或轻量模型循环，Harness 专注做好调度接续、产物交接与长期记忆。

---

## 3. 核心协议与数据结构

### 3.1 子代理派发请求与返回（Dispatch Contract）
替代原方案中静态的 Capability Manifest 与 Demand Ticket，主控通过统一的显式工具接口派发子代理（支持单次调用或并行扇出）：

```json
{
  "task_id": "task_20261215_001",
  "parent_run_id": "run_main_01",
  "step_key": "review_patch",
  "iteration": 1,
  "role": "code_reviewer",
  "adapter": "claude_code_cli",
  "goal": "核查补丁是否彻底解决快速切换交易对时的旧订阅泄漏，并检查断线重连边界。",
  "input_artifacts": [
    "workspace://task_20261215_001/artifacts/diff_patch_v1.diff",
    "workspace://task_20261215_001/artifacts/test_report_v1.json"
  ],
  "expected_output": {
    "name": "review_report",
    "format": "json"
  },
  "scope": "project:trading-ui",
  "timeout_sec": 180
}
```

子代理完成后，Dispatcher 仅向主控返回轻量回执（不含完整正文）：

```json
{
  "subagent_run_id": "run_sub_03",
  "status": "SUCCEEDED",
  "verdict": "NEEDS_FIX",
  "artifacts": [
    {
      "artifact_id": "art_review_001",
      "uri": "workspace://task_20261215_001/artifacts/review_report_v1.json",
      "version": 1,
      "summary": "快速切换修复有效；发现断线重连后未清理旧监听器，需补充清理逻辑与单测。"
    }
  ],
  "duration_ms": 18420
}
```

### 3.2 数据面存储与原子写入协议（Artifact Storage Protocol）
沿用原方案最成熟的数据面规范，并补充代码仓库隔离边界：
1. **路径规范**：`workspace/{task_id}/artifacts/{name}_v{version}.{ext}`
2. **原子提交（Atomic Commit）**：子代理必须先写入同目录临时文件 `*.tmp`，完成刷盘并计算 `sha256` 校验和后执行原子重命名（`rename`），最后由 Dispatcher 校验并写入 SQLite 标记为 `READY`。
3. **只读版本化**：任何子代理不得原地修改已有 `READY` 产物；每轮修订必须递增版本号（`v1` → `v2`）生成新文件，保留完整演进轨迹。
4. **产物区与代码仓库分离**：`artifacts/` 仅保存只读交付物与中间报告；涉及修改用户实际代码仓库目录时，仍服从外层 `Runtime` 的工作目录互斥锁（后续并行改同一仓库时可扩展为 `git worktree` 隔离）。

### 3.3 产物信封（Artifact Envelope）
产物信封既是控制面流转凭据，也是对接 Super Agent 长期记忆的 `sources` 证据记录：

```json
{
  "artifact_id": "art_diff_001",
  "task_id": "task_20261215_001",
  "run_id": "run_sub_02",
  "name": "diff_patch",
  "version": 1,
  "producer_role": "coder",
  "status": "READY",
  "uri": "workspace://task_20261215_001/artifacts/diff_patch_v1.diff",
  "checksum": "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  "summary": "在 switchSymbol 时取消旧 WS 订阅并清空缓存队列，修改 2 个文件（+42/-11）。",
  "authority": "tool_observation",
  "scope": "project:trading-ui",
  "created_at": "2026-12-15T16:25:00Z"
}
```

* `status` 枚举：`WRITING` | `READY` | `CORRUPTED` | `DELETED`
* `summary`：强制限制在 200 字以内，供主控决策与日志展示，杜绝大文本回流上下文。
* `authority`：默认标记为 `agent_output` 或 `tool_observation`（如测试执行结果），**严禁子代理直接写入 `user_confirmed`**，保证与主方案的记忆权威度规则一致。

---

## 4. 执行状态机与核心护栏

### 4.1 精简子代理执行状态机
砍掉原方案复杂的 6 态需求撮合机，收敛为清晰的 5 态子执行生命周期，直接受外层 Task/Lease 管控：

```text
                  +-----------+
                  |  PENDING  | (已校验深度/轮次/幂等，等待并发槽位)
                  +-----+-----+
                        | [获取并发槽位并启动 Adapter]
                        v
                  +-----------+
                  |  RUNNING  | (执行中，随外层 Lease 保活)
                  +--+--+--+--+
                     |  |  |
    [原子产出 READY] |  |  | [外层暂停/取消任务]
        +------------+  |  +-------------------+
        |               | [报错/超时/租约失效]   |
        v               v                      v
  +-----------+   +-----------+         +-----------+
  | SUCCEEDED |   |  FAILED   |         | CANCELLED |
  +-----------+   +-----------+         +-----------+
```

### 4.2 四条确定性护栏
1. **扁平深度锁死（Depth Guard）**：默认 `max_depth = 1`。子代理运行时默认不注入 `dispatch_subagent` 工具，任何嵌套派发请求直接被 Dispatcher 拒绝（`DEPTH_BLOCKED`），彻底消灭无限递归与依赖环路。
2. **迭代轮次熔断（Iteration Guard）**：同一任务内同一 `step_key`（如 `review_fix`）受 `max_iterations` 硬限制（默认 `3`）。达到上限仍未通过验收时，自动熔断循环，把历次 `v1..v3` 产物信封汇总给主控，由用户裁决。
3. **幂等防重与断点续跑（Idempotency & Resume）**：以 `(task_id, step_key, iteration)` 作为唯一幂等键。任务因暂停、切任务或进程崩溃恢复时，主控与 Dispatcher 先扫描该任务已落盘的 `READY` 产物并核对 `sha256`，已完成的步骤直接复用信封、跳过重跑。
4. **权限与副作用边界（Scope & Safety Guard）**：子代理继承外层任务的 `scope`（只读其授权范围内的长期记忆与文件）；默认不具备对外发送消息或修改远程数据的权限。

---

## 5. 异常处理与兜底矩阵

| 异常代码 | 触发条件 | Dispatcher 即时动作 | 兜底与恢复策略 |
| :--- | :--- | :--- | :--- |
| `DEPTH_BLOCKED` | 子代理尝试嵌套派发新子代理（`depth > 1`） | 拒绝调用并返回错误 | 提示子代理在当前产物中写明“需要哪些前置信息”，交由主控决定是否另行派发 |
| `MAX_ITERATIONS_REACHED` | 同一闭环（如编码-审查-修复）达到 `max_iterations` 上限 | 冻结自动循环，终止后续重试 | 主控聚合历次版本信封与分歧点，转入待用户决策状态 |
| `ARTIFACT_IO_ERROR` | 目标文件缺失、`rename` 失败或读取时 `sha256` 校验失败 | 将产物标记为 `CORRUPTED` | 通知主控；允许针对该 `step_key` 最多重建 1 次，仍失败则置为 `FAILED` |
| `SUBAGENT_TIMEOUT_OR_FAILED` | 子代理执行超时或进程异常退出 | 终止子进程、释放槽位、清理残留 `*.tmp` | 标记 `FAILED` 返回主控；由主控决定降级处理、换 Adapter 重试或向用户报告阻塞 |
| `TASK_CANCELLED_OR_PAUSED` | 用户在主会话发出暂停或取消指令 | 立即向所有 `RUNNING` 子代理发送中止信号，置为 `CANCELLED` | 保留此前已 `READY` 的历史版本产物，清理未提交的 `*.tmp`，便于后续无缝恢复 |
| `LEASE_EXPIRED` | 进程崩溃重启后发现遗留 `RUNNING` 记录且租约已过期 | 将遗留运行态收敛为 `FAILED` 并清理残留 `*.tmp` | 核对已有 `READY` 产物后，由外层调度器从断点恢复派发 |

---

## 6. 与《个人 Super Agent 技术方案》的集成契约

本方案不是独立运行的系统，而是无缝内嵌在主方案中的执行子层，集成仅需对齐 3 处接口：

1. **数据库复用**：共用主方案的 SQLite 文件。复用 `runs` 表（增加 `parent_run_id`、`step_key`、`iteration` 字段即可承载子代理运行态），新增 `artifacts` 表（或将其直接作为 `sources` 的结构化子类）。
2. **记忆自动闭环**：任务进入“验收/结束”阶段时，后台记忆提取器优先读取该任务下 `status = READY` 的 `artifacts` 信封与正文，自动带上 `task_id`、文件路径、`sha256` 和 `authority`，无需从冗长对话里二次猜测事实来源。
3. **默认按需启用**：简单单步任务直接由单个 Worker 线性执行，零额外开销；仅当任务需要**并行分支调研/检查**或**“执行 → 校验/审查 → 修复”闭环**时，主控才调用 `dispatch_subagent`。

---

## 7. 落地实施路线（MVP 到按需演进）

### 阶段一：Artifact Store + 单层显式派发（MVP，与主方案阶段 A/B 同步）
* 实现共享工作区原子写入工具（`.tmp` + `sha256` + `rename` + 版本自增）与 SQLite `artifacts` 索引。
* 实现 `dispatch_subagent` 与护栏（固定 `max_depth = 1`、超时、取消级联、断点跳过），支持并行扇出（如同时查接口与查前端代码）。
* 全部状态流转输出结构化 JSONL 审计日志，可按 `task_id` 回放完整执行时序。

### 阶段二：有限闭环模板与外部执行器接入
* 封装高频轻量闭环模板（如 `Coder → Reviewer/Tester → Fix`，默认 `max_iterations = 3`），并在产物上报 `READY` 前增加可选 JSON Schema 校验。
* 通过 Adapter 接入外部强编程执行器（如 Claude Code CLI / Codex CLI）。
* 打通“任务结束 → 读取 `READY` 产物 → 提取长期记忆候选条目”的证据闭环。

### 阶段三：按需演进（不提前建设）
* 仅当未来沉淀出高度固定、多角色复用昂贵中间产物的标准流水线时，再在现有 `Artifact Store` 之上按需叠加**事件触发或轻量依赖撮合层**。由于数据面协议与 SQLite 状态模型保持稳定，演进过程无需推翻重来。
