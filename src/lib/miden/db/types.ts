import type { PreparedExecution } from '@epoch-protocol/epoch-intents-sdk';
import { v4 as uuid } from 'uuid';

import type { BridgeOperationSnapshot } from 'lib/bridge/operation';
import type { EpochReviewedOutput } from 'lib/epoch/types';
import type { RelayJobRef } from 'lib/evm-relay/types';
import type {
  IClaimPacketBackupHeader,
  IClaimPacketSlotRecord,
  IConsumeClaimPacketLink
} from 'lib/miden/claim-links/types';
import type { ClaimFeeNote } from 'lib/miden/fees/spendable';
import type {
  NearIntentsConfig,
  OneClickAsset,
  OneClickProviderStatus,
  OneClickQuoteRequest,
  OneClickQuoteResponse,
  OneClickStatusResponse
} from 'lib/one-click/types';
import type { AgglayerRecoveryConfig } from 'lib/remote-config/schema';
import type { GuardianSignatureSwitchTerms } from 'lib/shared/types';
import type { PreflightSyncErrorClass } from 'lib/telemetry/state-conflict-diagnostics';
import type {
  BackpressureReason,
  CandidateAbandonOutcome,
  HeadOfLineStage,
  HeadOfLineStatus,
  HeadOfLineType
} from 'lib/telemetry/terminal-report-diagnostics';
import type {
  ClaimFeeAdmission,
  ConsumeDeferralCause,
  ConsumeEntryPoint,
  TransactionFailureDiagnostics
} from 'lib/telemetry/transaction-failure';
import type { UserErrorId } from 'lib/telemetry/user-visible-error-contract';
import type { VaultBalanceUnavailableReason } from 'lib/telemetry/vault-shortfall-diagnostics';
import type { UsdcxSourceChain } from 'lib/usdcx/constant';

import type { GuardianHistoryRecovery } from '../guardian/history';
import { ConsumableNote, NoteType, NoteTypeEnum } from '../types';

export interface IInputNote {
  noteId: string;
  noteBytes: Uint8Array;
}

export enum ITransactionStatus {
  Queued,
  GeneratingTransaction,
  Completed,
  Failed,
  /**
   * Its submit came back without a definite outcome, so it waits for the node's verdict (#1081). Appended, so the
   * persisted 0 to 3 keep their meaning; an older build shows such a row in no list.
   */
  Unconfirmed
}

/** The row can still produce a transaction: it is queued or generating. */
export const isLiveTransaction = (row: Pick<ITransaction, 'status'>): boolean =>
  row.status === ITransactionStatus.Queued || row.status === ITransactionStatus.GeneratingTransaction;

/**
 * A claim of one settlement kind for one swap order that has not settled yet: queued, generating, or waiting for the
 * node's verdict. Neither stamp writer marks the order settled while one is open (#1644).
 */
export const isOpenSettlementClaim = (
  row: Pick<ITransaction, 'type' | 'status' | 'extraInputs'>,
  settle: Pick<IConsumeSwapSettleExtraInputs, 'swapOrderTxId' | 'swapSettleKind'>
): boolean =>
  row.type === 'consume' &&
  row.extraInputs?.swapOrderTxId === settle.swapOrderTxId &&
  row.extraInputs?.swapSettleKind === settle.swapSettleKind &&
  (isLiveTransaction(row) || row.status === ITransactionStatus.Unconfirmed);

/** The pipeline is done with the row: it completed, failed, or waits for the node's verdict (#1081). */
export const hasLeftQueue = (row: Pick<ITransaction, 'status'>): boolean =>
  row.status === ITransactionStatus.Completed ||
  row.status === ITransactionStatus.Failed ||
  row.status === ITransactionStatus.Unconfirmed;

export type SubmitEvidenceSource = 'stage' | 'pin' | 'kill' | 'out-of-band' | 'end' | 'error-text';

/** Which never-committed row of the verdict table proved an attempt dead: row 4, row 5 or row 6. */
export type NeverCommittedBy = 'expired' | 'superseded' | 'spent_elsewhere';

/** One attempt that may have crossed its submit (#1081). Keyed by attemptId. */
export interface SubmitContextSnapshot {
  endpoint: string;
  status: string;
  hidden: string;
  leg: string;
}

export interface ISubmitEvidence {
  attemptId: string;
  submitContext?: SubmitContextSnapshot;
  capturedAt: number; // unix seconds
  source: SubmitEvidenceSource;
  transactionId?: string;
  initialCommitment?: string;
  finalCommitment?: string;
  initialNonce?: string; // decimal
  outputNoteIds?: string[]; // user output notes; [] when known empty
  // The private ones among `outputNoteIds`, read with them off the same notes; [] when known none. An applied execute's
  // landing that kept no read of its result owes these to the row's recipient.
  privateOutputNoteIds?: string[];
  nullifiers?: string[]; // [] when known empty
  refBlock?: number;
  refBlockCommitment?: string; // the network identity
  expirationBlock?: number;
  // A swap attempt's order as its leaf read it off the request before the execute: felt 1 of the PSWAP serial as
  // decimal text, and the order note's id in lower case. Both or neither. A single-key swap saves no request, so this
  // is the only record of its order a landed writer can open without the result.
  orderId?: string;
  orderNoteId?: string;
  guardianProposalNonce?: number;
  candidateKept?: true; // the guardian still holds this attempt's candidate
  initialSeenAtBlock?: number;
  otherNetworkSince?: number; // unix seconds
  landingSeenAtBlock?: number; // the block a landing judgement rested on; set once by row 1 or 3, a row 2 record may be replaced
  landingSeenBy?: 1 | 2 | 3; // the verdict row whose judgement wrote landingSeenAtBlock
  verdict?: 'never-committed' | 'unresolvable'; // sticky
  neverCommittedBy?: NeverCommittedBy; // written with a never-committed verdict; absent on one written before it existed
  endedBy?: 'kill' | 'out-of-band'; // how the attempt ended outside its pipeline; set once
  endedAt?: number; // unix seconds, with endedBy
  preSubmitEnd?: true; // the leaf's tag proved the attempt ended before its submit call
  raisedFlag?: true; // the pin, not an earlier crossing, set mayHaveSubmitted
  fromExecute?: true; // the row was an execute when this entry was made
}

/**
 * What a leaf reads off the executed and proven transaction just before it submits (#1081), and a swap's order, which
 * its leaf read off the request before the execute.
 */
export type SubmitEvidenceFields = Pick<
  ISubmitEvidence,
  | 'transactionId'
  | 'initialCommitment'
  | 'finalCommitment'
  | 'initialNonce'
  | 'outputNoteIds'
  | 'privateOutputNoteIds'
  | 'nullifiers'
  | 'refBlock'
  | 'refBlockCommitment'
  | 'expirationBlock'
  | 'orderId'
  | 'orderNoteId'
> & {
  /**
   * A single-key swap attempt's order note, `Note.serialize()` in base64, read off the request before the execute.
   * It is not an evidence field: the crossing write moves it onto the row as `extraInputs.orderNoteBytes`, before the
   * submit, and never keeps it in the evidence entry.
   */
  orderNoteB64?: string;
};

/**
 * What a stage stamp carries besides its stage (#1081): `reliable: false` for a stamp replayed from the offscreen
 * realm (see `setTransactionStage`), and the submit evidence the 'submitting' stamp brings.
 */
export interface StageDetail {
  readonly reliable?: boolean;
  readonly evidence?: SubmitEvidenceFields;
}

export type ITransactionIcon = 'SEND' | 'RECEIVE' | 'SWAP' | 'FAILED' | 'MINT' | 'DEFAULT';
export type ITransactionType =
  | 'send'
  | 'consume'
  | 'execute'
  | 'bridged-send'
  | 'bridged-receive'
  | 'earn-deposit'
  | 'earn-withdraw'
  | 'switch-guardian'
  | 'replace-hot-key'
  | 'switch-signature-scheme'
  | 'swap'
  | 'update-procedure-threshold'
  | 'register-name';

/** Each type's own display icon, as its class constructor below sets it: what a row shows when it is not failed. */
export const ICON_BY_TYPE: Readonly<Record<ITransactionType, ITransactionIcon>> = {
  send: 'SEND',
  consume: 'RECEIVE',
  execute: 'DEFAULT',
  'bridged-send': 'SEND',
  'bridged-receive': 'RECEIVE',
  'earn-deposit': 'DEFAULT',
  'earn-withdraw': 'DEFAULT',
  'switch-guardian': 'DEFAULT',
  'replace-hot-key': 'DEFAULT',
  'switch-signature-scheme': 'DEFAULT',
  swap: 'SWAP',
  'update-procedure-threshold': 'DEFAULT',
  'register-name': 'SEND'
};

/**
 * Structural Guardian operations: they rewrite the account's own authorization rather
 * than move value. Activity draws them alike, and none of them is requeueable.
 */
export const STRUCTURAL_GUARDIAN_TYPES: readonly ITransactionType[] = [
  'switch-guardian',
  'replace-hot-key',
  'switch-signature-scheme',
  'update-procedure-threshold'
];

/**
 * Which cross-chain bridge route a bridge row used. `usdcx` is Circle xReserve
 * (Sepolia USDC ↔ USDCx on Miden).
 */
export type IBridgeProvider = 'epoch' | 'agglayer' | 'usdcx' | 'near-intents';

export type IOneClickDirection = 'miden-to-evm' | 'evm-to-miden';
export type IOneClickPhase =
  | 'depositing'
  | 'known-deposit-tx'
  | 'pending-deposit'
  | 'processing'
  | 'arriving'
  | 'delivered'
  | 'refunded'
  | 'incomplete-deposit'
  | 'failed'
  // Nobody paid the deposit address before the funding deadline (plus a grace time). Terminal.
  | 'expired';

export interface IOneClickTrackingData {
  /** `evm-to-miden` is every deposit into Miden, from any origin chain. The name stays for rows already stored. */
  direction: IOneClickDirection;
  request: OneClickQuoteRequest;
  quote: OneClickQuoteResponse;
  fundingDeadline?: string;
  config: NearIntentsConfig;
  network: string;
  accountId: string;
  accountAddress: string;
  originAsset: OneClickAsset;
  destinationAsset: OneClickAsset;
  faucetId: string;
  amount: string;
  phase: IOneClickPhase;
  depositAddress?: string;
  depositMemo?: string;
  originTransactionHash?: string;
  destinationNoteIds?: string[];
  providerStatus?: OneClickProviderStatus;
  statusResponse?: OneClickStatusResponse;
  providerSubmitted?: boolean;
  updatedAt?: number;
  error?: string;
}

export interface ISendExtraInputs {
  recallBlocks?: number;
  /** Exact ISO date approved by Command Send; authoritative for the first request build. */
  calendarRecallTarget?: string;
  /** Written only by older builds: a NEAR Intents send is now a `bridged-send` row with `provider: 'near-intents'`. */
  oneClick?: IOneClickTrackingData;
  /** Non-secret bounded Red Packet summary header (<160B). Secrets NEVER live here. */
  claimPacket?: IClaimPacketBackupHeader;
  /** Non-secret Red Packet sender note descriptors for post-wipe permissionless reclaim. */
  claimPacketReclaimMeta?: {
    network: string;
    senderAccountId: string;
    createdAtBlock: number;
    feeDustFaucetId?: string;
    feeDustPerSlot?: string;
  };
  claimPacketReclaimSlots?: IClaimPacketSlotRecord[];
}

/**
 * `destinationNetwork` of a near-intents `bridged-send` whose chain has no EVM chain id that the wallet knows (Solana,
 * Bitcoin, NEAR). A negative number is never a chain id or an agglayer network id, so no reader takes it for one.
 */
export const NEAR_INTENTS_NO_EVM_CHAIN_ID = -1;

/** Lifecycle of a tracking-only EVM → Miden bridge row. */
export type IBridgedReceivePhase = 'submitting' | 'delivering' | 'ready' | 'received' | 'failed';

/**
 * epoch: a Compact deposit that landed on the source chain while Epoch refused its allocation (#2120). The USDC
 * stays in the sponsor's resource lock in The Compact. The row keeps phase `failed`, and this record is what lets
 * the sponsor's connected EVM wallet register the deposit again or withdraw it. A row restored from a backup never
 * uses it.
 */
export interface IEpochLockedDeposit {
  /** The connected EVM account that signed the deposit. Only this account can recover it. */
  sponsorAddress: string;
  /** The EVM chain of The Compact that holds the deposit. */
  chainId: number;
  /** The Compact resource lock id (ERC-6909 token id), as a decimal string. */
  lockId: string;
  /** The deposited token, the zero address for a native deposit. */
  tokenAddress: string;
  isNative: boolean;
  /** Base units this deposit added to the lock. */
  amount: string;
  /** The intent that the allocator refused: a retry registers it again over the locked balance. */
  taskTypeString: string;
  intentData: Record<string, unknown>;
  /** Unix seconds at which the wallet found the deposit locked. */
  lockedAt: number;
  /** Unix seconds at which the forced withdrawal was enabled from this wallet. */
  withdrawEnabledAt?: number;
  /** Unix seconds from which The Compact lets the sponsor withdraw. */
  withdrawableAt?: number;
  withdrawTxHash?: string;
  /**
   * Base units that the withdrawal sent back: the whole balance of the lock. This can be more than `amount`, because
   * the lock holds every deposit of the sponsor in this token on this chain.
   */
  withdrawnAmount?: string;
  /** Unix seconds at which the deposit went back to the sponsor. Final. */
  withdrawnAt?: number;
  /**
   * Unix seconds at which the wallet read the lock empty with no withdrawal of its own on record. It says nothing about
   * where the funds went. `withdrawnAt`, `withdrawTxHash` and `withdrawnAmount` stay for a withdrawal that this wallet
   * sent.
   */
  emptiedAt?: number;
  /** Unix seconds at which a retry registered the deposit again. The row then continues as a normal bridge-in. */
  reallocatedAt?: number;
}

/** One faucet's summed amount inside a batch consume. */
export interface IConsumedAssetTotal {
  faucetId: string;
  amount: bigint;
}

/**
 * Execute (dApp custom) only: the asset movement of one dry run of a custom request.
 *
 * The network fee is the canonical faucet and amount reported by this dry run. This record does not contain the
 * fee salt, the account commitment, or any other value that changes with the block or the salt.
 */
export interface ICustomTransactionEffects {
  /**
   * The dry-run result: the summary of a proposal that is not yet signed, or a local execution. The two results
   * count assets in different ways, so a change of result is a change of effects.
   */
  shape: 'summary' | 'executed';
  /** Gross value that leaves the account. One entry for each canonical faucet, sorted by faucet. */
  outgoing: IConsumedAssetTotal[];
  /** Gross value that comes into the account. One entry for each canonical faucet, sorted by faucet. */
  incoming: IConsumedAssetTotal[];
  /** NFTs that leave the account, as `faucet|asset id`, sorted. */
  outgoingNfts: string[];
  /** NFTs that come into the account, as `faucet|asset id`, sorted. */
  incomingNfts: string[];
  /** Vault changes that the dry run cannot list. */
  unlistedAssets: number;
  /** The recipient digest of each note that the request creates (not the fee note), sorted. */
  recipients: string[];
  inputNotesConsumed: number;
  outputNotesCreated: number;
  /** The network fee, as the canonical faucet and amount. Absent when the dry run reports none. */
  fee?: IConsumedAssetTotal;
  storageChanged: boolean;
}

/**
 * Execute (dApp custom) only: the effects that the user approved, from the approval-time dry run.
 *
 * The wallet proposes the row only when the generation-time dry run gives the same effects.
 */
export interface IApprovedCustomEffects extends ICustomTransactionEffects {
  /**
   * Rows queued before approvals recorded `introducedNoteIds` only: the assets of the notes that the request introduced
   * at approval, which their spending-limit charge subtracts. No longer written.
   */
  introducedCredit?: IConsumedAssetTotal[];
  /** Rows queued before approvals recorded `introducedNoteIds` only: how many consumed notes the request introduced. */
  introducedCount?: number;
  /**
   * The consumed notes that the request itself brought in, by the approval dry run's provenance check. Signing credits
   * only these; every other consumed note is value the account already held and spends. Absent means none.
   */
  introducedNoteIds?: string[];
  /** The notes that the approval dry run created for the user (not the fee note). Absent means none may carry assets. */
  approvedOutputNoteIds?: string[];
}

