/// <reference types="vite/client" />

export interface HarnessDesktopBridge {
  getConnection(): Promise<{
    baseUrl: string;
    wsUrl: string;
    authToken: string;
    dataDir: string;
  }>;
  pickDirectory(): Promise<string | null>;
  openDataDir(): Promise<boolean>;
}

declare global {
  interface Window {
    harnessDesktop?: HarnessDesktopBridge;
  }
}
