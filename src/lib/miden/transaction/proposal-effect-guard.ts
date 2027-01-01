import {
  netOutflowByFaucet,
  summaryBytesToView,
  toHoldingsView,
  type AssetAmount,
  type TxAssetView,
  type ViewNote
} from 'app/confirm/decode';
import { getMessage } from 'lib/i18n/core';
import { MAX_RED_PACKET_SLOTS } from 'lib/miden/claim-links/note-script-roots';
import { isSummaryFeeUnknownAtDecode } from 'lib/miden-chain/fee-at-decode';
import { cacheScope, isVerificationBaseFeeKnownAbsent, refreshVerificationBaseFee } from 'lib/miden-chain/native-asset';
import type { ProposalEffectRefusalReason } from 'lib/telemetry/crash-diagnostics';
import { sponsorshipApprovalOf, SponsorshipRefusalError, type SponsorshipRefusalKind } from 'lib/usdcx/sponsorship';

import { ProposalEffectRefusedError, ProposalFeeUnknownError } from './constants';
import type { IConsumeGcPurchaseExtraInputs, IExecuteApproval, ITransaction, ITransactionType } from '../db/types';
import { canonicalWalletAccountId } from '../sdk/helpers';
import { withWasmClientLock } from '../sdk/miden-client';
import { isKilledPipeline } from '../sdk/sdk-error-code';

/** What a row may move out of the account beyond the network fee: amounts by faucet, and NFTs by `nftKey`. */
interface Allowance {
  outflow: AssetAmount[];
  nfts: readonly string[];
  /**
   * Present: what leaves is measured from the account's holdings (`toHoldingsView`), crediting only these consumed
   * notes. Absent: the view's net change.
   */
  introducedNoteIds?: readonly string[];
  /** Present: the notes it may create; `'assetless'`: only notes that carry nothing. Absent: unbound. */
  outputNoteIds?: readonly string[] | 'assetless';
}

/** The refusal the effect check throws for `transaction`, with the localized sentence the row shows. */
export const effectRefusal = (
  transaction: ITransaction,
  detail: string,
  cause: unknown,
  reason: ProposalEffectRefusalReason
): ProposalEffectRefusedError =>
  new ProposalEffectRefusedError(
    transaction.type,
    detail,
    getMessage('proposalEffectRefused'),
    cause === undefined ? { reason } : { cause, reason }
  );

const approvedTransfer = ({ faucetId, amount }: ITransaction): Allowance => {
  if (typeof faucetId !== 'string' || faucetId.length === 0 || typeof amount !== 'bigint' || amount < 0n) {
    throw new Error('the transaction has no valid approved asset and amount');
  }
  return { outflow: [{ faucetId, amount }], nfts: [] };
};

// Its request bytes were built before signing, so it may create only the one note their build recorded. A row queued
// before that was recorded is refused.
const approvedPrebuiltTransfer = (transaction: ITransaction): Allowance => {
  const builtNoteIds = transaction.approvedOutputNoteIds;
  if (builtNoteIds?.length !== 1) {
    throw effectRefusal(
      transaction,
      'the transaction has no recorded note of its own',
      undefined,
      'missing_recorded_note'
    );
  }
  return { ...approvedTransfer(transaction), outputNoteIds: builtNoteIds };
};

const approvedClaimPacketTransfer = (transaction: ITransaction): Allowance => {
  const claimPacket = transaction.extraInputs?.claimPacket;
  if (!claimPacket) {
    return approvedTransfer(transaction);
  }
  const builtNoteIds = transaction.approvedOutputNoteIds;
  if (
    !builtNoteIds ||
    builtNoteIds.length < 1 ||
    builtNoteIds.length > MAX_RED_PACKET_SLOTS ||
    builtNoteIds.length !== claimPacket.slotCount
  ) {
    throw effectRefusal(
      transaction,
      'the Red Packet transaction output notes do not match slotCount',
      undefined,
      'claim_packet_notes_invalid'
    );
  }
  const base = approvedTransfer(transaction);
  const outflow = [...base.outflow];
  if (claimPacket.feeDustPerSlot && claimPacket.feeDustFaucetId) {
    const dustTotal = BigInt(claimPacket.feeDustPerSlot) * BigInt(claimPacket.slotCount);
    if (dustTotal > 0n) {
      outflow.push({ faucetId: claimPacket.feeDustFaucetId, amount: dustTotal });
    }
  }
  return { ...base, outflow, outputNoteIds: builtNoteIds };
};