/**
 * What an `execute` approval lets signing move. This allowance is `executeApprovalOf`'s `signing`, recorded with its
 * holdings view by `approveCustomSimulation`. The first two go on the row's fields of the same name, the note ids on
 * its `approvedEffects`.
 */
export interface IExecuteApproval {
  approvedOutflow: IConsumedAssetTotal[];
  approvedNftOutflow: string[];
  introducedNoteIds: string[];
  approvedOutputNoteIds: string[];
}

/** One note a consume claimed, as it was queued. */
export interface IConsumedNote {
  id: string;
  senderAddress: string;
  faucetId: string;
  /** Base units of the note's first fungible asset; absent when the claimable note carried no amount. */
  amount?: bigint;
  /** Whether the queued note carried other assets; absent means its full asset list is unknown. */
  carriesMoreAssets?: boolean;
  /** Full fungible assets used by the fee gate, independent of the row's display fields. */
  feeAssets?: { faucetId: string; amount: bigint }[];
}

/**
 * The CCTP leg of a USDCx deposit from a chain with no xReserve (Base, Arbitrum): the burn on the source
 * chain mints to Circle's executor on Arc, which deposits into Arc's xReserve. Circle's forwarder does not
 * execute such messages yet, so the wallet keeps the attested message until the user executes it on Arc.
 */
export interface IUsdcxCctpLeg {
  /** Circle's domain of the source chain, the key of its Iris messages. */
  sourceDomain: number;
  /** Verified original source receipt facts, never source or execute consent. */
  sourceMessage?: string;
  messageTransmitter?: string;
  /** Destination wallet invocation ownership; hashless uncertainty never grants another gas prompt. */
  executeAttempt?: { id: string; phase: 'uncertain' | 'known'; hash?: string };
  /** The Arc relay job, committed before submission. */
  executeRelayJob?: RelayJobRef;
  /** The attested CCTP message and Circle's signature, kept once Iris reports them. */
  message?: string;
  attestation?: string;
  /** The backup receipt records the attestation step without its proof. */
  receiptBurnAttested?: boolean;
  /** The Arc transaction that executed the message, which is the xReserve deposit Circle attests. */
  executeTxHash?: string;
  /** Unix seconds the current `executeTxHash` was saved, from either side. */
  executeSavedAt?: number;
  /** An Arc execute that stayed unmined past the stall window: never adopted again, still asked about. */
  stalledExecuteTxHash?: string;
  /** An Arc execute, the wallet's or Circle's forward, that reverted; never adopted again as the execute. */
  revertedExecuteTxHash?: string;
  /** Unix seconds the last revert reopened the leg, stamped by its writer: the leg's week runs from here. */
  revertedAt?: number;
  /** Whether the burn paid Circle's forward fee, so Circle executes on Arc; absent on rows before the fee flow. */
  forwarded?: boolean;
  /** The quoted fee the burn paid on top of the amount, in source USDC base units. */
  forwardFee?: string;
  /** The forwarding service's last reported state for the message. */
  forwardState?: string;
}

/** Metadata persisted on a tracking-only EVM → Miden bridge row. */
/**
 * The delivery of an AggLayer ERC-20 deposit, saved with its row so the match outlives the document. A test network
 * registers a token's faucet on its first deposit, so a row may name only the token; its faucet and scale are then
 * read from the registry when the delivery is matched.
 */
export interface IAgglayerDelivery {
  /** The deposited ERC-20 on the source chain, lowercase. */
  originToken: string;
  /** The registry faucet for the deposited token: it mints the delivery and sends its note. Absent until registered. */
  faucetId?: string;
  /** The faucet's registry scale: a deposit of `w` source base units arrives as `floor(w / 10^scale)`. */
  scale?: number;
}

export interface IBridgedReceiveExtraInputs {
  bridgeOperation?: BridgeOperationSnapshot;
  agglayerRoute?: AgglayerRecoveryConfig;
  /** agglayer: the deposited ERC-20's delivery; absent on a native-ETH deposit, whose route names its faucet. */
  agglayerDelivery?: IAgglayerDelivery;
  epochAllocatorUrl?: string;
  provider: IBridgeProvider;
  /** EVM source chain; absent on legacy Sepolia rows. */
  sourceChainId?: number;
  usdcxSource?: UsdcxSourceChain;
  usdcxMidenDomain?: number;
  /** Connected EVM account that funded the bridge. */
  sourceAddress: string;
  /** Human-readable source-chain input, retained even if the Miden output differs. */
  sourceAmount: string;
  sourceSymbol: string;
  phase: IBridgedReceivePhase;
  oneClick?: IOneClickTrackingData;
  /**
   * The typed "you receive" amount, exact (Fast: `minTokenOut`), shown until the note is consumed.
   * Screens format it when they show it; older rows hold a Fast quote already rounded for display.
   */
  outputAmount?: string;
  outputSymbol?: string;
  evmTxHash?: string;
  /**
   * A deposit from a relay source: the relay job of the deposit batch. agglayer: the deposit screen writes it before the
   * relay POST, so a lost answer leaves a job that the reconciler reads (`check`). epoch: the Epoch store writes it when
   * a relay send ended with its outcome not known. Absent on a deposit from an external wallet.
   */
  relayJob?: RelayJobRef;
  intentNonce?: string;
  midenNoteId?: string;
  /** usdcx: the CCTP leg of an executor-route deposit; absent on a direct xReserve deposit. */
  cctp?: IUsdcxCctpLeg;
  error?: string;
  errorId?: UserErrorId;
  /**
   * usdcx: the xReserve `remoteRecipient` bytes32 the wallet signed (0x + 64 lowercase hex), written at the deposit's
   * first phase write. Absent on rows written before this field and on E2E hook rows.
   */
  usdcxRemoteRecipient?: string;
  /** Unix seconds at which the row first reached `ready`. Written once, never cleared, and kept through `failed`. */
  readyAt?: number;
  /** epoch: the deposit that is in The Compact without an allocation. See `IEpochLockedDeposit`. */
  epochLockedDeposit?: IEpochLockedDeposit;
  /**
   * epoch: unix seconds at which the wallet read the funds of this failed deposit at its deposit address. Written once
   * (`recordFundsAtSource`) and kept after the funds leave: the deposit then shows "Not bridged", not "Failed".
   */
  fundsAtSourceAt?: number;
}

/** Audit metadata for a Guardian operator switch. `previousGuardianEndpoint`
 * is optional so rows created before the audit trail remain readable. */
export interface ISwitchGuardianExtraInputs {
  previousGuardianEndpoint?: string;
  newGuardianEndpoint: string;
  // `registerFailed`: the on-chain `update_guardian` committed but registering
  // the account on the NEW operator did not land, so that operator has no record
  // of the account. Recovery is owned by guardian-sync's missing-registration
  // self-heal (`attemptMissingRegistrationSelfHeal`) - deliberately NOT the 401
  // cold-re-register self-heal, which needs a guardian state load and therefore
  // cannot run against an operator that has never seen the account.
  //
  // That self-heal talks to whatever endpoint the vault names, so it reaches the
  // NEW operator only if the endpoint write ATTEMPTED before it actually landed.
  // Completion attempts it first but does not guarantee it: both can fail, and
  // this flag and `endpointPersistFailed` can both be set on one row. When they
  // are, the vault still names the old operator, the missing-registration
  // self-heal is pointed at the wrong host, and drift reconciliation - the repair
  // `endpointPersistFailed` already names - is what recovers the account.
  registerFailed?: boolean;
  // `endpointPersistFailed`: the rotation committed on chain but the vault still
  // names the previous operator (e.g. the wallet auto-locked mid-rotation, so the
  // encrypted write was refused). Guardian drift reconciliation is the repair
  // path; recorded so a support log can tell this apart from a clean switch.
  endpointPersistFailed?: boolean;
  // `switchedDirectly` / `directSwitchReason`: this row rotated the guardian by a
  // UNILATERAL on-chain `update_guardian` instead of a proposal co-signed by the
  // outgoing operator, and the classified error that made the wallet choose that.
  // Written before the leaf executes, so the marker survives a row that then
  // fails - which is what lets `reconcileStructuralApplyFailure` read it: on a
  // post-submit apply failure it skips rebuilding a service from the operator
  // this row already found unreachable, rather than spending the WASM lock
  // waiting on it. Absent (an older row, or a coordinated switch) the reconcile
  // falls back to a deadline-bounded attempt, so a missing marker costs 30s and
  // never correctness. The two paths also differ in what state can be left
  // behind (see `registerFailed` above), and without `directSwitchReason` a
  // support log cannot tell whether the classified verdict (unreachable, cannot
  // co-sign or refused) was right.
  switchedDirectly?: boolean;
  directSwitchReason?: string;
  // `commitUnconfirmed`: the direct rotation was SUBMITTED but the wallet never
  // established that it committed. The commit wait failed without a verdict and
  // the follow-up node read came back neither committed nor discarded, so
  // `didDirectSwitchLand` answered `undefined`. Completion proceeds anyway -
  // deliberately, since the alternative strands the account on an operator the
  // direct path has already judged unreachable - but "we went ahead on no
  // evidence" is not the same fact as "it committed", and every other surface
  // used to render them identically.
  //
  // It matters more here than the optimism usually would: if the rotation did
  // NOT land, the OLD operator is still the on-chain guardian while the vault
  // now names the new one, and nothing detects that afterwards - drift compares
  // the on-chain guardian against its cached baseline, and both still name the
  // old operator, so it reports `in-sync` without ever reading the stored
  // endpoint. The receipt is the last place the user can be told, which is why
  // this is persisted rather than merely logged.
  commitUnconfirmed?: boolean;
  // `localStateNotSaved`: the switch reached the network, but its local apply failed and the
  // reconcile could not bring this device's copy of the account to the post-switch state, so it did
  // not register it on the new operator, which refuses a copy naming the old one (#1233). The
  // background self-heal adopts that state from `previousGuardianEndpoint`, registers it and clears
  // this. `registerFailed` is not set on its own for this case: its self-heal cannot repair it.
  // Coordinated rows only: the flag means that repair path exists.
  localStateNotSaved?: boolean;
  // `localStateUnrecoverable`: the same failure on a DIRECT switch, which has no repair path. The heal
  // skips it, the previous guardian never received a delta, the new one was never handed a state, the
  // account is private so the chain holds only its commitment, and running the switch again builds on
  // the stale copy. Nothing clears it; the receipt sends the user to support.
  // It also covers a direct switch whose registration was refused because the copy names another guardian key.
  localStateUnrecoverable?: boolean;
  // `switchProposalId` / `switchDeltaPushed`: a landed coordinated switch's proposal, and whether the
  // outgoing guardian took its executed delta inside the deadline (#1233). The reconcile adopts only
  // from a guardian that did, and the self-heal re-pushes the delta by this id to one that did not.
  switchProposalId?: string;
  switchDeltaPushed?: boolean;
  // `switchProposalNonce`: that proposal's nonce. When the node discards the switch, the reconcile
  // abandons this nonce's candidate, naming `switchProposalId`, on the outgoing guardian before the row
  // fails, through `abandonDiscardedCandidate`, the helper the coordinated commit wait shares (#1233).
  // Its siblings on a rotation or a threshold update are `proposalNonce` and `proposalId`.
  switchProposalNonce?: number;
  // `nodeDiscarded`: the node discarded the switch; `cancelTransaction` writes it, `isNodeDiscardedRow` reads it.
  nodeDiscarded?: boolean;
}

/**
 * Lifecycle of the EVM-side claim for a `bridged-send`. Epoch (Fast) auto-settles
 * on the destination chain, so it is `'not-applicable'`. Agglayer (Slow) requires
 * the recipient to claim on L1: it starts `'pending'`, flips to `'ready'` once the
 * deposit is claimable, then `'claiming'` → `'claimed'` (or `'failed'`).
 */
export type IBridgeClaimStatus = 'not-applicable' | 'pending' | 'ready' | 'claiming' | 'claimed' | 'failed';

/** Native base-unit cap shown at confirmation, bound to a fingerprint of the source RPC/network. */
export interface IUsdcxNetworkFeeBudget {
  faucetId: string;
  maxAmount: string;
  scope: string;
}

/** Faucet-side lifecycle, independent of the sender's transaction status. */
export interface IUsdcxBurn {
  networkFeeBudget?: IUsdcxNetworkFeeBudget;
  noteId: string;
  destinationDomain: number;
  destinationUsdc?: `0x${string}`;
  /** The Miden network where the wallet created the burn. */
  sourceNetwork?: string;
  /** The latest withdrawal attempt. Backups keep terminal failure without the mapping. */
  withdrawal?:
    | { id: string | null; revision: number; status?: 'finalized' | 'expired' | 'failed'; hasFinalizedHash?: boolean }
    | { status: 'failed'; id?: never; revision?: never };
  /** Saved by older wallets for their destination transaction lookup. */
  payoutFeeAllowance?: string;
  phase: 'pending' | 'consuming' | 'confirmed' | 'discarded';
  /** Destination balance and block saved by older wallets before the burn. */
  destinationBalanceBefore?: { balance: string; blockNumber: string };
  /** Destination balance that met the expected increase after burn confirmation. */
  destinationBalanceConfirmed?: { balance: string; blockNumber: string };
  /** Circle reported the payout as confirmed. Older rows can also have the on-chain amount and block. */
  payout?: { transactionHash?: `0x${string}`; blockNumber?: string; value?: string };
  /** When the burn first read confirmed, in ms. */
  confirmedAt?: number;
  attemptCount?: number;
  lastAttemptBlockNum?: number;
  lastError?: string;
}

export type MarketDepositVenue = 'perps' | 'predictions';

/**
 * Metadata attached to a `BridgedSendTransaction` (`bridged-send`) that funds a Perps or
 * Predictions Hyperliquid burner account, letting the transaction progress screen track the
 * full proving -> bridging -> HyperCore credit lifecycle and return cleanly.
 */
export interface IMarketDepositExtraInputs {
  venue: MarketDepositVenue;
  transferId: string;
  burnerIndex: number;
  burnerAddress: string;
  rail: 'near-intents' | 'usdcx-cctp';
  amountUsd: string;
  expectedNetUsd?: string;
  returnPath?: string;
}

