import type { FundFlowTelemetry, ReportDeposit } from 'app/hooks/useFundTelemetry';
import type { RelaySource } from 'lib/evm-relay/source';
import type { RelayGasMode } from 'lib/evm-relay/types';
import type { WalletAccount } from 'lib/shared/types';
import type { UiEvidenceInput } from 'lib/telemetry/ui-producer-diagnostics';
import type { UserErrorId } from 'lib/telemetry/user-visible-error-contract';
import type { DepositRouteOption } from 'screens/deposit-flow/DepositRoutePicker';

import type { DepositTokenSheetRows, RelayFormReport, RelayOpeningForm } from './deposit-handover';

export type SlowBridgeStatus = 'idle' | 'signing' | 'submitted' | 'failed';

export interface DepositError {
  text: string;
  id: UserErrorId;
  diagnostics?: UiEvidenceInput;
}

/**
 * What sends the deposit: the relay for the relay address of the current account, else the external wallet through the
 * native Reown plugin (iOS, Android) or through wagmi (web).
 */
export type DepositSource = { client: 'relay'; relay: RelaySource } | { client: 'native_reown' } | { client: 'wagmi' };

export function depositSourceOf(relaySource: RelaySource | undefined, nativeReownAvailable: boolean): DepositSource {
  if (relaySource !== undefined) return { client: 'relay', relay: relaySource };
  return nativeReownAvailable ? { client: 'native_reown' } : { client: 'wagmi' };
}

export interface EvmBridgeDepositScreenProps {
  /** The source wallet: the connected external wallet, or the relay address when `relaySource` is set. */
  evmAddress: string;
  /**
   * The relay address of the current account as the source wallet. When it is set, `evmAddress` is its address, no
   * external wallet takes part, and only chains that the relay serves are offered.
   */
  relaySource?: RelaySource;
  /**
   * A relay source only: the chains that the relay service serves (`GET /v1/chains`). Only these chains are offered,
   * and a pending deposit on another chain cannot start. Undefined while the answer is not known: no chain is offered,
   * and a pending deposit reads its arrival and lets the relay answer for its chain.
   */
  relayServedChains?: readonly number[];
  midenAccount: WalletAccount;
  /**
   * An external wallet only: leaves the current source wallet and reopens the wallet picker to connect another one. A
   * relay source has no wallet to leave.
   */
  onConnectAnother?: () => void;
  /**
   * An external wallet only: opens a deposit that needs no wallet (NEAR Intents). Without it the wallet switch sheet
   * shows no such action.
   */
  onOtherChain?: () => void;
  /**
   * A relay source only: the gas mode that the flow read from the relay service (`GET /v1/chains`), or undefined while
   * it is not known. In `deduct` mode each relay pays its fee out of the typed amount (`relay-fee-reserve.ts`). On the
   * address step the arrival read's mode (`GET /v1/account`) takes its place.
   */
  relayGasMode?: RelayGasMode;
  onClose: () => void;
  /** Leaves the flow for Home (the close of the address and processing steps). Defaults to `onClose`. */
  onExit?: () => void;
  /**
   * A relay source only: the pending deposit to open the screen on (`?pending=<id>`), on its address step with its form
   * state. An id that the account does not have opens the amount step.
   */
  pendingDepositId?: string;
  /** Supplied by the hosting page to report the outcome of a deposit attempt. */
  reportDeposit?: ReportDeposit;
  /** A relay source only: the chain, token, amount and route to open on (a hand-over from the NEAR Intents flow). */
  initialForm?: RelayOpeningForm;
  /**
   * A relay source only: the token sheet's chips and rows in the place of the relay's own (the relay's rows and the
   * rows of NEAR Intents). A pick of a row that the relay does not serve calls `onOtherToken`.
   */
  tokenSheet?: DepositTokenSheetRows;
  onOtherToken?: (id: string) => void;
  /** A relay source only: routes of the current pair that are not relay routes (NEAR Intents), for the list of routes. */
  otherRoutes?: readonly DepositRouteOption[];
  /** A pick of one of `otherRoutes`, with the relay rows that the list showed for the typed amount. */
  onOtherRoute?: (id: string, relayRoutes: readonly DepositRouteOption[]) => void;
  /** A relay source only: called with the chain, token, amount and step each time one of them changes. */
  onFormChange?: (form: RelayFormReport) => void;
  /** Optional step-progression reporter shared with the hosting funding flow. */
  fundFlow?: FundFlowTelemetry;
  retainDepositAttempt?: () => () => void;
}

/** What a confirm did: a row exists, nothing started (the deposit was not ready), or the row creation failed. */
export type ConfirmResult =
  | { kind: 'started'; txId: string }
  | { kind: 'refused' }
  | { kind: 'failed'; error: DepositError };