/** The allowance of each checked type. A type with no entry is not checked. */
const ALLOWED_OUTFLOW: Partial<Record<ITransactionType, (transaction: ITransaction) => Allowance>> = {
  send: transaction =>
    transaction.extraInputs?.claimPacket ? approvedClaimPacketTransfer(transaction) : approvedTransfer(transaction),
  swap: approvedTransfer,
  'earn-deposit': approvedPrebuiltTransfer,
  'register-name': approvedPrebuiltTransfer,
  'switch-signature-scheme': () => ({ outflow: [], nfts: [], outputNoteIds: [] }),
  'bridged-send': transaction =>
    transaction.extraInputs?.provider === 'near-intents'
      ? approvedTransfer(transaction)
      : approvedPrebuiltTransfer(transaction),
  // A claim only takes in. The one consume that pays is an Arcade GC purchase, which pays its quoted fill.
  consume: transaction => {
    const purchase: IConsumeGcPurchaseExtraInputs['gcPurchase'] | undefined = transaction.extraInputs?.gcPurchase;
    return {
      outflow: purchase ? [{ faucetId: purchase.payFaucetId, amount: BigInt(purchase.fillAmount) }] : [],
      nfts: []
    };
  },
  // What the approval-time dry run showed leaving; a row queued before that was recorded falls back to its policy
  // totals. A dry run that failed recorded neither, and a row queued before NFTs were recorded has none, so such a row
  // may move nothing. A row that recorded no notes credits no consumed note and may create only notes carrying nothing.
  execute: transaction => ({
    outflow: (transaction.approvedOutflow ?? transaction.spentAssetTotals ?? []).map(asset => ({
      faucetId: asset.faucetId,
      amount: BigInt(asset.amount)
    })),
    nfts: transaction.approvedNftOutflow ?? [],
    introducedNoteIds: transaction.approvedEffects?.introducedNoteIds ?? [],
    outputNoteIds: transaction.approvedEffects?.approvedOutputNoteIds ?? 'assetless'
  })
};

export const isEffectChecked = (type: ITransactionType): boolean => ALLOWED_OUTFLOW[type] !== undefined;

const carriesNothing = (note: ViewNote): boolean =>
  note.opaque !== true && note.amounts.length === 0 && note.nfts.length === 0;

/**
 * Why `view` moves more than `transaction` was approved to move, or undefined when it does not (or its type is not
 * checked).
 *
 * A claim is measured on the summary's NET vault change with the fee taken out (`summaryToView`): it only takes in.
 * A custom transaction is measured from the account's holdings: a consumed note counts as brought in only when its
 * approval recorded it, so a note the account already held is value it spends. Each note it creates must be one its
 * approval recorded, by id, which commits to the note's assets and recipient.
 */
