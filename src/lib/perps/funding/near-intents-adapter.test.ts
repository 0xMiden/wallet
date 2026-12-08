import type { Address } from 'viem';

import type { IPerpsTransfer } from 'lib/miden/db/types';
import type { OneClickQuoteResponse, OneClickStatusResponse } from 'lib/one-click/types';
import { PerpsError } from 'lib/perps/errors';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import type { PerpsInfoClient } from 'lib/perps/info-client';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { PerpsNearIntentsFundingConfig } from 'lib/remote-config/schema';

import { buildNearIntentsPerpsFundingAdapter } from './near-intents-adapter';

const BURNER: Address = '0x1111111111111111111111111111111111111111';
const DEPOSIT_ADDR = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const MIDEN_ACC = 'mm1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqz8z9c';
const FAUCET_ID = 'mm1usdcxfaucet';

const perpsNearConfig: PerpsNearIntentsFundingConfig = {
  serviceUrl: 'https://one-click.example',
  spotUsdcTokenId: '0x6d1e7cde53ba9467b783cb7c530ce054',
  midenAssets: [{ id: 'usdcx', assetId: 'nep141:miden-usdc.omft.near', faucetId: FAUCET_ID, decimals: 6 }],
  chains: [
    {
      id: 'hypercore',
      name: 'HyperCore',
      addressKind: 'evm',
      tokens: [{ symbol: 'USDC', assetId: 'nep141:hl-usdc.omft.near', decimals: 6, miden: ['usdcx'] }]
    }
  ]
};

function makeSnapshot(): BridgeConfigSnapshot {
  return {
    status: 'ready',
    network: 'mainnet',
    derived: null,
    lastFetch: null,
    geo: {
      state: 'ready',
      network: 'mainnet',
      version: 1,
      allowed: { wallet: true, earn: true, swap: true, perps: true }
    },
    config: {
      network: 'mainnet',
      version: 1,
      features: { earn: true, nearIntents: false, swap: true, perps: true },
      perps: {
        apiUrl: 'https://api.hyperliquid.xyz',
        wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
        isTestnet: false,
        platforms: { ios: true, android: true, extension: true, desktop: true },
        maxBuilderFeeBps: 0,
        maxLeverage: 50,
        termsVersion: '2026-12-01',
        funding: { nearIntents: perpsNearConfig }
      }
    } as unknown as BridgeConfigSnapshot['config']
  };
}

