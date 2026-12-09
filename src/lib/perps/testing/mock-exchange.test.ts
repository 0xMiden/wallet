import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { derivePerpsBurnerKey } from 'lib/miden/perps-key/derive';
import {
  hashPerpsL1Action,
  signPerpsUserActionTypedData,
  signatureToHyperliquidWire
} from 'lib/miden/perps-key/hyperliquid-digest';
import type { HyperliquidWireSignature } from 'lib/miden/perps-key/hyperliquid-digest';
import {
  buildApproveBuilderFeeAction,
  buildCancelAction,
  buildCancelByCloidAction,
  buildOrderAction,
  buildOrderWire,
  buildScheduleCancelAction,
  buildSpotSendAction,
  buildUpdateIsolatedMarginAction,
  buildUpdateLeverageAction,
  buildUsdClassTransferAction,
  buildWithdraw3Action
} from 'lib/perps/canonicalize';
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

  it('exercises remaining info routes, leverage, isolated margin, spotSend, builder fee, order/cancel variants, and faults', async () => {
    const events: string[] = [];
    const exchange = new MockHyperliquidExchange('mainnet', ch => events.push(ch));
    const broadcast2 = jest.fn();
    exchange.setBroadcastHook(broadcast2);

    const b0 = derivePerpsBurnerKey(ROOT_KEY, 0);
    const b1 = derivePerpsBurnerKey(ROOT_KEY, 1);
    const burnerAcc = privateKeyToAccount(b0.privateKey);
    const agentAcc = privateKeyToAccount(AGENT_KEY);

    const signUser = async (action: Parameters<typeof signPerpsUserActionTypedData>[2]) =>
      signatureToHyperliquidWire(await signPerpsUserActionTypedData(burnerAcc, 'mainnet', action));
    const signL1 = async (action: unknown, nonce: number) => {
      const { typedData } = hashPerpsL1Action('mainnet', action, nonce);
      return signatureToHyperliquidWire(await agentAcc.signTypedData(typedData));
    };

    expect(() => exchange.creditSpotDeposit(b0.address, 0)).toThrow();
    expect(await exchange.handleInfo({ type: 'metaAndAssetCtxs' })).toBeInstanceOf(Array);
    expect(await exchange.handleInfo({ type: 'allMids' })).toHaveProperty('BTC');
    expect(await exchange.handleInfo({ type: 'spotClearinghouseState', user: b0.address })).toHaveProperty('balances');
    expect(await exchange.handleInfo({ type: 'userFillsByTime', user: b0.address })).toEqual([]);
    expect(await exchange.handleInfo({ type: 'userFunding', user: b0.address })).toEqual([]);
    expect(await exchange.handleInfo({ type: 'l2Book', coin: 'BTC' })).toHaveProperty('levels');
    expect(await exchange.handleInfo({ type: 'candleSnapshot', coin: 'BTC' })).toBeInstanceOf(Array);
    expect(await exchange.handleInfo({ type: 'unknownRoute' })).toEqual({});

    exchange.creditSpotDeposit(b0.address, 200);
    const approveAct = {
      type: 'approveAgent' as const,
      hyperliquidChain: 'Mainnet' as const,
      signatureChainId: '0x66eee' as const,
      agentAddress: agentAcc.address,
      agentName: 'Bread',
      nonce: 1
    };
    expect(
      (
        (await exchange.handleExchange({ action: approveAct, nonce: 1, signature: await signUser(approveAct) })) as {
          status: string;
        }
      ).status
    ).toBe('ok');
    expect(exchange.getUserRole(agentAcc.address)).toBe('agent');
    expect(await exchange.handleInfo({ type: 'extraAgents', user: b0.address })).toHaveLength(1);

    // Move $150 Spot -> Perp
    const toPerp = buildUsdClassTransferAction('mainnet', '150', true, 2);
    const toPerpRes = await exchange.handleExchange({ action: toPerp, nonce: 2, signature: await signUser(toPerp) });
    expect(toPerpRes).toEqual({ status: 'ok', response: { type: 'default' } });
    expect(exchange.getSpotBalance(b0.address)).toBe('49');
    expect(await exchange.handleInfo({ type: 'clearinghouseState', user: b0.address })).toMatchObject({
      withdrawable: '150',
      marginSummary: { accountValue: '150', totalRawUsd: '150' }
    });

    // spotSend insufficient & success crediting b1
    const badSend = buildSpotSendAction('mainnet', b1.address, 'USDC:0x1', '500', 3);
    expect(
      (
        (await exchange.handleExchange({ action: badSend, nonce: 3, signature: await signUser(badSend) })) as {
          status: string;
        }
      ).status
    ).toBe('err');
    const goodSend = buildSpotSendAction('mainnet', b1.address, 'USDC:0x1', '10', 4);
    expect(
      (
        (await exchange.handleExchange({ action: goodSend, nonce: 4, signature: await signUser(goodSend) })) as {
          status: string;
        }
      ).status
    ).toBe('ok');
    expect(exchange.getSpotBalance(b1.address)).toBe('10');

    // approveBuilderFee + maxBuilderFee info query
    const builderAct = buildApproveBuilderFeeAction('mainnet', RELAY_DEST, 5, 5);
    await exchange.handleExchange({ action: builderAct, nonce: 5, signature: await signUser(builderAct) });
    expect(await exchange.handleInfo({ type: 'maxBuilderFee', user: b0.address, builder: RELAY_DEST })).toBe(50);

    // updateIsolatedMargin with no position -> err
    const noPosMargin = buildUpdateIsolatedMarginAction(0, true, 1_000_000);
    expect(
      (
        (await exchange.handleExchange({
          action: noPosMargin,
          nonce: 10,
          signature: await signL1(noPosMargin, 10)
        })) as { status: string }
      ).status
    ).toBe('err');

    // Update leverage isolated, place resting limit + trigger TP/SL, cancel, cancelByCloid, scheduleCancel
    const levIso = buildUpdateLeverageAction(0, false, 10);
    await exchange.handleExchange({ action: levIso, nonce: 11, signature: await signL1(levIso, 11) });
    expect(await exchange.handleInfo({ type: 'activeAssetData', user: b0.address, coin: 'BTC' })).toMatchObject({
      leverage: { type: 'isolated', value: 10 }
    });

    const cloid = `0x${'ab'.repeat(16)}` as Hex;
    const restOrder = buildOrderAction({
      orders: [
        buildOrderWire({
          asset: 0,
          isBuy: true,
          price: '80000',
          size: '0.001',
          reduceOnly: false,
          orderType: { limit: { tif: 'Gtc' } },
          cloid
        }),
        buildOrderWire({
          asset: 0,
          isBuy: false,
          price: '105000',
          size: '0.001',
          reduceOnly: false,
          orderType: { trigger: { isMarket: true, triggerPx: '105000', tpsl: 'tp' } }
        }),
        buildOrderWire({
          asset: 0,
          isBuy: true,
          price: '99000',
          size: '0.001',
          reduceOnly: false,
          orderType: { limit: { tif: 'Alo' } }
        }),
        buildOrderWire({
          asset: 0,
          isBuy: true,
          price: '96000',
          size: '0.001',
          reduceOnly: true,
          orderType: { limit: { tif: 'Ioc' } }
        })
      ]
    });
    const orderRes = (await exchange.handleExchange({
      action: restOrder as unknown as Record<string, unknown>,
      nonce: 12,
      signature: await signL1(restOrder, 12)
    })) as { response: { data: { statuses: Array<{ resting?: { oid: number }; error?: string }> } } };
    expect(orderRes.response.data.statuses[0]?.resting?.oid).toBeDefined();
    expect(orderRes.response.data.statuses[1]?.resting?.oid).toBeDefined();
    expect(orderRes.response.data.statuses[2]?.error).toMatch(/Post only/i);
    expect(orderRes.response.data.statuses[3]?.error).toMatch(/Reduce only/i);
    expect(events.length).toBe(0);
    expect(broadcast2).toHaveBeenCalled();

    const tpOid = orderRes.response.data.statuses[1]!.resting!.oid;
    const cancelAct = buildCancelAction([
      { asset: 0, oid: tpOid },
      { asset: 0, oid: 99999 }
    ]);
    const cancelRes = await exchange.handleExchange({
      action: cancelAct,
      nonce: 13,
      signature: await signL1(cancelAct, 13)
    });
    expect(cancelRes).toEqual({
      status: 'ok',
      response: {
        type: 'cancel',
        data: {
          statuses: ['success', { error: 'Order was never placed, already canceled, or filled' }]
        }
      }
    });
    const afterCancelOrders = (await exchange.handleInfo({
      type: 'frontendOpenOrders',
      user: b0.address
    })) as Array<{ oid: number; cloid?: string }>;
    expect(afterCancelOrders).toHaveLength(1);
    expect(afterCancelOrders[0]!.cloid).toBe(cloid);

    const cancelCloidAct = buildCancelByCloidAction([{ asset: 0, cloid }]);
    const cancelCloidRes = await exchange.handleExchange({
      action: cancelCloidAct,
      nonce: 14,
      signature: await signL1(cancelCloidAct, 14)
    });
    expect(cancelCloidRes).toEqual({
      status: 'ok',
      response: { type: 'cancel', data: { statuses: ['success'] } }
    });
    expect(await exchange.handleInfo({ type: 'frontendOpenOrders', user: b0.address })).toEqual([]);

    const schedAct = buildScheduleCancelAction(Date.now() + 60_000);
    expect(
      (
        (await exchange.handleExchange({ action: schedAct, nonce: 15, signature: await signL1(schedAct, 15) })) as {
          status: string;
        }
      ).status
    ).toBe('ok');

    // Open, average-in, adjust isolated margin (+ then -), partial reduce, flip short, close
    const openLong = buildOrderAction({
      orders: [
        buildOrderWire({
          asset: 0,
          isBuy: true,
          price: '96000',
          size: '0.002',
          reduceOnly: false,
          orderType: { limit: { tif: 'Ioc' } }
        })
      ]
    });
    const openLongRes = await exchange.handleExchange({
      action: openLong as unknown as Record<string, unknown>,
      nonce: 16,
      signature: await signL1(openLong, 16)
    });
    expect(openLongRes).toMatchObject({
      status: 'ok',
      response: { type: 'order', data: { statuses: [{ filled: { totalSz: '0.002', avgPx: '95000' } }] } }
    });
    expect(await exchange.handleInfo({ type: 'clearinghouseState', user: b0.address })).toMatchObject({
      assetPositions: [
        {
          position: {
            coin: 'BTC',
            szi: '0.002',
            entryPx: '95000',
            leverage: { type: 'isolated', value: 10, rawUsd: '19' }
          }
        }
      ]
    });

    const avgLongRes = await exchange.handleExchange({
      action: openLong as unknown as Record<string, unknown>,
      nonce: 17,
      signature: await signL1(openLong, 17)
    }); // same-dir average
    expect(avgLongRes).toMatchObject({
      status: 'ok',
      response: { type: 'order', data: { statuses: [{ filled: { totalSz: '0.002', avgPx: '95000' } }] } }
    });
    expect(await exchange.handleInfo({ type: 'clearinghouseState', user: b0.address })).toMatchObject({
      assetPositions: [
        {
          position: {
            coin: 'BTC',
            szi: '0.004',
            entryPx: '95000',
            leverage: { type: 'isolated', value: 10, rawUsd: '19' }
          }
        }
      ]
    });

    const addMargin = buildUpdateIsolatedMarginAction(0, true, 5_000_000);
    expect(
      await exchange.handleExchange({ action: addMargin, nonce: 18, signature: await signL1(addMargin, 18) })
    ).toEqual({ status: 'ok', response: { type: 'default' } });
    expect(await exchange.handleInfo({ type: 'clearinghouseState', user: b0.address })).toMatchObject({
      marginSummary: { totalRawUsd: '145' },
      assetPositions: [{ position: { leverage: { rawUsd: '24' } } }]
    });

    const removeMargin = buildUpdateIsolatedMarginAction(0, false, -2_000_000);
    expect(
      await exchange.handleExchange({ action: removeMargin, nonce: 19, signature: await signL1(removeMargin, 19) })
    ).toEqual({ status: 'ok', response: { type: 'default' } });
    expect(await exchange.handleInfo({ type: 'clearinghouseState', user: b0.address })).toMatchObject({
      marginSummary: { totalRawUsd: '147' },
      assetPositions: [{ position: { leverage: { rawUsd: '22' } } }]
    });

    // Reduce then flip
    const partialSell = buildOrderAction({
      orders: [
        buildOrderWire({
          asset: 0,
          isBuy: false,
          price: '94000',
          size: '0.001',
          reduceOnly: true,
          orderType: { limit: { tif: 'Ioc' } }
        })
      ]
    });
    expect(
      await exchange.handleExchange({
        action: partialSell as unknown as Record<string, unknown>,
        nonce: 20,
        signature: await signL1(partialSell, 20)
      })
    ).toMatchObject({
      status: 'ok',
      response: { type: 'order', data: { statuses: [{ filled: { totalSz: '0.001', avgPx: '95000' } }] } }
    });
    expect(await exchange.handleInfo({ type: 'clearinghouseState', user: b0.address })).toMatchObject({
      assetPositions: [{ position: { coin: 'BTC', szi: '0.003', entryPx: '95000' } }]
    });

    const flipShort = buildOrderAction({
      orders: [
        buildOrderWire({
          asset: 0,
          isBuy: false,
          price: '94000',
          size: '0.005',
          reduceOnly: false,
          orderType: { limit: { tif: 'Ioc' } }
        })
      ]
    });
    expect(
      await exchange.handleExchange({
        action: flipShort as unknown as Record<string, unknown>,
        nonce: 21,
        signature: await signL1(flipShort, 21)
      })
    ).toMatchObject({
      status: 'ok',
      response: { type: 'order', data: { statuses: [{ filled: { totalSz: '0.005', avgPx: '95000' } }] } }
    });
    expect(await exchange.handleInfo({ type: 'clearinghouseState', user: b0.address })).toMatchObject({
      assetPositions: [{ position: { coin: 'BTC', szi: '-0.002', entryPx: '95000' } }]
    });

    // Close flipped short
    const closeShort = buildOrderAction({
      orders: [
        buildOrderWire({
          asset: 0,
          isBuy: true,
          price: '96000',
          size: '0.002',
          reduceOnly: true,
          orderType: { limit: { tif: 'Ioc' } }
        })
      ]
    });
    expect(
      await exchange.handleExchange({
        action: closeShort as unknown as Record<string, unknown>,
        nonce: 22,
        signature: await signL1(closeShort, 22)
      })
    ).toMatchObject({
      status: 'ok',
      response: { type: 'order', data: { statuses: [{ filled: { totalSz: '0.002', avgPx: '95000' } }] } }
    });
    expect(await exchange.handleInfo({ type: 'clearinghouseState', user: b0.address })).toMatchObject({
      assetPositions: []
    });

    // Faults: rejectNextWith + expireAgentsOnce + withdraw3 too small / insufficient + reset()
    exchange.setFaults({ rejectNextWith: 'injected overload' });
    expect(
      await exchange.handleExchange({ action: schedAct, nonce: 23, signature: await signL1(schedAct, 23) })
    ).toEqual({ status: 'err', response: 'injected overload' });

    const smallWd = buildWithdraw3Action('mainnet', RELAY_DEST, '1', 6);
    expect(
      (
        (await exchange.handleExchange({ action: smallWd, nonce: 6, signature: await signUser(smallWd) })) as {
          status: string;
        }
      ).status
    ).toBe('err');

    exchange.setFaults({ expireAgentsOnce: true });
    expect(
      (
        (await exchange.handleExchange({ action: schedAct, nonce: 24, signature: await signL1(schedAct, 24) })) as {
          status: string;
        }
      ).status
    ).toBe('err');

    exchange.reset();
    expect(exchange.getUserRole(b0.address)).toBe('missing');
  });
});