/** `extraInputs` shape for a `BridgedSendTransaction`. */
export interface IBridgedSendExtraInputs {
  epochReviewedOutput?: EpochReviewedOutput;
  /** Local original unsigned collateral, for handoff comparison only; never signing authority or backup data. */
  epochCollateralRequestBytes?: Uint8Array;
  bridgeOperation?: BridgeOperationSnapshot;
  agglayerRoute?: AgglayerRecoveryConfig;
  epochAllocatorUrl?: string;
  provider: IBridgeProvider;
  usdcxBurn?: IUsdcxBurn;
  marketDeposit?: IMarketDepositExtraInputs;
  /**
   * The recipient on the destination chain. A 0x EVM address on the agglayer, epoch and usdcx routes. On the
   * near-intents route it is the address that the user typed on any configured chain (EVM, Solana, Bitcoin or NEAR),
   * never the 1Click deposit address, which is the Miden note recipient in `secondaryAccountId`.
   */
  destinationAddress: string;
  /**
   * EVM destination network: the L1 bridge's `networkID()` at creation (agglayer) or chain id (epoch, usdcx). On the
   * near-intents route, the EVM chain id when the wallet knows the chain, else `NEAR_INTENTS_NO_EVM_CHAIN_ID`, which is
   * no chain: read `destinationChain` for the name.
   */
  destinationNetwork: number;
  /** near-intents: the 1Click chain of the recipient (`eth`, `sol`, `btc`, `near`) and its display name. */
  destinationChain?: { id: string; name: string };
  /**
   * near-intents: the signed 1Click quote and its tracking state. `reconcileOneClickSwaps` submits the Miden
   * transaction id to 1Click and follows the swap until it is delivered, refunded, failed or expired.
   */
  oneClick?: IOneClickTrackingData;
  /** Miden faucet the bridged asset was sourced from. */
  sourceFaucetId: string;
  claimStatus: IBridgeClaimStatus;
  /** agglayer: this row's bound exit deposit is claimable on L1. */
  depositReady?: boolean;
  /** agglayer: L1 claim tx hash once claimed: the wallet's own, or the indexer's `claim_tx_hash` for anyone's. */
  claimTxHash?: string;
  /**
   * agglayer: the bridge indexer's `tx_hash` for this row's exit, keccak of its B2AGG note's details commitment
   * (`lib/agglayer/b2agg/exit-hash.ts`). It is the only value that binds an indexer deposit to this row. Set when
   * the note is built; a row built before that is back-filled from the bytes it kept.
   */
  agglayerExitTxHash?: string;
  /** agglayer: none of this row's bytes held its note, so it has no exit hash and is never looked up. */
  agglayerExitTxHashUnavailable?: true;
  /**
   * agglayer: a search of the address's whole history missed this row's exit, and the row was initiated before the
   * indexer's renumbering (`MIDEN_CHAIN_ID_RENUMBERED_AT`), so it is never looked up again.
   */
  agglayerExitUnfiled?: true;
  /** agglayer: `deposit_cnt` of the bound exit deposit, pinned once the indexer first reports it. */
  agglayerDepositCnt?: number;
  /** epoch: solver/intent hash (informational). */
  evmTxHash?: string;
  /**
   * epoch: blocks-until-reclaim for the send-style P2IDE bridge note. Read by
   * `sendTransaction` (its presence makes the note a recallable P2IDE).
   */
  recallBlocks?: number;
  /**
   * epoch: absolute Miden block after which the P2IDE bridge note becomes
   * reclaimable by the sender, which gates the activity detail's "Reclaim funds"
   * affordance. Stamped from the note when the row is created; older rows hold the
   * intent's estimate, written when they were demoted to Failed.
   */
  reclaimHeight?: number;
  /**
   * epoch: id of the P2IDE bridge note, stamped when it is built. Unlike
   * `outputNoteIds` it does not say the note was produced, so the reclaim UI reads
   * it only for a row whose note may exist.
   */
  reclaimNoteId?: string;
  /**
   * epoch: written by `claimBridgeSubmit` when the pipeline commits to submitting
   * the collateral note, so a row `markBridgedSendFailed` demotes afterwards may
   * hold that note under `reclaimNoteId`.
   */
  submitClaimed?: boolean;
  /**
   * epoch: intent nonce (SIO `userAddress:intentNonce`) used to poll
   * `getIntentStatus` for the receiving-chain fill, captured at send time.
   */
  intentNonce?: string;
  /**
   * epoch: the quoted destination output, exact; screens round it down when they show it. Older
   * rows hold the quote already rounded for display.
   */
  outputAmount?: string;
  /** epoch: destination output token symbol (e.g. `USDC`). */
  outputSymbol?: string;
  /** epoch: receiving-chain (destination EVM) settlement tx hash, once the intent fills. */
  fillTxHash?: string;
  /** Burner Shield: Miden-side funding provenance without storing visited dApp origins (#1416). */
  shieldFunding?: true;
  /** epoch: chain id the fill tx landed on (drives the destination explorer link). */
  fillChainId?: number;
  /** epoch: settlement status derived from polling `getIntentStatus`. */
  epochStatus?: 'pending' | 'confirmed' | 'failed';
}

/**
 * `extraInputs` shape for an `EarnDepositTransaction`. Opening an Epoch lending
 * position spends Miden-held collateral by sending a recallable P2IDE note to the
 * solver's allocator (same mechanics as an Epoch `bridged-send`), while the EVM
 * lending leg is solver-fulfilled - so there is no manual claim. The typed EVM
 * address is the position owner / intent sponsor.
 */
export interface IEarnDepositExtraInputs {
  epochAllocatorUrl?: string;
  /** 0x EVM address that owns the resulting lending position (intent sponsor). */
  evmRecipient: string;
  /** Epoch market identifier (`PROTOCOL:chainId:token`) the deposit targets. */
  marketUid: string;
  /** Miden faucet the deposited collateral was sourced from. */
  sourceFaucetId: string;
  /** blocks-until-reclaim for the P2IDE note - its presence makes the note recallable. */
  recallBlocks?: number;
  /** intent nonce (SIO `userAddress:intentNonce`) used to poll `getIntentStatus`. */
  intentNonce?: string;
  /** solver/intent hash (informational). */
  evmTxHash?: string;
  /** quoted destination deposit size; nothing writes or displays it today. */
  outputAmount?: string;
  /** destination token symbol (e.g. `USDC`). */
  outputSymbol?: string;
  /** settlement status derived from polling `getIntentStatus`. */
  epochStatus?: 'pending' | 'confirmed' | 'failed';
  /** Protocol string a deposit hashes. Absent on a row queued before it was stored. */
  protocol?: '1delta' | 'dummy-lending';
  /** Chain of the Earn market. Absent on a legacy row. */
  chainId?: number;
}

/**
 * Phase of a Miden Name registration. The order is
 * `requested → submitted → issued → claiming → owned`. `failed` is terminal.
 *   - requested : the row is queued; the register note is not on chain yet
 *   - submitted : the transaction with the register note is committed
 *   - issued    : the registry consumed the note and issued the name
 *   - claiming  : a consume row for the delivery note is queued
 *   - owned     : the consume of the delivery note is complete
 *   - failed    : see `MidenNameFailure`
 */
export type MidenNamePhase = 'requested' | 'submitted' | 'issued' | 'claiming' | 'owned' | 'failed';

/**
 * Cause of a `failed` Miden Name registration.
 *   - tx-failed    : the register transaction failed
 *   - discarded    : the registry discarded the register note
 *   - taken        : an other account got the name first
 *   - expired      : the chain passed the reclaim height and the registry did not consume the note
 *   - claim-failed : the consume of the delivery note failed
 */
export type MidenNameFailure = 'tx-failed' | 'discarded' | 'taken' | 'expired' | 'claim-failed';

/**
 * `extraInputs` shape for a `RegisterNameTransaction`. This row is the record of
 * the registration: the tracker patches `phase` monotonically through
 * `patchRegisterNameExtraInputs` (complete.ts).
 */
export interface IRegisterNameExtraInputs {
  /** The label without the `.miden` suffix. */
  label: string;
  /** Network name (`MIDEN_NETWORK_NAME` value) at the time of the build. */
  network: string;
  /** Id (hex) of the public register note in `requestBytes`. */
  registrationNoteId: string;
  /** Block after which the payer can reclaim the register note. */
  reclaimHeight: number;
  /** Chain tip at the time of the build. */
  builtAtBlock: number;
  /** Price of the name in base units of the payment token (a decimal string). */
  priceBaseUnits: string;
  /** Network (sponsorship) fee in base units (a decimal string). */
  networkFeeBaseUnits: string;
  phase: MidenNamePhase;
  failure?: MidenNameFailure;
  lastError?: string;
  /** Id (hex) of the note that delivers the name to the account. */
  deliveryNoteId?: string;
  /** Id of the consume row that claims the delivery note. */
  claimTxId?: string;
  /** How many failed claim attempts this registration has made. */
  claimAttempts?: number;
  /** First block of the next delivery scan. */
  deliveryScanFrom?: number;
  /** Wall-clock time (ms since epoch) of the last phase change. */
  phaseUpdatedAt: number;
}

/** Link from a consume row (or one of its batched notes) to a `register-name` row. */
export interface IMidenNameClaimLink {
  label: string;
  /** Id of the `register-name` row. */
  registerTxId: string;
}

/** `extraInputs` shape for a consume row that claims a Miden Name delivery note. */
export interface IConsumeMidenNameExtraInputs {
  midenNameClaim?: IMidenNameClaimLink;
  /** Per-note claim links for batch consume rows (`noteIds`), keyed by lowercased note id. */
  midenNameClaims?: Record<string, IMidenNameClaimLink>;
}

/**
 * Lifecycle of an `earn-withdraw` row. The row is born `Completed` (never enters
 * the prove/submit FIFO loop - see `EarnWithdrawTransaction`); its in-flight look
 * comes entirely from this phase, mirroring `bridged-send`'s `epochStatus` chip.
 *   - redeeming  : row created, the gasless withdraw+swap+bridge intent is in flight
 *   - delivering : the Epoch intent settled; the bridged note is on its way to Miden
 *   - received   : the bridged note was auto-consumed; the row's `amount` patched from it
 *   - failed     : the intent failed / expired, or the row was reconciled dead
 */
export type IEarnWithdrawPhase = 'redeeming' | 'delivering' | 'received' | 'failed';

export interface IEarnWithdrawPreparedExecution extends PreparedExecution {
  readonly attemptId: string;
  readonly delivery: {
    readonly allocationIndex: number;
    readonly owner: string;
    readonly nonce: string;
    readonly destinationChainId: number;
    readonly recipientAccountId: string;
    readonly destinationFaucetId: string;
  };
}

/**
 * `extraInputs` shape for an `EarnWithdrawTransaction`. Smart Withdraw redeems an
 * Epoch lending position and bridges the underlying back to Miden as a single
 * gasless intent (`sdk.helpers.executeActions`), so there is no Miden-side note to
 * prove/submit - the row is a tracking-only record whose lifecycle lives in `phase`.
 */
export interface IEarnWithdrawExtraInputs {
  /** Reviewed delivery floor for amount-selected withdrawals; source retries must not lower it. */
  reviewedMinimumReceivedAtomic?: string;
  epochAllocatorUrl?: string;
  underlyingAddress?: string;
  /** 0x EVM address that owned the redeemed lending position (intent sponsor). */
  evmOwner: string;
  /** Epoch market identifier (`PROTOCOL:chainId:token`) the withdrawal redeemed. */
  marketUid: string;
  /** Miden faucet the bridged funds land on (destination asset). */
  destinationFaucetId: string;
  /** Human-decimal amount the user asked to withdraw (source side). */
  sourceAmount: string;
  /** Source token symbol (e.g. `USDC`). */
  sourceSymbol: string;
  /** The source token's decimals when the withdrawal was created, so a retry never waits on the token's read. */
  sourceDecimals?: number;
  phase: IEarnWithdrawPhase;
  /** intent nonce (SIO `userAddress:intentNonce`) used to poll `getIntentStatus`. */
  withdrawIntentNonce?: string;
  submissionAttemptId?: string;
  attemptStartedAt?: number;
  submissionState?: 'preparing' | 'prepared' | 'accepted';
  preparedExecution?: IEarnWithdrawPreparedExecution;
  /** solver/settlement EVM tx hash, once known. */
  evmTxHash?: string;
  /** Miden note id of the bridged-in note, once it lands and is consumed. */
  midenNoteId?: string;
  /** actual bridged amount; nothing writes it today (the row's own `amount` records what landed). */
  outputAmount?: string;
  /**
   * the bridged note's source token symbol (the EVM side), recorded when the note is consumed; not the delivered asset.
   */
  outputSymbol?: string;
  /** failure reason, set alongside `phase === 'failed'`. */
  error?: string;
  /** Protocol string a deposit hashes. A retry refuses a row that has none. */
  protocol?: '1delta' | 'dummy-lending';
  /** Chain the withdrawal executes on. A retry may derive it from `marketUid` when `protocol` is present. */
  chainId?: number;
}

/**
 * Bridge-in (EVM → Miden) metadata attached to the `consume` row that claimed
 * the bridged note. Epoch auto-consumes the note, so that consume row is the
 * only Miden-side trace of the deposit - tagging it lets the activity views
 * render it as a bridge row instead of a plain receive.
 */
export interface IBridgeInInfo {
  provider: IBridgeProvider;
  /** Human-readable EVM-side input amount the user deposited. */
  sourceAmount?: string;
  /** EVM-side input token symbol (e.g. USDC). */
  sourceSymbol?: string;
  /** agglayer: the deposited ERC-20's address, lowercase, copied from the tracker it settled; absent for ETH. */
  sourceToken?: string;
  /** epoch: intent nonce (SIO `userAddress:intentNonce`) of the originating intent. */
  intentNonce?: string;
  intentOwner?: string;
  earnWithdrawAttemptId?: string;
  /** epoch: the allocator the intent's row saved, which its note-id poll asks; absent on an older registration. */
  epochAllocatorUrl?: string;
  /** EVM-side deposit/fill tx hash, when known. */
  evmTxHash?: string;
  /** Miden-side note id the bridge-in resolved to, copied on by `applyBridgeInInfoForNotes`. */
  midenNoteId?: string;
  /**
   * When the bridged note originates from a Smart Withdraw, the `earn-withdraw`
   * row id it belongs to. On consume, that row is patched to `received` and this
   * consume row is suppressed from the activity list (the withdraw row is the
   * single trace). Absent for plain EVM→Miden deposits.
   */
  earnWithdrawTxId?: string;
  /** Tracking-only `bridged-receive` row this consumed note completes. */
  bridgeReceiveTxId?: string;
}

/** `extraInputs` shape for a `consume` row that claimed a bridged-in note. */
export interface IConsumeBridgeInExtraInputs {
  bridgeIn: IBridgeInInfo;
}

/**
 * `extraInputs` shape for a `consume` row queued by swap settlement
 * (`reconcileSwapOrderNotes`). History suppresses these rows while the linked
 * swap row exists - the swap row is the single trace of the whole order.
 */
export interface IConsumeSwapSettleExtraInputs {
  /** The `SwapTransaction.id` whose order this consume settles. */
  swapOrderTxId: string;
  /** Payback claim on fill vs. expiry-driven reclaim of the remaining tip. */
  swapSettleKind: 'settle' | 'reclaim';
  /**
   * Queued by a settlement pass that split the order over several claims, each at most MAX_NOTES_PER_UNATTENDED_CLAIM
   * notes of one kind (#1644). Its completion never stamps the order: the settlement tick stamps it once no note of
   * the order is left to claim.
   */
  swapSettlePartial?: boolean;
  /**
   * The fill round of each payback this claim covers, by note id. One fill pays one payback, so classification
   * refuses a further note at a round such a claim holds: a copied payback attachment never buys a claim of its own.
   * A pass admits at most one unnamed note of a round, and the other copies are ordinary incoming payments.
   */
  swapPaybackDepths?: Record<string, number>;
  /**
   * The requested-asset amount each payback this claim covers carries, by note id, in base units as a decimal string.
   * Classification sums the amounts of the rounds held here against the fill the order's lineage shows.
   */
  swapPaybackAmounts?: Record<string, string>;
}

/**
 * `extraInputs` shape for a `consume` row that fills a public GC sale note (an Arcade purchase,
 * `initiateGcPurchaseTransaction`). The row's note is the seller's PSWAP note as the node holds it, never an input
 * note this client tracks, so its fee-aware request is built in the proposal's hold and persisted as `requestBytes`,
 * like a recovered order's reclaim. Amounts are decimal base-unit strings, since `extraInputs` is stored as JSON.
 */
export interface IConsumeGcPurchaseExtraInputs {
  gcPurchase: {
    /** The sale note the purchase fills, the live tip of the seller's PSWAP lineage when it was queued. */
    saleNoteId: string;
    /** The seller account the note's storage names as creator. */
    sellerAccountId: string;
    /** The pay asset's faucet (USDCx) and the fill paid into the note, in base units. */
    payFaucetId: string;
    fillAmount: string;
    /** The GC faucet and the GC the fill buys by the PSWAP script's arithmetic, in base units. */
    gcFaucetId: string;
    expectedAmount: string;
  };
}

export interface IConsumeClaimPacketExtraInputs {
  claimPacketClaim?: IConsumeClaimPacketLink;
  /** Recipient claim identity retained in encrypted history. */
  claimPacketClaimedPackId?: string;
  /** Batch sender reclaim of multiple unclaimed expired Red Packet slots. */
  claimPacketReclaimSlots?: IConsumeClaimPacketLink[];
  /** Reclaim inputs confirmed by the executed transaction, carried in encrypted history. */
  claimPacketReclaimSettlement?: { packId: string; noteIds: string[] };
}

export type IConsumeExtraInputs = Partial<IConsumeBridgeInExtraInputs> &
  Partial<IConsumeSwapSettleExtraInputs> &
  Partial<IConsumeGcPurchaseExtraInputs> &
  Partial<IConsumeMidenNameExtraInputs> &
  Partial<IConsumeClaimPacketExtraInputs>;

