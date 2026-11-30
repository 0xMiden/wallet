import { registerPlugin } from '@capacitor/core';

export interface NativeUpdateAvailabilityPlugin {
  check(): Promise<unknown>;
  performUpdate(): Promise<{ started: boolean }>;
  openPlayStore(): Promise<{ started: boolean }>;
  openAppStore(): Promise<void>;
}

let plugin: NativeUpdateAvailabilityPlugin | undefined;

export function getNativeUpdateAvailabilityPlugin(): NativeUpdateAvailabilityPlugin {
  plugin ??= registerPlugin<NativeUpdateAvailabilityPlugin>('UpdateAvailability');
  return plugin;
}