function evaluateProposalEffectRefusal(
  transaction: ITransaction,
  view: TxAssetView
): { detail: string; reason: ProposalEffectRefusalReason } | undefined {
  const allowedOutflow = ALLOWED_OUTFLOW[transaction.type];
  if (allowedOutflow === undefined) return undefined;
  const allowance = allowedOutflow(transaction);
  if (transaction.type === 'switch-signature-scheme') {
    const maxFee = transaction.extraInputs?.maxFee;
    if (
      !view.fee ||
      typeof maxFee !== 'string' ||
      !/^[1-9][0-9]{0,19}$/.test(maxFee) ||
      view.fee.amount < 0n ||
      view.fee.amount > BigInt(maxFee)
    ) {
      return {
        detail: 'the network fee exceeds its reviewed maximum or could not be measured',
        reason: 'switch_fee_refused'
      };
    }
    if (view.inputNotesConsumed !== 0) {
      return {
        detail: 'the signature change consumes an unapproved note',
        reason: 'switch_input_note_unapproved'
      };
    }
  }
  try {
    const approval = sponsorshipApprovalOf(transaction);
    if (approval && view.fee) {
      const exceedsCap = approval.capKernelFee && view.fee.amount > approval.maxAmount;
      if (view.fee.faucetId !== approval.feeFaucetId || view.fee.amount < 0n || exceedsCap) {
        return {
          detail: 'the network fee exceeds its reviewed native budget',
          reason: 'sponsored_fee_exceeded'
        };
      }
    }
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError || isKilledPipeline(error)) throw error;
    return {
      detail: 'the reviewed native fee budget could not be read',
      reason: 'sponsored_fee_unreadable'
    };
  }
  let measured = view;
  if (allowance.introducedNoteIds !== undefined) {
    try {
      measured = toHoldingsView(view, allowance.introducedNoteIds);
    } catch (error) {
      return {
        detail: `the notes it consumes could not be measured (${error instanceof Error ? error.message : String(error)})`,
        reason: 'consumed_notes_unreadable'
      };
    }
  }
  const allowed = new Map<string, bigint>();
  for (const asset of allowance.outflow) {
    const faucetId = canonicalWalletAccountId(asset.faucetId);
    allowed.set(faucetId, (allowed.get(faucetId) ?? 0n) + asset.amount);
  }
  const refusalReasons = new Set<ProposalEffectRefusalReason>();
  const reasons = netOutflowByFaucet(measured)
    .filter(asset => asset.amount > (allowed.get(asset.faucetId) ?? 0n))
    .map(asset => {
      refusalReasons.add('asset_outflow_exceeded');
      return `${asset.amount} of ${asset.faucetId} leaves (approved ${allowed.get(asset.faucetId) ?? 0n})`;
    });
  const allowedNfts = new Set(allowance.nfts);
  for (const nft of measured.outgoingNfts) {
    if (nft.key === undefined || !allowedNfts.has(nft.key)) {
      refusalReasons.add('unapproved_nft_outflow');
      reasons.push(`an unapproved NFT of ${nft.faucetId} leaves`);
    }
  }
  // A vault change the summary cannot list may be an asset leaving, so it is never taken as nothing moving.
  if (view.unlistedAssets > 0) {
    refusalReasons.add('unlisted_vault_change');
    reasons.push(`${view.unlistedAssets} vault change(s) the summary does not list`);
  }
  const bound = allowance.outputNoteIds;
  if (bound !== undefined) {
    const approvedIds = bound === 'assetless' ? undefined : new Set(bound.map(id => id.toLowerCase()));
    if (view.createdNotes === undefined) {
      refusalReasons.add('created_notes_unreadable');
      reasons.push('the notes it creates could not be read');
    }
    for (const note of view.createdNotes ?? []) {
      const approved = approvedIds === undefined ? carriesNothing(note) : approvedIds.has(note.id.toLowerCase());
      if (!approved) {
        refusalReasons.add('unapproved_created_note');
        reasons.push(`creates a note that was not approved (${note.id})`);
      }
    }
  }
  if (reasons.length === 0) return undefined;
  const reason: ProposalEffectRefusalReason =
    refusalReasons.size === 1 ? ([...refusalReasons][0] ?? 'unavailable') : 'mixed';
  return { detail: reasons.join('; '), reason };
}

export function proposalEffectRefusal(transaction: ITransaction, view: TxAssetView): string | undefined {
  return evaluateProposalEffectRefusal(transaction, view)?.detail;
}

/**
 * The signing allowance of a holdings view that is already measured. `holdings.heldNotesSpent` must be set, and
 * `createdNotes` are the raw view's notes, not a second measure. This does not call `toHoldingsView`. Throws when the
 * view is not measured from holdings, or when the raw view did not list the notes it creates.
 */
