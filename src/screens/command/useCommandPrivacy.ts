import { useStorage } from 'lib/miden/front/storage';
import { MidenSharedStorageKey } from 'lib/miden/types';

export function useCommandPrivacy() {
  return useStorage<boolean>(MidenSharedStorageKey.HideBalances, false);
}
