import type { Address } from 'viem';

import type { IPerpsTransfer } from 'lib/miden/db/types';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import type { PerpsInfoClient } from 'lib/perps/info-client';

import type { PerpsFundingAdapter } from './adapter';
import { reconcilePerpsTransfers } from './reconciler';

const BURNER: Address = '0x1111111111111111111111111111111111111111';
const MIDEN_ACC = 'mm1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqz8z9c';

describe('perps funding reconciler', () => {
  it('completes restored rows via read-only polling without executing side-effecting sweeps and sweeps active completed deposits to Perp margin', async () => {
    const rows: IPerpsTransfer[] = [
      {
        id: 't-restored',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'near-intents',
        status: 'restored',
        amountUsd: '25',
        depositAddress: '0xdep1',
        createdAt: 1,
        updatedAt: 1,
        restoredFromBackup: true
      },
      {
        id: 't-active',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'near-intents',
        status: 'submitted',
        amountUsd: '40',
        depositAddress: '0xdep2',
        createdAt: 2,
        updatedAt: 2
      }
    ];

    const usdClassTransfer = jest.fn(async () => ({ status: 'ok' }));
    const adapter: PerpsFundingAdapter = {
      rail: 'near-intents',
      isAvailable: () => true,
      quoteDeposit: jest.fn(),
      executeDeposit: jest.fn(),
      quoteWithdraw: jest.fn(),
      executeWithdraw: jest.fn(),
      pollTransferStatus: jest.fn(async row => ({
        status: 'completed' as const,
        txHash: row.id === 't-restored' ? '0x1' : '0x2'
      }))
    };

    const result = await reconcilePerpsTransfers({
      network: 'mainnet',
      closeOnly: false,
      adapters: [adapter],
      infoClient: {
        fetchSpotClearinghouseState: jest.fn(async () => ({
          balances: [{ coin: 'USDC', token: 0, total: '39', hold: '0' }]
        }))
      } as unknown as PerpsInfoClient,
      exchangeClient: { usdClassTransfer } as unknown as PerpsExchangeClient,
      store: {
        listNonTerminal: async () => rows,
        update: async (id, patch) => {
          const target = rows.find(r => r.id === id)!;
          Object.assign(target, patch);
        }
      }
    });

    expect(result.updated).toBe(2);
    expect(rows[0]!.status).toBe('completed');
    expect(rows[1]!.status).toBe('completed');
    // Only the active (non-restored) row sweeps Spot -> Perp!
    expect(usdClassTransfer).toHaveBeenCalledTimes(1);
    expect(usdClassTransfer).toHaveBeenCalledWith('mainnet', MIDEN_ACC, 0, BURNER, '39', true);
  });
});
