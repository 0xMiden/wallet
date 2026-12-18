import React, { useMemo } from 'react';

import useNativeFeeFaucetId from 'app/hooks/useNativeFeeFaucetId';
import { useClaimFloorBaseFee } from 'app/hooks/useVerificationBaseFee';
import HomePrompts from 'app/templates/HomePrompts';
import { useAccount, useAllBalances, useAllTokensBaseMetadata } from 'lib/miden/front';
import { excludeAutoManagedNotes, useFailedClaimNoteIds } from 'lib/miden/front/auto-managed-notes';
import {
  isCurrentClaimableNotesRead,
  useClaimableNotes,
  type ScopedClaimableNotesRead
} from 'lib/miden/front/claimable-notes';
import { soonestPeerSwapPaybackHoldMs } from 'lib/miden/swap/classification';
import { isAutoConsumeEnabled } from 'lib/settings/helpers';
import { useWalletStore } from 'lib/store';
import { useDeadlineExpiredTick } from 'lib/ui/deadline-ticker';

/** This remains Command's single balance-polling owner and keeps the real Home notice lifecycle. */
export function CommandHomePrompts({ sharedRead }: { sharedRead?: ScopedClaimableNotesRead }): React.ReactElement {
  const account = useAccount();
  const metadata = useAllTokensBaseMetadata();
  const { data: balances = [], isLoading: balancesLoading } = useAllBalances(account.publicKey, metadata);
  const currentRead = sharedRead && isCurrentClaimableNotesRead(sharedRead, account.publicKey) ? sharedRead : undefined;
  const ownRead = useClaimableNotes(account.publicKey, currentRead === undefined);
  const { data: claimableNotes, isFallback: claimableNotesAreCached } = currentRead?.result ?? ownRead;
  const feeFaucetId = useNativeFeeFaucetId();
  const claimFloorBaseFee = useClaimFloorBaseFee();
  const shouldAutoConsume = isAutoConsumeEnabled();
  const tokenPrices = useWalletStore(state => state.tokenPrices);
  const peerHoldTick = useDeadlineExpiredTick(soonestPeerSwapPaybackHoldMs(claimableNotes));
  const failedClaimNoteIds = useFailedClaimNoteIds(account.publicKey, claimableNotes);
  const manuallyClaimableNotes = useMemo(
    () =>
      excludeAutoManagedNotes(claimableNotes, feeFaucetId, shouldAutoConsume, claimFloorBaseFee, failedClaimNoteIds),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [claimableNotes, feeFaucetId, shouldAutoConsume, claimFloorBaseFee, failedClaimNoteIds, peerHoldTick]
  );

  return (
    <HomePrompts
      account={account}
      balances={balances}
      balancesLoading={balancesLoading}
      claimableNotes={manuallyClaimableNotes}
      fundingNotes={claimableNotesAreCached ? undefined : claimableNotes}
      tokenPrices={tokenPrices}
      requireReadableHiddenNotes
    />
  );
}