function executeApprovalFromHoldings(
  holdings: TxAssetView,
  createdNotes: readonly ViewNote[] | undefined,
  introducedNoteIds: readonly string[]
): IExecuteApproval {
  if (holdings.heldNotesSpent === undefined) throw new Error('the view is not measured from holdings');
  if (createdNotes === undefined) throw new Error('the view does not list the notes it creates');
  return {
    approvedOutflow: netOutflowByFaucet(holdings),
    approvedNftOutflow: holdings.outgoingNfts.flatMap(nft => (nft.key === undefined ? [] : [nft.key])),
    introducedNoteIds: [...new Set(introducedNoteIds.map(id => id.toLowerCase()))],
    approvedOutputNoteIds: createdNotes.map(note => note.id)
  };
}

/**
 * The holdings view of an approval of `view`, and what it lets signing move, measured as `proposalEffectRefusal`
 * measures a custom transaction: from the account's holdings, crediting only `introducedNoteIds`, the consumed notes
 * the request brought in. Throws for a view that does not list its notes, or one already measured from holdings, which
 * would count its held notes twice. `view` is that one measure; `signing` is the allowance built from it.
 */
export function executeApprovalOf(
  view: TxAssetView,
  introducedNoteIds: readonly string[]
): { view: TxAssetView; signing: IExecuteApproval } {
  if (view.heldNotesSpent !== undefined) throw new Error('the view is already measured from holdings');
  const createdNotes = view.createdNotes;
  if (createdNotes === undefined) throw new Error('the view does not list the notes it creates');
  const holdings = toHoldingsView(view, introducedNoteIds);
  return { view: holdings, signing: executeApprovalFromHoldings(holdings, createdNotes, introducedNoteIds) };
}

/** Refuses as an unknown fee a summary decoded now that cannot tell its fee note apart. */
function assertSummaryFeeKnownAtDecode(feeScope: string): void {
  if (isSummaryFeeUnknownAtDecode(feeScope)) throw new ProposalFeeUnknownError(getMessage('chainFeeUnknown'));
}

const SPONSORSHIP_REFUSAL_REASONS: Record<SponsorshipRefusalKind, ProposalEffectRefusalReason> = {
  fee_budget: 'sponsored_fee_exceeded',
  note_mismatch: 'sponsorship_note_mismatch',
  ambiguous: 'sponsorship_ambiguous'
};

function decodeRefusalReason(error: unknown): ProposalEffectRefusalReason {
  return error instanceof SponsorshipRefusalError ? SPONSORSHIP_REFUSAL_REASONS[error.kind] : 'summary_unreadable';
}

/** Decode `transaction`'s view and refuse it when it moves more than the row was approved to move. */
async function assertDecodedViewApproved(
  transaction: ITransaction,
  decode: () => TxAssetView | Promise<TxAssetView>
): Promise<void> {
  let view: TxAssetView;
  try {
    view = await decode();
  } catch (error) {
    // A trap stays that same error. Wrapping it would hide the object from the retire that owns it.
    if (error instanceof WebAssembly.RuntimeError) throw error;
    if (isKilledPipeline(error) || error instanceof ProposalEffectRefusedError) throw error;
    if (error instanceof ProposalFeeUnknownError) throw error;
    throw effectRefusal(transaction, 'the transaction summary could not be read', error, decodeRefusalReason(error));
  }
  let refusal: { detail: string; reason: ProposalEffectRefusalReason } | undefined;
  try {
    refusal = evaluateProposalEffectRefusal(transaction, view);
  } catch (error) {
    // The allowance's own refusal (a pre-built row with no recorded note) is already that error. Any other throw,
    // such as an amount that does not parse, stays the unreadable-amounts refusal.
    if (error instanceof ProposalEffectRefusedError) throw error;
    throw effectRefusal(transaction, 'its approved amounts could not be read', error, 'approved_amounts_unreadable');
  }
  if (refusal !== undefined) throw effectRefusal(transaction, refusal.detail, undefined, refusal.reason);
}

