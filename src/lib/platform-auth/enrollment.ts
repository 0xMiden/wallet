import type { PlatformUnlockCommand, PlatformUnlockResult } from './types';
import { createPlatformCredential } from './webauthn';

export async function enrollPlatformCredential(
  platformUnlock: (command: PlatformUnlockCommand) => Promise<PlatformUnlockResult>,
  expectedCredentialId: string | null,
  getPassword: () => string | undefined,
  signal: AbortSignal,
  onSaving?: () => void
): Promise<void> {
  signal.throwIfAborted();
  const begin = await platformUnlock({ action: 'begin', expectedCredentialId });
  if (begin.action !== 'begin') throw new Error('Invalid platform enrollment response');
  const { enrollmentId } = begin;
  let committed = false;
  try {
    signal.throwIfAborted();
    const credential = await createPlatformCredential(async (credentialId, prfSalt, backupEligible) => {
      // Even an aborted attempt must journal any ID its provider actually returned.
      await platformUnlock({
        action: 'track',
        enrollmentId,
        credential: { credentialId, prfSalt, backupEligible }
      });
    }, signal);
    signal.throwIfAborted();
    const password = getPassword();
    if (!password) throw new Error('Platform enrollment password unavailable');
    onSaving?.();
    signal.throwIfAborted();
    await platformUnlock({ action: 'commit', enrollmentId, password, prfSecret: credential.prfSecret });
    committed = true;
  } finally {
    if (!committed) await platformUnlock({ action: 'abandon', enrollmentId }).catch(() => undefined);
  }
}
