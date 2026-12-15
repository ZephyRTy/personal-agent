# 个人 Agent Harness 子代理“智能邮差（Broker）”技术方案

## 1. 背景与设计目标

在个人 Agent Harness 中引入多子代理（Sub-Agent）协作时，若采用全量上下文广播或子代理两两硬编码直连，极易导致上下文污染、Token 膨胀、隐式递归死锁及状态难以追踪。

本方案提出一种**受限深度、拉取式、控制面与数据面分离的“智能邮差（Broker）”协调架构**，旨在用最小工程复杂度实现多子代理之间的确定性协作与按需信息共享。

### 核心设计原则（三大约束）
1. **控制面与数据面分离**：邮差仅负责控制面调度与产物元数据（信封）流转；实际产物内容落盘至统一共享工作区，由子代理按协议自行读取与写入。
2. **需求嵌套深度有界**：引入显式需求层级（`depth`）与最大深度阈值（`max_depth`），从机制上杜绝子代理无限嵌套派生前置需求。
3. **严格按登记响应**：邮差不主动向子代理推送或广播任何产物，仅当某子代理显式登记了对应需求单（Demand Ticket）时，才触发撮合与调度。

---

## 2. 总体架构

系统分为 **调度控制层（Postman Broker）**、**子代理执行层（Sub-Agents）** 与 **共享存储层（Workspace & State Store）** 三部分：

```text
+-------------------------------------------------------------------+
|                        Main Orchestrator                          |
|                 (任务初始化 / 顶层目标需求登记 / 异常兜底)            |
+---------------------------------+---------------------------------+
                                  | 登记顶层需求 (depth = 0)
                                  v
+-------------------------------------------------------------------+
|                     Postman Broker (控制面)                        |
|  +-------------------+  +-------------------+  +---------------+  |
|  | 能力注册表 Registry |  | 需求状态机 Engine |  | 熔断与防环 Guard|  |
|  +-------------------+  +-------------------+  +---------------+  |
+--------+-------------------------------------------------+--------+
         | 1. 唤醒执行 / 投递产物引用(URI)                  | 2. 上报 READY 状态
         v                                                 |
+--------+------------------------+       +----------------+--------+
|     Consumer Sub-Agent          |       |    Producer Sub-Agent   |
|  (按 URI 协议只读拉取产物内容)    |       | (原子写入产物至共享工作区)  |
+--------+------------------------+       +----------------+--------+
         | 3. Read Artifact (数据面)                       | 1. Atomic Write
         +-----------------------> [ Shared Workspace ] <--+
```

* **控制面（SQLite / 内存状态机）**：维护 Agent 能力声明、产物信封索引、需求单状态流转及审计日志。
* **数据面（本地文件系统 / 对象存储）**：存放大体积结构化产物（JSON、Markdown、代码补丁等），确保大文本不经过邮差上下文转发。

---

## 3. 核心协议与数据结构

### 3.1 子代理能力登记协议（Agent Capability Manifest）
子代理初始化时向邮差注册静态能力清单，声明其可提供的产物类型及默认前置依赖。

```json
{
  "agent_id": "code_reviewer",
  "version": "1.0.0",
  "provides": [
    {
      "artifact_type": "review_report",
      "schema_version": "1.0",
      "uri_template": "workspace://{task_id}/artifacts/review_report_v{version}.json"
    }
  ],
  "default_needs": [
    {
      "artifact_type": "diff_patch",
      "required": true
    }
  ],
  "max_concurrency": 1,
  "timeout_sec": 120
}
```

### 3.2 数据面存储与原子写入协议（Artifact Storage Protocol）
为防止消费者在收到就绪通知后读到未写完的半成品，所有生产者必须遵守以下写入规范：
1. **路径规范**：`workspace/{task_id}/artifacts/{artifact_type}_v{version}.{ext}`
2. **原子提交（Atomic Commit）**：生产者先写入临时文件 `*.tmp`，计算内容校验和（`sha256`）后执行原子重命名（`rename`），最后向邮差发送 `ARTIFACT_READY` 事件。
3. **只读隔离**：消费者仅拥有目标产物的只读权限，不得原地修改上游产物；如需修订，必须以新版本号产出新产物。

### 3.3 产物信封（Artifact Envelope）
邮差在内部流转及唤醒消费者时传递的轻量级元数据对象：

```json
{
  "task_id": "task_20261215_001",
  "artifact_id": "art_diff_001",
  "artifact_type": "diff_patch",
  "producer_id": "coder_agent",
  "status": "READY",
  "uri": "workspace://task_20261215_001/artifacts/diff_patch_v1.json",
  "checksum": "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  "version": 1,
  "created_at": "2026-12-15T16:25:00Z"
}
```
* `status` 枚举：`WRITING` | `READY` | `CORRUPTED` | `EXPIRED`

### 3.4 需求单协议（Demand Ticket）
子代理或主协调器显式发起的产物获取请求，是邮差执行调度的唯一依据：

```json
{
  "demand_id": "dem_20261215_01",
  "task_id": "task_20261215_001",
  "consumer_id": "code_reviewer",
  "artifact_type": "diff_patch",
  "depth": 1,
  "max_depth": 2,
  "lineage": ["orchestrator", "code_reviewer"],
  "mode": "ONCE",
  "state": "OPEN",
  "idempotency_key": "task_20261215_001:code_reviewer:diff_patch:v1"
}
```
* **`depth` 计算规则**：主协调器发起的初始需求为 `0`；被唤醒的生产者在执行前若需登记前置需求，新需求 `depth = parent_demand.depth + 1`。
* **`mode` 消费模式**：
  * `ONCE`：满足一次并消费完成后即关闭，避免后续重复唤醒。
  * `ON_UPDATE`：记录已消费版本号 `last_consumed_version`，仅当出现 `version > last_consumed_version` 的新就绪产物时再次调度。

