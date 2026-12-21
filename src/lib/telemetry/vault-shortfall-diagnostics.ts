import { closedDiagnosticPair, rootDiagnosticStore, safeOwnDiagnosticData } from './closed-root-diagnostics';

export const VAULT_SHORTFALL_CODE = '644413868907058392';
export const VAULT_SHORTFALL_TEXT_LIMIT = 4096;
export const VAULT_SHORTFALL_IDENTITY = 'ERR_VAULT_FUNGIBLE_ASSET_AMOUNT_LESS_THAN_AMOUNT_TO_WITHDRAW';

const VAULT_SHORTFALL_MESSAGE = /amount of the asset in the vault is less than the amount to remove/i;

export const VAULT_BALANCE_UNAVAILABLE_REASONS = [
  'account_missing',
  'vault_read_failed',
  'sync_fused',
  'lock_busy',
  'fee_config_unknown',
  'unavailable'
] as const;
export type VaultBalanceUnavailableReason = (typeof VAULT_BALANCE_UNAVAILABLE_REASONS)[number];

export const VAULT_SHORTFALL_KINDS = [
  'send_asset',
  'fee_asset',
  'both',
  'split_slot',
  'stale_or_unknown',
  'unavailable'
] as const;
export type VaultShortfallKind = (typeof VAULT_SHORTFALL_KINDS)[number];

export const VAULT_SHORTFALL_BALANCE_STATES = [
  ...VAULT_BALANCE_UNAVAILABLE_REASONS,
  'no_native_slot',
  'below_base_fee',
  'below_fee_reserve',
  'sufficient_reserve'
] as const;
export type VaultShortfallBalanceState = (typeof VAULT_SHORTFALL_BALANCE_STATES)[number];

export const VAULT_SHORTFALL_PENDING_SENDS = ['yes', 'no', 'unavailable'] as const;
export type VaultShortfallPendingSend = (typeof VAULT_SHORTFALL_PENDING_SENDS)[number];

export const VAULT_SHORTFALL_NOTE_COUNTS = ['one', 'multiple', 'not_applicable', 'unavailable'] as const;
export type VaultShortfallNoteCount = (typeof VAULT_SHORTFALL_NOTE_COUNTS)[number];

export interface VaultShortfallDiagnostics {
  vaultShortfallKind: VaultShortfallKind;
  vaultBalanceState: VaultShortfallBalanceState;
  hasPendingSend: VaultShortfallPendingSend;
  consumeNoteCount: VaultShortfallNoteCount;
}

const FEE_SHORT_STATES: ReadonlySet<VaultShortfallBalanceState> = new Set([
  'no_native_slot',
  'below_base_fee',
  'below_fee_reserve'
]);

const UNAVAILABLE_STATES: ReadonlySet<VaultShortfallBalanceState> = new Set(VAULT_BALANCE_UNAVAILABLE_REASONS);
const OFFSCREEN_CALL_ERROR_PREFIX = /^Offscreen call '[a-zA-Z0-9_]{1,64}' failed: /;

export function isVaultShortfallMessage(raw: string, maxLength: number = VAULT_SHORTFALL_TEXT_LIMIT): boolean {
  const unprefixed = raw.replace(OFFSCREEN_CALL_ERROR_PREFIX, '');
  const bounded = Number.isFinite(maxLength) ? unprefixed.slice(0, maxLength) : unprefixed;
  return (
    VAULT_SHORTFALL_MESSAGE.test(bounded) ||
    bounded.includes(VAULT_SHORTFALL_CODE) ||
    bounded.includes(VAULT_SHORTFALL_IDENTITY)
  );
}

export function isVaultShortfallErrorValue(error: unknown): boolean {
  const message = typeof error === 'string' ? error : safeOwnDiagnosticData(error, 'message');
  return typeof message === 'string' && isVaultShortfallMessage(message);
}

