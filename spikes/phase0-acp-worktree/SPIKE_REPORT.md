# Phase 0 技术 Spike 实测报告：`agy acp` 官方订阅 + Git Worktree 并行调度

> 日期：2026-12-15  
> 运行环境：macOS / Node.js v24.14.1（原生 TS 运行，零第三方依赖）/ `agy` CLI v1.5.31 / 官方 Google OAuth 订阅（`Google AI Ultra`）

---

## 一、全量实测结论（4/4 真实端到端 + 4/4 本地确定性验证全绿）

| 场景 | 验证目标 | 实测结果 | 关键实测指标 |
| :--- | :--- | :---: | :--- |
| **Live 1：双 Worktree 并行流式执行与合并** | 同一 Git 仓库并行起 2 个 `agy acp` 进程写不同文件，收结构化流 + Diff + 合并回 `main` + 清理 | **PASS** | 2 个任务并发共 **14.07s** 完成；收到完整 `agent_thought_chunk` / `tool_call` / `agent_message_chunk` / `usage_update` 及逐轮 `usage`；合并无冲突，残留 Worktree 为 0 |
| **Live 2：权限拦截门禁（拒绝 + 允许一次）** | 隔离配置域 + `--sandbox` 拦截高危命令回调 `session/request_permission` | **PASS** | 拒绝时 `denied_marker.txt` 未创建；允许一次后 `approved_marker.txt` 正常写入 `"approved"` |
| **Live 3：协作取消与零僵尸进程** | 收到首个流式思考块后发 `session/cancel`，随后销毁子进程 | **PASS** | `stopReason=cancelled`，取消延迟仅 **35ms**；`stop()` 后子进程彻底退出（0 僵尸） |
| **Live 4：跨进程会话恢复（重启续跑）** | 进程 1 写入检查点后退出，进程 2 用 `session/load` 恢复上下文 | **PASS** | 新进程精确复述前序检查点口令 `HARNESS_CHECKPOINT_7749`，证实重启接续可行 |
| **Local 1~4：确定性本地验证** | 含 **Git 合并冲突安全 `merge --abort` 兜底**、Mock ACP 闭环、真实 `agy` 控制面与日志诊断解析器 | **PASS** | 冲突分支安全中止不污染 `main`；429/502/404 日志特征解析 100% 命中 |

---

## 二、实测踩出并解决的 5 个关键工程发现（直接沉淀为 v0.1 架构规范）

### 1. 官方订阅免干扰隔离调用法（核心配方）
若宿主机终端环境变量里配了 `GEMINI_API_KEY` / `GOOGLE_GEMINI_BASE_URL`，或全局 `~/.gemini/antigravity-cli/settings.json` 配了自定义 `modelProvider: "gemini"` 与 `toolPermission: "always-proceed"`，直接拉起 `agy` 会被劫持到自定义网关并绕过审批！

**已验证的最佳实践（完全不修改用户全局配置）：**
1. 子进程 `env` 剔除 `GEMINI_API_KEY`、`GOOGLE_GEMINI_BASE_URL`、`GOOGLE_API_KEY`；
2. 启动参数传入 `--settings '{"modelProvider":""}'` + `--cli_dir_name personal-agent-harness`（在 `~/.gemini/antigravity-cli/personal-agent-harness/settings.json` 中独立写入 Harness 自己的 `toolPermission: "request-review"` 与 `allowNonWorkspaceAccess: false`）+ `--sandbox`；
3. ACP 握手后立即调用 `authenticate({ methodId: "oauth-personal" })`，自动复用本机已登录的官方 Google OAuth 订阅凭据，并返回订阅等级（`Google AI Ultra`）。
4. 配额查询同样执行 `agy --settings '{"modelProvider":""}' usage`（带清洁 `env`），可实时读取 5 小时 / 周剩余额度百分比与重置时间。

### 2. `agy acp` 原生能力远超预期，省去大量胶水代码
* **原生生命周期**：支持 `session/new`、`session/load`、`session/resume`、`session/close`、`session/list`、`session/fork`、`additionalDirectories`。
* **原生记忆注入点**：`_meta.antigravity.systemPrompt.append: true` 可供 v0.2 直接注入项目规范与长期记忆。
* **原生用量与动态配置**：`session/new` 动态返回全部可用模型（25 档）、模式（`default`/`accept-edits`/`plan`）与 `configOptions`；每次 `session/prompt` 返回精确 `usage`（含 `inputTokens`/`outputTokens`/`cachedReadTokens`/`thoughtTokens`），直接驱动桌面端消耗观测面板。

### 3. 上游限流 / 错误重试静默隐藏在 `--log-file` 中
当模型后端出现 429 限流或 502 配额耗尽时，`agy` 会静默指数退避重试，stdout 期间无事件推送。因此 v0.1 的 `AgyAdapter` 必须为每个执行实例传 `--log-file` 并实时增量解析，一旦捕获 429/502 立即将桌面任务卡标黄并提示“限流重试中 / 一键切换备用执行器”。

### 4. Git Worktree 预览新建文件与合并冲突兜底
* 展示 Diff 前执行 `git add -N .`（intent-to-add），让外部 Agent 新建的未跟踪文件也能完整呈现在标准 `git diff` 中；
* 一键合并前强制校验主分支干净；若 `git merge` 冲突立即 `git merge --abort`，保证主分支零损坏并提示用户在 IDE 解决或让执行器 rebase。

### 5. `toolPermission` 必须用独立 `--cli_dir_name` 才能可靠生效
实测发现顶层 `--settings` 虽可覆盖 `modelProvider`，但 `agy acp` 的工具审批策略会读取对应 CLI 目录的 `settings.json`；使用 `--cli_dir_name` 指向 Harness 专属配置目录配合 `--sandbox`，才能 100% 稳定拦截越界/高危命令并触发 `session/request_permission`。

---

## 三、复跑命令

```bash
cd spikes/phase0-acp-worktree

# 1. 确定性本地验证（无需消耗 LLM 额度，验证 Worktree 冲突兜底 + 协议控制面 + 日志解析）
npm run verify:local

# 2. 真实官方 OAuth 订阅端到端验证（4 个全量实测场景）
npm run spike:live
# 可指定模型，例如：
# SPIKE_MODEL=gemini-3.8-flash-low npm run spike:live
```