/**
 * Sub-phase of a transaction while `status === GeneratingTransaction` (or
 * still `Queued` during the initial sync). Drives the modal's per-stage
 * label so users see what the wallet is actually doing during the 3-8s
 * spinner window. Not all stages apply to all tx types:
 *   - syncing              : all types, before `syncState()`
 *   - sending              : legacy broad SDK execute→prove→submit→apply span
 *   - creating-proposal    : Guardian only, while building the multisig proposal
 *   - signing-proposal     : Guardian only, while the guardian signs the proposal
 *   - signing-locally      : direct switch-guardian only, while the wallet's own
 *                            hot+cold keys sign - no operator is contacted, which
 *                            is why this cannot reuse `signing-proposal`: that
 *                            stage's copy says the guardian is signing, and the
 *                            direct path exists precisely because it is not
 *   - executing            : Guardian only, while executing the signed request
 *   - proving              : Guardian only, while proving the executed transaction
 *   - submitting           : Guardian only, while submitting the proven transaction
 *   - confirming           : send-private + switch-guardian, during `waitForTransactionCommit`
 *   - registering-guardian : switch-guardian only, during post-commit guardian re-registration
 *   - delivering           : send-private only, during `sendPrivateNote`
 *   - guardian-syncing     : Guardian only, while syncing guardian state after submission
 *   - complete             : final stage marker before/at terminal status
 *
 * Declared as a runtime tuple with {@link ITransactionStage} DERIVED from it, so
 * the list exists at runtime for code that must validate a stage it did not
 * produce - the SW's reverse-IPC listener takes stage stamps off the extension
 * message bus, where a `stage: ITransactionStage` field on a message type is a
 * compile-time claim about a value the compiler never saw. Deriving the union
 * from the tuple (rather than keeping a hand-copied parallel array) makes that
 * check impossible to drift from the union.
 */
export const TRANSACTION_STAGES = [
  'syncing',
  'sending',
  'creating-proposal',
  'signing-proposal',
  'signing-locally',
  'executing',
  'proving',
  'submitting',
  'confirming',
  'registering-guardian',
  'delivering',
  'guardian-syncing',
  'guardian-synced',
  'complete'
] as const;

export type ITransactionStage = (typeof TRANSACTION_STAGES)[number];

/**
 * Whether a private note's body has reached the transport layer.
 *
 * Separate from `status` because they answer different questions and can disagree
 * in the way that matters most. `status` tracks the TRANSACTION, which is on chain
 * and irreversible; this tracks DELIVERY, which is the only thing that makes a
 * private note reachable at all - the chain carries a commitment, not the note. A
 * send can be legitimately Completed (the assets have left the account, so Failed
 * would be untrue and would offer a Retry that spends again) while its note
 * reached nobody.
 *
 * Absent means the question does not apply or predates this field: a public send
 * needs no relay, and rows written by an older build never recorded one.
 *
 *   - `pending`     - a relay is OWED. Written BEFORE the relay is attempted,
 *                     together with the evidence needed to reason about it later,
 *                     so an interruption mid-relay leaves a record rather than
 *                     nothing. This is the state the wallet previously had no way
 *                     to represent, which is why an interrupted relay was
 *                     indistinguishable from a successful one.
 *   - `relayed`     - the transport is believed to HOLD the note: it acknowledged
 *                     the push, which it also does for a note it already stores
 *                     (the 0.17 transport answers a duplicate as it does a new
 *                     note). Deliberately not terminal, for two separate reasons. An empty
 *                     `SendNoteResponse` means acceptance is not proof of storage, so
 *                     the row stays eligible for the re-push sweep, which tests
 *                     exactly that. And even a genuinely stored note can be
 *                     unreachable: the recipient's opaque pagination cursor never
 *                     goes back, so one that advanced past the note leaves it
 *                     invisible forever (note-transport-service#77) - a case NO
 *                     re-push can repair (see `note-delivery-sweep.ts`) and only the
 *                     nullifier can settle. `relayed` therefore means "believed to be
 *                     in flight", never "delivered".
 *   - `confirmed`   - the note was CONSUMED on chain. This is the only positive
 *                     proof of delivery available: the recipient cannot consume a
 *                     private note without having received its body, so the
 *                     nullifier is the receipt. Terminal.
 *   - `undelivered` - the relay was attempted and did not succeed. Not necessarily
 *                     permanent: the SDK does not re-send it, but the delivery
 *                     sweep does (`note-delivery-sweep.ts`), and a push the
 *                     transport acknowledges moves the row to `relayed`.
 */
export type INoteDeliveryState = 'pending' | 'relayed' | 'confirmed' | 'undelivered';

/** A requeue arm whose repeated requeues of one row back that row off; see `ITransaction.requeueStreak`. */
export type IRequeueStreakArm =
  | 'guardian-unreachable'
  | 'guardian-pending-conflict'
  | 'guardian-rate-limited'
  | 'node-unreachable'
  | 'chain-fee-unknown';

export interface IRequeueStreak {
  arm: IRequeueStreakArm;
  /** How many requeues in a row `arm` has made, the latest included. */
  count: number;
}

const FAILED_ONE_CLICK_PHASES: ReadonlySet<string> = new Set(['refunded', 'failed', 'expired']);
const FAILED_ONE_CLICK_PROVIDER_STATUSES: ReadonlySet<string> = new Set(['REFUNDED', 'FAILED']);

/**
 * True when a send row failed on chain or entered a terminal delivery or bridge failure state.
 * Shared by Recents (to suppress sendCount and Last sent while keeping the attempt) and recipient evidence.
 */
export function isSendFailure(row: { type?: unknown; status?: unknown; extraInputs?: unknown }): boolean {
  if (row.status === ITransactionStatus.Failed) return true;
  if (row.type !== 'send' && row.type !== 'bridged-send') return false;
  const extra =
    row.extraInputs && typeof row.extraInputs === 'object' ? (row.extraInputs as Record<string, unknown>) : undefined;
  const oneClick =
    nearIntentsSendTrackingOf(row as Pick<ITransaction, 'type' | 'extraInputs'>) ??
    (extra?.oneClick && typeof extra.oneClick === 'object'
      ? (extra.oneClick as Partial<IOneClickTrackingData>)
      : undefined);
  if (oneClick) {
    if (typeof oneClick.phase === 'string' && FAILED_ONE_CLICK_PHASES.has(oneClick.phase.toLowerCase())) {
      return true;
    }
    const providerStatus = oneClick.providerStatus ?? oneClick.statusResponse?.status;
    if (typeof providerStatus === 'string' && FAILED_ONE_CLICK_PROVIDER_STATUSES.has(providerStatus.toUpperCase())) {
      return true;
    }
  }
  if (row.type !== 'bridged-send' || !extra) return false;
  if (extra.epochStatus === 'failed' || extra.claimStatus === 'failed') return true;
  const usdcxBurn =
    extra.usdcxBurn && typeof extra.usdcxBurn === 'object' ? (extra.usdcxBurn as Partial<IUsdcxBurn>) : undefined;
  if (!usdcxBurn) return false;
  return (
    usdcxBurn.phase === 'discarded' || (usdcxBurn.phase === 'confirmed' && usdcxBurn.withdrawal?.status === 'failed')
  );
}

export function canSupplyRecipientEvidence(row: {
  type?: unknown;
  status?: unknown;
  restoredFromBackup?: unknown;
  extraInputs?: unknown;
}): boolean {
  return (row.type === 'send' || row.type === 'bridged-send') && !row.restoredFromBackup && !isSendFailure(row);
}

