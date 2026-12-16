import { join } from "node:path";
import { HarnessStore } from "./db/store.ts";
import { AgyAcpAdapter } from "./executors/agy-acp.ts";
import { CodexExecAdapter } from "./executors/codex-exec.ts";
import { DirectLlmAdapter, type DirectLlmConfig } from "./executors/direct-llm.ts";
import { OpenCodeAcpAdapter } from "./executors/opencode-acp.ts";
import { ExecutorRegistry } from "./executors/types.ts";
import { HybridAssistantBrain, type AssistantBrain } from "./router/assistant-brain.ts";
import { CommandRouter } from "./router/command-router.ts";
import { TaskRuntimeEngine } from "./runtime/engine.ts";
import { CoreDaemonServer } from "./server/daemon.ts";

export * from "./db/schema.ts";
export * from "./db/store.ts";
export * from "./worktree/manager.ts";
export * from "./executors/types.ts";
export * from "./executors/acp-transport.ts";
export * from "./executors/agy-acp.ts";
export * from "./executors/codex-exec.ts";
export * from "./executors/direct-llm.ts";
export * from "./executors/opencode-acp.ts";
export * from "./runtime/engine.ts";
export * from "./router/assistant-brain.ts";
export * from "./router/command-router.ts";
export * from "./server/daemon.ts";
export * from "./utils/id.ts";
export * from "./utils/process.ts";
export * from "./utils/fingerprint.ts";
export * from "./utils/data-dir-lock.ts";

export interface BootstrapOptions {
  dataDir: string;
  port?: number;
  authToken?: string;
  directLlm?: DirectLlmConfig;
  brain?: AssistantBrain | null;
  enableLiveBrain?: boolean;
  onShutdownRequested?: () => Promise<void> | void;
}

export function createHarnessCore(opts: BootstrapOptions) {
  const store = new HarnessStore(join(opts.dataDir, "harness.db"));
  const registry = new ExecutorRegistry();
  const directLlm = new DirectLlmAdapter(opts.directLlm);

  // Restore persisted DirectLlm settings from SQLite if user configured them in Settings UI
  const savedDirectCfg = store.getExecutorConfig("direct-llm");
  if (savedDirectCfg) {
    directLlm.updateConfig({
      apiKey: typeof savedDirectCfg.config?.apiKey === "string" ? savedDirectCfg.config.apiKey : undefined,
      baseUrl: typeof savedDirectCfg.config?.baseUrl === "string" ? savedDirectCfg.config.baseUrl : undefined,
      defaultModel: savedDirectCfg.defaultModel ?? undefined,
    });
  }

  registry.register(new AgyAcpAdapter());
  registry.register(new CodexExecAdapter());
  registry.register(directLlm);
  registry.register(new OpenCodeAcpAdapter());

  const runtime = new TaskRuntimeEngine({
    dataDir: opts.dataDir,
    store,
    registry,
  });

  const brain: AssistantBrain | undefined =
    opts.brain === null
      ? undefined
      : opts.brain ??
        new HybridAssistantBrain({
          logsDir: runtime.logsDir,
          directLlm,
          enableAgyWarm: opts.enableLiveBrain !== false,
        });

  const router = new CommandRouter(runtime, directLlm, brain);
  const server = new CoreDaemonServer({
    runtime,
    router,
    dataDir: opts.dataDir,
    port: opts.port ?? 0,
    authToken: opts.authToken,
    onShutdownRequested: opts.onShutdownRequested,
  });

  return { store, registry, directLlm, runtime, brain, router, server };
}