export const validateVaultShortfallDiagnostics = (value: unknown): VaultShortfallDiagnostics | undefined => {
  const safe = closedDiagnosticPair<VaultShortfallDiagnostics>(value, {
    vaultShortfallKind: VAULT_SHORTFALL_KINDS,
    vaultBalanceState: VAULT_SHORTFALL_BALANCE_STATES,
    hasPendingSend: VAULT_SHORTFALL_PENDING_SENDS,
    consumeNoteCount: VAULT_SHORTFALL_NOTE_COUNTS
  });
  if (!safe) return undefined;
  const { vaultShortfallKind: kind, vaultBalanceState: state, consumeNoteCount: notes } = safe;
  if ((kind === 'fee_asset' || kind === 'both') && !FEE_SHORT_STATES.has(state)) return undefined;
  if (kind === 'send_asset' && state !== 'sufficient_reserve') return undefined;
  if (
    kind === 'split_slot' &&
    (notes !== 'not_applicable' ||
      state === 'account_missing' ||
      state === 'vault_read_failed' ||
      state === 'sync_fused' ||
      state === 'lock_busy' ||
      state === 'unavailable')
  )
    return undefined;
  if (kind === 'unavailable' && !UNAVAILABLE_STATES.has(state)) return undefined;
  if (
    kind === 'stale_or_unknown' &&
    (state === 'account_missing' ||
      state === 'vault_read_failed' ||
      state === 'sync_fused' ||
      state === 'lock_busy' ||
      state === 'unavailable')
  )
    return undefined;
  return safe;
};

export interface VaultShortfallSnapshotInput {
  vault:
    | { readonly ok: true; readonly assets: readonly { readonly faucetId: string; readonly amount: bigint }[] }
    | { readonly ok: false; readonly reason: VaultBalanceUnavailableReason };
  nativeAssetId: string | null;
  verificationBaseFee: number | null;
  feeReserveMultiple: number;
  outgoing?: { readonly faucetId: string; readonly amount: bigint };
  hasPendingSend?: VaultShortfallPendingSend;
  consumeNoteCount?: VaultShortfallNoteCount;
}

