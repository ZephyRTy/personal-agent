import {deliveryReport} from "../runtime/delivery-report.ts";
import { currentReview } from "../router/acceptance.ts";
import {preview} from "../worktree/baseline.ts";
import { readProjectWorkspaceDiff } from "../worktree/workspace-diff.ts";
import {BootTagSchema} from "@personal-agent/shared"
import {batchReport,preflight} from "../runtime/quality.ts"
import {appendManualCheck,type Plan} from "../router/acceptance.ts"
import {costReport,setBudget} from "../runtime/cost.ts";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import {
  AppendTaskInputSchema,
  ApplyTaskInputSchema,
  ConfirmDiscardInputSchema,
  CreateProjectInputSchema,
  HandoffTaskInputSchema,
  MergeTaskInputSchema,
  RecheckStopInputSchema,
  ResolveApprovalInputSchema,
  SubmitCommandInputSchema,
  UpdateProjectInputSchema,
  UpdateTaskPolicyInputSchema,
  VerifyTaskInputSchema,
  type WsServerMessage,
} from "@personal-agent/shared";
import { DirectLlmAdapter } from "../executors/direct-llm.ts";
import { CommandRouter } from "../router/command-router.ts";
import { TaskRuntimeEngine } from "../runtime/engine.ts";
import { computeCoreFingerprint } from "../utils/fingerprint.ts";

const UpdateExecutorInputSchema = z.object({
  enabled: z.boolean().optional(),
  maxConcurrency: z.number().int().positive().max(8).optional(),
  defaultModel: z.string().nullable().optional(),
  config: z.record(z.unknown()).optional(),
});

const OpenIdeInputSchema = z.object({
  ide: z.enum(["cursor", "vscode", "antigravity", "zed", "finder"]).default("cursor"),
});

const TerminalExecInputSchema = z.object({
  command: z.string().min(1),
});

function launchIde(ide: "cursor" | "vscode" | "antigravity" | "zed" | "finder", targetPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const map: Record<string, [string, string[]]> = {
      cursor: ["open", ["-a", "Cursor", targetPath]],
      vscode: ["open", ["-a", "Visual Studio Code", targetPath]],
      antigravity: ["open", ["-a", "Antigravity", targetPath]],
      zed: ["open", ["-a", "Zed", targetPath]],
      finder: ["open", [targetPath]],
    };
    const [bin, args] = map[ide] ?? map.finder;
    const child = spawn(bin, args, { detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.unref();
    resolve();
  });
}

