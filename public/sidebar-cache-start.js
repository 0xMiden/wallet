// Ask the worker for the sidebar snapshot while the page's styles and modules load.
if (location.pathname === '/sidepanel.html' && (!location.hash || location.hash === '#/') && window.chrome?.runtime?.id) {
  window.sidebarHomeRequest = new Promise(resolve => {
    if (document.documentElement.hasAttribute('data-sidebar-startup-probe')) {
      performance.mark('sidebar-startup:home-cache-read-request');
      document.addEventListener('load', event => {
        const link = event.target;
        if (link instanceof HTMLLinkElement && link.rel === 'stylesheet') {
          performance.mark(`sidebar-startup:stylesheet-loaded:${new URL(link.href).pathname}`);
        }
      }, true);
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
      port.disconnect();
    }, 100);
    let firstReply = true;
    port.onMessage.addListener(model => {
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
