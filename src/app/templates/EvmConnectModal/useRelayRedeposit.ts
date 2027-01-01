import { useAppEnv } from 'app/env';
import { relaySourceOf } from 'lib/evm-relay/source';
import { isExtension } from 'lib/platform';
import { useDepositMode } from 'lib/settings/deposit-mode';
import { useWalletStore } from 'lib/store';

/**
 * True when a new deposit on the Deposit page can bridge the tokens that are at `address`. The deposit-address flow
 * starts when the address holds the reviewed amount, and a balance that was there before counts too. The page gives
 * that flow only for the relay address of the current account and in the `deposit-address` mode. The full-page window
 * of the extension draws the Command bridge there, which knows no deposit address.
 */
export function useRelayRedeposit(address: string): boolean {
  const { fullPage } = useAppEnv();
  const currentAccount = useWalletStore(state => state.currentAccount);
  const source = relaySourceOf(currentAccount);
  const mode = useDepositMode(source !== null);
  if (isExtension() && fullPage) return false;
  return mode === 'deposit-address' && source?.address === address.toLowerCase();
}
