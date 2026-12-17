import { useEffect, useRef } from 'react';

import { getPersistedSeenNoteIds, persistSeenNoteIds } from 'lib/miden/back/note-checker-storage';
import { isHeldBackPeerSwapPayback } from 'lib/miden/swap/classification';
import { isExtension } from 'lib/platform';
import { useWalletStore } from 'lib/store';

import { useManuallyClaimableNotes } from './auto-managed-notes';

/**
 * Hook that monitors for new claimable notes and shows toast notifications.
 * Active on both mobile and extension platforms.
 *
 * Every listed note is recorded as seen, but only a new note the user has to
 * claim by hand raises the toast: a note the wallet is about to auto-consume
 * would otherwise raise a "tap to claim" notification that is stale the moment
 * it fires (#811). Seen notes come from the full list, as in the service
 * worker's background push in `sync-manager.ts`, because the filtered list
 * changes without any note being new: a note first listed while auto-managed
 * must not toast later, when a fee or setting change makes it manual.
 *
 * @param publicAddress - The account's public address to monitor notes for
 * @param enabled - Whether to enable monitoring (default: true)
 */
export function useNoteToastMonitor(publicAddress: string, enabled: boolean = true) {
  const { data: manualNotes, allNotes, isFallback } = useManuallyClaimableNotes(publicAddress, enabled);
  const checkForNewNotes = useWalletStore(state => state.checkForNewNotes);
  const isFirstFetch = useRef(true);
  const hydratedFromStorage = useRef(false);

  // On extension: hydrate seenNoteIds from chrome.storage.local on mount
  useEffect(() => {
    if (!isExtension() || hydratedFromStorage.current) return;
    hydratedFromStorage.current = true;

    getPersistedSeenNoteIds()
      .then(persisted => {
        if (persisted.size > 0) {
          useWalletStore.setState(state => ({
            seenNoteIds: new Set([...state.seenNoteIds, ...persisted])
          }));
        }
      })
      .catch(err => console.warn('[useNoteToast] Failed to hydrate seenNoteIds:', err));
  }, []);

  useEffect(() => {
    // The persisted list served before the first live read is not what exists at load: seeding from it
    // would raise a notification for every note received while the app was closed.
    if (!enabled || !allNotes || !manualNotes || isFallback) return;

    const nowSec = Math.floor(Date.now() / 1000);
    const announceable = allNotes.filter(note => !isHeldBackPeerSwapPayback(note, nowSec));
    const claimableManual = manualNotes.filter(note => !isHeldBackPeerSwapPayback(note, nowSec));
    const currentNoteIds = announceable.map(note => note.id);

    // On first fetch, seed the seen notes without showing toast
    // This prevents toasting for existing notes when the app loads
    if (isFirstFetch.current) {
      isFirstFetch.current = false;

      // Seed seen notes directly to avoid showing toast
      const updatedIds = new Set([...useWalletStore.getState().seenNoteIds, ...currentNoteIds]);
      useWalletStore.setState({ seenNoteIds: updatedIds });

      // On extension: persist the seed so service worker inherits
      /* c8 ignore next 3 -- extension-only persistence path */
      if (isExtension()) {
        persistSeenNoteIds(updatedIds).catch(() => {});
      }
      return;
    }

    // Record new notes as seen, and show the toast if any of them must be claimed by hand
    checkForNewNotes(
      currentNoteIds,
      claimableManual.map(note => note.id)
    );
  }, [allNotes, manualNotes, enabled, checkForNewNotes, isFallback]);

  // Reset isFirstFetch when publicAddress changes (new account selected)
  useEffect(() => {
    isFirstFetch.current = true;
  }, [publicAddress]);
}
