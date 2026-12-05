import { Buffer } from 'buffer';
(globalThis as any).Buffer = (globalThis as any).Buffer || Buffer;

/* eslint-disable import/first, import/order -- Buffer polyfill above must run before any module that uses Buffer at import time. */

import 'lib/extension/toolbar-action';

import './main.css';

import React from 'react';

import { createRoot } from 'react-dom/client';
import browser from 'webextension-polyfill';

import 'lib/lock-up/run-checks';

import App from 'app/App';
import { AppKitProvider } from 'lib/walletconnect/appkit';
import { WindowType, openInFullPage } from 'app/env';
import { initTheme } from 'lib/settings/theme';

initTheme();

// Disable animations for extension
// Animations enabled for extension

const container = document.getElementById('root');
const root = createRoot(container!);
root.render(<App walletConnectProvider={AppKitProvider} env={{ windowType: WindowType.Popup }} />);

const popups = browser.extension.getViews({ type: 'popup' });
if (!popups.includes(window)) {
  openInFullPage();
  window.close();
}
