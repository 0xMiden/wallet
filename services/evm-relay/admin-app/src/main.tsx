// The entry of the dashboard. The fonts are bundled files (font-src 'self'); no font comes from a remote host.
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import './index.css';

import { StrictMode } from 'react';

import { createRoot } from 'react-dom/client';

import { App } from '@/App';
import { Providers } from '@/providers';

const root = document.getElementById('root');
if (root === null) throw new Error('The page has no #root element.');

createRoot(root).render(
  <StrictMode>
    <Providers>
      <App />
    </Providers>
  </StrictMode>
);
