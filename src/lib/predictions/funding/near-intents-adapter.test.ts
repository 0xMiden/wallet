import type { Address } from 'viem';

import type { IPredictionsTransfer } from 'lib/miden/db/types';
import type { PredictionVenueClient } from 'lib/predictions/venue';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { PredictionsNearIntentsFundingConfig } from 'lib/remote-config/schema';

import { sumAvailableFundingUsd, type PredictionsTransferStore } from './adapter';
import { buildNearIntentsPredictionsFundingAdapter } from './near-intents-adapter';

const BURNER: Address = '0x1111111111111111111111111111111111111111';
const DEPOSIT_ADDR: Address = '0x2222222222222222222222222222222222222222';
const SPOT_USDC_ID = '0x6d1e7cde53ba9467b783cb7c530ce054';

const NEAR_CFG: PredictionsNearIntentsFundingConfig = {
  baseUrl: 'https://1click.example',
  spotUsdcTokenId: SPOT_USDC_ID,
  minWithdrawUsd: 2,
  midenAssets: [{ assetId: 'miden:usdcx', decimals: 6, symbol: 'USDCx', faucetId: 'mtst1usdcx' }],
  chains: [
    {
      id: 'hypercore',
      name: 'HyperCore',
      addressKind: 'evm',
      tokens: [{ assetId: 'nep141:hl-usdc.omft.near', symbol: 'USDC', decimals: 6, miden: ['usdcx'] }]
    }
  ]
} as unknown as PredictionsNearIntentsFundingConfig;

const SNAPSHOT = {
  status: 'ready',
  network: 'mainnet',
  config: {
    version: 1,
    network: 'mainnet',
    features: { predictions: true },
    predictions: { isTestnet: false, funding: { nearIntents: NEAR_CFG } }
  }
} as unknown as BridgeConfigSnapshot;

function makeStore() {
  const rows = new Map<string, IPredictionsTransfer>();
  const store: PredictionsTransferStore = {
    add: jest.fn(async r => {
      rows.set(r.id, r);
    }),
    update: jest.fn(async (id, patch) => {
      const cur = rows.get(id);
      if (cur) rows.set(id, { ...cur, ...patch });
    })
  };
  return { rows, store };
}

it('counts only available USDC and withdrawable margin when reading funding balances', async () => {
  const venueClient = {
    fetchSpotClearinghouseState: jest
      .fn()
      .mockResolvedValueOnce({ balances: [{ coin: '+50', total: '8', hold: '0' }] })
      .mockResolvedValueOnce({ balances: [{ coin: 'usdc', total: '7.25', hold: '1.25' }] }),
    fetchClearinghouseState: jest.fn().mockResolvedValueOnce({ withdrawable: '2.5' }).mockResolvedValueOnce({})
  };

  const marginOnly = await sumAvailableFundingUsd(venueClient, BURNER);
  expect(marginOnly.spotAvailable.toFixed()).toBe('0');
  expect(marginOnly.perpWithdrawable.toFixed()).toBe('2.5');
  expect(marginOnly.totalAvailable.toFixed()).toBe('2.5');

  const spotOnly = await sumAvailableFundingUsd(venueClient, BURNER);
  expect(spotOnly.spotAvailable.toFixed()).toBe('6');
  expect(spotOnly.perpWithdrawable.toFixed()).toBe('0');
  expect(spotOnly.totalAvailable.toFixed()).toBe('6');
});

