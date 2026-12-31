import { readBalanceSnapshot } from 'lib/miden/balance-snapshot';
import type { IUsdcxNetworkFeeBudget } from 'lib/miden/db/types';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import { sameWalletAccountId } from 'lib/miden/sdk/helpers';
import { getEffectiveNetworkName, getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { getVerificationBaseFeeSync } from 'lib/miden-chain/native-asset';
import { useWalletStore } from 'lib/store';

import { USDCX_DECIMALS } from './constant';
import { canFundUsdcxBurn } from './withdrawal';

/** Only the proven vault rows for this account and endpoint may enable a new withdrawal review. */
export function sepoliaFundingStatus(
  accountId: string,
  amount: bigint,
  budget: IUsdcxNetworkFeeBudget
): 'unknown' | 'insufficient' | 'funded' {
  const state = useWalletStore.getState();
  const rows = state.balances[accountId];
  if (
    !rows ||
    state.storageUnavailable ||
    state.balancesLoading[accountId] ||
    state.balanceReadFailed[accountId] ||
    state.balanceRefreshFailed?.[accountId]
  )
    return 'unknown';
  const snapshot = readBalanceSnapshot(rows, {
    accountId,
    network: getEffectiveNetworkName(),
    rpcUrl: getEffectiveRpcUrl()
  });
  const age = Date.now() - (snapshot?.capturedAt ?? NaN);
  if (!(age >= 0 && age < 60_000)) return 'unknown';
  const native = rows.find(row => sameWalletAccountId(row.tokenId, budget.faucetId));
  if (
    !native?.balanceBaseUnits ||
    !/^\d+$/.test(native.balanceBaseUnits) ||
    !hasKnownScale(native.metadata) ||
    native.metadata.decimals !== USDCX_DECIMALS
  )
    return 'unknown';
  return canFundUsdcxBurn(BigInt(native.balanceBaseUnits), amount, budget, getVerificationBaseFeeSync())
    ? 'funded'
    : 'insufficient';
}

export function hasSepoliaFunds(accountId: string, amount: bigint, budget: IUsdcxNetworkFeeBudget): boolean {
  return sepoliaFundingStatus(accountId, amount, budget) === 'funded';
}