describe('near-intents perps funding adapter', () => {
  it('executes delegated Miden USDCx deposits and Close-Only spotSend withdrawals without /v0/deposit/submit', async () => {
    const savedRows: IPerpsTransfer[] = [];
    const mockQuote = jest.fn<Promise<OneClickQuoteResponse>, unknown[]>(async () => ({
      correlationId: 'corr-1',
      timestamp: '2026-12-07T00:00:00Z',
      signature: 'ed25519:sig',
      quoteRequest: {
        dry: false,
        swapType: 'EXACT_INPUT',
        slippageTolerance: 50,
        originAsset: 'nep141:miden-usdc.omft.near',
        depositType: 'ORIGIN_CHAIN',
        destinationAsset: 'nep141:hl-usdc.omft.near',
        amount: '50000000',
        refundTo: MIDEN_ACC,
        refundType: 'ORIGIN_CHAIN',
        recipient: BURNER,
        recipientType: 'DESTINATION_CHAIN',
        deadline: '2026-12-08T00:00:00Z'
      },
      quote: {
        amountIn: '50000000',
        amountInFormatted: '50',
        amountInUsd: '50',
        minAmountIn: '50000000',
        amountOut: '49900000',
        amountOutFormatted: '49.9',
        amountOutUsd: '49.9',
        minAmountOut: '49500000',
        depositAddress: DEPOSIT_ADDR,
        deadline: '2026-12-08T00:00:00Z',
        timeEstimate: 15
      }
    }));
    const mockSubmitDeposit = jest.fn();
    const mockInitiateMiden = jest.fn(async () => 'miden-tx-1');
    const mockSpotSend = jest.fn(async () => ({ status: 'ok' }));
    const mockUsdClassTransfer = jest.fn(async () => ({ status: 'ok' }));

    const adapter = buildNearIntentsPerpsFundingAdapter({
      getConfig: (_snap, _opts) => perpsNearConfig,
      requestQuote: mockQuote as unknown as typeof import('lib/one-click/client').requestOneClickQuote,
      fetchStatus: jest.fn(async () => ({ status: 'PENDING_DEPOSIT' }) as unknown as OneClickStatusResponse),
      initiateMidenDeposit:
        mockInitiateMiden as unknown as typeof import('lib/one-click/tracking').initiateOneClickMidenDeposit,
      exchangeClient: {
        spotSend: mockSpotSend,
        usdClassTransfer: mockUsdClassTransfer
      } as unknown as PerpsExchangeClient,
      infoClient: {
        fetchSpotClearinghouseState: jest.fn(async () => ({
          balances: [{ coin: 'USDC', token: 0, total: '5', hold: '0' }]
        })),
        fetchClearinghouseState: jest.fn(async () => ({ withdrawable: '30' }))
      } as unknown as PerpsInfoClient,
      transferStore: {
        add: async row => {
          savedRows.push(row);
        },
        update: async (id, patch) => {
          const idx = savedRows.findIndex(r => r.id === id);
          if (idx >= 0) savedRows[idx] = { ...savedRows[idx]!, ...patch };
        }
      }
    });

    const snap = makeSnapshot();
    expect(adapter.isAvailable(snap, 'deposit')).toBe(true);

    const dep = await adapter.executeDeposit({
      snapshot: snap,
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      burnerActivated: false,
      amountUsd: '50',
      slippageBps: 50
    });
    expect(dep.transfer.midenTxId).toBe('miden-tx-1');
    expect(dep.transfer.rail).toBe('near-intents');
    expect(mockInitiateMiden).toHaveBeenCalledWith(expect.anything(), undefined, true); // delegateTransaction = true
    expect(mockSubmitDeposit).not.toHaveBeenCalled();

    // Withdrawal of 20 USDC when Spot only has 5 -> moves 15 from Perp -> Spot first, then spotSend("USDC:0x6d1e...") without /v0/deposit/submit!
    const wd = await adapter.executeWithdraw({
      snapshot: {
        ...snap,
        geo: {
          state: 'ready',
          network: 'mainnet',
          version: 1,
          allowed: { wallet: true, earn: true, swap: false, perps: false }
        }
      },
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      amountUsd: '20',
      slippageBps: 50
    });
    expect(mockUsdClassTransfer).toHaveBeenCalledWith('mainnet', MIDEN_ACC, 0, BURNER, '15', false);
    expect(mockSpotSend).toHaveBeenCalledWith(
      'mainnet',
      MIDEN_ACC,
      0,
      BURNER,
      DEPOSIT_ADDR,
      'USDC:0x6d1e7cde53ba9467b783cb7c530ce054',
      '20',
      undefined
    );
    expect(wd.transfer.direction).toBe('withdraw');
    expect(mockSubmitDeposit).not.toHaveBeenCalled();
    expect(savedRows).toHaveLength(2);
  });

  it('matches Spot USDC case-insensitively minus hold and rolls back moved margin if spotSend fails', async () => {
    const savedRows: IPerpsTransfer[] = [];
    const mockQuote = jest.fn<Promise<OneClickQuoteResponse>, unknown[]>(async () => ({
      correlationId: 'corr-hold',
      timestamp: '2026-12-07T00:00:00Z',
      signature: 'ed25519:sig',
      quoteRequest: {
        dry: false,
        swapType: 'EXACT_INPUT',
        slippageTolerance: 50,
        originAsset: 'nep141:hl-usdc.omft.near',
        depositType: 'ORIGIN_CHAIN',
        destinationAsset: 'nep141:miden-usdc.omft.near',
        amount: '25000000',
        refundTo: BURNER,
        refundType: 'ORIGIN_CHAIN',
        recipient: MIDEN_ACC,
        recipientType: 'DESTINATION_CHAIN',
        deadline: '2026-12-08T00:00:00Z'
      },
      quote: {
        amountIn: '25000000',
        amountInFormatted: '25',
        amountInUsd: '25',
        minAmountIn: '25000000',
        amountOut: '24900000',
        amountOutFormatted: '24.9',
        amountOutUsd: '24.9',
        minAmountOut: '24500000',
        depositAddress: DEPOSIT_ADDR,
        deadline: '2026-12-08T00:00:00Z',
        timeEstimate: 15
      }
    }));

    const mockUsdClassTransfer = jest.fn(async () => ({ status: 'ok' }));
    const mockSpotSend = jest.fn().mockRejectedValueOnce(new Error('Auth canceled'));

    const adapter = buildNearIntentsPerpsFundingAdapter({
      getConfig: () => perpsNearConfig,
      requestQuote: mockQuote as unknown as typeof import('lib/one-click/client').requestOneClickQuote,
      exchangeClient: {
        spotSend: mockSpotSend,
        usdClassTransfer: mockUsdClassTransfer
      } as unknown as PerpsExchangeClient,
      infoClient: {
        fetchSpotClearinghouseState: jest.fn(async () => ({
          balances: [{ coin: 'usdc', token: 0, total: '20', hold: '15' }]
        })),
        fetchClearinghouseState: jest.fn(async () => ({ withdrawable: '30' }))
      } as unknown as PerpsInfoClient,
      transferStore: {
        add: async row => {
          savedRows.push(row);
        },
        update: async (id, patch) => {
          const idx = savedRows.findIndex(r => r.id === id);
          if (idx >= 0) savedRows[idx] = { ...savedRows[idx]!, ...patch };
        }
      }
    });

    await expect(
      adapter.executeWithdraw({
        snapshot: makeSnapshot(),
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '25',
        slippageBps: 50
      })
    ).rejects.toThrow('Auth canceled');

    // Available Spot is 20 - 15 = 5, so deficit must be 20 (NOT 25 or 5), rolled back and failed when spotSend fails definitely.
    expect(mockUsdClassTransfer).toHaveBeenNthCalledWith(1, 'mainnet', MIDEN_ACC, 0, BURNER, '20', false);
    expect(mockUsdClassTransfer).toHaveBeenNthCalledWith(2, 'mainnet', MIDEN_ACC, 0, BURNER, '20', true);
    expect(savedRows).toHaveLength(1);
    expect(savedRows[0]!.status).toBe('failed');

    // Even if rollback itself throws (e.g., Close-Only mode), preserve original spotSend error.
    mockUsdClassTransfer.mockClear();
    mockUsdClassTransfer
      .mockResolvedValueOnce({ status: 'ok' })
      .mockRejectedValueOnce(new Error('Close-Only blocks toPerp'));
    mockSpotSend.mockRejectedValueOnce(new Error('Wrong credential'));

    await expect(
      adapter.executeWithdraw({
        snapshot: makeSnapshot(),
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '25',
        slippageBps: 50
      })
    ).rejects.toThrow('Wrong credential');
    expect(mockUsdClassTransfer).toHaveBeenCalledTimes(2);
    expect(adapter.getMinWithdrawUsd?.(makeSnapshot())).toBe(2);
  });

  it('persists pending row before deposit/withdraw dispatch and leaves NETWORK/RATE_LIMITED failures pending', async () => {
    const savedRows: IPerpsTransfer[] = [];
    const events: string[] = [];
    let statusDuringMidenDispatch: string | undefined;
    let statusDuringSpotSend: string | undefined;
    let corr = 0;

    const mockQuote = jest.fn<Promise<OneClickQuoteResponse>, unknown[]>(async () => ({
      correlationId: `corr-${++corr}`,
      timestamp: '2026-12-07T00:00:00Z',
      signature: 'ed25519:sig',
      quoteRequest: {
        dry: false,
        swapType: 'EXACT_INPUT',
        slippageTolerance: 50,
        originAsset: 'nep141:miden-usdc.omft.near',
        depositType: 'ORIGIN_CHAIN',
        destinationAsset: 'nep141:hl-usdc.omft.near',
        amount: '25000000',
        refundTo: MIDEN_ACC,
        refundType: 'ORIGIN_CHAIN',
        recipient: BURNER,
        recipientType: 'DESTINATION_CHAIN',
        deadline: '2026-12-08T00:00:00Z'
      },
      quote: {
        amountIn: '25000000',
        amountInFormatted: '25',
        amountInUsd: '25',
        minAmountIn: '25000000',
        amountOut: '24900000',
        amountOutFormatted: '24.9',
        amountOutUsd: '24.9',
        minAmountOut: '24500000',
        depositAddress: DEPOSIT_ADDR,
        deadline: '2026-12-08T00:00:00Z',
        timeEstimate: 15
      }
    }));

    const initiateMidenDeposit = jest.fn(async () => {
      events.push('initiateMidenDeposit');
      statusDuringMidenDispatch = savedRows[savedRows.length - 1]?.status;
      return 'miden-tx-pending-test';
    });
    const mockUsdClassTransfer = jest.fn(async () => ({ status: 'ok' }));
    const mockSpotSend = jest.fn(async () => {
      events.push('spotSend');
      statusDuringSpotSend = savedRows[savedRows.length - 1]?.status;
      return { status: 'ok' };
    });

    const updateStore = jest.fn(async (id: string, patch: Partial<IPerpsTransfer>) => {
      events.push(`update:${patch.status ?? 'patch'}`);
      const idx = savedRows.findIndex(r => r.id === id);
      if (idx >= 0) savedRows[idx] = { ...savedRows[idx]!, ...patch };
    });
    const fetchSpotClearinghouseState = jest.fn(async () => ({
      balances: [{ coin: 'USDC', token: 0, total: '25', hold: '0' }]
    }));

    const adapter = buildNearIntentsPerpsFundingAdapter({
      getConfig: () => perpsNearConfig,
      requestQuote: mockQuote as unknown as typeof import('lib/one-click/client').requestOneClickQuote,
      initiateMidenDeposit:
        initiateMidenDeposit as unknown as typeof import('lib/one-click/tracking').initiateOneClickMidenDeposit,
      exchangeClient: {
        spotSend: mockSpotSend,
        usdClassTransfer: mockUsdClassTransfer
      } as unknown as PerpsExchangeClient,
      infoClient: {
        fetchSpotClearinghouseState
      } as unknown as PerpsInfoClient,
      transferStore: {
        add: async row => {
          events.push(`add:${row.status}`);
          savedRows.push({ ...row });
        },
        update: updateStore
      }
    });

    await adapter.executeDeposit({
      snapshot: makeSnapshot(),
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      burnerActivated: true,
      amountUsd: '25',
      slippageBps: 50
    });
    expect(statusDuringMidenDispatch).toBe('pending');
    expect(events.slice(0, 3)).toEqual(['add:pending', 'initiateMidenDeposit', 'update:submitted']);
    expect(savedRows[0]!.externalId).toBe('corr-1');
    expect(savedRows[0]!.depositAddress).toBe(DEPOSIT_ADDR);

    // Definite failure transitions pre-persisted pending deposit to failed.
    initiateMidenDeposit.mockRejectedValueOnce(new Error('Popup closed'));
    await expect(
      adapter.executeDeposit({
        snapshot: makeSnapshot(),
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '25',
        slippageBps: 50
      })
    ).rejects.toThrow('Popup closed');
    expect(savedRows[1]!.status).toBe('failed');

    // Withdraw: pending saved before spotSend; ambiguous NETWORK/RATE_LIMITED preserves pending row for reconciler.
    await adapter.executeWithdraw({
      snapshot: makeSnapshot(),
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      amountUsd: '25',
      slippageBps: 50
    });
    expect(statusDuringSpotSend).toBe('pending');

    mockSpotSend.mockRejectedValueOnce(new PerpsError('RATE_LIMITED', 'perpsErrorRateLimited', '429', true));
    await expect(
      adapter.executeWithdraw({
        snapshot: makeSnapshot(),
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '25',
        slippageBps: 50
      })
    ).rejects.toThrow('429');
    expect(savedRows[3]!.status).toBe('pending');

    // Post-dispatch store.update failure leaves the pre-persisted pending row intact.
    updateStore.mockRejectedValueOnce(new Error('IndexedDB update failed'));
    await expect(
      adapter.executeDeposit({
        snapshot: makeSnapshot(),
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '25',
        slippageBps: 50
      })
    ).rejects.toThrow('IndexedDB update failed');
    expect(savedRows[4]!.status).toBe('pending');

    // Failure in deficit usdClassTransfer marks pre-persisted pending row failed without calling spotSend or rollback.
    fetchSpotClearinghouseState.mockResolvedValueOnce({
      balances: [{ coin: 'USDC', token: 0, total: '0', hold: '0' }]
    });
    mockUsdClassTransfer.mockRejectedValueOnce(new Error('Insufficient perp margin'));
    const spotSendCountBefore = mockSpotSend.mock.calls.length;
    await expect(
      adapter.executeWithdraw({
        snapshot: makeSnapshot(),
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '25',
        slippageBps: 50
      })
    ).rejects.toThrow('Insufficient perp margin');
    expect(savedRows[5]!.status).toBe('failed');
    expect(mockSpotSend).toHaveBeenCalledTimes(spotSendCountBefore);
  });
});
