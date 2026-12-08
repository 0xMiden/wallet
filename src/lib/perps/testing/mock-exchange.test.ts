import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { derivePerpsBurnerKey } from 'lib/miden/perps-key/derive';
import {
  hashPerpsL1Action,
  signPerpsUserActionTypedData,
  signatureToHyperliquidWire
} from 'lib/miden/perps-key/hyperliquid-digest';
import type { HyperliquidWireSignature } from 'lib/miden/perps-key/hyperliquid-digest';
import { buildPerpsExchangeClient } from 'lib/perps/exchange-client';
import { buildPerpsInfoClient } from 'lib/perps/info-client';
import type { PerpsSignerPort } from 'lib/perps/signing';

import { MockHyperliquidExchange } from './mock-exchange';

const ROOT_KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const AGENT_KEY: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const RELAY_DEST = '0x9999999999999999999999999999999999999999' as const;

describe('MockHyperliquidExchange', () => {
  it('verifies cryptographic approveAgent, L1 orders, One-Way positions, usdClassTransfer, and $1 activation + withdraw3 rules', async () => {
    const exchange = new MockHyperliquidExchange('mainnet');
    const burner0 = derivePerpsBurnerKey(ROOT_KEY, 0);
    const burner1 = derivePerpsBurnerKey(ROOT_KEY, 1);
    const agentAcc = privateKeyToAccount(AGENT_KEY);

    // Burner 0 starts unactivated
    expect(exchange.getUserRole(burner0.address)).toBe('missing');

    // Crediting $50 on a new burner charges $1 activation fee -> $49 spot USDC and userRole='user'
    exchange.creditSpotDeposit(burner0.address, 50);
    expect(exchange.getUserRole(burner0.address)).toBe('user');
    expect(exchange.getSpotBalance(burner0.address)).toBe('49');

    // Burner 1 remains unactivated until funded
    expect(exchange.getUserRole(burner1.address)).toBe('missing');

    // Build fetch adapter wired directly to MockHyperliquidExchange
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const res = url.endsWith('/info') ? await exchange.handleInfo(body) : await exchange.handleExchange(body);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(res)
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const burnerAccount = privateKeyToAccount(burner0.privateKey);
    let agentApprovedFlag = false;
    let nonceCounter = 100;
    const signer: PerpsSignerPort = {
      perpsListBurners: async () => [{ index: 0, address: burner0.address, alias: 'Main', createdAt: 1 }],
      perpsCreateBurner: async () => {
        throw new Error('unused');
      },
      perpsRenameBurner: async () => [],
      perpsRestoreBurners: async () => [],
      perpsPreviewBurnerAddresses: async () => [],
      perpsEnsureAgent: async () => {
        const nonce = ++nonceCounter;
        const action = {
          type: 'approveAgent' as const,
          hyperliquidChain: 'Mainnet' as const,
          signatureChainId: '0x66eee' as const,
          agentAddress: agentAcc.address,
          agentName: 'Bread',
          nonce
        };
        const raw = await signPerpsUserActionTypedData(burnerAccount, 'mainnet', action);
        return {
          agentAddress: agentAcc.address,
          approveAgentAction: action,
          signature: signatureToHyperliquidWire(raw),
          nonce,
          alreadyApproved: agentApprovedFlag
        };
      },
      perpsMarkAgentApproved: async () => {
        agentApprovedFlag = true;
      },
      perpsSignL1Action: async (_acc, _idx, action) => {
        const nonce = ++nonceCounter;
        const { typedData } = hashPerpsL1Action('mainnet', action, nonce);
        const rawHex = await agentAcc.signTypedData(typedData);
        const signature: HyperliquidWireSignature = signatureToHyperliquidWire(rawHex);
        return { signature, nonce, rawHex, agentAddress: agentAcc.address };
      },
      perpsSignUserAction: async (_acc, _idx, action) => {
        const nonce = ++nonceCounter;
        const fixed =
          action.type === 'withdraw3' || action.type === 'spotSend' ? { ...action, time: nonce } : { ...action, nonce };
        const rawHex = await signPerpsUserActionTypedData(burnerAccount, 'mainnet', fixed);
        return {
          action: fixed,
          signature: signatureToHyperliquidWire(rawHex),
          nonce,
          rawHex,
          burnerAddress: burner0.address
        };
      },
      perpsSignBurnerEvmOp: async () => {
        throw new Error('unused');
      }
    };

    const infoClient = buildPerpsInfoClient({ apiUrl: 'https://mock.hl', fetchImpl });
    const memory = new Map<string, unknown>();
    const exchangeClient = buildPerpsExchangeClient({
      apiUrl: 'https://mock.hl',
      infoClient,
      signer,
      fetchImpl,
      storage: {
        get: async keys => Object.fromEntries(keys.filter(k => memory.has(k)).map(k => [k, memory.get(k)])),
        set: async items => {
          for (const [k, v] of Object.entries(items)) memory.set(k, v);
        },
        remove: async keys => {
          for (const k of keys) memory.delete(k);
        }
      }
    });

    // Move $40 from Spot -> Perp margin
    await exchangeClient.usdClassTransfer('mainnet', 'acc', 0, burner0.address, '40', true);
    const chAfterDeposit = await infoClient.fetchClearinghouseState(burner0.address);
    expect(Number(chAfterDeposit.marginSummary.accountValue)).toBeCloseTo(40);

    // Place IOC BTC long @ 96000 (crosses 95000 mark -> immediate fill!)
    const openRes = await exchangeClient.placeOrder({
      accountPublicKey: 'acc',
      burnerIndex: 0,
      burnerAddress: burner0.address,
      orders: [
        {
          asset: 0,
          coin: 'BTC',
          isBuy: true,
          price: '96000',
          size: '0.002',
          reduceOnly: false,
          orderType: { limit: { tif: 'Ioc' } }
        }
      ]
    });
    expect(openRes.statuses[0]?.filled).toBeDefined();

    // Verify One-Way BTC position + unrealized PnL update when price rises to 96000
    exchange.setMarkPrice('BTC', '96000');
    const chOpen = await infoClient.fetchClearinghouseState(burner0.address);
    expect(chOpen.assetPositions).toHaveLength(1);
    expect(chOpen.assetPositions[0]!.position.szi).toBe('0.002');
    expect(Number(chOpen.assetPositions[0]!.position.unrealizedPnl)).toBeCloseTo(2);

    // Rejects cross <-> isolated mode switch while a non-zero position is open without mutating stored leverage, while allowing same-mode leverage updates and post-close mode switches.
    await expect(exchangeClient.updateLeverage('acc', 0, burner0.address, 0, false, 5)).rejects.toThrow(/margin mode/i);
    await exchangeClient.placeOrder({
      accountPublicKey: 'acc',
      burnerIndex: 0,
      burnerAddress: burner0.address,
      orders: [
        {
          asset: 0,
          coin: 'BTC',
          isBuy: false,
          price: '95000',
          size: '0.002',
          reduceOnly: true,
          orderType: { limit: { tif: 'Ioc' } }
        }
      ]
    });
    const reopenCross = await exchangeClient.placeOrder({
      accountPublicKey: 'acc',
      burnerIndex: 0,
      burnerAddress: burner0.address,
      orders: [
        {
          asset: 0,
          coin: 'BTC',
          isBuy: true,
          price: '96000',
          size: '0.002',
          reduceOnly: false,
          orderType: { limit: { tif: 'Ioc' } }
        }
      ]
    });
    expect(reopenCross.statuses[0]?.filled).toBeDefined();
    const chReopened = await infoClient.fetchClearinghouseState(burner0.address);
    expect(chReopened.assetPositions[0]!.position.leverage).toEqual({ type: 'cross', value: 10 });

    await exchangeClient.updateLeverage('acc', 0, burner0.address, 0, true, 5);
    const chAfterLev = await infoClient.fetchClearinghouseState(burner0.address);
    expect(chAfterLev.assetPositions[0]!.position.leverage).toEqual({ type: 'cross', value: 5 });

    // Reduce-only sell closes position, unlocking cross -> isolated switch.
    const closeRes = await exchangeClient.placeOrder({
      accountPublicKey: 'acc',
      burnerIndex: 0,
      burnerAddress: burner0.address,
      orders: [
        {
          asset: 0,
          coin: 'BTC',
          isBuy: false,
          price: '95000',
          size: '0.002',
          reduceOnly: true,
          orderType: { limit: { tif: 'Ioc' } }
        }
      ]
    });
    expect(closeRes.statuses[0]?.filled).toBeDefined();
    await exchangeClient.updateLeverage('acc', 0, burner0.address, 0, false, 5);
    const openIsoRes = await exchangeClient.placeOrder({
      accountPublicKey: 'acc',
      burnerIndex: 0,
      burnerAddress: burner0.address,
      orders: [
        {
          asset: 0,
          coin: 'BTC',
          isBuy: true,
          price: '96000',
          size: '0.002',
          reduceOnly: false,
          orderType: { limit: { tif: 'Ioc' } }
        }
      ]
    });
    expect(openIsoRes.statuses[0]?.filled).toBeDefined();
    const chIso = await infoClient.fetchClearinghouseState(burner0.address);
    expect(chIso.assetPositions[0]!.position.leverage).toMatchObject({ type: 'isolated', value: 5 });

    // Close the isolated position so withdrawable perp margin is free for the withdraw3 check below.
    await exchangeClient.placeOrder({
      accountPublicKey: 'acc',
      burnerIndex: 0,
      burnerAddress: burner0.address,
      orders: [
        {
          asset: 0,
          coin: 'BTC',
          isBuy: false,
          price: '95000',
          size: '0.002',
          reduceOnly: true,
          orderType: { limit: { tif: 'Ioc' } }
        }
      ]
    });

    // Move $5 Spot -> Arbitrum via withdraw3 ($1 fee)
    await expect(exchangeClient.withdraw3('mainnet', 'acc', 0, burner0.address, RELAY_DEST, '1.5')).rejects.toThrow();
    await exchangeClient.usdClassTransfer('mainnet', 'acc', 0, burner0.address, '5', false);
    // withdraw3 pulls from Perp margin on Hyperliquid! Move back to perp and withdraw $5
    await exchangeClient.usdClassTransfer('mainnet', 'acc', 0, burner0.address, '5', true);
    await exchangeClient.withdraw3('mainnet', 'acc', 0, burner0.address, RELAY_DEST, '5');
    expect(exchange.withdrawals).toHaveLength(1);
    expect(exchange.withdrawals[0]!.netAmount).toBe('4'); // $5 - $1 fee

    const ledger = await exchange.handleInfo({
      type: 'userNonFundingLedgerUpdates',
      user: burner0.address,
      startTime: 0
    });
    expect(ledger).toEqual([
      expect.objectContaining({
        delta: expect.objectContaining({ type: 'withdraw', usdc: '5', fee: '1' })
      })
    ]);
  });
});
