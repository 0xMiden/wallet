import {
  annotateVaultShortfall,
  applyConsumeUnavailableFallback,
  classifyVaultShortfallSnapshot,
  isVaultShortfallErrorValue,
  isVaultShortfallMessage,
  snapshotVaultShortfall,
  VAULT_BALANCE_UNAVAILABLE_REASONS,
  VAULT_SHORTFALL_BALANCE_STATES,
  VAULT_SHORTFALL_CODE,
  VAULT_SHORTFALL_IDENTITY,
  VAULT_SHORTFALL_KINDS,
  VAULT_SHORTFALL_NOTE_COUNTS,
  VAULT_SHORTFALL_PENDING_SENDS,
  validateVaultShortfallDiagnostics,
  type VaultShortfallDiagnostics
} from './vault-shortfall-diagnostics';

const NATIVE = 'mtst1nativefaucet';
const TOKEN = 'mtst1otherfaucet';
const RESERVE = 30;

describe('vault shortfall matching', () => {
  it('matches the numeric code, kernel wording, and closed identity without invoking accessors', () => {
    expect(isVaultShortfallMessage(`assertion failed with error code: ${VAULT_SHORTFALL_CODE}`)).toBe(true);
    expect(isVaultShortfallMessage('amount of the asset in the vault is less than the amount to remove')).toBe(true);
    expect(isVaultShortfallMessage(VAULT_SHORTFALL_IDENTITY)).toBe(true);
    expect(isVaultShortfallMessage('x'.repeat(5000) + VAULT_SHORTFALL_CODE)).toBe(false);
    expect(isVaultShortfallMessage('x'.repeat(5000) + VAULT_SHORTFALL_CODE, Infinity)).toBe(true);
    expect(isVaultShortfallMessage('assertion failed with error code: 9876543210')).toBe(false);

    expect(isVaultShortfallErrorValue(new Error(`code ${VAULT_SHORTFALL_CODE}`))).toBe(true);
    expect(isVaultShortfallErrorValue(new Error('unrelated'))).toBe(false);
    const read = jest.fn(() => VAULT_SHORTFALL_CODE);
    expect(isVaultShortfallErrorValue(Object.defineProperty({}, 'message', { get: read }))).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });
});

describe('validateVaultShortfallDiagnostics cross-field invariants', () => {
  const valid: VaultShortfallDiagnostics = {
    vaultShortfallKind: 'fee_asset',
    vaultBalanceState: 'below_base_fee',
    hasPendingSend: 'no',
    consumeNoteCount: 'one'
  };

  it('accepts valid combinations for every kind', () => {
    const samples: VaultShortfallDiagnostics[] = [
      {
        vaultShortfallKind: 'send_asset',
        vaultBalanceState: 'sufficient_reserve',
        hasPendingSend: 'no',
        consumeNoteCount: 'not_applicable'
      },
      {
        vaultShortfallKind: 'fee_asset',
        vaultBalanceState: 'no_native_slot',
        hasPendingSend: 'yes',
        consumeNoteCount: 'one'
      },
      {
        vaultShortfallKind: 'fee_asset',
        vaultBalanceState: 'below_base_fee',
        hasPendingSend: 'no',
        consumeNoteCount: 'multiple'
      },
      {
        vaultShortfallKind: 'fee_asset',
        vaultBalanceState: 'below_fee_reserve',
        hasPendingSend: 'unavailable',
        consumeNoteCount: 'unavailable'
      },
      {
        vaultShortfallKind: 'both',
        vaultBalanceState: 'below_base_fee',
        hasPendingSend: 'yes',
        consumeNoteCount: 'not_applicable'
      },
      {
        vaultShortfallKind: 'split_slot',
        vaultBalanceState: 'sufficient_reserve',
        hasPendingSend: 'no',
        consumeNoteCount: 'not_applicable'
      },
      {
        vaultShortfallKind: 'split_slot',
        vaultBalanceState: 'fee_config_unknown',
        hasPendingSend: 'no',
        consumeNoteCount: 'not_applicable'
      },
      {
        vaultShortfallKind: 'stale_or_unknown',
        vaultBalanceState: 'sufficient_reserve',
        hasPendingSend: 'no',
        consumeNoteCount: 'one'
      },
      {
        vaultShortfallKind: 'stale_or_unknown',
        vaultBalanceState: 'fee_config_unknown',
        hasPendingSend: 'no',
        consumeNoteCount: 'one'
      },
      ...VAULT_BALANCE_UNAVAILABLE_REASONS.map(reason => ({
        vaultShortfallKind: 'unavailable' as const,
        vaultBalanceState: reason,
        hasPendingSend: 'unavailable' as const,
        consumeNoteCount: 'unavailable' as const
      }))
    ];
    for (const sample of samples) {
      expect(validateVaultShortfallDiagnostics(sample)).toEqual(sample);
    }
  });

  it('rejects every invalid cross-field pair, extra key, missing key, or unlisted value', () => {
    const invalid: unknown[] = [
      { ...valid, vaultShortfallKind: 'fee_asset', vaultBalanceState: 'sufficient_reserve' },
      { ...valid, vaultShortfallKind: 'fee_asset', vaultBalanceState: 'account_missing' },
      { ...valid, vaultShortfallKind: 'both', vaultBalanceState: 'sufficient_reserve' },
      { ...valid, vaultShortfallKind: 'both', vaultBalanceState: 'fee_config_unknown' },
      { ...valid, vaultShortfallKind: 'send_asset', vaultBalanceState: 'below_base_fee' },
      { ...valid, vaultShortfallKind: 'send_asset', vaultBalanceState: 'fee_config_unknown' },
      { ...valid, vaultShortfallKind: 'split_slot', consumeNoteCount: 'one' },
      {
        ...valid,
        vaultShortfallKind: 'split_slot',
        vaultBalanceState: 'account_missing',
        consumeNoteCount: 'not_applicable'
      },
      { ...valid, vaultShortfallKind: 'unavailable', vaultBalanceState: 'below_base_fee' },
      { ...valid, vaultShortfallKind: 'stale_or_unknown', vaultBalanceState: 'lock_busy' },
      { ...valid, vaultShortfallKind: 'stale_or_unknown', vaultBalanceState: 'unavailable' },
      { ...valid, extra: '0xdeadbeef' },
      { vaultShortfallKind: 'fee_asset', vaultBalanceState: 'below_base_fee', hasPendingSend: 'no' },
      { ...valid, vaultShortfallKind: 'raw_error_text' },
      { ...valid, hasPendingSend: { toString: () => 'no' } }
    ];
    for (const value of invalid) {
      expect(validateVaultShortfallDiagnostics(value)).toBeUndefined();
    }

    const hostile = {};
    Object.defineProperty(hostile, 'vaultShortfallKind', {
      enumerable: true,
      get: () => {
        throw new Error('boom');
      }
    });
    expect(validateVaultShortfallDiagnostics(hostile)).toBeUndefined();
  });

  it('keeps exported enum lists strictly closed', () => {
    expect(VAULT_SHORTFALL_KINDS).toEqual([
      'send_asset',
      'fee_asset',
      'both',
      'split_slot',
      'stale_or_unknown',
      'unavailable'
    ]);
    expect(VAULT_SHORTFALL_BALANCE_STATES).toEqual([
      'account_missing',
      'vault_read_failed',
      'sync_fused',
      'lock_busy',
      'fee_config_unknown',
      'unavailable',
      'no_native_slot',
      'below_base_fee',
      'below_fee_reserve',
      'sufficient_reserve'
    ]);
    expect(VAULT_SHORTFALL_PENDING_SENDS).toEqual(['yes', 'no', 'unavailable']);
    expect(VAULT_SHORTFALL_NOTE_COUNTS).toEqual(['one', 'multiple', 'not_applicable', 'unavailable']);
  });
});

