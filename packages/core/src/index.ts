import { join } from "node:path";
import { HarnessStore } from "./db/store.ts";
import { AgyAcpAdapter } from "./executors/agy-acp.ts";
import { CodexExecAdapter } from "./executors/codex-exec.ts";
import { DirectLlmAdapter, type DirectLlmConfig } from "./executors/direct-llm.ts";
import { OpenCodeAcpAdapter } from "./executors/opencode-acp.ts";
import { ExecutorRegistry } from "./executors/types.ts";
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
export * from "./router/command-router.ts";
export * from "./server/daemon.ts";
export * from "./utils/id.ts";
export * from "./utils/process.ts";

export interface BootstrapOptions {
  dataDir: string;
  port?: number;
  authToken?: string;
  directLlm?: DirectLlmConfig;
}

export function createHarnessCore(opts: BootstrapOptions) {
  const store = new HarnessStore(join(opts.dataDir, "harness.db"));
  const registry = new ExecutorRegistry();
  const directLlm = new DirectLlmAdapter(opts.directLlm);

  registry.register(new AgyAcpAdapter());
  registry.register(new CodexExecAdapter());
  registry.register(directLlm);
  registry.register(new OpenCodeAcpAdapter());

  const runtime = new TaskRuntimeEngine({
    dataDir: opts.dataDir,
    store,
    registry,
  });

  const router = new CommandRouter(runtime, directLlm);
  const server = new CoreDaemonServer({
    runtime,
    router,
    port: opts.port ?? 0,
    authToken: opts.authToken,
  });

  return { store, registry, directLlm, runtime, router, server };
}
