import './main.css';

// The worker must see the previous closure time before the app refreshes it.
void Promise.resolve(window.sidebarHomeReady).then(() => import('./sidepanel'));
