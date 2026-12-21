import type { Page, Worker } from '@playwright/test';

import type { WalletLabel } from './types';

export class NativeFileCaptureSession {
  static prepare(dir: string, wallet: WalletLabel): Promise<NativeFileCaptureSession>;
  constructor(
    root: string,
    wallet: WalletLabel,
    plan: { directory: string; file: string },
    perfetto: {
      pendingFile: string;
      env: Record<string, string | undefined>;
      start(): Promise<void>;
      assertRunning(): void;
      save(): Promise<void>;
      close(): Promise<void>;
    }
  );
  readonly args: string[];
  readonly env: Record<string, string | undefined>;
  readonly interrupted: boolean;
  start(page: Page, worker: Worker): Promise<void>;
  interrupt(reason?: string): void;
  end(page: Page, worker: Worker): Promise<void>;
  finish(contextClosed: boolean, closeReason?: string): Promise<boolean>;
}