/**
 * Refuse a checked-type transaction whose decoded view moves more than its row was approved to move. `decode` is a
 * thunk because the chain-fee lookup must run first: the decoder reads the fee that lookup fills. It is handed the
 * fee check of its decode, which it calls right before the decode with no await between: once the cache has emptied
 * or the endpoint has moved since the lookup, the check refuses as an unknown fee. A decode that throws a refusal or
 * an unknown fee passes through, a kill of the decoding hold passes through, a trap passes through as that same error,
 * and any other failure becomes a refusal.
 */
export async function assertViewEffectApproved(
  transaction: ITransaction,
  decode: (assertFeeKnownAtDecode: () => void) => TxAssetView | Promise<TxAssetView>
): Promise<void> {
  if (!isEffectChecked(transaction.type)) return;
  // The fee note is told apart only once this realm knows the chain's fee; an untold fee reads as an outflow and
  // refuses, so it is read from the chain first rather than left to whatever this realm cached. A null while the read
  // failed or the probe is cooling down is not an answer, and the summary stays unread. A number, 0 included, and a
  // null the probe found absent, both continue; the decoder reads the fee the await just filled.
  const chainFee = await refreshVerificationBaseFee();
  const feeScope = cacheScope();
  if (chainFee === null && !isVerificationBaseFeeKnownAbsent())
    throw new ProposalFeeUnknownError(getMessage('chainFeeUnknown'));
  await assertDecodedViewApproved(transaction, () => decode(() => assertSummaryFeeKnownAtDecode(feeScope)));
}

/**
 * The signer's effect check. The write decided the chain fee before it ran, and this reads that cache. A null while
 * the probe has not found the fee absent throws, and the summary stays unread, as does a cache whose endpoint is no
 * longer `feeScope`, the scope of the write's fee read. A number, 0 included, and a null the probe found absent, both
 * continue into the same decode as `assertViewEffectApproved`.
 */
export async function assertCachedViewEffectApproved(
  transaction: ITransaction,
  decode: () => TxAssetView | Promise<TxAssetView>,
  feeScope: string
): Promise<void> {
  if (!isEffectChecked(transaction.type)) return;
  assertSummaryFeeKnownAtDecode(feeScope);
  await assertDecodedViewApproved(transaction, decode);
}

/** Read sponsorship approval for `transaction`, keeping traps and kills unwrapped and tagging failures as `sponsored_fee_unreadable`. */
export function readSponsorshipApproval(
  transaction: ITransaction,
  detail: string
): ReturnType<typeof sponsorshipApprovalOf> {
  try {
    return sponsorshipApprovalOf(transaction);
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError || isKilledPipeline(error)) throw error;
    throw effectRefusal(transaction, detail, error, 'sponsored_fee_unreadable');
  }
}

/**
 * Refuse a proposal of a checked type whose summary moves more than its row was approved to move (#2147). Runs before
 * the hot key signs: it signs this summary's commitment, so the summary is what lands. A summary that is missing or
 * does not decode is refused too; a kill of the decoding hold and an unknown fee at the decode pass through unchanged.
 */
export async function assertProposalEffectApproved(
  transaction: ITransaction,
  txSummary: string | undefined
): Promise<void> {
  if (!isEffectChecked(transaction.type)) return;
  if (typeof txSummary !== 'string' || txSummary.length === 0) {
    throw effectRefusal(transaction, 'the proposal carries no transaction summary', undefined, 'missing_summary');
  }
  await assertViewEffectApproved(transaction, async assertFeeKnownAtDecode => {
    try {
      // A trap rejects the hold's callback, so the lock retires the client before the refusal wraps it. The fee is
      // checked again after the lock wait.
      return await withWasmClientLock(
        async () => {
          assertFeeKnownAtDecode();
          const approval = readSponsorshipApproval(transaction, 'the proposal summary could not be read');
          return summaryBytesToView(txSummary, approval);
        },
        { label: 'proposal effect check' }
      );
    } catch (error) {
      if (
        isKilledPipeline(error) ||
        error instanceof ProposalEffectRefusedError ||
        error instanceof ProposalFeeUnknownError
      )
        throw error;
      throw effectRefusal(transaction, 'the proposal summary could not be read', error, decodeRefusalReason(error));
    }
  });
}
