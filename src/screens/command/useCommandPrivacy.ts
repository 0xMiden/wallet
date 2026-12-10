import { storageSequenceCurrent, useStorage, type StorageCommit } from 'lib/miden/front/storage';

const COMMAND_HIDE_BALANCES_KEY = 'command_hide_balances';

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
  if (!storageSequenceCurrent(COMMAND_HIDE_BALANCES_KEY, sequence)) return;
  commitListeners.forEach(listener => listener({ hidden: value, sequence }));
}

export function useCommandPrivacy() {
  return useStorage<boolean>(COMMAND_HIDE_BALANCES_KEY, false, notifyPrivacyCommit);
}
