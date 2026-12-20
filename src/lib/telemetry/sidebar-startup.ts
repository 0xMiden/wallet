export function markSidebarStartup(stage: string): void {
  if (typeof document !== 'undefined' && document.documentElement.hasAttribute('data-sidebar-startup-probe')) {
    performance.mark(`sidebar-startup:${stage}`);
  }
}
