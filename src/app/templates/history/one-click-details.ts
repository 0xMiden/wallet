import { TFunction } from 'i18next';

import { type AmountFormatting, formatAmountDisplay } from 'lib/i18n/amount-display';
import { IOneClickPhase, IOneClickTrackingData } from 'lib/miden/db/types';
import { getExplorerTxUrl } from 'lib/miden-chain/constants';
import { evmExplorerUrl, getChain } from 'lib/walletconnect/config';

const ONE_CLICK_NETWORK_LABELS: Record<string, string> = {
  miden: 'oneClickNetworkMiden',
  eth: 'oneClickNetworkEthereum',
  base: 'oneClickNetworkBase',
  arb: 'oneClickNetworkArbitrum',
  op: 'oneClickNetworkOptimism',
  arc: 'oneClickNetworkArc'
};

/** The name of a 1Click chain: the translated name of a known chain, else the name the row's config gives it. */
export const oneClickNetworkLabel = (t: TFunction, blockchain: string, tracking?: IOneClickTrackingData): string => {
  const key = ONE_CLICK_NETWORK_LABELS[blockchain];
  if (key) return t(key);
  return tracking?.config.chains?.find(chain => chain.id === blockchain)?.name ?? blockchain;
};

/** An explorer link that 1Click gives for a transaction. Only an https link is used; any other value gives none. */
const oneClickExplorerHref = (url: string): string | undefined => (/^https:\/\/[^\s]+$/.test(url) ? url : undefined);

const ETHEREUM_CHAIN_ID = 1;

/**
 * The explorer link of a transaction on the origin chain of a 1Click row: the link 1Click gives, else the
 * Ethereum explorer for an Ethereum origin. Another origin chain has no explorer in the wallet, so it has no link.
 */
export const oneClickOriginTxHref = (blockchain: string | undefined, hash: string, url: string): string | undefined =>
  oneClickExplorerHref(url) ??
  (blockchain === 'eth' ? evmExplorerUrl(getChain(ETHEREUM_CHAIN_ID), 'tx', hash) : undefined);

/** The explorer link of a transaction on the destination chain: the link 1Click gives, else the Miden explorer. */
export const oneClickDestinationTxHref = (
  blockchain: string | undefined,
  hash: string,
  url: string
): string | undefined => oneClickExplorerHref(url) ?? (blockchain === 'miden' ? getExplorerTxUrl(hash) : undefined);

export function oneClickProviderStatus(t: TFunction, status: IOneClickTrackingData['providerStatus']): string {
  switch (status) {
    case 'KNOWN_DEPOSIT_TX':
      return t('oneClickStatusKnownDepositTx');
    case 'PENDING_DEPOSIT':
      return t('oneClickStatusPendingDeposit');
    case 'INCOMPLETE_DEPOSIT':
      return t('oneClickStatusIncompleteDeposit');
    case 'PROCESSING':
      return t('oneClickStatusProcessing');
    case 'SUCCESS':
      return t('oneClickStatusSuccess');
    case 'REFUNDED':
      return t('oneClickStatusRefunded');
    case 'FAILED':
      return t('oneClickStatusFailed');
    default:
      return t('pending');
  }
}

/** The recipient's page on the destination chain's explorer, or undefined for a chain the wallet has none for. */
export const nearIntentsRecipientHref = ({ destinationAsset, request }: IOneClickTrackingData): string | undefined => {
  const chainId = destinationAsset.chainId ?? (destinationAsset.blockchain === 'eth' ? ETHEREUM_CHAIN_ID : undefined);
  return chainId === undefined ? undefined : evmExplorerUrl(getChain(chainId), 'address', request.recipient);
};

/** The live status line of a NEAR Intents send, by its 1Click phase. */
export function nearIntentsSendStatus(t: TFunction, phase: IOneClickPhase): string {
  switch (phase) {
    case 'depositing':
      return t('nearIntentsSendStatusSending');
    case 'known-deposit-tx':
      return t('oneClickStatusKnownDepositTx');
    case 'pending-deposit':
      return t('oneClickStatusPendingDeposit');
    case 'incomplete-deposit':
      return t('oneClickStatusIncompleteDeposit');
    case 'processing':
      return t('oneClickStatusProcessing');
    case 'arriving':
    case 'delivered':
      return t('nearIntentsSendStatusDelivered');
    case 'refunded':
      return t('oneClickStatusRefunded');
    case 'failed':
      return t('oneClickStatusFailed');
    case 'expired':
      return t('nearIntentsSendStatusExpired');
  }
}

/** `formatting` is `exact` for an amount that the user must read in full, such as the amounts of a part deposit. */
export function formatOneClickBaseUnit(
  value: string | undefined,
  decimals: number,
  formatting: AmountFormatting = 'adaptive'
): string | undefined {
  if (!value || !/^[0-9]{1,78}$/.test(value) || !Number.isInteger(decimals) || decimals < 0 || decimals > 38)
    return undefined;
  return formatAmountDisplay(BigInt(value), { decimals, rounding: 'down', formatting });
}
