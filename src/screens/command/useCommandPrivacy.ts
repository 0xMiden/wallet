import { type SetStateAction, useCallback, useMemo } from 'react';

import { inStorageTurn, storageSequenceCurrent, useStorage, type StorageCommit } from 'lib/miden/front/storage';
import { MidenSharedStorageKey } from 'lib/miden/types';

export type CommandPrivacyCommit = { hidden: boolean; sequence: number };

const commitListeners = new Set<(commit: CommandPrivacyCommit) => void>();

/** Hears a Command privacy write after its storage setter succeeds, with the sequence captured when it was issued. */
export function subscribeCommandPrivacyCommits(listener: (commit: CommandPrivacyCommit) => void): () => void {
  commitListeners.add(listener);
  return () => {
    commitListeners.delete(listener);
  };
}

function notifyPrivacyCommit({ sequence, value }: StorageCommit<boolean>): void {
  if (!storageSequenceCurrent(MidenSharedStorageKey.HideBalances, sequence)) return;
  commitListeners.forEach(listener => listener({ hidden: value, sequence }));
}

export function useCommandPrivacy(): [boolean, (value: SetStateAction<boolean>) => Promise<void>] {
  const [hidden, writeHidden] = useStorage<boolean>(MidenSharedStorageKey.HideBalances, false, notifyPrivacyCommit);
  const setHidden = useCallback(
    (value: SetStateAction<boolean>) => inStorageTurn(MidenSharedStorageKey.HideBalances, () => writeHidden(value)),
    [writeHidden]
  );
  return useMemo(() => [hidden, setHidden], [hidden, setHidden]);
}