describe('classifyVaultShortfallSnapshot', () => {
  it('classifies unavailable vault reads with the exact reason', () => {
    expect(
      classifyVaultShortfallSnapshot({
        vault: { ok: false, reason: 'lock_busy' },
        nativeAssetId: NATIVE,
        verificationBaseFee: 100,
        feeReserveMultiple: RESERVE,
        consumeNoteCount: 'one'
      })
    ).toEqual({
      vaultShortfallKind: 'unavailable',
      vaultBalanceState: 'lock_busy',
      hasPendingSend: 'unavailable',
      consumeNoteCount: 'one'
    });
  });

  it('classifies outgoing send/swap shortfalls across send_asset, fee_asset, both, split_slot, and stale_or_unknown', () => {
    const classify = (
      assets: { faucetId: string; amount: bigint }[],
      outgoing: { faucetId: string; amount: bigint },
      verificationBaseFee: number | null = 100
    ) =>
      validateVaultShortfallDiagnostics(
        classifyVaultShortfallSnapshot({
          vault: { ok: true, assets },
          nativeAssetId: NATIVE,
          verificationBaseFee,
          feeReserveMultiple: RESERVE,
          outgoing,
          hasPendingSend: 'no'
        })
      );

    expect(
      classify(
        [
          { faucetId: NATIVE, amount: 5_000n },
          { faucetId: TOKEN, amount: 50n }
        ],
        { faucetId: TOKEN, amount: 100n }
      )
    ).toEqual({
      vaultShortfallKind: 'send_asset',
      vaultBalanceState: 'sufficient_reserve',
      hasPendingSend: 'no',
      consumeNoteCount: 'not_applicable'
    });

    expect(
      classify(
        [
          { faucetId: NATIVE, amount: 1_500n },
          { faucetId: TOKEN, amount: 200n }
        ],
        { faucetId: TOKEN, amount: 100n }
      )
    ).toEqual({
      vaultShortfallKind: 'fee_asset',
      vaultBalanceState: 'below_fee_reserve',
      hasPendingSend: 'no',
      consumeNoteCount: 'not_applicable'
    });

    expect(
      classify(
        [
          { faucetId: NATIVE, amount: 50n },
          { faucetId: TOKEN, amount: 20n }
        ],
        { faucetId: TOKEN, amount: 100n }
      )
    ).toEqual({
      vaultShortfallKind: 'both',
      vaultBalanceState: 'below_base_fee',
      hasPendingSend: 'no',
      consumeNoteCount: 'not_applicable'
    });

    expect(
      classify(
        [
          { faucetId: NATIVE, amount: 5_000n },
          { faucetId: TOKEN, amount: 60n },
          { faucetId: TOKEN, amount: 60n }
        ],
        { faucetId: TOKEN, amount: 100n }
      )
    ).toEqual({
      vaultShortfallKind: 'split_slot',
      vaultBalanceState: 'sufficient_reserve',
      hasPendingSend: 'no',
      consumeNoteCount: 'not_applicable'
    });

    expect(
      classify(
        [
          { faucetId: NATIVE, amount: 5_000n },
          { faucetId: TOKEN, amount: 500n }
        ],
        { faucetId: TOKEN, amount: 100n }
      )
    ).toEqual({
      vaultShortfallKind: 'stale_or_unknown',
      vaultBalanceState: 'sufficient_reserve',
      hasPendingSend: 'no',
      consumeNoteCount: 'not_applicable'
    });

    expect(classify([{ faucetId: NATIVE, amount: 1_050n }], { faucetId: NATIVE, amount: 1_000n })).toEqual({
      vaultShortfallKind: 'fee_asset',
      vaultBalanceState: 'below_base_fee',
      hasPendingSend: 'no',
      consumeNoteCount: 'not_applicable'
    });

    expect(
      classify(
        [
          { faucetId: TOKEN, amount: 60n },
          { faucetId: TOKEN, amount: 60n }
        ],
        { faucetId: TOKEN, amount: 100n },
        null
      )
    ).toEqual({
      vaultShortfallKind: 'split_slot',
      vaultBalanceState: 'fee_config_unknown',
      hasPendingSend: 'no',
      consumeNoteCount: 'not_applicable'
    });
  });

  it('never blames fee_asset on consume_notes', () => {
    expect(
      classifyVaultShortfallSnapshot({
        vault: { ok: true, assets: [] },
        nativeAssetId: NATIVE,
        verificationBaseFee: 100,
        feeReserveMultiple: RESERVE,
        consumeNoteCount: 'one'
      })
    ).toEqual({
      vaultShortfallKind: 'stale_or_unknown',
      vaultBalanceState: 'no_native_slot',
      hasPendingSend: 'unavailable',
      consumeNoteCount: 'one'
    });
  });

  it('applies consume balance_unknown fallback consistently and rejects stale non-balance_unknown rows', () => {
    expect(applyConsumeUnavailableFallback(undefined, 'consume', 'balance_unknown', 'lock_busy')).toEqual({
      vaultShortfallKind: 'unavailable',
      vaultBalanceState: 'lock_busy',
      hasPendingSend: 'unavailable',
      consumeNoteCount: 'unavailable'
    });
    expect(
      applyConsumeUnavailableFallback(
        {
          vaultShortfallKind: 'unavailable',
          vaultBalanceState: 'unavailable',
          hasPendingSend: 'no',
          consumeNoteCount: 'one'
        },
        'consume',
        'balance_unknown',
        'sync_fused'
      )
    ).toEqual({
      vaultShortfallKind: 'unavailable',
      vaultBalanceState: 'sync_fused',
      hasPendingSend: 'no',
      consumeNoteCount: 'one'
    });
    expect(applyConsumeUnavailableFallback(undefined, 'consume', 'known_sufficient', 'lock_busy')).toBeUndefined();
    expect(applyConsumeUnavailableFallback(undefined, 'send', 'balance_unknown', 'lock_busy')).toBeUndefined();
  });

  it('stores root-only diagnostics', () => {
    const source = new Error(VAULT_SHORTFALL_CODE);
    const sample: VaultShortfallDiagnostics = {
      vaultShortfallKind: 'fee_asset',
      vaultBalanceState: 'below_base_fee',
      hasPendingSend: 'yes',
      consumeNoteCount: 'one'
    };
    annotateVaultShortfall(source, sample);
    expect(snapshotVaultShortfall(source)).toEqual(sample);
    expect(snapshotVaultShortfall(new Error('wrapper', { cause: source }))).toBeUndefined();
  });

  it('strips offscreen call prefixes before enforcing the 4096-character bound and accepts string errors', () => {
    const marker = `code=${VAULT_SHORTFALL_CODE}`;
    const nearLimit = `${'x'.repeat(4070)}${marker}`;
    const prefixed = `Offscreen call 'guardianPipeline' failed: ${nearLimit}`;
    expect(isVaultShortfallMessage(prefixed)).toBe(true);
    expect(isVaultShortfallErrorValue(prefixed)).toBe(true);
    expect(isVaultShortfallErrorValue(new Error(prefixed))).toBe(true);

    const pastLimit = `${'x'.repeat(4096)}${marker}`;
    expect(isVaultShortfallMessage(`Offscreen call 'guardianPipeline' failed: ${pastLimit}`)).toBe(false);
    expect(isVaultShortfallErrorValue('unrelated failure')).toBe(false);
  });
});
