import type { AddressChain } from 'utils/miden';

import { BridgeNetworkId } from './bridge-networks';

/**
 * Cross-chain route. Fast = Epoch (any token → USDC, fee), Slow = Agglayer (bridgeable token only, no fee),
 * USDCx = a Circle burn, NEAR Intents = a 1Click swap to another chain (the only route to Solana, Bitcoin and NEAR).
 */
export type BridgeRoute = 'epoch' | 'agglayer' | 'usdcx' | 'near-intents';

export enum SendFlowStep {
  SelectRecipient = 'SelectRecipient',
  SelectAmount = 'SelectAmount',
  /** Cross-chain only: pick Fast (Epoch) vs Slow (Agglayer) before handing off to /send/review. */
  Route = 'Route'
}

export type SendFlowForm = {
  amount: string;
  recipientAddress: string;
  token?: UIToken;
  /** Destination network (a `SendNetwork` id), only meaningful when the recipient is not a Miden address. */
  bridgeNetwork?: BridgeNetworkId;
  /** Cross-chain route, only meaningful when the recipient is not a Miden address. */
  bridgeRoute?: BridgeRoute;
};

export enum SendFlowActionId {
  GoBack = 'go-back',
  Navigate = 'navigate',
  SetFormValues = 'set-form-values',
  Finish = 'finish'
}

export type Navigate = {
  id: SendFlowActionId.Navigate;
  step: SendFlowStep;
};

export type GoBack = {
  id: SendFlowActionId.GoBack;
};

export type SetFormValues = {
  id: SendFlowActionId.SetFormValues;
  payload: Partial<SendFlowForm>;
  triggerValidation?: boolean;
};

export type Finish = {
  id: SendFlowActionId.Finish;
};

export type SendFlowAction = Navigate | GoBack | SetFormValues | Finish;

export type Contact = {
  id: string;
  name: string;
  isOwned: boolean;
  contactType: 'public' | 'private' | 'external';
  isGuardian?: boolean;
  /** A `0x` contact's saved destination network; preselected when the contact is picked. */
  network?: BridgeNetworkId;
};

/**
 * A previously used send recipient, derived from the local transaction history.
 * Deduped by address and resolved against the contact list for a display name.
 */
export type RecentRecipient = {
  /** Address the send went to (`secondaryAccountId` on the stored `send` row). */
  address: string;
  /** Matching saved contact / wallet account name, when the address is known. */
  name?: string;
  /** Chain the address belongs to, from `detectAddressChain`. */
  chain: AddressChain;
  /** Destination network display name for a cross-chain recipient. */
  networkName?: string;
  /** The number of sends from this account to the address that did not fail. */
  sendCount: number;
};

export enum UIFeeType {
  Public = 'public',
  Private = 'private'
}
export type UIToken = {
  id: string;
  name: string;
  decimals: number;
  balance: number;
  fiatPrice: number;
  /**
   * Whether `fiatPrice` is the nominal $1 an unquoted token takes with Developer Settings' switch
   * on (`kind: 'nominal'`) rather than a feed quote, and so fit only for a display figure: a dollar
   * computation such as the Fast route's fee reads the token as unpriced.
   *
   * Optional, not required like `scaleIsKnown`, because only `uiTokenFromBalance` prices through
   * the quote that can be nominal; an omitted field reads as a feed quote or no price (0), which
   * that computation already handles.
   */
  fiatPriceIsNominal?: boolean;
  /**
   * First millisecond `fiatPrice` is too old to quote (`quoteExpiryMs`); omitted for a price that never
   * expires or is absent. A dollar computation reads the token as unpriced from then on.
   */
  fiatPriceExpiresAt?: number;
  /**
   * Whether `decimals` is what the faucet reported, rather than the unknown-token
   * placeholder's guess of 6.
   *
   * Required, not optional, because the amount the user types is converted to
   * base units with `decimals` — an omitted field would default to "trustworthy"
   * and send a quantity nobody chose. Every producer has to answer for its own
   * source: the registry and the fixed EVM tokens state their decimals, a wallet
   * balance has to be asked via `hasKnownScale`.
   */
  scaleIsKnown: boolean;
};

/** A `UIToken` whose balance read may still be pending: `null` until it lands, which the amount field shows as loading. */
export type UITokenWithPendingBalance = Omit<UIToken, 'balance'> & { balance: number | null };

export type UIContact = {
  id: string;
  name: string;
  address: string;
  isOwned: boolean;
};

export enum UITransactionType {
  Public = 'public',
  Private = 'private'
}

export type UIForm = {
  amount: string;
  sendType: UITransactionType;
  sharePrivately: boolean;
  receiveType: UITransactionType;
  recallBlocks?: string;
  recipientAddress?: string;
  recipientAddressInput?: string;
  recipientAnsName?: string;
  token?: UIToken;
};

export const TransactionTypeNameMapping: Record<UITransactionType, string> = {
  [UITransactionType.Public]: 'Public',
  [UITransactionType.Private]: 'Private'
};

export type UIBalance = {
  public: number;
  private: number;
};

export type UIRecords = {
  public: number;
  private: number;
};
