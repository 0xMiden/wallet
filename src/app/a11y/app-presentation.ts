import { preloadFonts } from './AwaitFonts';
import { preloadI18N } from './AwaitI18N';

export const APP_FONT = { name: 'Inter', weights: [300, 400, 500, 600], className: 'antialiased font-inter' };

export function preloadAppPresentation() {
  return Promise.all([preloadI18N(), preloadFonts(APP_FONT)]);
}
