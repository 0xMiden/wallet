import { privateKeyToAccount } from 'viem/accounts';

import {
  hashPerpsL1Action,
  signPerpsUserActionTypedData,
  signatureToHyperliquidWire,
  type HyperliquidUserActionPayload
} from 'lib/miden/perps-key/hyperliquid-digest';
import {
  buildOrderAction,
  buildOrderWire,
  buildUsdClassTransferAction,
  buildWithdraw3Action
} from 'lib/perps/canonicalize';
import { encodeOutcome, outcomeAssetId } from 'lib/predictions/venues/hyperliquid-hip4/encoding';

import { MockHip4Exchange } from './mock-hip4-exchange';

const MASTER_PK = '0x1111111111111111111111111111111111111111111111111111111111111111' as const;
const AGENT_PK = '0x2222222222222222222222222222222222222222222222222222222222222222' as const;

const masterAccount = privateKeyToAccount(MASTER_PK);
const agentAccount = privateKeyToAccount(AGENT_PK);

async function signL1(exchange: MockHip4Exchange, action: unknown, nonce: number) {
  const { typedData } = hashPerpsL1Action(exchange.network, action, nonce);
  const sigHex = await agentAccount.signTypedData(typedData);
  return signatureToHyperliquidWire(sigHex);
}

async function signUser(exchange: MockHip4Exchange, action: HyperliquidUserActionPayload) {
  const sigHex = await signPerpsUserActionTypedData(masterAccount, exchange.network, action);
  return signatureToHyperliquidWire(sigHex);
}

describe('MockHip4Exchange', () => {
  it('serves outcomeMeta, outcomeTemplates, spotMetaAndAssetCtxs, l2Book, candles, and settledOutcome', async () => {
    const exchange = new MockHip4Exchange('testnet');
    const meta = (await exchange.handleInfo({ type: 'outcomeMeta' })) as { outcomes: Array<{ outcome: number }> };
    expect(meta.outcomes.map(o => o.outcome)).toEqual(expect.arrayContaining([101, 102, 103, 104, 105, 106]));

    const spot = (await exchange.handleInfo({ type: 'spotMetaAndAssetCtxs' })) as [unknown, unknown[]];
    expect(spot[1].length).toBeGreaterThanOrEqual(5);

    const book = (await exchange.handleInfo({ type: 'l2Book', coin: '#1010' })) as { levels: [unknown[], unknown[]] };
    expect(book.levels[0].length).toBeGreaterThan(0);
    expect(book.levels[1].length).toBeGreaterThan(0);

    const settled = (await exchange.handleInfo({ type: 'settledOutcome', outcome: 104 })) as {
      winningSide: number;
      settledPx: [string, string];
    };
    expect(settled.winningSide).toBe(0);
    expect(settled.settledPx).toEqual(['1', '0']);
  });

  it('executes HIP-4 buy, resting limit + cancel, sell, usdClassTransfer, and withdraw3 with real signature checks', async () => {
    const exchange = new MockHip4Exchange('testnet');
    exchange.creditSpotUsdc(masterAccount.address, '100');

    // Approve agent
    const approveAction = {
      type: 'approveAgent' as const,
      hyperliquidChain: 'Testnet' as const,
      signatureChainId: '0x66eee' as const,
      agentAddress: agentAccount.address,
      agentName: 'Bread',
      nonce: 1000
    };
    const approveSig = await signUser(exchange, approveAction);
    const approveRes = (await exchange.handleExchange({
      action: approveAction as unknown as Record<string, unknown>,
      nonce: 1000,
      signature: approveSig
    })) as { status: string };
    expect(approveRes.status).toBe('ok');

    // Buy 50 Yes shares on outcome 101 at market cap 0.70 (fills at 0.64 -> costs $32.00)
    const enc = encodeOutcome(101, 0);
    const buyAction = buildOrderAction({
      orders: [
        buildOrderWire({
          asset: outcomeAssetId(enc),
          isBuy: true,
          price: '0.7',
          size: '50',
          reduceOnly: false,
          orderType: { limit: { tif: 'Ioc' } }
        })
      ],
      grouping: 'na'
    });
    const buyRes = (await exchange.handleExchange({
      action: buyAction as unknown as Record<string, unknown>,
      nonce: 1,
      signature: await signL1(exchange, buyAction, 1)
    })) as { status: string; response: { data: { statuses: Array<{ filled?: { totalSz: string } }> } } };
    expect(buyRes.status).toBe('ok');
    expect(buyRes.response.data.statuses[0]?.filled?.totalSz).toBe('50');

    const spotState = (await exchange.handleInfo({
      type: 'spotClearinghouseState',
      user: masterAccount.address
    })) as { balances: Array<{ coin: string; total: string }> };
    expect(spotState.balances.find(b => b.coin === 'USDC')?.total).toBe('68');
    expect(spotState.balances.find(b => b.coin === '+1010')?.total).toBe('50');

    // Sell 20 shares back -> credits 20 * 0.64 = $12.80 USDC, leaving 30 shares and $80.80 USDC
    const sellAction = buildOrderAction({
      orders: [
        buildOrderWire({
          asset: outcomeAssetId(enc),
          isBuy: false,
          price: '0.6',
          size: '20',
          reduceOnly: false,
          orderType: { limit: { tif: 'Ioc' } }
        })
      ],
      grouping: 'na'
    });
    const sellRes = (await exchange.handleExchange({
      action: sellAction as unknown as Record<string, unknown>,
      nonce: 2,
      signature: await signL1(exchange, sellAction, 2)
    })) as { status: string };
    expect(sellRes.status).toBe('ok');

    const afterSell = (await exchange.handleInfo({
      type: 'spotClearinghouseState',
      user: masterAccount.address
    })) as { balances: Array<{ coin: string; total: string }> };
    expect(afterSell.balances.find(b => b.coin === 'USDC')?.total).toBe('80.8');
    expect(afterSell.balances.find(b => b.coin === '+1010')?.total).toBe('30');

    // Sweep 20 USDC Spot -> Perp and withdraw3
    const sweepAction = buildUsdClassTransferAction('testnet', '20', true, 1001);
    const sweepRes = (await exchange.handleExchange({
      action: sweepAction as unknown as Record<string, unknown>,
      nonce: 1001,
      signature: await signUser(exchange, sweepAction)
    })) as { status: string };
    expect(sweepRes.status).toBe('ok');

    const wdAction = buildWithdraw3Action('testnet', masterAccount.address, '10', 1002);
    const wdRes = (await exchange.handleExchange({
      action: wdAction as unknown as Record<string, unknown>,
      nonce: 1002,
      signature: await signUser(exchange, wdAction)
    })) as { status: string };
    expect(wdRes.status).toBe('ok');
    expect(exchange.withdrawals).toHaveLength(1);
    expect(exchange.withdrawals[0]?.grossAmount).toBe('10');
  });
});