export function classifyVaultShortfallSnapshot(input: VaultShortfallSnapshotInput): VaultShortfallDiagnostics {
  const hasPendingSend = input.hasPendingSend ?? 'unavailable';
  const consumeNoteCount = input.outgoing ? 'not_applicable' : (input.consumeNoteCount ?? 'unavailable');

  if (!input.vault.ok) {
    return {
      vaultShortfallKind: 'unavailable',
      vaultBalanceState: input.vault.reason,
      hasPendingSend,
      consumeNoteCount
    };
  }

  const { assets } = input.vault;
  const { nativeAssetId, verificationBaseFee, feeReserveMultiple, outgoing } = input;
  const reserveProduct =
    verificationBaseFee !== null && Number.isFinite(verificationBaseFee) && verificationBaseFee >= 0
      ? Math.ceil(verificationBaseFee * feeReserveMultiple)
      : NaN;
  const feeConfigKnown =
    nativeAssetId !== null &&
    verificationBaseFee !== null &&
    Number.isFinite(verificationBaseFee) &&
    verificationBaseFee >= 0 &&
    Number.isSafeInteger(reserveProduct);

  let nativeTotal = 0n;
  let hasNativeSlot = false;
  if (nativeAssetId !== null) {
    for (const asset of assets) {
      if (asset.faucetId === nativeAssetId) {
        hasNativeSlot = true;
        nativeTotal += asset.amount;
      }
    }
  }

  if (outgoing) {
    let outgoingTotal = 0n;
    let outgoingMaxSlot = 0n;
    let hasOutgoingSlot = false;
    for (const asset of assets) {
      if (asset.faucetId === outgoing.faucetId) {
        hasOutgoingSlot = true;
        outgoingTotal += asset.amount;
        if (asset.amount > outgoingMaxSlot) outgoingMaxSlot = asset.amount;
      }
    }
    const outgoingShort = !hasOutgoingSlot || outgoingTotal < outgoing.amount;
    const outgoingSplit = !outgoingShort && outgoingMaxSlot < outgoing.amount;

    if (!feeConfigKnown) {
      return {
        vaultShortfallKind: outgoingSplit ? 'split_slot' : 'stale_or_unknown',
        vaultBalanceState: 'fee_config_unknown',
        hasPendingSend,
        consumeNoteCount
      };
    }

    const baseFeeBig = BigInt(Math.ceil(verificationBaseFee));
    const feeReserveBig = BigInt(reserveProduct);
    const isNativeOutgoing = outgoing.faucetId === nativeAssetId;
    const availableForFee = isNativeOutgoing
      ? outgoingTotal > outgoing.amount
        ? outgoingTotal - outgoing.amount
        : 0n
      : nativeTotal;

    const vaultBalanceState: VaultShortfallBalanceState =
      verificationBaseFee === 0
        ? 'sufficient_reserve'
        : !hasNativeSlot
          ? 'no_native_slot'
          : availableForFee < baseFeeBig
            ? 'below_base_fee'
            : availableForFee < feeReserveBig
              ? 'below_fee_reserve'
              : 'sufficient_reserve';

    const feeShort = FEE_SHORT_STATES.has(vaultBalanceState);
    const vaultShortfallKind: VaultShortfallKind = outgoingSplit
      ? 'split_slot'
      : outgoingShort && feeShort
        ? 'both'
        : outgoingShort
          ? 'send_asset'
          : feeShort
            ? 'fee_asset'
            : 'stale_or_unknown';

    return { vaultShortfallKind, vaultBalanceState, hasPendingSend, consumeNoteCount };
  }

  if (!feeConfigKnown) {
    return {
      vaultShortfallKind: 'stale_or_unknown',
      vaultBalanceState: 'fee_config_unknown',
      hasPendingSend,
      consumeNoteCount
    };
  }

  const baseFeeBig = BigInt(Math.ceil(verificationBaseFee));
  const feeReserveBig = BigInt(reserveProduct);
  const vaultBalanceState: VaultShortfallBalanceState =
    verificationBaseFee === 0
      ? 'sufficient_reserve'
      : !hasNativeSlot
        ? 'no_native_slot'
        : nativeTotal < baseFeeBig
          ? 'below_base_fee'
          : nativeTotal < feeReserveBig
            ? 'below_fee_reserve'
            : 'sufficient_reserve';

  return { vaultShortfallKind: 'stale_or_unknown', vaultBalanceState, hasPendingSend, consumeNoteCount };
}

export function isFeeShortBalanceState(state: VaultShortfallBalanceState): boolean {
  return FEE_SHORT_STATES.has(state);
}

export function applyConsumeUnavailableFallback(
  existing: VaultShortfallDiagnostics | undefined,
  type: string,
  feeAdmission: unknown,
  feeBalanceUnknownReason: unknown
): VaultShortfallDiagnostics | undefined {
  if (
    type !== 'consume' ||
    feeAdmission !== 'balance_unknown' ||
    (existing !== undefined &&
      (existing.vaultShortfallKind !== 'unavailable' || existing.vaultBalanceState !== 'unavailable'))
  ) {
    return existing;
  }
  const reason = VAULT_BALANCE_UNAVAILABLE_REASONS.find(item => item === feeBalanceUnknownReason);
  if (!reason) return existing;
  return {
    vaultShortfallKind: 'unavailable',
    vaultBalanceState: reason,
    hasPendingSend: existing?.hasPendingSend ?? 'unavailable',
    consumeNoteCount: existing?.consumeNoteCount ?? 'unavailable'
  };
}

const store = rootDiagnosticStore(validateVaultShortfallDiagnostics);
export const annotateVaultShortfall = store.annotate;
export const snapshotVaultShortfall = store.snapshot;