---

## 4. 邮差状态机与调度规则

### 4.1 需求单状态机流转

```text
                       +-------------------+
                       |       OPEN        | (已登记，等待 READY 产物)
                       +---+------+----+---+
                           |      |    |
          [命中 READY 产物] |      |    | [depth >= max_depth 或无生产者或成环]
      +--------------------+      |    +--------------------+
      |                           | [无现成产物，派生上游]    |
      v                           v                         v
+-----+-------------+   +---------+---------+     +---------+---------+
|      MATCHED      |   |     RESOLVING     |     |     REJECTED      |
| (锁定信封/入队调度) |   | (上游生产者执行中)  |     | (拒绝登记/触发兜底) |
+-----+-------------+   +---------+---------+     +-------------------+
      |                           |
      | [消费者执行完成]            | [上游产出 READY]
      |                           +-------> (转入 MATCHED)
      |                           |
      | [消费者执行异常]            | [上游失败/超时]
      |         +-----------------+
      v         v
+-----+---------+---+   +-------------------+
|     FULFILLED     |   |      FAILED       |
|  (满足并关闭需求)  |   |   (依赖获取失败)   |
+-------------------+   +-------------------+
```

### 4.2 四条核心调度约束
1. **无登记不响应（Passive Routing）**：当某产物状态变更为 `READY` 时，邮差仅检索当前 `task_id` 下 `state == OPEN` 且 `artifact_type` 匹配的需求单。若无匹配项，仅记录 `UNCLAIMED_ARTIFACT` 审计日志，不唤醒任何子代理。
2. **深度熔断（Depth Guard）**：任何新需求入库前强制校验 `demand.depth <= max_depth`（个人 Harness 推荐默认值 `max_depth = 2`）。越界请求直接返回 `DEPTH_EXCEEDED` 错误，阻止派生链路继续下钻。
3. **调用链防环（Cycle Prevention）**：每次派生上游生产者时，检查目标 `producer_id` 是否已存在于当前 `lineage` 数组中。若存在，立即阻断并标记 `CYCLE_DETECTED`。
4. **幂等单飞（Idempotent Single-Flight）**：同一 `idempotency_key` 处于 `OPEN`、`RESOLVING` 或 `MATCHED` 状态时，忽略重复登记请求，防止并发重入导致重复执行。

---

## 5. 异常处理与兜底矩阵

| 异常代码 | 触发条件 | 邮差即时动作 | 上报与降级兜底策略 |
| :--- | :--- | :--- | :--- |
| `DEPTH_EXCEEDED` | 新登记需求 `depth > max_depth` | 拒绝创建需求单，返回拒绝原因 | 若该依赖 `required: false`，允许请求方跳过继续执行；若 `required: true`，交由主协调器在顶层平铺调度 |
| `CYCLE_DETECTED` | 派生生产者已存在于 `lineage` 路径 | 立即终止该分支，状态置为 `REJECTED` | 记录完整依赖环路日志，中止当前子流程并上报主协调器人工介入 |
| `UNCLAIMED_ARTIFACT` | 产物变为 `READY`，但无任何 `OPEN` 需求匹配 | 保留文件在工作区，不触发调度 | 写入可观测性警告日志；任务结束汇总时提示存在未消费产物，辅助优化流程 |
| `ARTIFACT_IO_ERROR` | 消费者按 `uri` 读取失败或 `checksum` 校验不通过 | 暂停本次消费，将产物标记为 `CORRUPTED` | 触发最多 1 次原生产者重建；重建仍失败则将需求置为 `FAILED` |
| `PRODUCER_FAILED` | `RESOLVING` 期间生产者报错或超出 `timeout_sec` | 关闭对应需求为 `FAILED`，释放并发槽位 | 若存在备用生产者（Fallback）则切换重试一次；否则向消费端返回依赖缺失错误 |
| `MAX_VERSION_CHURN` | `ON_UPDATE` 模式下同一产物版本变更超过上限（如 3 次） | 冻结该 `artifact_type` 的自动重调度 | 强制转入主协调器裁决，防止“生成 -> 审查 -> 再修改”无限震荡 |

---

## 6. 落地实施路线（MVP 到演进）

### 阶段一：最小可行闭环（MVP）
* **存储选型**：使用本地目录作为 Shared Workspace，使用单文件 **SQLite** 存储 `agent_registry`、`artifacts`、`demands` 三张核心表与 `event_logs` 审计表。
* **边界设定**：固定 `max_depth = 1`，仅支持 `ONCE` 模式与单生产者匹配，先跑通“顶层需求 -> 汇总代理 -> 检索/分析代理”的扇出协作链路。
* **可观测性**：所有状态变迁统一输出结构化 JSONL 日志，支持按 `task_id` 与 `demand_id` 还原完整调度时序图。

### 阶段二：契约校验与版本迭代
* 引入 JSON Schema 自动校验：产物上报 `READY` 前自动校验文件结构合法性。
* 开启 `ON_UPDATE` 模式与 `MAX_VERSION_CHURN` 熔断器，支持“编码 -> 自动测试/审查 -> 定向修复”的有限次闭环迭代。

### 阶段三：轻量语义对齐（可选增强）
* 保持核心路由 100% 确定性不变，仅在子代理动态提交非标准 `artifact_type` 需求且精确匹配失败时，引入轻量级分类器将需求映射至最接近的已注册 `artifact_type`（需经规则校验后生效）。