export interface ITransaction {
  /** Display-only recipient name verified when this send was created. */
  recipientName?: string;
  /** Origin network stamped at queue time for private badge evidence. Legacy/imported rows cannot earn credit. */
  badgeNetwork?: string;
  /** Network used when recovered history was freshly read through canonical endpoints. */
  recoveredBadgeNetwork?: string;
  /** Local revision used to detect changed badge evidence; backups cannot supply it. */
  badgeEvidenceRevision?: string;
  recipientEvidence?: [sender: string, recipient: string];
  recipientEvidencePending?: 1;
  /**
   * Set on a row rebuilt from a Guardian operator's retained history, and the
   * only field that means so; `recovery` is the data such a row, or a local row
   * it matched, carries. History and HistoryDetails key the recovered title and
   * icon and the suppressed bridge, swap and earn-settlement UI on it, and the
   * history merge replaces or merges only rows carrying it. `restoredFromBackup`,
   * set with it, is what keeps the processing loop and retry away from such a
   * row, and the delivery sweep to receipt checks.
   */
  recovered?: boolean;
  /** The original device's outcome for a read-only backup receipt. */
  restoredOutcomeUnconfirmed?: boolean;
  recovery?: GuardianHistoryRecovery;
  id: string;
  type: ITransactionType;
  accountId: string;
  amount?: bigint;
  delegateTransaction?: boolean;
  secondaryAccountId?: string;
  faucetId?: string;
  noteId?: string;
  /** All note ids for batch consume transactions (noteId is the first) */
  noteIds?: string[];
  noteType?: NoteType;
  /** Consume only: per-faucet totals of a batch claim (see `ConsumeTransaction`). */
  assetTotals?: IConsumedAssetTotal[];
  /** Consume only: each claimed note's facts, as queued (see `ConsumeTransaction`). Not indexed. */
  consumedNotes?: IConsumedNote[];
  /**
   * Consume only: queued by the everyday-key rotation gate to fund the rotation's fee
   * (#805). Generation signs such a row with the recovery key after proving every note
   * native; any other consume for a rotation-pending account is refused. Not indexed.
   */
  rotationFunding?: true;
  /**
   * Consume only: the entry point that queued the row, stamped when it is created and named by a failed claim's crash
   * report. Absent on rows queued before it and on rows no queue call made (recovered history). Not indexed.
   */
  consumeEntryPoint?: ConsumeEntryPoint;
  /** Most recent automatic requeue cause. Survives pickups; explicit Retry clears it. Not indexed. */
  lastDeferral?: ConsumeDeferralCause;
  /**
   * Closed subcause when `lastDeferral === 'guardian_backpressure'`. Bound to `deferralAt` / `deferralSeq`,
   * which are not reported. Not indexed.
   */
  backpressureReason?: BackpressureReason;
  /**
   * Closed outcome of `releaseUnabandonedCandidate`, reported only when `lastDeferral === 'guardian_backpressure'` and
   * `backpressureReason === 'conflict_pending_delta'`. One-shot transitions (`other_endpoint`,
   * `abandon_window_expired`, `abandon_succeeded`) may stay stored across intervening requeues in the same queued
   * incarnation when follow-up attempts only see the cleared or unmarked candidate state they produced. Bound to
   * `deferralAt` / `deferralSeq`, which are not reported. Not indexed.
   */
  candidateAbandonOutcome?: CandidateAbandonOutcome;
  /**
   * Automatic requeue count for this queued incarnation, capped at `DEFERRAL_COUNT_MAX_STORED` and reported only as a
   * bucket. Bound to `deferralAt` / `deferralSeq`, which are not reported. Not indexed.
   */
  deferralCount?: number;
  /** `initiatedAt` the deferral diagnostics were recorded for. Not reported. */
  deferralAt?: number;
  /** `queuedSeq` the deferral diagnostics were recorded for, or null when the row had none. Not reported. */
  deferralSeq?: number | null;
  /**
   * Strongest way the processing loop has looked at this queued incarnation. Survives a restart.
   * Bound to `queueSightingAt` / `queueSightingSeq`, which are not reported. Not indexed.
   */
  queueSighting?: 'not_reached' | 'in_progress_gate' | 'row_ineligible' | 'selected';
  /** `initiatedAt` the sighting was recorded for. Not reported. */
  queueSightingAt?: number;
  /** `queuedSeq` the sighting was recorded for, or null when the row had none. Not reported. */
  queueSightingSeq?: number | null;
  /**
   * Last head-of-line blocker observed when `queueSighting` was `not_reached` or `in_progress_gate`.
   * Bound to `queueSightingAt` / `queueSightingSeq`, which are not reported. Not indexed.
   */
  headOfLineType?: HeadOfLineType;
  headOfLineStatus?: HeadOfLineStatus;
  headOfLineStage?: HeadOfLineStage;
  /**
   * Latest pre-send sync step for this queued incarnation. Bound to `preflightSyncAt` / `preflightSyncSeq`,
   * which are not reported. Not indexed.
   */
  preflightSync?: 'entered' | 'returned' | 'threw';
  /** Closed error class when `preflightSync === 'threw'`. Bound to `preflightSyncAt` / `preflightSyncSeq`. Not indexed. */
  preflightSyncErrorClass?: PreflightSyncErrorClass;
  /** `initiatedAt` the sync step was recorded for. Not reported. */
  preflightSyncAt?: number;
  /** `queuedSeq` the sync step was recorded for, or null when the row had none. Not reported. */
  preflightSyncSeq?: number | null;
  /** Consume fee gate's last admission reason. Survives pickups; explicit Retry replaces it. Not indexed. */
  feeAdmission?: ClaimFeeAdmission;
  /** Closed reason when `feeAdmission` was `balance_unknown`. Not indexed. */
  feeBalanceUnknownReason?: VaultBalanceUnavailableReason;
  /**
   * Execute (dApp custom) only: per-faucet value LEAVING the account, taken from the approval-time
   * dry run that the confirmation sheet already renders.
   *
   * A custom request carries opaque `requestBytes`, so an execute row has no top-level
   * `faucetId`/`amount` and the spending-limit policy could not see it as a spend at all - which
   * made "send it as a custom transaction" a way around a configured cap. These totals are what
   * the policy counts instead.
   */
  spentAssetTotals?: IConsumedAssetTotal[];
  /**
   * Execute (dApp custom) only: the effects that the user approved. See `IApprovedCustomEffects`. A row without this
   * value is not proposed.
   */
  approvedEffects?: IApprovedCustomEffects;
  /**
   * Execute only: per-faucet value leaving the account's holdings. This allowance is `executeApprovalOf`'s `signing`,
   * recorded with its holdings view by `approveCustomSimulation`. A consumed note the account already held counts as
   * value it spends. Signing lets at most this leave (`proposal-effect-guard.ts`); a row without it falls back to
   * `spentAssetTotals`.
   */
  approvedOutflow?: IConsumedAssetTotal[];
  /**
   * Execute only: the complete identity (`nftKey`) of each NFT the approval-time dry run showed leaving the account's
   * holdings. Signing lets exactly these leave (`proposal-effect-guard.ts`); a row without it, or with a failed dry
   * run, may send none.
   */
  approvedNftOutflow?: string[];
  /**
   * Bridged send and Earn deposit only: the one own output note their request bytes create, lowercased as the summary
   * decode spells a created note's id. The bytes are built before signing, so the id is recorded where they are built
   * and signing lets the transaction create only this note (`proposal-effect-guard.ts`); its id commits to the note's
   * recipient, assets and serial. A row without it is not signed.
   */
  approvedOutputNoteIds?: string[];
  /** Set when signing refused the proposal for moving more than was approved (#2147). A retry would refuse again. */
  proposalEffectRefused?: true;
  /**
   * What this row sent, in micro-dollars, as valued when it was queued.
   *
   * Stamped once and never revalued: the rolling window sums these, so a price move must not
   * silently change what a past transaction consumed of the cap. Absent on rows written before
   * USD limits existed and on rows whose assets the price feed does not cover; both contribute
   * nothing, which is the same verdict the policy reaches for an uncovered asset today.
   */
  spentUsd?: bigint;
  transactionId?: string;
  spendingLimitAuthorizationId?: string;
  /**
   * Fee this transaction actually paid, in the fee asset's smallest unit.
   *
   * Read from the emitted TX_FEE note rather than computed: the charge scales
   * with the transaction's cycle count, which is only known after it runs.
   * Absent on rows written before fees, and on zero-fee chains.
   */
  feeAmount?: bigint;
  feeFaucetId?: string;
  requestBytes?: Uint8Array;
  awaitingRecoverySeed?: boolean;
  /** Start of the seed input wait, in seconds. */
  recoverySeedRequestedAt?: number;
  status: ITransactionStatus;
  initiatedAt: number;
  /** Time this row was first queued, in seconds; retries preserve this while re-stamping `initiatedAt`. */
  firstInitiatedAt?: number;
  /**
   * Monotonic enqueue sequence, in milliseconds, used ONLY to break `initiatedAt`
   * ties when the processing loop picks the next queued row.
   *
   * `initiatedAt` is whole seconds, so every row queued within the same second ties.
   * `Array.prototype.sort` is stable, so a tie preserved whatever order Dexie
   * returned - primary-key order, and the primary key is a random `uuid()`. FIFO was
   * therefore only approximate, and any caller that enqueued in a deliberate order had
   * that order silently randomized. Claim All depends on exactly this: it queues the
   * native-asset group FIRST so the claim that funds the vault runs before the claims
   * that must pay a fee out of it.
   *
   * Optional because rows written before this field exist; they sort as `0`, i.e. ahead
   * of new rows within the same second, which is true of them.
   */
  queuedSeq?: number;
  processingStartedAt?: number;
  completedAt?: number;
  displayMessage?: string;
  displayIcon: ITransactionIcon;
  inputNoteIds?: string[];
  /**
   * Written on a dApp custom (`execute`) row only, which completion may re-type: every note the transaction will
   * consume, recorded when it is queued, the notes it carries (`importNotes`) included. While the row is live or
   * awaiting its verdict, and for a grace window after it completes, these are held out of auto-consume and refused by
   * the claim dedup (`isNoteHoldingRow`). Kept apart from `inputNoteIds`, the dApp's own list, which completion
   * overwrites with the executed inputs and history recovery matches rows on. Absent on rows queued before it existed,
   * which hold nothing.
   */
  heldNoteIds?: string[];
  /**
   * The dApp origins this wallet answered with this row's id, exactly as `processDApp` received them: the origin that
   * created it, and any origin whose consume request the dedup answered with it. Only these may wait on the row's
   * result, and only while they hold a session on its account (`waitForTransaction`, #1416). Absent on every row the
   * wallet made itself and on rows written before it existed, which no dApp may wait on. Not indexed; backups neither
   * carry nor restore it.
   */
  dappOrigins?: string[];
  /** Local Activity attribution to the approved origin that created this row. */
  initiatingDappOrigin?: string;
  outputNoteIds?: string[];
  /** The private output notes a custom row owes the relay, all of which its `noteDelivery` covers; see `relayNoteIdsOf`. */
  relayNoteIds?: string[];
  /** The account a custom row's private notes were relayed to, kept apart from `secondaryAccountId`; see `relayRecipientOf`. */
  relayRecipientId?: string;
  /**
   * The owed private notes the transport has acknowledged, each added as its relay or re-push is acknowledged. The
   * undelivered label counts the owed notes missing from it. Absent on a row written before acknowledgements were
   * recorded, or with none yet; there `noteDelivery` decides, and `relayed` counts as every owed note acknowledged.
   */
  relayAckedNoteIds?: string[];
  /**
   * Owed private notes that can never be pushed: no relayable note could be built from them when the row completed, or
   * a push found no relayable copy in this client's store. The sweep never pushes them again, and a row whose every
   * owed note is here has nothing to push at all.
   */
  relayDeadNoteIds?: string[];
  extraInputs?: any;
  /** User-facing failure reason (possibly a friendly rewrite - see `rawError`). */
  error?: string;
  /** The untouched thrown error, kept when `error` was rewritten to a friendlier message. */
  rawError?: string;
  /**
   * Set on every row restored from a backup file. A dump is an archive of what
   * happened, so a restored row is a RECORD and must never become WORK: its
   * contents - recipient, amount, `requestBytes` - come from whoever authored
   * the file, and the FIFO loop and the Retry button both drive rows into the
   * signer without re-confirming any of that. `importDb` lands these rows in
   * `Failed`; this flag is what keeps them there.
   */
  restoredFromBackup?: boolean;
  retainedRecoverySpend?: boolean;
  /** Bridge details from a peer for a claim this device already recorded. */
  backupBridgeReceipt?: { bridgeIn: IBridgeInInfo; displayMessage?: string };
  /**
   * The account commitment after this transaction: the final account header of its result, as the device that made
   * it read it. Only for a Completed row with no notes (a rotation, a Guardian switch, a threshold update): the
   * encrypted backup reads it from `resultBytes` before the reaper releases them (`recordFinalAccountCommitments`)
   * and carries it in the receipt (`fc`). The Guardian history pass ties its record of the transaction to such a
   * receipt by it, since nothing else that both carry names the transaction. A record only, never an input.
   */
  finalAccountCommitment?: string;
  resultBytes?: Uint8Array;
  /**
   * Base64-encoded full `Note` bytes created by a Guardian-delegated execution, which has no local
   * `resultBytes`. Read by `waitForTransactionCompletion` (`window.miden.waitForTransaction`); empty
   * for delegated consumes that emit no user output notes. Reclaimed alongside `resultBytes`.
   */
  delegatedOutputNotes?: string[];
  /**
   * Serialized authenticated `NoteFile` bytes for a Guardian-delegated private send, whose output
   * note is absent from the local client store. Used by the delivery sweep for retries and
   * verification pushes and as a fallback for `ExportNoteRequest`. Never included in encrypted
   * backup receipts; reclaimed once delivery is confirmed or retries/verifies end.
   */
  delegatedNoteFileBytes?: Uint8Array;
  /**
   * Whole seconds at which the reaper (`transaction/trim-result-bytes.ts`) released `resultBytes`. A Completed row
   * without `resultBytes` carries it only if the result was released; otherwise it never stored one.
   */
  resultReleasedAt?: number;
  /**
   * Current sub-phase during active processing. Readers should treat this
   * as informational only - it is overwritten without coordination with
   * `status`, and is stale once `status` reaches `Completed`/`Failed`.
   */
  stage?: ITransactionStage;
  /** Closed authentication categories only; request values never enter a report. */
  failureDiagnostics?: TransactionFailureDiagnostics;
  /**
   * Wall-clock (ms since epoch) of the first time each processing stage was
   * entered, recorded by `setTransactionStage` (plus a synthetic `complete`
   * stamp written when the row reaches `Completed`). The generating-transaction
   * screen derives per-step durations from these persisted stamps rather than
   * observing live `stage` transitions - a Dexie `liveQuery` coalesces rapid
   * adjacent stage writes, which would otherwise drop a step's start/end and
   * leave its duration blank. First-entry-wins WITHIN one attempt: a stage
   * re-entered during the same run keeps its original entry time (the meaningful
   * boundary for step timing). A requeue clears the whole map, so the next
   * attempt records its own boundaries rather than the first attempt's.
   */
  stageTimestamps?: Partial<Record<ITransactionStage, number>>;
  /**
   * Earliest time (unix seconds) this Queued tx may be re-selected by the
   * processing loop. Set by every arm that requeues rather than fails - the
   * guardian pending-delta 409, a 429 rate limit, a remote-prover outage, a
   * locked-wallet deferral and an unauthorized-at-execution retry - so a
   * persistently-conflicting op backs off and yields its slot to other accounts
   * instead of being re-picked every cycle as the oldest row (head-of-line
   * starvation). Absent ⇒ always eligible (backward compatible);
   * `MAX_QUEUED_AGE` remains the terminal cap.
   */
  nextEligibleAt?: number;
  /**
   * Deadline (unix seconds) after which an execution-`unauthorized` guardian
   * failure stops being retried and becomes terminal. Stamped on the FIRST such
   * requeue and never RESTARTED by a later one, so the budget covers the whole
   * retry sequence rather than renewing each cycle.
   *
   * It is not fixed, though: a requeue down an UNRELATED arm (409, 429, prover
   * outage) pushes it out by that arm's own cooldown. The budget is a wall clock
   * and those waits are not retry attempts, so charging them against it would
   * let a single rate limit - which can park a row for 300s, longer than the
   * whole budget - leave a row with nothing left for its next genuine race. So
   * the floor is the budget; the ceiling is the budget plus whatever unrelated
   * backoff the row waited out, and `MAX_QUEUED_AGE` from `initiatedAt` remains
   * the terminal cap above both.
   *
   * Deliberately its own field rather than an offset from `initiatedAt`: that
   * clock starts at ENQUEUE, so a row that waited behind a deep queue - the
   * sustained-load case this retry exists for - would arrive with its whole
   * budget already spent and never retry at all. An absolute deadline also
   * avoids comparing against a timestamp whose unit or origin the row does not
   * control. Absent ⇒ not yet retried for this reason (backward compatible).
   */
  unauthorizedRetryUntil?: number;
  /**
   * Whole seconds until which a claim whose note the chain shows consumed stays in the queue for the Guardian's
   * history to name that note (multi-device). The claim of another device lands on the chain some seconds before
   * the Guardian makes its delta canonical, and only the canonical delta shows that this account holds the note.
   * Past this time the claim fails with its own error. An absolute time for the reason `unauthorizedRetryUntil`
   * gives. Absent: the claim did not wait for this.
   */
  claimedElsewhereCheckUntil?: number;
  /**
   * The backing-off arm that last requeued this row, and how many times in a row it has (#1223). Each repeat doubles
   * that arm's cooldown, up to a cap: the loop takes the oldest eligible row, so a guardian or node that fails every
   * attempt slowly would otherwise keep one of its rows eligible, and oldest, at every lap, and another account's
   * transaction would wait until those rows expire. Any other requeue, and a user's retry, clears it. Absent: the
   * row's last requeue, if any, was not such an arm's.
   */
  requeueStreak?: IRequeueStreak;
  /**
   * Set while this Queued row waits for its Guardian to settle the account's previous delta (#312): a pending-delta
   * 409 or the settlement gate requeued it. A Guardian request timeout requeues without it. The pickup that runs the
   * row again clears it, as do any other requeue and a user's retry, but it can stay set on a row that ends Failed
   * (MAX_QUEUED_AGE expiry, the wake ceiling, a user cancel), so readers gate on Queued. GeneratingTransaction reads it
   * to say the Guardian is busy instead of showing the row as in flight.
   */
  guardianBusy?: true;
  /**
   * Delivery state of this row's private output note - see
   * {@link INoteDeliveryState}. Absent for public sends and non-relaying types.
   *
   * This is the wallet's OWN record that a relay is owed, and the only one: the
   * SDK does not re-send a private note whose relay failed, so the delivery sweep
   * (`note-delivery-sweep.ts`) retries from this row.
   */
  noteDelivery?: INoteDeliveryState;
  /**
   * How many times the sweep has pushed this row's private notes, counting the
   * original relay. Indexes the retry schedule and caps it (`MAX_RELAY_ATTEMPTS`);
   * the schedule itself ends 72 hours after the send.
   */
  relayAttempts?: number;
  /**
   * Earliest time (unix seconds) the sweep next looks at this row: its next push,
   * or its next receipt check once pushes are over.
   *
   * Stamped from the clock at write time rather than from when the sweep began,
   * except for the first arming, which is measured from the original relay
   * (`completedAt`) so a row first seen long afterwards does not have to serve the
   * wait twice. See `note-delivery-sweep.ts` for what each push outcome does and
   * does not prove.
   */
  nextRelayAt?: number;
  /**
   * Verification steps completed since every live owed note was acknowledged, two at most. A step counts once every
   * note it set out to push was acknowledged or found dead, one left short is repeated on the retry backoff, and no
   * step is pushed past the retry bounds (72 hours after the send, or `MAX_RELAY_ATTEMPTS`).
   */
  relayVerifyPushes?: number;
  /**
   * Set when an outage stopped the sweep's pushes with this row due: its push failed as an outage, or the pass
   * stopped before it. The first push that succeeds in a later pass makes the row due at once, and the push that
   * follows clears it.
   */
  relayOutageDeferred?: true;
  /**
   * Set once the sweep will not push this row again while some owed note never reached the transport: its retries
   * ran out, every unacknowledged note is dead, it was restored from a backup, or it has nothing to push. Receipt
   * checks go on. The history card reads it to stop promising automatic retries.
   */
  relayRetriesStopped?: true;
  /**
   * Sticky: set once some attempt on this row reached a point from which a
   * chain submit cannot be ruled out, and never unset. Guards the cached
   * `requestBytes` of a guardian recallable `send` from being rebuilt, since
   * those bytes pin the note id that lets the node reject a duplicate while the
   * first copy is in flight. Retry also asks before it reuses them, because
   * once that copy commits the node accepts the duplicate.
   *
   * A per-attempt `stage` cannot carry this, for two independent reasons.
   * Requeueing clears `stage`, so the signal survived exactly one retry and the
   * next failure at an early stage looked pre-submit and cleared the bytes
   * anyway. And a row can be failed out from under a running pipeline by
   * `cancelTransaction`, which freezes `stage` wherever the cancel caught it
   * while the pipeline goes on to submit - so the stage can say 'proving'
   * about a transfer that landed. "May have submitted" is a property of the
   * row's history, not of the attempt currently running, so the leaves write it
   * directly at the submit crossing (`markMayHaveSubmitted`).
   *
   * Absent does NOT by itself mean "never submitted". It means no attempt
   * recorded a crossing, which for rows written by an older build - no leaf ever
   * stamped this - is simply unknown; `PRE_SUBMIT_STAGES` documents how those are
   * read conservatively from the stage and the presence of cached bytes.
   */
  mayHaveSubmitted?: boolean;
  /**
   * Unix seconds at which this row was failed from OUTSIDE its own pipeline -
   * the Cancel button - while that pipeline was still running. Not the same
   * claim as `mayHaveSubmitted`, and deliberately not merged into it.
   *
   * `mayHaveSubmitted` records a crossing that HAPPENED. This records that we
   * do not yet know whether one will: the cancel marks the row but does not
   * abort the work, so the pipeline runs on and may still submit. Every leaf of a
   * row that can await a verdict records its crossing at its 'submitting' stamp,
   * with the attempt's evidence (`recordSubmitCrossing`, #1081), but only from the
   * moment the stamp lands, and an offscreen stamp is replayed late or lost with
   * its realm. Between the cancel and that stamp the row looks pre-submit, and a
   * retry in that window would rebuild the request and pay twice. This field
   * covers that gap for a send; for a swap or an execute, the out-of-band end the
   * cancel records on the attempt's entry (`endedBy`) covers it.
   *
   * It has to expire, which is why it is a timestamp rather than a boolean. The
   * first version of this guard was a sticky flag, and a sticky "maybe" is
   * indistinguishable from "yes" forever: a send that failed while proving got
   * its bytes pinned permanently, so every retry replayed the identical bad
   * request instead of rebuilding it - defeating the callback-asset fix this
   * whole change exists for, and freezing an absolute reclaim height that a
   * later attempt could land already past. So:
   *
   *   - the pipeline's own catch CLEARS it, because reaching that catch proves
   *     the pipeline stopped; if it had submitted, the leaf already stamped
   *     `mayHaveSubmitted` and the guard holds on that instead;
   *   - failing that, it lapses after `MAX_WAIT_BEFORE_CANCEL`, the app's own
   *     definition of the longest a pipeline can plausibly still be alive.
   *
   * Both the Cancel button and the stuck reaper set it. The reaper used to be
   * excluded, on the reasoning that a row it takes has already exceeded that same
   * maximum and so cannot still be running - but the threshold is when the app
   * stops waiting, not when the work stops: nothing aborts the pipeline, a mobile
   * write has no deadline at all, and the maximum is counted in ACTIVE seconds, so
   * a reaped row can still be mid-submit. That made the reaper the widest instance
   * of the window this field exists to cover.
   */
  cancelledInFlightAt?: number;
  /** One entry per attempt that may have crossed its submit, kept across Retry (#1081). See `ISubmitEvidence`. */
  submitEvidence?: ISubmitEvidence[];
  /** True when the row failed on a confirmed pre-submit pipeline kill (#2325). */
  preSubmitKill?: true;
  /** True when a Sepolia burn failed provably before submit without a pipeline kill. */
  preSubmitStop?: true;
  /** Unix seconds at which the node proved no recorded attempt can ever commit: the safe-to-retry marker (#1081). */
  neverCommittedAt?: number;
  /** The attempt in flight: written with `processingStartedAt` at pickup and cleared wherever it is (#1081). */
  attemptId?: string;
  /**
   * The candidate a Guardian attempt's proposal left on its Guardian, written once the proposal exists (#1666): its
   * Guardian as the service spells it, its nonce, the id of the proposal, the wall-clock stamp taken before the
   * proposal and the attempt it belongs to. The in-memory record that abandons a failed write's candidate dies with its
   * process, so the startup sweep reads this for the attempt a dead process left, and an end from outside the pipeline
   * reads its nonce. A row kept before the id was written has none.
   */
  guardianCandidate?: { endpoint: string; nonce: number; proposalId?: string; proposedAt: number; attemptId: string };
}

