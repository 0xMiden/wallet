// Ask the worker for the sidebar snapshot while the page's styles and modules load.
if (location.pathname === '/sidepanel.html' && (!location.hash || location.hash === '#/') && window.chrome?.runtime?.id) {
  window.sidebarHomeRequest = new Promise(resolve => {
    if (document.documentElement.hasAttribute('data-sidebar-startup-probe')) {
      performance.mark('sidebar-startup:home-cache-read-request');
    }
    const port = chrome.runtime.connect({ name: 'sidebar-home-read' });
    const response = { port, model: null };
    const finish = model => {
      response.model = model;
      clearTimeout(timeout);
      resolve(response);
    };
    const timeout = window.setTimeout(() => {
      finish(null);
      try {
        port.disconnect?.();
      } catch {
        // Ignore already-closed ports.
      }
    }, 100);
    let firstReply = true;
    port.onMessage.addListener(model => {
      if (
        model !== null &&
        (typeof model?.accountId !== 'string' || !model.accountId || !model.visual || typeof model.visual !== 'object')
      ) {
        return;
      }
      if (firstReply && document.documentElement.hasAttribute('data-sidebar-startup-probe')) {
        performance.mark('sidebar-startup:home-cache-reply');
      }
      firstReply = false;
      finish(model);
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      finish(null);
    });
  });
}
