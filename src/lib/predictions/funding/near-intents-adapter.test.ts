import type { Address } from 'viem';

import type { IPredictionsTransfer } from 'lib/miden/db/types';
import type { PredictionVenueClient } from 'lib/predictions/venue';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { PredictionsNearIntentsFundingConfig } from 'lib/remote-config/schema';

import type { PredictionsTransferStore } from './adapter';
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

describe('Predictions NEAR Intents funding adapter (Spot-first)', () => {
  it('forwards AbortSignal through fetchStatus and completes deposits directly without Perp sweep', async () => {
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

    const adapter = buildNearIntentsPredictionsFundingAdapter({
      getConfig: () => NEAR_CFG,
      fetchStatus: fetchStatus as unknown as typeof import('lib/one-click/client').fetchOneClickStatus,
      venueClient: {
        fetchSpotClearinghouseState: jest.fn(),
        fetchClearinghouseState: jest.fn(),
        usdClassTransfer: jest.fn(),
        spotSend: jest.fn()
      }
    });

    const ac = new AbortController();
    const res = await adapter.pollTransferStatus(
      {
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
      },
      SNAPSHOT,
      { signal: ac.signal }
    );
    expect(res).toEqual({ status: 'completed', txHash: '0xdest', errorMessage: undefined });
    expect(fetchStatus).toHaveBeenCalledWith(NEAR_CFG, DEPOSIT_ADDR, undefined, undefined, undefined, ac.signal);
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

    // Valid 20 USDC withdrawal needs 8 from Perp (20 - 12 Spot = 8).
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
      '20',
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
  });

  it('marks INCOMPLETE_DEPOSIT failed and expires PENDING_DEPOSIT or 404 past the 20m quote window', async () => {
    let now = 5_000;
    const fetchStatus = jest.fn(async () => ({ status: 'INCOMPLETE_DEPOSIT', quoteResponse: { quote: {} } }));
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
    const baseRow = {
      id: 'w1',
      accountId: 'acc',
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'withdraw' as const,
      rail: 'near-intents' as const,
      status: 'pending' as const,
      amountUsd: '10',
      depositAddress: DEPOSIT_ADDR,
      createdAt: 5_000,
      updatedAt: 5_000
    };

    await expect(adapter.pollTransferStatus(baseRow, SNAPSHOT)).resolves.toMatchObject({ status: 'failed' });

    fetchStatus.mockResolvedValueOnce({ status: 'PENDING_DEPOSIT', quoteResponse: { quote: {} } });
    await expect(adapter.pollTransferStatus(baseRow, SNAPSHOT)).resolves.toMatchObject({ status: 'submitted' });

    now = 5_000 + 20 * 60_000;
    fetchStatus.mockResolvedValueOnce({ status: 'PENDING_DEPOSIT', quoteResponse: { quote: {} } });
    await expect(adapter.pollTransferStatus(baseRow, SNAPSHOT)).resolves.toMatchObject({ status: 'failed' });

    fetchStatus.mockRejectedValueOnce(new Error('HTTP 404 Not Found'));
    await expect(adapter.pollTransferStatus(baseRow, SNAPSHOT)).resolves.toMatchObject({ status: 'failed' });
  });
});