/**
 * Strictly increasing enqueue stamp for `ITransaction.queuedSeq`.
 *
 * Wall-clock milliseconds, nudged forward on a collision so two rows created in the
 * same millisecond still differ. `Date.now()` alone is not enough: `initiateConsume-
 * NotesTransaction` opens a Dexie transaction per group and consecutive groups can
 * commit inside one millisecond, which is the tie this field exists to break.
 *
 * Per-realm, so it orders rows the same realm created - which is what every ordered
 * enqueue in the app does. Across realms it stays comparable because it is wall clock.
 */
let lastQueuedSeq = 0;
export const nextQueuedSeq = (): number => {
  const now = Date.now();
  lastQueuedSeq = now > lastQueuedSeq ? now : lastQueuedSeq + 1;
  return lastQueuedSeq;
};

export interface ISuccessTransactionOutput {
  txHash: string;
  outputNotes: string[];
}
export interface IFailedTransactionOutput {
  errorMessage: string;
}

export type TransactionOutput = ISuccessTransactionOutput | IFailedTransactionOutput;

export class Transaction implements ITransaction {
  recovered?: boolean;
  recovery?: GuardianHistoryRecovery;
  id: string;
  type: ITransactionType;
  accountId: string;
  amount?: bigint;
  noteType?: NoteType;
  delegateTransaction?: boolean;
  secondaryAccountId?: string;
  transactionId?: string;
  requestBytes?: Uint8Array;
  inputNoteIds?: string[];
  /** See `ITransaction.heldNoteIds`. */
  heldNoteIds?: string[];
  /** See `ITransaction.dappOrigins`. */
  dappOrigins?: string[];
  initiatingDappOrigin?: string;
  outputNoteIds?: string[];
  /** Per-faucet value leaving the account. See `ITransaction.spentAssetTotals`. */
  spentAssetTotals?: IConsumedAssetTotal[];
  /** The effects that the user approved. See `ITransaction.approvedEffects`. */
  approvedEffects?: IApprovedCustomEffects;
  /** See `ITransaction.approvedOutflow`. */
  approvedOutflow?: IConsumedAssetTotal[];
  /** See `ITransaction.approvedNftOutflow`. */
  approvedNftOutflow?: string[];
  spentUsd?: bigint;
  status: ITransactionStatus;
  initiatedAt: number;
  /** Tie-break for `initiatedAt`, which is whole seconds. See `ITransaction.queuedSeq`. */
  queuedSeq?: number;
  processingStartedAt?: number;
  attemptId?: string;
  completedAt?: number;
  displayMessage?: string;
  displayIcon: ITransactionIcon;

  constructor(
    accountId: string,
    requestBytes: Uint8Array,
    inputNoteIds?: string[],
    delegateTransaction?: boolean,
    recipientAccountId?: string,
    spentAssetTotals?: IConsumedAssetTotal[],
    approvedEffects?: IApprovedCustomEffects
  ) {
    this.id = uuid();
    this.type = 'execute';
    this.accountId = accountId;
    this.requestBytes = requestBytes;
    this.inputNoteIds = inputNoteIds;
    this.delegateTransaction = delegateTransaction;
    this.secondaryAccountId = recipientAccountId;
    this.spentAssetTotals = spentAssetTotals;
    this.approvedEffects = approvedEffects;
    this.status = ITransactionStatus.Queued;
    this.initiatedAt = Math.floor(Date.now() / 1000); // seconds
    this.queuedSeq = nextQueuedSeq();
    this.displayIcon = 'DEFAULT';
    this.displayMessage = 'Executing';
  }
}

export class SendTransaction implements ITransaction {
  recipientName?: string;
  id: string;
  type: ITransactionType;
  accountId: string;
  amount: bigint;
  secondaryAccountId: string;
  faucetId: string;
  noteType: NoteType;
  requestBytes?: Uint8Array;
  approvedOutputNoteIds?: string[];
  transactionId?: string;
  status: ITransactionStatus;
  initiatedAt: number;
  /** Tie-break for `initiatedAt`, which is whole seconds. See `ITransaction.queuedSeq`. */
  queuedSeq?: number;
  processingStartedAt?: number;
  completedAt?: number;
  displayMessage?: string;
  displayIcon: ITransactionIcon;
  delegateTransaction?: boolean;
  /** See `ITransaction.dappOrigins`. */
  dappOrigins?: string[];
  initiatingDappOrigin?: string;
  extraInputs: ISendExtraInputs = {
    recallBlocks: undefined
  };

  constructor(
    accountId: string,
    amount: bigint,
    recipientId: string,
    faucetId: string,
    noteType: NoteType,
    recallBlocks?: number,
    delegateTransaction?: boolean
  ) {
    this.id = uuid();
    this.type = 'send';
    this.accountId = accountId;
    this.amount = amount;
    this.secondaryAccountId = recipientId;
    this.faucetId = faucetId;
    this.noteType = noteType;
    this.status = ITransactionStatus.Queued;
    this.initiatedAt = Math.floor(Date.now() / 1000); // seconds
    this.queuedSeq = nextQueuedSeq();
    this.displayIcon = 'SEND';
    this.displayMessage = 'Sending';
    this.extraInputs.recallBlocks = recallBlocks;
    this.delegateTransaction = delegateTransaction;
  }
}

export class ConsumeTransaction implements ITransaction {
  id: string;
  type: ITransactionType;
  accountId: string;
  amount?: bigint;
  /** First note id - kept for back-compat (dedup index, single-note readers) */
  noteId: string;
  /** Every note consumed by this transaction (batch claims consume many in one tx) */
  noteIds: string[];
  secondaryAccountId?: string;
  faucetId: string;
  /** Storage mode of the consumed note(s); unset when unknown or when a batch mixes modes. */
  noteType?: NoteType;
  /**
   * Per-faucet totals for a batch claim, in first-seen order. `amount`/`faucetId`
   * above only cover the first note's faucet, so a mixed batch (10 A, 10 A, 10 B)
   * needs this to display "+20 A, +10 B". Absent on legacy rows.
   *
   * At queue time this is an estimate: a `ConsumableNote` carries only the first
   * fungible asset of its note, so a note holding two assets contributes one.
   * `completeConsumeTransaction` recomputes it from the executed transaction,
   * where every asset of every note is visible. The estimate does survive on a
   * row completed by `tryCompleteKilledConsume`, which has no transaction result
   * to recompute from.
   */
  assetTotals?: IConsumedAssetTotal[];
  /**
   * Each claimed note's sender, faucet and amount, as queued. A consume that completes without a transaction result,
   * through a landing the node proved, has nothing else to adopt its bridge deliveries by. Absent on rows queued
   * before it.
   */
  consumedNotes?: IConsumedNote[];
  /** See `ITransaction.rotationFunding`. */
  rotationFunding?: true;
  /** See `ITransaction.consumeEntryPoint`. */
  consumeEntryPoint?: ConsumeEntryPoint;
  /** See `ITransaction.lastDeferral`. */
  lastDeferral?: ConsumeDeferralCause;
  /** See `ITransaction.feeAdmission`. */
  feeAdmission?: ClaimFeeAdmission;
  /** See `ITransaction.feeBalanceUnknownReason`. */
  feeBalanceUnknownReason?: VaultBalanceUnavailableReason;
  /** See `ITransaction.dappOrigins`. */
  dappOrigins?: string[];
  initiatingDappOrigin?: string;
  transactionId?: string;
  status: ITransactionStatus;
  initiatedAt: number;
  /** Tie-break for `initiatedAt`, which is whole seconds. See `ITransaction.queuedSeq`. */
  queuedSeq?: number;
  processingStartedAt?: number;
  completedAt?: number;
  displayMessage?: string;
  displayIcon: ITransactionIcon;
  delegateTransaction?: boolean;
  /** Pre-built request for a creator-owned PSWAP output-note reclaim. */
  requestBytes?: Uint8Array;
  /** Present for swap settlement rows; other consume rows leave it absent. */
  extraInputs?: IConsumeExtraInputs;

  // There is deliberately no background/user-initiated distinction here anymore:
  // it only existed so Guardian auto-consume could be cold-signed while the iOS
  // hot key was Face-ID-gated (`.userPresence`). Hot signing is silent again, so
  // every consume signs the same way. Old persisted rows may still carry a stray
  // `background` property; it's ignored.
  constructor(
    accountId: string,
    notes: ConsumableNote | ConsumableNote[],
    delegateTransaction?: boolean,
    feeNotesById?: ReadonlyMap<string, readonly ClaimFeeNote[]>
  ) {
    const list = Array.isArray(notes) ? notes : [notes];
    const first = list[0];
    if (!first) {
      throw new Error('ConsumeTransaction requires at least one note');
    }
    this.id = uuid();
    this.type = 'consume';
    this.accountId = accountId;
    this.noteId = first.id;
    this.noteIds = list.map(n => n.id);
    this.faucetId = first.faucetId;
    this.secondaryAccountId = first.senderAddress;
    // Surface the note type in history only when it is known and uniform
    // across the batch - a mixed private/public claim has no single answer.
    this.noteType = first.type !== 'unknown' && list.every(n => n.type === first.type) ? first.type : undefined;
    // Keyed rather than scanned: a Claim All is uncapped, and anyone can send the
    // account notes, so the batch length is not ours to bound.
    const totals = new Map<string, bigint>();
    for (const note of list) {
      if (note.amount === '') continue;
      totals.set(note.faucetId, (totals.get(note.faucetId) ?? 0n) + BigInt(note.amount));
    }
    // Display amount: sum of the notes sharing the first note's faucet. Notes of
    // other faucets in a mixed batch aren't reflected here (display only). Read
    // off the same map rather than re-scanning, so the headline amount can never
    // disagree with its own entry in `assetTotals`.
    this.amount = first.amount !== '' ? totals.get(first.faucetId) : undefined;
    // A note with no faucet has no identifiable asset, so it can carry a headline
    // amount but never its own per-faucet total.
    const identifiedTotals = Array.from(totals, ([faucetId, amount]) => ({ faucetId, amount })).filter(
      total => total.faucetId !== ''
    );
    this.assetTotals = identifiedTotals.length > 0 ? identifiedTotals : undefined;
    this.consumedNotes = list.map(note => {
      const feeNotes = feeNotesById?.get(note.id);
      let feeAssets: IConsumedNote['feeAssets'];
      if (
        feeNotes !== undefined &&
        feeNotes.every(
          fact => !fact.assetsUnknown && !fact.carriesMoreAssets && fact.faucetId.trim() && fact.amount.trim()
        )
      ) {
        try {
          feeAssets = feeNotes.map(fact => ({ faucetId: fact.faucetId, amount: BigInt(fact.amount) }));
        } catch {
          // Unparseable facts must stay unknown to later fee checks.
        }
      }
      return {
        id: note.id,
        senderAddress: note.senderAddress,
        faucetId: note.faucetId,
        carriesMoreAssets: note.carriesMoreAssets,
        ...(note.amount === '' ? {} : { amount: BigInt(note.amount) }),
        ...(feeAssets === undefined ? {} : { feeAssets })
      };
    });
    this.status = ITransactionStatus.Queued;
    this.initiatedAt = Math.floor(Date.now() / 1000); // seconds
    this.queuedSeq = nextQueuedSeq();
    this.displayIcon = 'RECEIVE';
    this.displayMessage = 'Consuming';
    this.delegateTransaction = delegateTransaction;
  }
}

/**
 * Requested side of a swap, persisted on `SwapTransaction.extraInputs`.
 *
 * `orderId` is strictly output info (the PSWAP lineage id resolved by
 * `completeSwapTransaction`) rather than an input, but it rides here to avoid a
 * Dexie schema change; it is absent until completion, and so are the stamps
 * below. A landed failure that did not complete the row holds the order it read
 * in `landedOrder` instead. Exported because readers of persisted rows - which
 * predate any of these optional fields - need the same shape without
 * hand-rolling their own copy.
 */
export interface ISwapExtraInputs {
  /** Endpoint scope of the vault preflight; absent on legacy orders. */
  balanceScope?: string;
  requestedFaucetId: string;
  requestedAmount: bigint;
  orderId?: bigint | string;
  expirySeconds?: number;
  /** Absent on orders placed before expiry stamping; those never auto-settle. */
  expiresAt?: number;
  expiryTriggeredAt?: number;
  autoConsume?: boolean;
  /**
   * The slippage, in basis points, the wallet built the ask with. The receipt reads the order as
   * filled once `requestedAmount × (1 − slippage)` arrives (`swapFillTarget`); settlement still
   * reclaims what is left at expiry. Absent for a user-typed ask and for older orders: those count
   * only a full fill.
   */
  slippageBps?: number;
  /** Stamped when a payback-claim settlement consume completes. */
  settledAt?: number;
  /** Stamped when an expiry-reclaim settlement consume completes. */
  reclaimedAt?: number;
  /**
   * Stamped on a Guardian-recovered order when the node shows its order note spent and no consume of this wallet
   * explains it: a fill, or a reclaim made elsewhere. It closes the order, which then reads Confirmed (#1487).
   */
  orderNoteSpentAt?: number;
  /**
   * Stamped on a Guardian-recovered order with its closing stamp once the node's lineage read finished. A settledAt or
   * reclaimedAt without it is the pre-fix recovery reconcile's, written from a linked payout or reclaim with no
   * lineage read, so it is provisional until the next read decides (#1487).
   */
  lineageClosedAt?: number;
  /**
   * The open remainder a partial fill left of a Guardian-recovered order, as the node's lineage showed it: the note
   * its Cancel returns, since the order note is spent (#1487).
   */
  recoveredTip?: IRecoveredSwapTip;
  /** The last spent tip a bounded lineage read reached, for the next read to resume from, never for Cancel. */
  recoveredCheckpoint?: IRecoveredSwapCheckpoint;
  /**
   * The order a landed failure read, recorded on any row it did not complete, including one a Cancel or the reaper
   * finalized meanwhile. Only the write that completes the row turns it into `orderId`, `expiresAt` and the row's
   * output note (`completedSwapFields`); nothing else reads it, so a row carrying it opens no order. A Retry of
   * attempts proven dead drops it.
   */
  landedOrder?: ISwapLandedOrder;
  /**
   * The order this row's saved request names, read off the request whose bytes are stored beside it and written in
   * the same write as `requestBytes` (a Guardian swap's build and each rebuild), so it describes those bytes; a write
   * that stores bytes it read no order for removes it. Only a writer completing a landed swap reads it, as the order a
   * landing could not read (`completedSwapFields`), so a row carrying it opens no order. A Retry keeps it, since a
   * replay resends the same bytes. Absent on single-key rows, which save no request, and on older rows.
   */
  requestOrder?: ISwapRequestOrder;
  /**
   * The standard serialization of the order note (`Note.serialize()`), read off the request before the submit. A
   * Guardian swap writes it with its request bytes. A single-key swap writes it with the submit crossing of the
   * attempt that submits it. For a private order this is the only copy of the note body outside the SDK store: the
   * solver gets the order only from these bytes (`swap/solver-orders.ts`), and a cancel uses them when the store has
   * no record of the note.
   */
  orderNoteBytes?: Uint8Array;
  /**
   * The state of the order's post to the solver's Wallet Orders API. The queue does not set it. Absent: the wallet
   * did not post this order yet. The post tick writes `pending` when it first posts an open order that has
   * `orderNoteBytes`. A row with no bytes (an older row) and an order restored from a backup are never posted, and
   * the tick posts nothing while the document names no solver. This state does not change the transaction status.
   */
  solverPost?: ISwapSolverPost;
  /**
   * The state of the retry that verifies the order's stored payback or remainder notes (`swap/unverified-swap-notes.ts`).
   * Absent: no stored note of the order waits for verification. The SDK rebuilds a private payback from the order note
   * and the attachment on chain and can store it as Unverified, which settlement cannot claim. The retry imports such
   * a note again with its inclusion proof. This state does not change the transaction status.
   */
  paybackVerification?: ISwapPaybackVerification;
  /**
   * The state of the search for the paybacks of a private order the SDK does not track: restored from the encrypted
   * backup, or an order of this install whose local apply failed after its submit (`swap/recovered-private-paybacks.ts`).
   * Absent: no search ran yet. The row keeps the order note bytes; the search rebuilds each payback from them and the
   * attachment on chain, and imports it so it can be accepted.
   */
  recoveredPaybacks?: ISwapRecoveredPaybacks;
}

