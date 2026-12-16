/// <reference types="vite/client" />

export interface HarnessDesktopBridge {
  getConnection(): Promise<{
    baseUrl: string;
    wsUrl: string;
    authToken: string;
    dataDir: string;
    userDataDir?: string;
    port?: number;
    pid?: number;
    fingerprint?: string;
    instanceLabel?: string;
    commitSha?: string;
  }>;
  pickDirectory(): Promise<string | null>;
  openDataDir(): Promise<boolean>;
}

declare global {
  interface Window {
    harnessDesktop?: HarnessDesktopBridge;
  }
}
