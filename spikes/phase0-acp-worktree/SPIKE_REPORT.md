# Phase 0 技术 Spike 实测报告：AGY + Codex 双官方订阅与审计加固

> 日期：2026-12-15  
> 运行环境：macOS / Node.js v24.14.1（原生 TS 运行，零第三方依赖）  
> 实测执行器：`agy` CLI v1.5.31（官方 Google OAuth · `Google AI Ultra`）＋ `codex-cli` v0.177.4（官方 ChatGPT 订阅）

---

## 一、加固验证全量结果（13/13 严格通过：0 失败 / 0 跳过 / 0 阻塞）

### 1.1 本地确定性与边界加固套件（`npm run verify:local` — 9/9 PASS）

| 编号 | 模式 | 验证项 | 结果 | 关键验证内容 |
| :--- | :---: | :--- | :---: | :--- |
| `F01-1` | `FIXTURE` | Fail-closed 审批选项匹配 | **PASS** | 覆盖乱序选项、缺失 `reject_once`（首项为 `allow` 时严禁误选）、缺失 `allow_once`（不静默提权至 `allow_always`）、空列表，全数安全返回 `cancelled` |
| `F01-2` | `FIXTURE` | `ApprovalLedger` 绑定与防重放 | **PASS** | 审批严格绑定 `(runId, requestId)`，重复消费与跨 Run 迟到回执全部拒绝 |
| `F02-1` | `MOCK` | 进程组终止（含孙子进程清理） | **PASS** | `detached: true` + `kill(-pgid)` 同时终止父进程与长期驻留的孙子进程，无遗留写入者 |
| `F02-2` | `MOCK` | Mock ACP 审批 / 取消 / `stop_confirmed` | **PASS** | 共用 `ApprovalLedger` 验证拒绝与放行；记录 `cancelSent=true` 并确认 `stop_confirmed` |
| `F03-1` | `REAL` | 非 `main` 分支 + 混合改动完整快照 | **PASS** | 从 `feat/checkout` 建任务，同时包含分支 commit / 暂存 / 未暂存 / 未跟踪新文件，单一 `candidateTreeHash` 与 `fullDiff` 完整覆盖并安全合并 |
| `F03-2` | `REAL` | 预览与合并 TOCTOU 防护 + 冲突保留 | **PASS** | 预览后切分支（`target_branch_changed`）、目标脏目录（`target_repo_dirty`）、IDE 改动（`candidate_changed_since_review`）、未确认清理拒绝、合并冲突 `merge --abort` 均保留双方成果零损坏 |
| `F05-1` | `REAL` | 真实 `agy acp --stdio` 官方 OAuth 控制面 | **PASS** | `agy 1.5.31` 认证 `Google AI Ultra`，建会话（20 模型）、切模式/模型、关闭与进程组清理全通 |
| `F05-2` | `REAL` | 真实 `codex` CLI 与 ChatGPT 订阅鉴权 | **PASS** | `codex-cli 0.177.4` 剔除自定义 OpenAI 环境变量后确认为 `Logged in using ChatGPT` |
| `F05-3` | `FIXTURE` | 上游 429 / 502 / 404 日志解析器 | **PASS** | 三类静默重试/配额错误日志特征 100% 命中 |

### 1.2 真实双官方订阅端到端套件（`npm run spike:live` — 4/4 PASS）

| 编号 | 模式 | 执行器 | 耗时 | 实测结果 |
| :--- | :---: | :--- | :---: | :--- |
| `LIVE-1` | `REAL` | `agy/gemini-4-neon-low` | 17.2s | 非 `main` 分支（`feat/phase0`）双 Worktree 并行修改、通过快照哈希校验合并，合并成功后清理（残留 0） |
| `LIVE-2` | `REAL` | `agy/gemini-4-neon-low` | 23.2s | 通过独立 `--cli_dir_name` + `--sandbox` + 共用 `ApprovalLedger` 拦截 2 次真实高危命令（拒绝未写入，允许一次正常写入） |
| `LIVE-3` | `REAL` | `agy/gemini-4-neon-low` | 8.0s | 收到首块流式思考后发 `session/cancel`，**9ms** 内返回 `stopReason=cancelled`，整组进程确认退出 |
| `LIVE-4` | `REAL` | `agy -> codex` | 41.7s | **跨执行器同 Worktree 交接实测**：AGY 写 `src/calc.ts` 并确认进程组停止 → Harness 基于真实目录快照组装独立 Task Brief → Codex（ChatGPT 订阅，17 条 JSONL 事件）接管同一 Worktree 保留前序代码、补写 `test/calc.test.ts` 并通过 `node --test` → Harness 独立复验单测并安全合并 |

---

## 二、已沉淀的可复用核心模块与工程规范

本阶段原型已按审计高风险项完成加固，可直接迁移进 v0.1 `packages/core`：

1. **安全审批门禁（[src/permission.ts](src/permission.ts)）**：
   * `selectPermissionOption()` 严格 Fail-closed；`ApprovalLedger` 强绑定 `(runId, requestId)` 杜绝错选、提权和过期回执。
2. **双官方订阅免干扰隔离调用（[src/acp-client.ts](src/acp-client.ts)、[src/codex-client.ts](src/codex-client.ts)）**：
   * **AGY**：剔除 `GEMINI_API_KEY` / `GOOGLE_GEMINI_BASE_URL` + `--settings '{"modelProvider":""}'` + 独立 `--cli_dir_name` 落盘 `toolPermission: "request-review"` + `--sandbox` + `authenticate("oauth-personal")` + `--log-file` 增量限流监测。
   * **Codex**：剔除 `OPENAI_API_KEY` / `OPENAI_BASE_URL` + `codex exec --json --ignore-user-config -s workspace-write` 复用官方 ChatGPT 订阅。
   * **两阶段确认停止（`confirmStop`）**：所有执行器均以独立进程组（`detached: true`）启动，通过 `kill(-pgid)` 清理整棵进程树并轮询 `ESRCH` 后才允许释放 Worktree 写锁或触发交接。
3. **预览与合并强绑定（[src/worktree.ts](src/worktree.ts)）**：
   * 建任务时记录 `(targetBranch, baseCommit)`；通过临时 `GIT_INDEX_FILE` 计算不可变 `candidateTreeHash` 与完整 `fullDiff`（无副作用、覆盖提交+暂存+未暂存+新文件）；合并前强校验三不变式，失败保留现场，成功或显式 `forceDiscard` 方可清理。
4. **诚实结构化报告（[src/reporter.ts](src/reporter.ts)）**：
   * 严格区分 `REAL / MOCK / FIXTURE` 与 `PASS / FAIL / SKIPPED / BLOCKED`，在沙箱受限环境下如实标记 `SKIPPED` 而不伪装通过。

*(注：反向交接 `codex -> agy` 及 Codex App Server 双工审批回调将在 v0.1 接入 `CodexAdapter` 完整版时按同一套验收标准单独补齐真机实测证据。)*

---

## 三、复跑命令

```bash
cd spikes/phase0-acp-worktree

# 1. 本地加固验证（F01/F02/F03/F05 + AGY/Codex 鉴权与控制面）
npm run verify:local

# 2. 真实双官方订阅端到端验证（含 AGY -> Codex 同 Worktree 交接）
npm run spike:live
```