/** The last outcome of searching the paybacks of a private order the SDK does not track. */
export type RecoveredPaybackOutcome = 'open' | 'no-paybacks' | 'partial' | 'failed';

/** The search for the paybacks of a private order the SDK does not track (see `ISwapExtraInputs.recoveredPaybacks`). */
export interface ISwapRecoveredPaybacks {
  /** Base-unit fill amounts for imported paybacks, keyed by note id, so resumed scans know imported notes and total paid. */
  importedAmounts: Record<string, string>;
  /** Highest post-`spentAt` block fully scanned and fetched, or the block currently in progress with `scannedCursorNoteId`. */
  scannedThroughBlock?: number;
  /** Lexicographically last candidate note id fetched inside `scannedThroughBlock` when that block was cut mid-page. */
  scannedCursorNoteId?: string;
  /**
   * True once a search saw the order note spent, so the order was filled at least once. It stays true. The receipt
   * shows the search of an order of this install only then, so an unfilled expired order does not show a notice.
   */
  filled?: true;
  /** Outcome of the most recent search when the order is not finished yet. */
  lastOutcome?: RecoveredPaybackOutcome;
  /** The searches since the first one or since the last manual retry. */
  attempts: number;
  /** The earliest time for the next search, in unix milliseconds. */
  nextAttemptAtMs: number;
  /** The time the paybacks reached the requested amount and the search stopped, in unix milliseconds. */
  finishedAtMs?: number;
  /** The time the automatic searches stopped without that, in unix milliseconds. A manual retry clears it. */
  exhaustedAtMs?: number;
  /** The message of the last search that failed. */
  lastError?: string;
}

/** Per-note retry tracking inside `ISwapPaybackVerification`. */
export interface ISwapPaybackNoteVerification {
  attempts: number;
  nextAttemptAtMs: number;
  exhaustedAtMs?: number;
  lastError?: string;
}

/** The retry of an order whose stored payback or remainder notes are not verified yet. */
export interface ISwapPaybackVerification {
  /** Per-note failure backoff and exhaustion state, so failing notes never starve newer fills. */
  failedNotes: Record<string, ISwapPaybackNoteVerification>;
}

/** The answers of the solver's Wallet Orders API that the wallet keeps on the order (`swap/solver-orders.ts`). */
export type SwapSolverPostState = 'pending' | 'live' | 'settling' | 'done' | 'rejected';

export interface ISwapSolverPost {
  /**
   * `pending`: the solver did not accept the order yet. `live`, `settling`, `done`: the solver's last answer.
   * `rejected`: the solver refused the order bytes for good. The wallet cancels a private order only when it can
   * reclaim it (automatic settlement, not restored from a backup). A public order stays open on chain.
   */
  state: SwapSolverPostState;
  /** The refusal reason for `rejected`, or the last temporary failure while the order waits for the solver. */
  reason?: string;
  /** The first post attempt, in unix seconds. */
  firstAttemptAt?: number;
  /** The earliest time for the next post, in unix seconds. */
  nextAttemptAt?: number;
  /** The number of temporary failures in sequence. An answer from the solver sets it to zero. */
  failures?: number;
}

export interface ISwapRequestOrder {
  /** The PSWAP lineage id, felt 1 of the order note's serial, as decimal text. */
  orderId: string;
  /** The order note's id, in lower case. */
  noteId: string;
}

export interface ISwapLandedOrder {
  /** The PSWAP lineage id, as decimal text. */
  orderId: string;
  /** Anchored at landing, when the order note became fillable. */
  expiresAt: number;
  /** The order note's id, when the landing read it. */
  noteId?: string;
}

export interface IRecoveredSwapCheckpoint {
  noteId: string;
  /** The fill round that created it, 1 for the first remainder. */
  depth: number;
}

export interface IRecoveredSwapTip extends IRecoveredSwapCheckpoint {
  remainingOffered: bigint;
}

/**
 * Swap one asset for another. The user offers `offeredAmount` of
 * `offeredFaucetId` and requests `requestedAmount` of `requestedFaucetId`.
 * The offered side maps onto the shared `faucetId`/`amount` fields; the
 * requested side lives in `extraInputs`. Generation and completion run through
 * the `case 'swap'` branches in `lib/miden/transaction` (PSWAP-create via
 * `MidenClientInterface.swapTransaction`, completion via
 * `completeSwapTransaction`).
 */
export class SwapTransaction implements ITransaction {
  id: string;
  type: ITransactionType;
  accountId: string;
  amount: bigint;
  faucetId: string;
  status: ITransactionStatus;
  initiatedAt: number;
  /** Tie-break for `initiatedAt`, which is whole seconds. See `ITransaction.queuedSeq`. */
  queuedSeq?: number;
  processingStartedAt?: number;
  completedAt?: number;
  displayMessage?: string;
  displayIcon: ITransactionIcon;
  extraInputs: ISwapExtraInputs;
  delegateTransaction?: boolean;
  /**
   * The note type of the ORDER note and of its payback notes. Absent means public (every order before private
   * orders). Orders placed before private paybacks have a public payback for a private order.
   */
  noteType?: NoteType;
  /**
   * Serialized PSWAP-create `TransactionRequest`, populated lazily by the
   * Guardian path (`generateGuardianTransaction`) the first time the swap is
   * processed. Persisted so the custom proposal and the follow-up
   * `signAndCreateTransactionRequest` reuse identical bytes (the PSWAP serial
   * number is random - a rebuild would diverge).
   */
  requestBytes?: Uint8Array;

  constructor(
    accountId: string,
    offeredFaucetId: string,
    offeredAmount: bigint,
    requestedFaucetId: string,
    requestedAmount: bigint,
    delegateTransaction?: boolean,
    expirySeconds: number = 120,
    autoConsume: boolean = true,
    slippageBps?: number
  ) {
    this.id = uuid();
    this.type = 'swap';
    this.accountId = accountId;
    this.faucetId = offeredFaucetId;
    this.amount = offeredAmount;
    this.extraInputs = {
      requestedFaucetId,
      requestedAmount,
      expirySeconds,
      autoConsume,
      ...(slippageBps === undefined ? {} : { slippageBps })
    };
    this.status = ITransactionStatus.Queued;
    this.initiatedAt = Math.floor(Date.now() / 1000); // seconds
    this.queuedSeq = nextQueuedSeq();
    this.displayIcon = 'SWAP';
    this.displayMessage = 'Swapping';
    this.delegateTransaction = delegateTransaction;
  }
}

/**
 * Cross-chain Miden → EVM send. Two routes share this record:
 *   - agglayer (Slow): built from a pre-built B2AGG `TransactionRequest` (own
 *     output note) in `requestBytes`, so the standard pipeline proves + submits it
 *     via `newTransaction` like a custom `execute` tx, then `completeBridgedSendTransaction`
 *     records it. The EVM-side asset is claimed later by the recipient on L1.
 *   - epoch (Fast): driven out-of-band by `bridgeEpochSend` (no `requestBytes`);
 *     auto-settles on the destination chain, so there is no manual claim.
 * `extraInputs` (`IBridgedSendExtraInputs`) carries the route/provider, EVM
 * destination + network, and claim status for the activity detail view.
 */
/**
 * Send-style fields for an Epoch `bridged-send`. Epoch bridges by sending a
 * recallable P2IDE note to the solver's allocator account, so the row is
 * processed by the normal send pipeline (`sendTransaction`) rather than a
 * pre-built request. Absent for Agglayer, which carries `requestBytes`.
 */
export interface IBridgedSendNoteParams {
  /** Allocator account the P2IDE note is sent to. */
  recipientId: string;
  noteType: NoteType;
  recallBlocks: number;
  /** Epoch bridged-send only: the note's absolute reclaim height and id from `buildEpochCollateralRequestBytes`. */
  reclaimHeight?: number;
  reclaimNoteId?: string;
}

export class BridgedSendTransaction implements ITransaction {
  id: string;
  type: ITransactionType;
  accountId: string;
  amount: bigint;
  faucetId: string;
  /** Set for the send-style (Epoch) path so `sendTransaction` can route the note. */
  secondaryAccountId?: string;
  noteType?: NoteType;
  requestBytes?: Uint8Array;
  /** The one note `requestBytes` create. See `ITransaction.approvedOutputNoteIds`. */
  approvedOutputNoteIds?: string[];
  transactionId?: string;
  outputNoteIds?: string[];
  status: ITransactionStatus;
  initiatedAt: number;
  /** Tie-break for `initiatedAt`, which is whole seconds. See `ITransaction.queuedSeq`. */
  queuedSeq?: number;
  processingStartedAt?: number;
  completedAt?: number;
  displayMessage?: string;
  displayIcon: ITransactionIcon;
  delegateTransaction?: boolean;
  extraInputs: IBridgedSendExtraInputs;

  constructor(
    accountId: string,
    amount: bigint,
    destinationAddress: string,
    destinationNetwork: number,
    provider: IBridgeProvider,
    faucetId: string,
    requestBytes?: Uint8Array,
    delegateTransaction?: boolean,
    sendParams?: IBridgedSendNoteParams,
    agglayerExitTxHash?: string
  ) {
    this.id = uuid();
    this.type = 'bridged-send';
    this.accountId = accountId;
    this.requestBytes = requestBytes;
    this.amount = amount;
    this.faucetId = faucetId;
    this.secondaryAccountId = sendParams?.recipientId;
    this.noteType = sendParams?.noteType;
    this.status = ITransactionStatus.Queued;
    this.initiatedAt = Math.floor(Date.now() / 1000); // seconds
    this.queuedSeq = nextQueuedSeq();
    this.displayIcon = 'SEND';
    this.displayMessage = 'Bridging';
    this.delegateTransaction = delegateTransaction;
    this.extraInputs = {
      provider,
      destinationAddress,
      destinationNetwork,
      sourceFaucetId: faucetId,
      // Agglayer needs a manual L1 claim; Epoch auto-settles.
      claimStatus: provider === 'agglayer' ? 'pending' : 'not-applicable',
      agglayerExitTxHash,
      recallBlocks: sendParams?.recallBlocks,
      reclaimHeight: sendParams?.reclaimHeight,
      reclaimNoteId: sendParams?.reclaimNoteId
    };
  }
}

/**
 * The 1Click tracking of a NEAR Intents send from Miden: a `bridged-send` row with `provider: 'near-intents'`, or a
 * `send` row that an older build wrote. Undefined for every other row, a NEAR Intents receive included.
 */
export const nearIntentsSendTrackingOf = (
  tx: Pick<ITransaction, 'type' | 'extraInputs'>
): IOneClickTrackingData | undefined => {
  switch (tx.type) {
    case 'send': {
      const inputs: ISendExtraInputs | undefined = tx.extraInputs;
      return inputs?.oneClick;
    }
    case 'bridged-send': {
      const inputs: IBridgedSendExtraInputs | undefined = tx.extraInputs;
      return inputs?.provider === 'near-intents' ? inputs.oneClick : undefined;
    }
    default:
      return undefined;
  }
};

const nonemptyAddress = (value: unknown): string | undefined =>
  typeof value === 'string' ? value.trim() || undefined : undefined;

/** The chosen recipient, which can differ from the on-chain payment address for a bridge. */
export function storedSendRecipientAddress(row: ITransaction): string | undefined {
  const oneClick = nearIntentsSendTrackingOf(row);
  if (oneClick) {
    if (oneClick.direction !== 'miden-to-evm') return undefined;
    const recipient = nonemptyAddress(oneClick.request?.recipient);
    if (row.type === 'bridged-send' && nonemptyAddress(row.extraInputs?.destinationAddress) !== recipient) {
      return undefined;
    }
    return recipient;
  }
  if (row.type === 'send') return nonemptyAddress(row.secondaryAccountId);
  if (row.type === 'bridged-send') return nonemptyAddress(row.extraInputs?.destinationAddress);
  return undefined;
}

/**
 * Open an Epoch lending position: a recallable P2IDE note to the solver's allocator
 * account, built once at initiate into `requestBytes` with its mandate-binding
 * attachment. On non-Guardian accounts those bytes run through `newTransaction`. On
 * Guardian accounts the multisig send proposal is P2ID-only, so they are proposed as a
 * custom proposal (see `generateGuardianTransaction` 'earn-deposit').
 * The EVM lending deposit is solver-fulfilled, so there is no manual claim.
 */
export class EarnDepositTransaction implements ITransaction {
  id: string;
  type: ITransactionType;
  accountId: string;
  amount: bigint;
  faucetId: string;
  /** Allocator account the P2IDE note is sent to. */
  secondaryAccountId?: string;
  noteType?: NoteType;
  transactionId?: string;
  outputNoteIds?: string[];
  /**
   * Serialized P2IDE collateral request (own output note with the Epoch
   * mandate-binding attachment), built once at initiate time and reused
   * verbatim across the standard pipeline, guardian propose/sign, and retries.
   */
  requestBytes?: Uint8Array;
  /** The one note `requestBytes` create. See `ITransaction.approvedOutputNoteIds`. */
  approvedOutputNoteIds?: string[];
  status: ITransactionStatus;
  initiatedAt: number;
  /** Tie-break for `initiatedAt`, which is whole seconds. See `ITransaction.queuedSeq`. */
  queuedSeq?: number;
  processingStartedAt?: number;
  completedAt?: number;
  displayMessage?: string;
  displayIcon: ITransactionIcon;
  delegateTransaction?: boolean;
  extraInputs: IEarnDepositExtraInputs;

  constructor(
    accountId: string,
    amount: bigint,
    evmRecipient: string,
    marketUid: string,
    faucetId: string,
    sendParams: IBridgedSendNoteParams,
    delegateTransaction?: boolean,
    requestBytes?: Uint8Array,
    protocol?: '1delta' | 'dummy-lending',
    chainId?: number
  ) {
    this.id = uuid();
    this.type = 'earn-deposit';
    this.accountId = accountId;
    this.amount = amount;
    this.faucetId = faucetId;
    this.secondaryAccountId = sendParams.recipientId;
    this.noteType = sendParams.noteType;
    this.requestBytes = requestBytes;
    this.status = ITransactionStatus.Queued;
    this.initiatedAt = Math.floor(Date.now() / 1000); // seconds
    this.queuedSeq = nextQueuedSeq();
    this.displayIcon = 'DEFAULT';
    this.displayMessage = 'Depositing';
    this.delegateTransaction = delegateTransaction;
    this.extraInputs = {
      evmRecipient,
      marketUid,
      sourceFaucetId: faucetId,
      recallBlocks: sendParams.recallBlocks,
      epochStatus: 'pending',
      ...(protocol ? { protocol } : {}),
      ...(chainId !== undefined ? { chainId } : {})
    };
  }
}

/** Arguments of a `RegisterNameTransaction`. */
export interface RegisterNameTransactionArgs {
  accountId: string;
  label: string;
  network: string;
  /** Payment faucet (native MIDEN), bech32. */
  paymentFaucetId: string;
  /** Registry account, bech32. */
  registryAccountId: string;
  priceBaseUnits: bigint;
  networkFeeBaseUnits: bigint;
  /** Serialized request with the register note. Built one time; all attempts use the same bytes. */
  requestBytes: Uint8Array;
  registrationNoteId: string;
  reclaimHeight: number;
  builtAtBlock: number;
  delegateTransaction?: boolean;
}

/**
 * Register a `.miden` name: one PUBLIC register note to the Miden Name registry
 * that holds the price in native MIDEN. The note is pre-built into
 * `requestBytes` (`buildRegisterNameRequest`); the pipeline submits these bytes
 * as they are, on both the standard leaf and the guardian custom proposal.
 * `amount` is the price only. The auth fee payment of the sender adds the
 * sponsorship note.
 */