describe('Predictions NEAR Intents funding adapter (Spot-first)', () => {
  it('forwards AbortSignal through fetchStatus, auto-sweeps landed Perp margin to Spot, and retries safely on transient failure', async () => {
    const fetchStatus = jest.fn(async () => ({
      correlationId: 'c1',
      status: 'SUCCESS' as const,
      updatedAt: '2026-12-08T00:00:00Z',
      quoteResponse: { correlationId: 'c1', quote: { depositAddress: DEPOSIT_ADDR } },
      swapDetails: {
        originChainTxHashes: [],
        destinationChainTxHashes: [{ hash: '0xdest' }],
        intentHashes: [],
        nearTxHashes: []
      }
    }));
    const fetchClearinghouseState = jest
      .fn()
      .mockResolvedValueOnce({ withdrawable: '0' })
      .mockResolvedValueOnce({ withdrawable: '14.648664' })
      .mockResolvedValueOnce({ withdrawable: '14.648664' })
      .mockResolvedValueOnce({ withdrawable: '14.648664' });
    const usdClassTransfer = jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('temporary RPC hiccup'))
      .mockResolvedValueOnce(undefined);

    const adapter = buildNearIntentsPredictionsFundingAdapter({
      getConfig: () => NEAR_CFG,
      fetchStatus: fetchStatus as unknown as typeof import('lib/one-click/client').fetchOneClickStatus,
      venueClient: {
        fetchSpotClearinghouseState: jest.fn(),
        fetchClearinghouseState: fetchClearinghouseState as never,
        usdClassTransfer,
        spotSend: jest.fn()
      },
      getNow: () => 12_000
    });

    const baseDepositRow: IPredictionsTransfer = {
      id: 't1',
      accountId: 'acc',
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'near-intents',
      status: 'submitted',
      amountUsd: '25',
      depositAddress: DEPOSIT_ADDR,
      createdAt: 1,
      updatedAt: 1
    };

    const ac = new AbortController();
    const resNoPerp = await adapter.pollTransferStatus(baseDepositRow, SNAPSHOT, { signal: ac.signal });
    expect(resNoPerp).toEqual({
      status: 'completed',
      txHash: '0xdest',
      errorMessage: undefined,
      clearSubstage: true
    });
    expect(fetchStatus).toHaveBeenCalledWith(NEAR_CFG, DEPOSIT_ADDR, undefined, undefined, undefined, ac.signal);
    expect(usdClassTransfer).not.toHaveBeenCalled();

    // Landed Perp margin is automatically swept to Spot (`toPerp: false`).
    const resSwept = await adapter.pollTransferStatus(baseDepositRow, SNAPSHOT, { signal: ac.signal });
    expect(resSwept).toEqual({
      status: 'completed',
      txHash: '0xdest',
      errorMessage: undefined,
      clearSubstage: true
    });
    expect(usdClassTransfer).toHaveBeenCalledWith(
      'mainnet',
      'acc',
      0,
      BURNER.toLowerCase(),
      '14.648664',
      false,
      expect.any(AbortSignal)
    );

    // Transient sweep failure parks the row in `settling` / `awaiting-hypercore-sweep`, then retries directly without re-polling 1Click.
    const resParked = await adapter.pollTransferStatus(baseDepositRow, SNAPSHOT, { signal: ac.signal });
    expect(resParked).toEqual({
      status: 'settling',
      txHash: '0xdest',
      errorMessage: undefined,
      substage: 'awaiting-hypercore-sweep',
      sweepPendingSince: 12_000
    });
    fetchStatus.mockClear();
    const resRetry = await adapter.pollTransferStatus(
      {
        ...baseDepositRow,
        status: 'settling',
        substage: 'awaiting-hypercore-sweep',
        sweepPendingSince: 12_000
      },
      SNAPSHOT,
      { signal: ac.signal }
    );
    expect(fetchStatus).not.toHaveBeenCalled();
    expect(resRetry).toEqual({ status: 'completed', clearSubstage: true });

    // Close-Only or restored rows bypass the sweep.
    await expect(
      adapter.pollTransferStatus(baseDepositRow, SNAPSHOT, { closeOnly: true, signal: ac.signal })
    ).resolves.toEqual({ status: 'completed', txHash: '0xdest', errorMessage: undefined });
    await expect(
      adapter.pollTransferStatus({ ...baseDepositRow, restoredFromBackup: true }, SNAPSHOT, { signal: ac.signal })
    ).resolves.toEqual({ status: 'completed', txHash: '0xdest', errorMessage: undefined });

    // Missing withdrawable defaults to 0 (no sweep), while AbortError rethrows instead of parking in settling.
    fetchClearinghouseState.mockResolvedValueOnce({});
    await expect(adapter.pollTransferStatus(baseDepositRow, SNAPSHOT, { signal: ac.signal })).resolves.toEqual({
      status: 'completed',
      txHash: '0xdest',
      errorMessage: undefined,
      clearSubstage: true
    });
    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    fetchClearinghouseState.mockRejectedValueOnce(abortErr);
    await expect(adapter.pollTransferStatus(baseDepositRow, SNAPSHOT)).rejects.toThrow('aborted');
  });

  it('pre-checks Spot+Perp balance before persisting pending, moves only Spot deficit from Perp, and never rolls back on failure', async () => {
    const { store, rows } = makeStore();
    const usdClassTransfer = jest.fn(async () => {});
    const spotSend = jest.fn(async () => {});
    const requestQuote = jest.fn(async () => ({
      correlationId: 'corr-wd',
      quote: { depositAddress: DEPOSIT_ADDR, amountOutFormatted: '19.5' }
    }));

    const venueClient: Pick<
      PredictionVenueClient,
      'fetchSpotClearinghouseState' | 'fetchClearinghouseState' | 'usdClassTransfer' | 'spotSend'
    > = {
      fetchSpotClearinghouseState: jest.fn(async () => ({
        balances: [{ coin: 'USDC', token: 0, total: '12', hold: '0' }]
      })),
      fetchClearinghouseState: jest.fn(async () => ({
        marginSummary: { accountValue: '10', totalNtlPos: '0', totalRawUsd: '10', totalMarginUsed: '0' },
        crossMarginSummary: { accountValue: '10', totalNtlPos: '0', totalRawUsd: '10', totalMarginUsed: '0' },
        crossMaintenanceMarginUsed: '0',
        withdrawable: '10',
        assetPositions: [],
        time: 1
      })),
      usdClassTransfer,
      spotSend
    };

    const adapter = buildNearIntentsPredictionsFundingAdapter({
      getConfig: () => NEAR_CFG,
      requestQuote: requestQuote as unknown as typeof import('lib/one-click/client').requestOneClickQuote,
      venueClient,
      transferStore: store,
      getNow: () => 5000
    });

    // Insufficient total (12 Spot + 10 Perp = 22 < 25) MUST fail BEFORE persisting pending!
    await expect(
      adapter.executeWithdraw({
        snapshot: SNAPSHOT,
        accountPublicKey: 'acc',
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '25',
        slippageBps: 50,
        credential: 'pw'
      })
    ).rejects.toThrow(/Insufficient/i);
    expect(store.add).not.toHaveBeenCalled();

    // Valid 20 USDC withdrawal reserves $1 HyperCore activation gas ($19 spotSend + $1 reserve = $20 total, 20 - 12 Spot = 8 deficit).
    const ok = await adapter.executeWithdraw({
      snapshot: SNAPSHOT,
      accountPublicKey: 'acc',
      burnerIndex: 0,
      burnerAddress: BURNER,
      amountUsd: '20',
      slippageBps: 50,
      credential: 'pw'
    });
    expect(usdClassTransfer).toHaveBeenCalledWith('mainnet', 'acc', 0, BURNER, '8', false, expect.any(AbortSignal));
    expect(spotSend).toHaveBeenCalledWith(
      'mainnet',
      'acc',
      0,
      BURNER,
      DEPOSIT_ADDR,
      `USDC:${SPOT_USDC_ID}`,
      '19',
      'pw',
      expect.any(AbortSignal)
    );
    expect(ok.transfer.status).toBe('submitted');

    // On spotSend failure, NEVER roll back to Perp (`toPerp: true` must not be called!).
    spotSend.mockRejectedValueOnce(new Error('rejected'));
    usdClassTransfer.mockClear();
    await expect(
      adapter.executeWithdraw({
        snapshot: SNAPSHOT,
        accountPublicKey: 'acc',
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '20',
        slippageBps: 50,
        credential: 'pw'
      })
    ).rejects.toThrow('rejected');
    expect(usdClassTransfer).toHaveBeenCalledTimes(1);
    expect(usdClassTransfer).toHaveBeenCalledWith('mainnet', 'acc', 0, BURNER, '8', false, expect.any(AbortSignal));
    expect([...rows.values()].some(r => r.status === 'failed')).toBe(true);

    // Wakes Miden transaction processor after queuing NEAR Intents deposit and persists quoteDeadline.
    const wakeTransactionProcessor = jest.fn(async () => {});
    const depAdapter = buildNearIntentsPredictionsFundingAdapter({
      getConfig: () => NEAR_CFG,
      requestQuote: jest.fn(async () => ({
        correlationId: 'corr-dep',
        quoteRequest: { deadline: '2026-12-08T00:05:00Z' },
        quote: { depositAddress: DEPOSIT_ADDR, amountOutFormatted: '9.9', deadline: '2026-12-08T00:04:00Z' }
      })) as never,
      initiateMidenDeposit: jest.fn(async () => 'miden-tx-ni-1') as never,
      venueClient,
      transferStore: store,
      wakeTransactionProcessor,
      getNow: () => Date.parse('2026-12-08T00:00:00Z')
    });
    const dep = await depAdapter.executeDeposit({
      snapshot: SNAPSHOT,
      accountPublicKey: 'acc',
      burnerIndex: 0,
      burnerAddress: BURNER,
      burnerActivated: true,
      amountUsd: '10',
      slippageBps: 50
    });
    expect(dep.transfer.status).toBe('submitted');
    expect(dep.transfer.quoteDeadline).toBe(Date.parse('2026-12-08T00:04:00Z'));
    expect(wakeTransactionProcessor).toHaveBeenCalledTimes(1);
  });

  it('expires INCOMPLETE_DEPOSIT / PENDING_DEPOSIT or 404 past quote deadline + grace without promoting unconfirmed pending rows', async () => {
    let now = 5_000;
    const deadlineIso = new Date(5_000 + 10 * 60_000).toISOString();
    const fetchStatus = jest.fn(async () => ({
      status: 'INCOMPLETE_DEPOSIT',
      quoteResponse: { quote: { deadline: deadlineIso } }
    }));
    const venueClient: Pick<
      PredictionVenueClient,
      'fetchSpotClearinghouseState' | 'fetchClearinghouseState' | 'usdClassTransfer' | 'spotSend'
    > = {
      fetchSpotClearinghouseState: jest.fn(),
      fetchClearinghouseState: jest.fn(),
      usdClassTransfer: jest.fn(),
      spotSend: jest.fn()
    };
    const adapter = buildNearIntentsPredictionsFundingAdapter({
      getConfig: () => NEAR_CFG,
      fetchStatus: fetchStatus as unknown as typeof import('lib/one-click/client').fetchOneClickStatus,
      venueClient,
      getNow: () => now
    });
    const submittedRow = {
      id: 'w1',
      accountId: 'acc',
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'withdraw' as const,
      rail: 'near-intents' as const,
      status: 'submitted' as const,
      amountUsd: '10',
      depositAddress: DEPOSIT_ADDR,
      createdAt: 5_000,
      updatedAt: 5_000
    };

    await expect(adapter.pollTransferStatus(submittedRow, SNAPSHOT)).resolves.toMatchObject({ status: 'submitted' });

    fetchStatus.mockResolvedValueOnce({
      status: 'PENDING_DEPOSIT',
      quoteResponse: { quote: { deadline: deadlineIso } }
    });
    await expect(adapter.pollTransferStatus(submittedRow, SNAPSHOT)).resolves.toMatchObject({ status: 'submitted' });

    now = 5_000 + 20 * 60_000 + 1;
    await expect(adapter.pollTransferStatus(submittedRow, SNAPSHOT)).resolves.toMatchObject({ status: 'failed' });

    fetchStatus.mockResolvedValueOnce({
      status: 'PENDING_DEPOSIT',
      quoteResponse: { quote: { deadline: deadlineIso } }
    });
    await expect(adapter.pollTransferStatus(submittedRow, SNAPSHOT)).resolves.toMatchObject({ status: 'failed' });

    fetchStatus.mockRejectedValueOnce(new Error('HTTP 404 Not Found'));
    await expect(adapter.pollTransferStatus(submittedRow, SNAPSHOT)).resolves.toMatchObject({ status: 'failed' });
  });

  it('sweeps landed Perp margin to Spot while 1Click status is still PROCESSING without promoting row to completed', async () => {
    const fetchStatus = jest.fn(async () => ({
      correlationId: 'c-settling',
      status: 'PROCESSING' as const,
      updatedAt: '2026-12-08T00:00:00Z',
      quoteResponse: { correlationId: 'c-settling', quote: { depositAddress: DEPOSIT_ADDR } },
      swapDetails: {
        originChainTxHashes: [],
        destinationChainTxHashes: [{ hash: '0xhl-send' }],
        intentHashes: [],
        nearTxHashes: []
      }
    }));
    const fetchClearinghouseState = jest
      .fn()
      .mockResolvedValueOnce({ withdrawable: '14.648664' })
      .mockResolvedValueOnce({ withdrawable: '0' })
      .mockResolvedValueOnce({ withdrawable: '14.648664' })
      .mockResolvedValueOnce({ withdrawable: '14.648664' });
    const usdClassTransfer = jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('temporary HL hiccup'));

    const adapter = buildNearIntentsPredictionsFundingAdapter({
      getConfig: () => NEAR_CFG,
      fetchStatus: fetchStatus as unknown as typeof import('lib/one-click/client').fetchOneClickStatus,
      venueClient: {
        fetchSpotClearinghouseState: jest.fn(),
        fetchClearinghouseState: fetchClearinghouseState as never,
        usdClassTransfer,
        spotSend: jest.fn()
      },
      getNow: () => 25_000
    });

    const depositRow: IPredictionsTransfer = {
      id: 't-settling',
      accountId: 'acc',
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'near-intents',
      status: 'submitted',
      amountUsd: '15',
      depositAddress: DEPOSIT_ADDR,
      createdAt: 1,
      updatedAt: 1
    };

    const resSwept = await adapter.pollTransferStatus(depositRow, SNAPSHOT);
    expect(resSwept).toEqual({
      status: 'settling',
      txHash: '0xhl-send',
      errorMessage: undefined
    });
    expect(usdClassTransfer).toHaveBeenCalledTimes(1);
    expect(usdClassTransfer).toHaveBeenCalledWith(
      'mainnet',
      'acc',
      0,
      BURNER.toLowerCase(),
      '14.648664',
      false,
      expect.any(AbortSignal)
    );

    // When withdrawable is 0 (dust/not yet landed), no sweep is sent.
    usdClassTransfer.mockClear();
    await expect(adapter.pollTransferStatus(depositRow, SNAPSHOT)).resolves.toMatchObject({ status: 'settling' });
    expect(usdClassTransfer).not.toHaveBeenCalled();

    // Non-abort error during best-effort sweep is swallowed and keeps `settling`.
    await expect(adapter.pollTransferStatus(depositRow, SNAPSHOT)).resolves.toMatchObject({ status: 'settling' });
    expect(usdClassTransfer).toHaveBeenCalledTimes(1);

    // AbortError propagates instead of being swallowed.
    usdClassTransfer.mockRejectedValueOnce(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    await expect(adapter.pollTransferStatus(depositRow, SNAPSHOT)).rejects.toThrow('aborted');

    // closeOnly skips best-effort sweep while still tracking status.
    usdClassTransfer.mockClear();
    await expect(adapter.pollTransferStatus(depositRow, SNAPSHOT, { closeOnly: true })).resolves.toMatchObject({
      status: 'settling'
    });
    expect(usdClassTransfer).not.toHaveBeenCalled();
  });

  it('holds awaiting-hypercore-sweep on indexing lag, ignores Perp deposit entries, and completes on Spot ledger credit or after 90s', async () => {
    let nowMs = 500_000;
    const fetchStatus = jest.fn(async () => ({
      correlationId: 'c-lag',
      status: 'SUCCESS' as 'PROCESSING' | 'SUCCESS',
      updatedAt: '2026-12-08T00:00:00Z',
      quoteResponse: { correlationId: 'c-lag', quote: { depositAddress: DEPOSIT_ADDR } },
      swapDetails: {
        originChainTxHashes: [],
        destinationChainTxHashes: [{ hash: '0xdest-lag' }],
        intentHashes: [],
        nearTxHashes: []
      }
    }));
    const fetchUserNonFundingLedgerUpdates = jest.fn();
    const adapter = buildNearIntentsPredictionsFundingAdapter({
      getConfig: () => NEAR_CFG,
      fetchStatus: fetchStatus as unknown as typeof import('lib/one-click/client').fetchOneClickStatus,
      venueClient: {
        fetchSpotClearinghouseState: jest.fn(),
        fetchClearinghouseState: jest.fn(async () => ({ withdrawable: '0' })) as never,
        fetchUserNonFundingLedgerUpdates,
        usdClassTransfer: jest.fn(),
        spotSend: jest.fn()
      },
      getNow: () => nowMs
    });

    const row: IPredictionsTransfer = {
      id: 'pred-lag',
      accountId: 'acc',
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'near-intents',
      status: 'submitted',
      amountUsd: '25',
      depositAddress: DEPOSIT_ADDR,
      createdAt: nowMs - 10_000,
      updatedAt: nowMs - 10_000
    };

    // Settling 1Click poll checks only Perp withdrawable sweep and never hits HyperCore Spot ledger.
    fetchStatus.mockResolvedValueOnce({
      correlationId: 'c-lag',
      status: 'PROCESSING' as const,
      updatedAt: '2026-12-08T00:00:00Z',
      quoteResponse: { correlationId: 'c-lag', quote: { depositAddress: DEPOSIT_ADDR } },
      swapDetails: {
        originChainTxHashes: [],
        destinationChainTxHashes: [],
        intentHashes: [],
        nearTxHashes: []
      }
    });
    await expect(adapter.pollTransferStatus(row, SNAPSHOT)).resolves.toMatchObject({
      status: 'settling'
    });
    expect(fetchUserNonFundingLedgerUpdates).not.toHaveBeenCalled();

    // Only a Perp-side deposit entry does not count as Spot arrival
    fetchUserNonFundingLedgerUpdates.mockResolvedValueOnce([
      { time: nowMs, hash: '0xperpdep', delta: { type: 'deposit', usdc: '25' } }
    ]);
    const holding = await adapter.pollTransferStatus(row, SNAPSHOT);
    expect(holding).toMatchObject({
      status: 'settling',
      substage: 'awaiting-hypercore-sweep',
      sweepPendingSince: 500_000
    });

    // Spot USDC spotTransfer to burner resolves to completed
    const waitingRow: IPredictionsTransfer = {
      ...row,
      status: 'settling',
      substage: 'awaiting-hypercore-sweep',
      sweepPendingSince: 500_000
    };
    // Pre-creation, dust, and mismatched-amount entries do not count as Spot arrival
    fetchUserNonFundingLedgerUpdates.mockResolvedValueOnce([
      { time: row.createdAt - 1_000, hash: '0xpre', delta: { type: 'usdClassTransfer', toPerp: false, usdc: '25' } },
      {
        time: nowMs,
        hash: '0xdustspot',
        delta: { type: 'spotTransfer', destination: BURNER, token: 'USDC:0x1', amount: '0.005' }
      },
      { time: nowMs, hash: '0xsmallsweep', delta: { type: 'usdClassTransfer', toPerp: false, usdc: '1' } }
    ]);
    await expect(adapter.pollTransferStatus(waitingRow, SNAPSHOT)).resolves.toMatchObject({
      status: 'settling',
      substage: 'awaiting-hypercore-sweep'
    });

    fetchUserNonFundingLedgerUpdates.mockResolvedValueOnce([
      {
        time: nowMs + 1_000,
        hash: '0xspotarr',
        delta: { type: 'spotTransfer', destination: BURNER.toUpperCase(), token: 'USDC:0x1', amount: '25' }
      }
    ]);
    await expect(adapter.pollTransferStatus(waitingRow, SNAPSHOT)).resolves.toEqual({
      status: 'completed',
      clearSubstage: true
    });

    // usdClassTransfer(toPerp: false) also completes
    fetchUserNonFundingLedgerUpdates.mockResolvedValueOnce([
      {
        time: nowMs + 2_000,
        hash: '0xtospot',
        delta: { type: 'usdClassTransfer', toPerp: false, usdc: '25' }
      }
    ]);
    await expect(adapter.pollTransferStatus(waitingRow, SNAPSHOT)).resolves.toEqual({
      status: 'completed',
      clearSubstage: true
    });

    // Late observation (>60s after sweep executed at createdAt + 1_000) still finds entry anchored at createdAt
    const delayedRow: IPredictionsTransfer = {
      ...waitingRow,
      createdAt: nowMs - 120_000,
      expectedNetUsd: '24.5',
      sweepPendingSince: nowMs
    };
    fetchUserNonFundingLedgerUpdates.mockResolvedValueOnce([
      {
        time: delayedRow.createdAt + 1_000,
        hash: '0xdelayed-spot',
        delta: { type: 'spotTransfer', destination: BURNER, token: 'USDC:0x1', amount: '24.5' }
      }
    ]);
    await expect(adapter.pollTransferStatus(delayedRow, SNAPSHOT)).resolves.toEqual({
      status: 'completed',
      clearSubstage: true
    });
    expect(fetchUserNonFundingLedgerUpdates).toHaveBeenLastCalledWith(
      BURNER.toLowerCase(),
      delayedRow.createdAt,
      undefined,
      expect.any(AbortSignal)
    );

    // 90s timeout also releases awaiting-hypercore-sweep
    nowMs = 600_000;
    fetchUserNonFundingLedgerUpdates.mockResolvedValueOnce([]);
    await expect(adapter.pollTransferStatus(waitingRow, SNAPSHOT)).resolves.toEqual({
      status: 'completed',
      clearSubstage: true
    });
  });
});
