// The entry of the primitives page (development only: `ADMIN_PRIMITIVES=1`). It renders each primitive and each
// building block, so a check can open every one of them under the page CSP.
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import '../index.css';

import { StrictMode } from 'react';

import { createRoot } from 'react-dom/client';

import { Providers } from '@/providers';

import { PrimitivesPage } from './primitives-page';

const root = document.getElementById('root');
if (root === null) throw new Error('The page has no #root element.');

createRoot(root).render(
  <StrictMode>
    <Providers autoStart={false}>
      <PrimitivesPage />
    </Providers>
  </StrictMode>
);