export class RegisterNameTransaction implements ITransaction {
  id: string;
  type: ITransactionType;
  accountId: string;
  amount: bigint;
  faucetId: string;
  /** Registry account that receives the register note. */
  secondaryAccountId: string;
  noteType: NoteType;
  transactionId?: string;
  outputNoteIds?: string[];
  requestBytes: Uint8Array;
  /** The one note `requestBytes` create. See `ITransaction.approvedOutputNoteIds`. */
  approvedOutputNoteIds: string[];
  status: ITransactionStatus;
  initiatedAt: number;
  /** Tie-break for `initiatedAt`, which is whole seconds. See `ITransaction.queuedSeq`. */
  queuedSeq?: number;
  processingStartedAt?: number;
  completedAt?: number;
  displayMessage?: string;
  displayIcon: ITransactionIcon;
  delegateTransaction?: boolean;
  extraInputs: IRegisterNameExtraInputs;

  constructor(args: RegisterNameTransactionArgs) {
    this.id = uuid();
    this.type = 'register-name';
    this.accountId = args.accountId;
    this.amount = args.priceBaseUnits;
    this.faucetId = args.paymentFaucetId;
    this.secondaryAccountId = args.registryAccountId;
    this.noteType = NoteTypeEnum.Public;
    this.requestBytes = args.requestBytes;
    this.approvedOutputNoteIds = [args.registrationNoteId];
    this.status = ITransactionStatus.Queued;
    this.initiatedAt = Math.floor(Date.now() / 1000); // seconds
    this.queuedSeq = nextQueuedSeq();
    this.displayIcon = 'SEND';
    this.displayMessage = 'Registering name';
    this.delegateTransaction = args.delegateTransaction;
    this.extraInputs = {
      label: args.label,
      network: args.network,
      registrationNoteId: args.registrationNoteId,
      reclaimHeight: args.reclaimHeight,
      builtAtBlock: args.builtAtBlock,
      priceBaseUnits: args.priceBaseUnits.toString(),
      networkFeeBaseUnits: args.networkFeeBaseUnits.toString(),
      phase: 'requested',
      phaseUpdatedAt: Date.now()
    };
  }
}

/**
 * Tracking-only row for a Smart Withdraw (Epoch lending redeem → bridge to Miden).
 * There is NO Miden-side note to prove/submit, so this row must **never** be born
 * `Queued`: the FIFO prove/submit loop (`transaction/index.ts`) dispatches any
 * `Queued` row type-blind and would crash on the missing request bytes, and the
 * stale-queue canceller would kill a slow withdrawal. It is inserted `Completed`
 * with `completedAt = initiatedAt`; the in-flight look comes from `extraInputs.phase`.
 */
export class EarnWithdrawTransaction implements ITransaction {
  id: string;
  type: ITransactionType;
  accountId: string;
  amount: bigint;
  faucetId: string;
  status: ITransactionStatus;
  initiatedAt: number;
  completedAt?: number;
  displayMessage?: string;
  displayIcon: ITransactionIcon;
  extraInputs: IEarnWithdrawExtraInputs;

  constructor(
    accountId: string,
    amount: bigint,
    evmOwner: string,
    marketUid: string,
    faucetId: string,
    sourceAmount: string,
    sourceSymbol = 'USDC',
    submissionAttemptId?: string,
    attemptStartedAt?: number,
    sourceDecimals?: number,
    protocol?: '1delta' | 'dummy-lending',
    chainId?: number
  ) {
    const now = Math.floor(Date.now() / 1000); // seconds
    this.id = uuid();
    this.type = 'earn-withdraw';
    this.accountId = accountId;
    this.amount = amount;
    this.faucetId = faucetId;
    this.status = ITransactionStatus.Completed;
    this.initiatedAt = now;
    this.completedAt = now;
    this.displayIcon = 'DEFAULT';
    this.displayMessage = 'Withdrawing from lending';
    this.extraInputs = {
      evmOwner,
      marketUid,
      destinationFaucetId: faucetId,
      sourceAmount,
      sourceSymbol,
      sourceDecimals,
      phase: 'redeeming',
      submissionState: 'preparing',
      submissionAttemptId,
      attemptStartedAt: attemptStartedAt ?? now,
      ...(protocol ? { protocol } : {}),
      ...(chainId !== undefined ? { chainId } : {})
    };
  }
}

/**
 * Tracking-only EVM → Miden bridge row. It is born Completed so the Miden
 * prove/submit FIFO never sees it; `extraInputs.phase` owns its live state.
 */
export class BridgedReceiveTransaction implements ITransaction {
  id: string;
  type: ITransactionType;
  accountId: string;
  amount: bigint;
  faucetId: string;
  status: ITransactionStatus;
  initiatedAt: number;
  completedAt: number;
  displayMessage: string;
  displayIcon: ITransactionIcon;
  extraInputs: IBridgedReceiveExtraInputs;

  constructor(
    accountId: string,
    amount: bigint,
    faucetId: string,
    provider: IBridgeProvider,
    sourceAddress: string,
    sourceAmount: string,
    sourceSymbol: string,
    outputAmount?: string,
    outputSymbol?: string
  ) {
    const now = Math.floor(Date.now() / 1000);
    this.id = uuid();
    this.type = 'bridged-receive';
    this.accountId = accountId;
    this.amount = amount;
    this.faucetId = faucetId;
    this.status = ITransactionStatus.Completed;
    this.initiatedAt = now;
    this.completedAt = now;
    this.displayMessage = 'Bridging from EVM';
    this.displayIcon = 'RECEIVE';
    this.extraInputs = {
      provider,
      sourceAddress,
      sourceAmount,
      sourceSymbol,
      outputAmount,
      outputSymbol,
      phase: 'submitting'
    };
  }
}

export class SwitchGuardianTransaction implements ITransaction {
  id: string;
  type: ITransactionType;
  accountId: string;
  transactionId?: string;
  status: ITransactionStatus;
  initiatedAt: number;
  /** Tie-break for `initiatedAt`, which is whole seconds. See `ITransaction.queuedSeq`. */
  queuedSeq?: number;
  processingStartedAt?: number;
  completedAt?: number;
  displayMessage?: string;
  displayIcon: ITransactionIcon;
  extraInputs: ISwitchGuardianExtraInputs;
  delegateTransaction?: boolean | undefined;

  constructor(
    accountId: string,
    newGuardianEndpoint: string,
    delegateTransaction?: boolean,
    previousGuardianEndpoint?: string
  ) {
    this.id = uuid();
    this.type = 'switch-guardian';
    this.accountId = accountId;
    this.status = ITransactionStatus.Queued;
    this.initiatedAt = Math.floor(Date.now() / 1000); // seconds
    this.queuedSeq = nextQueuedSeq();
    this.displayIcon = 'DEFAULT';
    this.displayMessage = 'Switching guardian';
    this.extraInputs = { previousGuardianEndpoint, newGuardianEndpoint };
    this.delegateTransaction = delegateTransaction;
  }
}

/**
 * How a hot-key activation changes the on-chain signer set.
 * - `replace`: the target set is `[newHot, cold]`. The old hot key and every
 *   other device key stop working.
 * - `add`: the target set is the current set plus `newHot`. The other device
 *   keys continue to work.
 */
export type HotKeyActivationMode = 'add' | 'replace';

/**
 * Hot-key activation for a Guardian account. Cold-signed (recovery key), via
 * `update_signers`. `extraInputs.mode` selects the target signer set (see
 * `HotKeyActivationMode`). When it is absent, the mode is `replace`, so a row
 * from before the field existed keeps its meaning. extraInputs.newHotPublicKey is stamped by
 * `generateGuardianTransaction` once the minted key is persisted (a later run of
 * the row reuses it), and consumed by `completeReplaceHotKeyTransaction` to swap
 * the WalletAccount pointer.
 */
export const isCurrentRotationRequest = (
  rotationRequest: string | undefined,
  account: { requiresHotKeyRotation?: boolean; hotKeyRotationRequest?: string }
): boolean =>
  rotationRequest === account.hotKeyRotationRequest &&
  (rotationRequest === undefined || account.requiresHotKeyRotation === true);

export class ReplaceHotKeyTransaction implements ITransaction {
  id: string;
  type: ITransactionType;
  accountId: string;
  transactionId?: string;
  status: ITransactionStatus;
  initiatedAt: number;
  /** Tie-break for `initiatedAt`, which is whole seconds. See `ITransaction.queuedSeq`. */
  queuedSeq?: number;
  processingStartedAt?: number;
  completedAt?: number;
  displayMessage?: string;
  displayIcon: ITransactionIcon;
  // `reRegisterFailed` (#619 gap 1): the on-chain rotation succeeded but the
  // best-effort post-rotation guardian re-register did not land. Observable-only
  // - it gates nothing (recovery is owned by the guardian-sync 401 self-heal);
  // it exists so telemetry/E2E can tell a fully-clean rotation from one whose
  // allowlist push needs the self-heal to catch up.
  // `guardianEndpoint`: the co-signer the rotation ran under, recorded when it is queued so the
  // history row keeps naming it after a later guardian switch. Absent on rows from before it existed.
  // `proposalNonce` / `proposalId`: the landed reconcile abandons this proposal's candidate when the node
  // discards the write.
  // `mode`: the activation mode the row was queued with. Absent means `replace`.
  extraInputs: {
    mode?: HotKeyActivationMode;
    rotationRequest?: string;
    /** Remove only this commitment. No new device key is created or installed. */
    revokedSignerCommitment?: string;
    newHotPublicKey?: string;
    reRegisterFailed?: boolean;
    guardianEndpoint?: string;
    proposalNonce?: number;
    proposalId?: string;
    nodeDiscarded?: boolean;
  };
  delegateTransaction?: boolean | undefined;

  constructor(accountId: string, delegateTransaction?: boolean) {
    this.id = uuid();
    this.type = 'replace-hot-key';
    this.accountId = accountId;
    this.status = ITransactionStatus.Queued;
    this.initiatedAt = Math.floor(Date.now() / 1000);
    this.queuedSeq = nextQueuedSeq();
    this.displayIcon = 'DEFAULT';
    this.displayMessage = 'Rotating everyday key';
    this.extraInputs = {};
    this.delegateTransaction = delegateTransaction;
  }
}

export class SwitchSignatureSchemeTransaction implements ITransaction {
  id = uuid();
  type = 'switch-signature-scheme' as const;
  status = ITransactionStatus.Queued;
  initiatedAt = Math.floor(Date.now() / 1000);
  queuedSeq = nextQueuedSeq();
  displayIcon = 'DEFAULT' as const;
  displayMessage = 'Switching signature scheme';

  constructor(
    public accountId: string,
    public extraInputs: GuardianSignatureSwitchTerms & {
      newHotPublicKey?: string;
      newColdPublicKey?: string;
      proposalNonce?: number;
      proposalId?: string;
      nodeDiscarded?: boolean;
    },
    public delegateTransaction?: boolean
  ) {}
}

/**
 * Sets an on-chain procedure threshold on a Guardian account (cold-signed).
 * Used to bring migrated legacy accounts up to the same hardening a freshly
 * created 3-key account gets - notably `update_guardian` at threshold 2 - which
 * `update_signers` (the hot-key activation) cannot carry in the same tx.
 */
export class UpdateProcedureThresholdTransaction implements ITransaction {
  id: string;
  type: ITransactionType;
  accountId: string;
  transactionId?: string;
  status: ITransactionStatus;
  initiatedAt: number;
  /** Tie-break for `initiatedAt`, which is whole seconds. See `ITransaction.queuedSeq`. */
  queuedSeq?: number;
  processingStartedAt?: number;
  completedAt?: number;
  displayMessage?: string;
  displayIcon: ITransactionIcon;
  // `proposalNonce` / `proposalId`: the landed reconcile abandons this proposal's candidate when the node
  // discards the write.
  extraInputs: {
    procedure: string;
    threshold: number;
    proposalNonce?: number;
    proposalId?: string;
    nodeDiscarded?: boolean;
  };
  delegateTransaction?: boolean | undefined;

  constructor(accountId: string, procedure: string, threshold: number, delegateTransaction?: boolean) {
    this.id = uuid();
    this.type = 'update-procedure-threshold';
    this.accountId = accountId;
    this.status = ITransactionStatus.Queued;
    this.initiatedAt = Math.floor(Date.now() / 1000);
    this.queuedSeq = nextQueuedSeq();
    this.displayIcon = 'DEFAULT';
    this.displayMessage = 'Securing account';
    this.extraInputs = { procedure, threshold };
    this.delegateTransaction = delegateTransaction;
  }
}

export type PerpsTransferDirection = 'deposit' | 'withdraw';
export type PerpsTransferRail = 'near-intents' | 'usdcx-cctp';
export type PerpsTransferStatus =
  | 'pending'
  | 'submitted'
  | 'settling'
  | 'completed'
  | 'failed'
  | 'refunded'
  | 'restored';

export type PerpsTransferSubstage = 'awaiting-hypercore-credit';

export interface IPerpsTransfer {
  id: string;
  accountId: string;
  burnerIndex: number;
  burnerAddress: string;
  direction: PerpsTransferDirection;
  rail: PerpsTransferRail;
  status: PerpsTransferStatus;
  substage?: PerpsTransferSubstage;
  sweepPendingSince?: number;
  amountUsd: string;
  feeUsd?: string;
  expectedNetUsd?: string;
  midenTxId?: string;
  externalId?: string;
  depositAddress?: string;
  txHash?: string;
  errorMessage?: string;
  quoteDeadline?: number;
  createdAt: number;
  updatedAt: number;
  restoredFromBackup?: boolean;
}

export type PredictionsTransferDirection = 'deposit' | 'withdraw';
export type PredictionsTransferRail = 'near-intents' | 'usdcx-cctp';
export type PredictionsTransferStatus =
  | 'pending'
  | 'submitted'
  | 'settling'
  | 'completed'
  | 'failed'
  | 'refunded'
  | 'restored';
export type PredictionsTransferSubstage = 'awaiting-hypercore-sweep';

export interface IPredictionsTransfer {
  id: string;
  accountId: string;
  burnerIndex: number;
  burnerAddress: string;
  direction: PredictionsTransferDirection;
  rail: PredictionsTransferRail;
  status: PredictionsTransferStatus;
  substage?: PredictionsTransferSubstage;
  sweepPendingSince?: number;
  amountUsd: string;
  feeUsd?: string;
  expectedNetUsd?: string;
  midenTxId?: string;
  externalId?: string;
  depositAddress?: string;
  txHash?: string;
  errorMessage?: string;
  quoteDeadline?: number;
  createdAt: number;
  updatedAt: number;
  restoredFromBackup?: boolean;
}

export type ShieldBurnerMode = 'sticky' | 'oneshot';

export interface ShieldApprovalRecord {
  chainId: number;
  tokenAddress: `0x${string}`;
  spender: `0x${string}`;
  amount: string;
  isUnlimited: boolean;
  standard?: 'erc20' | 'permit2' | 'nft-all';
  updatedAt: number;
}

export interface IShieldBurner {
  origin: string;
  accountPublicKey: string;
  siteIndex: number;
  epoch: number;
  retry: number;
  address: `0x${string}`;
  mode: ShieldBurnerMode;
  chainId: number;
  dirtyApprovals: boolean;
  activeApprovals: ShieldApprovalRecord[];
  createdAt: number;
  lastActiveAt: number;
  retiredAt?: number;
}

export type ShieldRelayJobState = 'pending' | 'succeeded' | 'reverted' | 'expired';

export interface IShieldRelayJob {
  jobId: `0x${string}`;
  chainId: number;
  burnerAddress: `0x${string}`;
  origin: string;
  sentHashes: `0x${string}`[];
  finalTxHash?: `0x${string}`;
  batchId?: `0x${string}`;
  deadline: number;
  status: ShieldRelayJobState;
  updatedAt: number;
}

export function formatTransactionStatus(status: ITransactionStatus): string {
  const words = ITransactionStatus[status].split(/(?=[A-Z])/);
  return words.join(' ');
}