export interface CoreDaemonServerOptions {
  runtime: TaskRuntimeEngine;
  router: CommandRouter;
  dataDir?: string;
  host?: string;
  port?: number;
  authToken?: string;
  fingerprint?: string;
  onShutdownRequested?: () => Promise<void> | void;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(raw),
  });
  res.end(raw);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size=0;
  for await (const chunk of req) {
    size+=Buffer.byteLength(chunk);
    if(size>12*1024*1024) throw Error("请求过大，附件合计最多 8 MB");
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

export class CoreDaemonServer {
  public readonly authToken: string;
  public readonly fingerprint: string;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly dataDir?: string;
  private readonly runtime: TaskRuntimeEngine;
  private readonly router: CommandRouter;
  private readonly onShutdownRequested?: () => Promise<void> | void;
  private httpServer: Server | null = null;
  private wss: WebSocketServer | null = null;
  private clients = new Set<WebSocket>();
  private unsubEvents: (() => void) | null = null;
  private unsubStreams: (() => void) | null = null;
  private boundPort = 0;
  private ready = false;

  constructor(opts: CoreDaemonServerOptions) {
    this.runtime = opts.runtime;
    this.router = opts.router;
    this.dataDir = opts.dataDir;
    this.host = opts.host ?? "127.0.0.1";
    this.requestedPort = opts.port ?? 0;
    this.authToken = opts.authToken ?? randomBytes(24).toString("hex");
    this.fingerprint = opts.fingerprint ?? computeCoreFingerprint();
    this.onShutdownRequested = opts.onShutdownRequested;
  }

  get port(): number {
    return this.boundPort;
  }

  get baseUrl(): string {
    return `http://${this.host}:${this.boundPort}`;
  }

  get wsUrl(): string {
    return `ws://${this.host}:${this.boundPort}/ws`;
  }

  async start(opts?: {
    existingHttpServer?: Server;
    onListeningBeforeReady?: () => void | Promise<void>;
  }): Promise<void> {
    this.ready = false;
    const requestHandler = (req: IncomingMessage, res: ServerResponse) => {
      this.handleHttp(req, res).catch((err) => {
        sendJson(res, 500, { error: err?.message ?? String(err) });
      });
    };

    if (opts?.existingHttpServer) {
      this.httpServer = opts.existingHttpServer;
      this.httpServer.removeAllListeners("request");
      this.httpServer.on("request", requestHandler);
      const addr = this.httpServer.address();
      this.boundPort = typeof addr === "object" && addr ? addr.port : this.requestedPort;
    } else {
      this.httpServer = createServer(requestHandler);
    }

    this.wss = new WebSocketServer({ noServer: true });

    this.httpServer.removeAllListeners("upgrade");
    this.httpServer.on("upgrade", (req, socket, head) => {
      if (!this.ready) {
        socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
        socket.destroy();
        return;
      }
      const url = new URL(req.url ?? "/", `http://${this.host}`);
      if (url.pathname !== "/ws") {
        socket.destroy();
        return;
      }
      const token = url.searchParams.get("token") ?? req.headers.authorization?.replace(/^Bearer\s+/i, "");
      if (token !== this.authToken) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }

      this.wss!.handleUpgrade(req, socket, head, (ws) => {
        this.clients.add(ws);
        ws.on("close", () => this.clients.delete(ws));

        // T04 + WP-07 (F1): Paginate ALL missed events after `afterSeq` and report ONLY the last delivered seq
        const afterSeqParam = Number(url.searchParams.get("afterSeq") ?? "0");
        let cursor = Number.isFinite(afterSeqParam) && afterSeqParam >= 0 ? afterSeqParam : 0;
        // A new desktop renderer loads the full HTTP state at replay_complete.
        // Only opt-in cold starts can skip the historic event stream.
        if(cursor===0 && url.searchParams.get("initialSnapshot")==="1"){
          this.sendWs(ws,{type:"replay_complete",lastSeq:this.runtime.store.getLatestSeq()});
          return;
        }
        const PAGE_SIZE = 500;
        while (ws.readyState === ws.OPEN) {
          const page = this.runtime.store.listEventsAfterSeq(cursor, PAGE_SIZE);
          if (page.length === 0) break;
          for (const ev of page) {
            this.sendWs(ws, { type: "event", event: ev });
            cursor = ev.seq;
          }
          if (page.length < PAGE_SIZE) break;
        }
        this.sendWs(ws, {
          type: "replay_complete",
          lastSeq: cursor,
        });
      });
    });

    this.unsubEvents = this.runtime.store.onEvent((event) => {
      this.broadcast({ type: "event", event });
    });

    this.unsubStreams = this.runtime.onStreamDelta((delta) => {
      this.broadcast({
        type: "stream_delta",
        taskId: delta.taskId,
        runId: delta.runId,
        channel: delta.channel,
        data: delta.data,
        timestamp: delta.timestamp,
      });
    });

    if (!opts?.existingHttpServer) {
      await new Promise<void>((resolve, reject) => {
        this.httpServer!.once("error", reject);
        this.httpServer!.listen(this.requestedPort, this.host, () => {
          const addr = this.httpServer!.address();
          this.boundPort = typeof addr === "object" && addr ? addr.port : this.requestedPort;
          resolve();
        });
      });
    }

    try {
      await opts?.onListeningBeforeReady?.();
      this.ready = true;
      // WP-07 (F2): Persist current daemon identity so clients can verify & refresh credentials if daemon restarts on same port
      if (this.dataDir) {
        try {
          mkdirSync(this.dataDir, { recursive: true });
          writeFileSync(
            join(this.dataDir, "daemon.json"),
            JSON.stringify(
              {
                pid: process.pid,
                baseUrl: this.baseUrl,
                wsUrl: this.wsUrl,
                authToken: this.authToken,
                fingerprint: this.fingerprint,
                startedAt: new Date().toISOString(),
              },
              null,
              2
            ),
            { mode: 0o600 }
          );
        } catch {
          // non-fatal for read-only test harnesses
        }
      }
    } catch (err) {
      await this.stop().catch(() => undefined);
      throw err;
    }
  }

  private sendWs(ws: WebSocket, msg: WsServerMessage): void {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  private broadcast(msg: WsServerMessage): void {
    const raw = JSON.stringify(msg);
    for (const ws of this.clients) {
      if (ws.readyState === ws.OPEN) {
        ws.send(raw);
      }
    }
  }

  private isAuthorized(req: IncomingMessage): boolean {
    const header = req.headers.authorization;
    return header === `Bearer ${this.authToken}`;
  }

  private setCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
    const origin = req.headers.origin;
    if (origin && (origin.startsWith("http://127.0.0.1:") || origin.startsWith("http://localhost:"))) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.setCorsHeaders(req, res);
    const url = new URL(req.url ?? "/", `http://${this.host}`);
    const method = req.method ?? "GET";
    const path = url.pathname;

    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (!this.ready) {
      sendJson(res, 503, { error: "Core Daemon is starting up; retry shortly." });
      return;
    }

    if (method === "GET" && path === "/health") {
      sendJson(res, 200, {
        ok: true,
        latestSeq: this.runtime.store.getLatestSeq(),
        fingerprint: this.fingerprint,
        activeRunCount: this.runtime.getActiveRunCount(),
      });
      return;
    }

    if (!this.isAuthorized(req)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    try {
      // System graceful shutdown (used by Electron to replace a stale idle daemon automatically)
      if (method === "POST" && path === "/api/system/shutdown") {
        const body = (await readJsonBody(req)) as { force?: boolean };
        const activeCount = this.runtime.getActiveRunCount();
        if (activeCount > 0 && !body?.force) {
          sendJson(res, 409, {
            error: `Daemon has ${activeCount} active run(s); refusing auto-restart`,
            activeRunCount: activeCount,
          });
          return;
        }
        sendJson(res, 200, { shuttingDown: true });
        if (this.onShutdownRequested) {
          setTimeout(() => void this.onShutdownRequested?.(), 50);
        }
        return;
      }
      if(method==="POST" && path==="/api/baseline"){
        const {projectId,ref}=z.object({projectId:z.string(),ref:z.string().min(1).max(256)}).parse(await readJsonBody(req));
        const p=this.runtime.store.getProject(projectId);
        if(!p?.isGitRepo)throw Error("项目不可用");
        sendJson(res,200,preview(p.rootPath,ref));return;
      }
      // Projects
      if (method === "GET" && path === "/api/projects") {
        sendJson(res, 200, { projects: this.runtime.store.listProjects().map(p=>p.isGitRepo && p.directAuthorized ?
          {...p,currentBranch:this.runtime.worktrees.getCurrentBranchOrNull(p.rootPath)} : p) });
        return;
      }
      if (method === "POST" && path === "/api/projects") {
        const body = CreateProjectInputSchema.parse(await readJsonBody(req));
        const project = this.runtime.registerProject(body);
        sendJson(res, 201, { project });
        return;
      }
      const projDiff = path.match(/^\/api\/projects\/([^/]+)\/diff$/);
      if (method === "GET" && projDiff) {
        const project = this.runtime.store.getProject(projDiff[1]);
        if (!project) {
          sendJson(res, 404, { error: "Project not found" });
          return;
        }
        sendJson(res, 200, readProjectWorkspaceDiff(project.rootPath, project.isGitRepo));
        return;
      }
      const projOpenIde = path.match(/^\/api\/projects\/([^/]+)\/open-ide$/);
      if (method === "POST" && projOpenIde) {
        const project = this.runtime.store.getProject(projOpenIde[1]);
        if (!project) {
          sendJson(res, 404, { error: "Project not found" });
          return;
        }
        if (!existsSync(project.rootPath)) {
          sendJson(res, 400, { error: "Project directory does not exist" });
          return;
        }
        const body = OpenIdeInputSchema.parse(await readJsonBody(req));
        await launchIde(body.ide, project.rootPath);
        sendJson(res, 200, { opened: true, ide: body.ide, path: project.rootPath });
        return;
      }
      const projItem = path.match(/^\/api\/projects\/([^/]+)$/);
      if (method === "PATCH" && projItem) {
        const body = UpdateProjectInputSchema.parse(await readJsonBody(req));
        const project = this.runtime.updateProject(projItem[1], body);
        sendJson(res, project ? 200 : 404, project ? { project } : { error: "Project not found" });
        return;
      }
      if (method === "DELETE" && projItem) {
        const deleted = this.runtime.deleteProject(projItem[1]);
        sendJson(res, deleted ? 200 : 404, { deleted });
        return;
      }

      // Executors
      if (method === "GET" && path === "/api/executors") {
        sendJson(res, 200, { executors: this.runtime.store.listExecutorConfigs() });
        return;
      }
      const refreshModels = path.match(/^\/api\/executors\/([^/]+)\/models\/refresh$/);
      if (method === "POST" && refreshModels) {
        const out = await this.runtime.refreshExecutorModels(refreshModels[1]);
        sendJson(res, 200, out);
        return;
      }
      const healthExec = path.match(/^\/api\/executors\/([^/]+)\/health$/);
      if (method === "POST" && healthExec) {
        const adapter = this.runtime.registry.get(healthExec[1]);
        if (!adapter) {
          sendJson(res, 404, { error: `Unknown executor: ${healthExec[1]}` });
          return;
        }
        const health = await adapter.checkHealth();
        sendJson(res, 200, { health, capabilities: adapter.capabilities });
        return;
      }
      const patchExec = path.match(/^\/api\/executors\/([^/]+)$/);
      if (method === "PATCH" && patchExec) {
        const current = this.runtime.store.getExecutorConfig(patchExec[1]);
        if (!current) {
          sendJson(res, 404, { error: `Unknown executor: ${patchExec[1]}` });
          return;
        }
        const body = UpdateExecutorInputSchema.parse(await readJsonBody(req));
        const mergedConfig = body.config ? { ...current.config, ...body.config } : current.config;
        if (current.executorId === "direct-llm" &&
            (mergedConfig.baseUrl !== current.config.baseUrl || mergedConfig.apiKey !== current.config.apiKey)) {
          delete mergedConfig.modelCatalog;
        }
        const updated = this.runtime.store.upsertExecutorConfig({
          executorId: current.executorId,
          displayName: current.displayName,
          enabled: body.enabled ?? current.enabled,
          maxConcurrency: body.maxConcurrency ?? current.maxConcurrency,
          defaultModel: body.defaultModel !== undefined ? body.defaultModel : current.defaultModel,
          config: mergedConfig,
          capabilities: current.capabilities,
        });
        // Sync live DirectLlmAdapter settings immediately without requiring restart
        if (updated.executorId === "direct-llm") {
          const adapter = this.runtime.registry.get("direct-llm");
          if (adapter instanceof DirectLlmAdapter) {
            adapter.updateConfig({
              apiKey: typeof mergedConfig.apiKey === "string" ? mergedConfig.apiKey : undefined,
              baseUrl: typeof mergedConfig.baseUrl === "string" ? mergedConfig.baseUrl : undefined,
              defaultModel: updated.defaultModel ?? undefined,
            });
          }
        }
        sendJson(res, 200, { executor: updated });
        return;
      }

      // Artifact content (Diff patch / Handoff brief / Reports)
      const artifactContent = path.match(/^\/api\/artifacts\/([^/]+)\/content$/);
      if (method === "GET" && artifactContent) {
        const art = this.runtime.store.getArtifact(artifactContent[1]);
        if (!art || !existsSync(art.filePath)) {
          sendJson(res, 404, { error: "Artifact not found" });
          return;
        }
        const content = readFileSync(art.filePath, "utf8");
        if (art.artifactType === "analysis_report" &&
            createHash("sha256").update(content).digest("hex") !== art.sha256) {
          sendJson(res, 409, { error:"报告校验失败" });
          return;
        }
        sendJson(res, 200, { artifact: art, content });
        return;
      }

      // Super Assistant Persistent Messages
      if (method === "GET" && path === "/api/assistant/messages") {
        const pidParam = url.searchParams.get("projectId");
        const projectId = pidParam === null ? undefined : pidParam === "all" ? null : pidParam;
        sendJson(res, 200, { messages: this.runtime.store.listAssistantMessages({ projectId }) });
        return;
      }
      if (method === "DELETE" && path === "/api/assistant/messages") {
        const pidParam = url.searchParams.get("projectId");
        const projectId = pidParam === null ? undefined : pidParam === "all" ? null : pidParam;
        const deleted = this.runtime.store.clearAssistantMessages(projectId);
        // CR-06: Synchronously clear in-memory router history & bump epoch
        this.router.clearScopeHistory(projectId);
        sendJson(res, 200, { deleted });
        return;
      }

      if (method === "POST" && path === "/api/assistant/cancel-preview") {
        const {key} = z.object({key:z.string().min(1)}).parse(await readJsonBody(req));
        sendJson(res,200,{cancelled:this.router.cancelPreview(key)});
        return;
      }
      if (method === "POST" && path === "/api/assistant/stop") {
        const { key } = z.object({ key: z.string().min(1) }).parse(await readJsonBody(req));
        sendJson(res, 200, { stopped: this.router.cancelAssistant(key) });
        return;
      }

      // Commands (Single Entry Command Center)
      if (method === "POST" && path === "/api/commands") {
        const body = SubmitCommandInputSchema.parse(await readJsonBody(req));
        const scopePid = body.projectId ?? null;
        const beforeEpoch = this.router.getScopeEpochForProject(scopePid);
        const result = await this.router.handleCommand(body);
        // CR-06: Skip writing back to SQLite if the user cleared this scope while this command was in flight
        if (
          body.source === "assistant" &&
          result.action !== "context_preview" &&
          !result.deduplicated &&
          this.router.getScopeEpochForProject(scopePid) === beforeEpoch
        ) {
          this.runtime.store.appendAssistantMessage({
            id: body.idempotencyKey,
            projectId: scopePid,
            scopeLabel: body.scopeLabel ?? (body.projectId ? "当前项目" : "全部项目"),
            inputText: body.text,
            fileNames:body.attachments?.map(f=>f.name),
            result,
          });
        }
        sendJson(res, 200, result);
        return;
      }

      // Tasks
      if (method === "GET" && path === "/api/tasks") {
        sendJson(res, 200, {tasks:this.runtime.dashboardTasks()});
        return;
      }
      const receipt = path.match(/^\/api\/tasks\/([^/]+)\/receipt$/);
      if (method === "POST" && receipt) {
        const body = (await readJsonBody(req)) as { item: string; requeue: boolean };
        if (typeof body.item !== "string" || typeof body.requeue !== "boolean")
          throw Error("缺少补充 ID 或对账结论");
        this.runtime.store.reconcile(receipt[1], body.item, body.requeue);
        sendJson(res, 200, { ok: true });
        return;
      }
      const review = path.match(/^\/api\/tasks\/([^/]+)\/shadow-review$/);
      if (method === "POST" && review) {
        sendJson(res, 200, await this.router.reviewDelivery(review[1]));
        return;
      }
      const shadow = path.match(/^\/api\/tasks\/([^/]+)\/shadow$/);
      if (method === "PATCH" && shadow) {
        const body = (await readJsonBody(req)) as { enabled?: boolean };
        if (typeof body.enabled !== "boolean") throw Error("缺少监督开关");
        this.runtime.shadow.toggle(shadow[1], body.enabled);
        sendJson(res, 200, { enabled: body.enabled });
        return;
      }
      const kernel = path.match(/^\/api\/tasks\/([^/]+)\/kernel$/);
      if (method === "PATCH" && kernel) {
        const body = (await readJsonBody(req)) as { enabled?: boolean };
        if (typeof body.enabled !== "boolean") throw Error("缺少开关");
        this.runtime.switchKernel(kernel[1], body.enabled);
        sendJson(res, 200, { enabled: body.enabled });
        return;
      }
      const taskPolicy = path.match(/^\/api\/tasks\/([^/]+)\/policy$/);
      if (method === "PATCH" && taskPolicy) {
        const body = UpdateTaskPolicyInputSchema.parse(await readJsonBody(req));
        const out = await this.runtime.changeTaskApprovalPolicy(taskPolicy[1], body.approvalPolicy, body.applyMode);
        sendJson(res, 200, out);
        return;
      }
      const taskAllowPatterns = path.match(/^\/api\/tasks\/([^/]+)\/allow-patterns$/);
      if (method === "DELETE" && taskAllowPatterns) {
        const pattern = url.searchParams.get("pattern") ?? undefined;
        const patterns = this.runtime.revokeTaskAllowPatterns(taskAllowPatterns[1], pattern);
        sendJson(res, 200, { taskAllowPatterns: patterns });
        return;
      }
      const taskHandoffPreview = path.match(/^\/api\/tasks\/([^/]+)\/handoff-preview$/);
      if (method === "GET" && taskHandoffPreview) {
        const targetExecutorId = url.searchParams.get("executorId") ?? undefined;
        const preview = this.runtime.previewHandoffBrief(taskHandoffPreview[1], { targetExecutorId });
        sendJson(res, 200, { preview });
        return;
      }
      const taskUndelivered = path.match(/^\/api\/tasks\/([^/]+)\/undelivered$/);
      if (method === "GET" && taskUndelivered) {
        const task = this.runtime.store.getTask(taskUndelivered[1]);
        if (!task) {
          sendJson(res, 404, { error: "Task not found" });
          return;
        }
        sendJson(res, 200, { undelivered: this.runtime.inspectTaskUndelivered(task.id) });
        return;
      }
      const taskDetail = path.match(/^\/api\/tasks\/([^/]+)$/);
      if (method === "GET" && taskDetail) {
        const task = this.runtime.store.getTask(taskDetail[1]);
        if (!task) {
          sendJson(res, 404, { error: "Task not found" });
          return;
        }
        const cost=costReport(this.runtime.store,task.id);
        const independentReview=currentReview(this.runtime,task.id);
        const progress=this.runtime.progress(task);
        sendJson(res, 200, {
          task:{...task,progress},
          deliveryReport:deliveryReport(this.runtime,task,cost,independentReview,progress.verification),
          preflight:this.runtime.store.meta(task.id,"preflight"),
          bootTag:this.runtime.store.meta(task.id,"bootTag"),
          plan:this.runtime.store.meta<Plan>(task.id,"qaPlan"),
          requirementVersion:this.runtime.store.coordination(task.id).requirements,
          repair:publicRepair(this.runtime.store.meta(task.id,"repair")),
          hasRestartCheck: this.runtime.hasRestartCheck(task),
          independentReview,
          runs: this.runtime.dialogueRuns(task.id),
          idlePrompt: this.runtime.getIdlePrompt(task.id),
          approvals: this.runtime.store.listApprovals(task.id),
          snapshots: this.runtime.store.listReviewSnapshots(task.id),
          artifacts: this.runtime.store.listArtifacts(task.id),
          events: this.runtime.store.listEventsByTask(task.id),
          hasPreviousBase:!!this.runtime.store.meta<unknown[]>(task.id,"previousBases")?.length,
          cost,
          acceptances:this.runtime.store.meta(task.id,"acceptances"),
          parent:this.runtime.store.meta(task.id,"parent"),
          children:this.runtime.store.linked(task.id),
          initialRouteDecision: this.runtime.store.getInitialRouteDecision(task.id),
          unknownReceipts:this.runtime.store.receipts(task.id).filter(r=>r.state==="未知"),
          queuedSupplements: this.runtime.getQueuedSupplements(task.id),
          undelivered: this.runtime.inspectTaskUndelivered(task.id),
          recoveryInfo: this.runtime.getTaskRecoveryInfo(task.id),
          taskAllowPatterns: this.runtime.getTaskAllowPatterns(task.id),
          attachments: this.runtime.store.taskFiles(task.id,"all"),
          directChanges: this.runtime.directChanges(task.id),
          snapshotStale: this.runtime.isLatestSnapshotStale(task.id),
        });
        return;
      }
      if (method === "DELETE" && taskDetail) {
        const body = ConfirmDiscardInputSchema.parse(await readJsonBody(req));
        const confirmDiscard =
          body.confirmDiscard === true || url.searchParams.get("confirmDiscard") === "true";
        const deleted = this.runtime.deleteTask(taskDetail[1], { confirmDiscard });
        sendJson(res, deleted ? 200 : 404, { deleted });
        return;
      }

      const taskAction = path.match(
        /^\/api\/tasks\/([^/]+)\/(quality|baseline|accept-round|restore|budget|idle-decision|discard-drafts|undo-direct|pause|resume|cancel|handoff|append|snapshot|verify|apply|merge|complete|discard|open-ide|terminal-exec|recheck-stop)$/
      );
      if (method === "POST" && taskAction) {
        const [, taskId, action] = taskAction;
        if (action === "quality") {
          const store = this.runtime.store;
          if (!store.getTask(taskId)) throw Error("任务不存在");
          const b = z
            .discriminatedUnion("kind", [
              z.object({ kind: z.literal("preflight") }),
              z.object({ kind: z.literal("manual"), extra: z.string().trim().min(1).max(500) }),
              z.object({ kind: z.literal("plan"), extra: z.string().max(500) }),
              z.object({ kind: z.literal("repair"), confirm: z.literal(true), command:z.enum(["npm run test","npm run test:restart","npm run test:delivery","npm run test:ui"]).optional() }),
              z.object({ kind: z.literal("tag"), tag: BootTagSchema.nullable() }),
              z.object({ kind: z.literal("batch") }),
            ])
            .parse(await readJsonBody(req));
          if (b.kind === "tag") store.saveMeta(taskId, "bootTag", b.tag);
          const tag = store.meta<z.infer<typeof BootTagSchema>>(taskId, "bootTag");
          const result =
            b.kind === "preflight"
              ? preflight(store, taskId, "手动复查")
              : b.kind === "manual"
                ? appendManualCheck(this.runtime, taskId, b.extra)
                : b.kind === "plan"
                  ? await this.router.planDelivery(taskId, b.extra)
                  : b.kind === "repair"
                    ? await this.runtime.checkWithRepair(taskId,b.command)
                    : tag
                      ? batchReport(store, tag.batch)
                      : {};
          sendJson(res, 200, result);
          return;
        }
        if(action==="baseline"){
          const selection=z.union([z.literal("rollback"),z.object({ref:z.string(),digest:z.string().length(64)})]).parse(await readJsonBody(req));
          this.runtime.updateBaseline(taskId,selection);
          sendJson(res,200,{ok:true});return;
        }
        if(action==="accept-round"){
          const {runId}=z.object({runId:z.string().min(1)}).parse(await readJsonBody(req));
          sendJson(res,200,{task:this.runtime.acceptTask(taskId,runId)});return;
        }
        if(action==="restore"){
          sendJson(res,200,{task:this.runtime.restoreTask(taskId)});return;
        }
        if(action==="budget"){
          const {limit,project}=z.object({project:z.boolean().optional(),limit:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)}).parse(await readJsonBody(req));
          setBudget(this.runtime.store,taskId,limit,project);
          sendJson(res,200,{ok:true});return;
        }
        if (action === "idle-decision") {
          const { id, runId, decision } = z.object({
            id: z.string().min(1), runId: z.string().min(1), decision: z.enum(["continue", "pause"]),
          }).parse(await readJsonBody(req));
          const accepted = await this.runtime.resolveIdlePrompt(taskId, id, runId, decision);
          sendJson(res, 200, { accepted });
          return;
        }
        if (action === "discard-drafts") {
          const {version} = z.object({version: z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(await readJsonBody(req));
          this.runtime.discardDirectDrafts(taskId, version);
          sendJson(res, 200, {ok:true});
          return;
        }
        if (action === "undo-direct") {
          this.runtime.undoDirect(taskId);
          sendJson(res,200,{ok:true});
          return;
        }
        if (action === "recheck-stop") {
          const body = RecheckStopInputSchema.parse(await readJsonBody(req));
          const out = this.runtime.recheckUnconfirmedStop(taskId, undefined, {
            forceManualConfirm: body.forceManualConfirm === true,
          });
          sendJson(res, 200, out);
          return;
        }
        if (action === "open-ide") {
          const task = this.runtime.store.getTask(taskId);
          if (!task) {
            sendJson(res, 404, { error: "Task not found" });
            return;
          }
          const project = task.projectId ? this.runtime.store.getProject(task.projectId) : null;
          const targetPath = task.worktreePath ?? project?.rootPath;
          if (!targetPath || !existsSync(targetPath)) {
            sendJson(res, 400, { error: "No accessible workspace directory for this task" });
            return;
          }
          const body = OpenIdeInputSchema.parse(await readJsonBody(req));
          await launchIde(body.ide, targetPath);
          sendJson(res, 200, { opened: true, ide: body.ide, path: targetPath });
          return;
        }
        if (action === "terminal-exec") {
          if (this.runtime.store.getTask(taskId)?.directRoot) throw Error("直接开发任务不开放内置终端");
          const task = this.runtime.store.getTask(taskId);
          if (!task) {
            sendJson(res, 404, { error: "Task not found" });
            return;
          }
          const project = task.projectId ? this.runtime.store.getProject(task.projectId) : null;
          const cwd = task.worktreePath ?? project?.rootPath ?? this.runtime.scratchReadOnlyDir;
          const body = TerminalExecInputSchema.parse(await readJsonBody(req));
          const result = await new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
            execFile(
              "/bin/zsh",
              ["-lc", body.command],
              { cwd, timeout: 30_000, maxBuffer: 1024 * 1024 },
              (err, stdout, stderr) => {
                const code = err && typeof (err as any).code === "number" ? (err as any).code : err ? 1 : 0;
                resolve({ exitCode: code, stdout: stdout ?? "", stderr: stderr ?? "" });
              }
            );
          });
          sendJson(res, 200, { cwd, ...result });
          return;
        }
        if (action === "pause") {
          const stopEvidence = await this.runtime.pauseTask(taskId);
          sendJson(res, 200, { task: this.runtime.store.getTask(taskId), stopEvidence });
          return;
        }
        if (action === "cancel") {
          const stopEvidence = await this.runtime.cancelTask(taskId);
          sendJson(res, 200, { task: this.runtime.store.getTask(taskId), stopEvidence });
          return;
        }
        if (action === "resume") {
          const raw = (await readJsonBody(req)) as Record<string, unknown>;
          const idempotencyKey = typeof raw?.idempotencyKey === "string" ? raw.idempotencyKey : undefined;
          const run = await this.runtime.handoffOrResumeTask(taskId, { idempotencyKey });
          sendJson(res, 200, { task: this.runtime.store.getTask(taskId), run });
          return;
        }
        if (action === "handoff") {
          const body = HandoffTaskInputSchema.parse(await readJsonBody(req));
          const run = await this.runtime.handoffOrResumeTask(taskId, body);
          sendJson(res, 200, { task: this.runtime.store.getTask(taskId), run });
          return;
        }
        if (action === "append") {
          const body = AppendTaskInputSchema.parse(await readJsonBody(req));
          const out = await this.runtime.appendInstruction(taskId, body);
          sendJson(res, 200, out);
          return;
        }
        if (action === "snapshot") {
          const snap = this.runtime.captureTaskSnapshot(taskId);
          sendJson(res, 200, snap);
          return;
        }
        if (action === "verify") {
          const body = VerifyTaskInputSchema.parse(await readJsonBody(req));
          const verifyResult = await this.runtime.verifyTaskSnapshot(taskId, body);
          sendJson(res, 200, {
            ...verifyResult,
            task: this.runtime.store.getTask(taskId),
          });
          return;
        }
        if (action === "complete") {
          const task = this.runtime.completeTask(taskId);
          sendJson(res, 200, { task });
          return;
        }
        if (action === "apply") {
          const body = ApplyTaskInputSchema.parse(await readJsonBody(req));
          const applyResult = this.runtime.applyTaskSnapshot(taskId, body.snapshotId);
          sendJson(res, applyResult.applied ? 200 : 409, {
            applyResult,
            task: this.runtime.store.getTask(taskId),
          });
          return;
        }
        if (action === "merge") {
          const body = MergeTaskInputSchema.parse(await readJsonBody(req));
          const mergeResult = this.runtime.mergeTaskSnapshot(taskId, body.snapshotId, body.commitMessage);
          sendJson(res, mergeResult.merged ? 200 : 409, {
            mergeResult,
            task: this.runtime.store.getTask(taskId),
          });
          return;
        }
        if (action === "discard") {
          const body = ConfirmDiscardInputSchema.parse(await readJsonBody(req));
          this.runtime.discardTaskChanges(taskId, { confirmDiscard: body.confirmDiscard === true });
          sendJson(res, 200, { task: this.runtime.store.getTask(taskId) });
          return;
        }
      }

      // Approvals
      const resolveApr = path.match(/^\/api\/approvals\/([^/]+)\/resolve$/);
      if (method === "POST" && resolveApr) {
        const body = ResolveApprovalInputSchema.parse(await readJsonBody(req));
        const out = this.runtime.resolveApproval(resolveApr[1], body);
        sendJson(res, 200, out);
        return;
      }

      sendJson(res, 404, { error: `Route not found: ${method} ${path}` });
    } catch (err: any) {
      if (err?.code === "POLICY_REQUIRES_PAUSE") {
        sendJson(res, 409, {
          error: err.message,
          code: err.code,
          requiresPause: true,
          currentPolicy: err.currentPolicy,
          targetPolicy: err.targetPolicy,
        });
        return;
      }
      const status = err?.name === "ZodError" ? 400 : 422;
      sendJson(res, status, { error: err?.message ?? String(err) });
    }
  }

  async stop(): Promise<void> {
    this.unsubEvents?.();
    this.unsubStreams?.();
    for (const ws of this.clients) {
      ws.close();
    }
    this.clients.clear();
    if (this.wss) {
      this.wss.close();
      this.wss = null;
    }
    if (this.httpServer) {
      this.httpServer.closeIdleConnections?.();
      this.httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => this.httpServer!.close(() => resolve()));
      this.httpServer = null;
    }
  }
}

function publicRepair(record?:Record<string,unknown>){
 if(!record)return
 const {command,first,diagnostic,files,state}=record
 return {command,first,diagnostic,files,state}
}
