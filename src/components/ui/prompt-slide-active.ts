import { createContext, useContext } from 'react';

export const PromptSlideActiveContext = createContext(true);

export function usePromptSlideActive(): boolean {
  return useContext(PromptSlideActiveContext);
}

/** Runs a card's dismissal, letting its slide leave the carousel first. Null outside a carousel. */
export const PromptSlideDismissContext = createContext<((dismiss: () => void) => void) | null>(null);

export function usePromptSlideDismiss(): ((dismiss: () => void) => void) | null {
  return useContext(PromptSlideDismissContext);
}
