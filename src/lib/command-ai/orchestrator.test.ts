import { normalizedFaucetId } from 'lib/miden/swap/faucet-ids';
import { getSwapPartners } from 'lib/miden/swap/tokens';
import type { TokenPriceInfo } from 'lib/prices/binance';
import { peekTokenPriceAssets } from 'lib/token-list/runtime';
import { MidenAddressError, isValidMidenAddress } from 'utils/miden';

import {
  applyChipSelection,
  applyPatchToDraft,
  carryForwardAmount,
  compileOutputToResolution,
  createClarificationSnapshot,
  defaultValidateAddress,
  resolveDraftToAction,
  type OrchestratorWalletContext
} from './orchestrator';
import { mergeRedactionMaps, redactPrompt } from './redactor';
import type { AiCompilerOutput, PatchIntentSlots } from './schema';

jest.mock('lib/miden/swap/faucet-ids', () => {
  const actual = jest.requireActual('lib/miden/swap/faucet-ids');
  return { ...actual, normalizedFaucetId: jest.fn(actual.normalizedFaucetId) };
});

jest.mock('lib/miden/swap/tokens', () => {
  const actual = jest.requireActual('lib/miden/swap/tokens');
  return { ...actual, getSwapPartners: jest.fn(actual.getSwapPartners) };
});

jest.mock('utils/miden', () => {
  const actual = jest.requireActual('utils/miden');
  return { ...actual, isValidMidenAddress: jest.fn(actual.isValidMidenAddress) };
});

jest.mock('lib/token-list/runtime', () => ({
  ...jest.requireActual('lib/token-list/runtime'),
  peekTokenPriceAssets: jest.fn()
}));

const VALID_MIDEN_ALICE = 'mtst1ap2t7nsjausqsgr57c58s2nqqg9f8m62';
const VALID_EVM_ALICE_WORK = '0x023230000000000000000000000000000000a9f1';

function createContext(): OrchestratorWalletContext {
  return {
    accountPublicKey: 'mtst1me00000000000000000000000000000',
    networkName: 'testnet',
    nativeFaucetId: 'faucet-miden',
    verificationBaseFee: 1000,
    balances: [
      {
        tokenId: 'faucet-miden',
        tokenSlug: 'MIDEN',
        balance: 20,
        balanceBaseUnits: '20000000',
        fiatPrice: 2,
        change24h: 0,
        metadata: { symbol: 'MIDEN', name: 'Miden', decimals: 6 }
      },
      {
        tokenId: 'faucet-eth',
        tokenSlug: 'ETH',
        balance: 2.4,
        balanceBaseUnits: '2400000000000000000',
        fiatPrice: 3000,
        change24h: 0,
        metadata: { symbol: 'ETH', name: 'Ethereum', decimals: 18 }
      },
      {
        tokenId: 'faucet-usdcx',
        tokenSlug: 'USDCx',
        balance: 1000,
        balanceBaseUnits: '1000000000',
        fiatPrice: 1,
        change24h: 0,
        metadata: { symbol: 'USDCx', name: 'USDCx', decimals: 6 }
      }
    ],
    tokenPrices: {},
    contacts: [
      { id: 'c-alice', name: 'Alice', address: VALID_MIDEN_ALICE },
      { id: 'c-alice-work', name: 'Alice Work', address: VALID_EVM_ALICE_WORK }
    ],
    swapTokens: [
      { symbol: 'MIDEN', faucetId: 'faucet-miden', decimals: 6 },
      { symbol: 'USDCx', faucetId: 'faucet-usdcx', decimals: 6 }
    ],
    bridgeRoutes: [
      {
        id: 'testnet:epoch:usdc:faucet-usdcx:receive',
        provider: 'epoch',
        mode: 'receive',
        sourceSymbol: 'USDC',
        sourceNetwork: 'sepolia',
        destinationSymbol: 'USDCx',
        destinationNetwork: 'miden-testnet',
        estimateFee: '$0.42',
        etaLabel: '~15s'
      },
      {
        id: 'testnet:agglayer:usdc:faucet-usdcx:receive',
        provider: 'agglayer',
        mode: 'receive',
        sourceSymbol: 'USDC',
        sourceNetwork: 'sepolia',
        destinationSymbol: 'USDCx',
        destinationNetwork: 'miden-testnet',
        estimateFee: '$0.25',
        etaLabel: '~2m'
      },
      {
        id: 'testnet:xreserve:usdc:faucet-usdcx:receive',
        provider: 'xreserve',
        mode: 'receive',
        sourceSymbol: 'USDC',
        sourceNetwork: 'sepolia',
        destinationSymbol: 'USDCx',
        destinationNetwork: 'miden-testnet',
        estimateFee: '$0.10',
        etaLabel: '~1m'
      }
    ],
    earnVaults: [{ id: 'vault-1', name: 'Epoch USDCx', symbol: 'USDCx', collateralFaucetId: 'faucet-usdcx' }],
    earnPositions: [],
    validateAddress: addr => {
      if (addr.startsWith('0x') && addr.length < 42) return { kind: 'incomplete-prefix', raw: addr };
      if (addr.startsWith('0x') && addr.length === 42) return { kind: 'valid', chain: 'ethereum' };
      if (addr.startsWith('mtst1') && addr.length > 20) return { kind: 'valid', chain: 'miden' };
      return { kind: 'invalid', raw: addr };
    },
    generateReviewId: () => 'rev-123'
  };
}

describe('command-ai orchestrator', () => {
  describe('dollar sends', () => {
    function resolveDollarSend(quote?: TokenPriceInfo) {
      const ctx = createContext();
      jest.mocked(peekTokenPriceAssets).mockReturnValueOnce(new Map([['faucet-eth', 'ETH']]));
      const { map } = redactPrompt('send $50 of ETH to Alice', { contacts: ctx.contacts });

      return compileOutputToResolution(
        {
          op: 'set_intent',
          action: 'send',
          amount: { kind: 'fiat_ref', ref: 'FIAT_AMT_1', currency: 'USD' },
          asset: 'ETH',
          to_asset: null,
          from_chain: null,
          to_chain: null,
          recipient_ref: 'CONTACT_1',
          provider: null,
          note_type: null,
          earn_op: null
        },
        map,
        { ...ctx, tokenPrices: quote ? { ETH: quote } : {} }
      );
    }

    const marketQuote: TokenPriceInfo = { price: 2500, change24h: 0, percentageChange24h: 0, kind: 'market' };

    it('returns a quote error when only the balance row has a price', () => {
      expect(resolveDollarSend()).toMatchObject({ kind: 'error', messageKey: 'commandAiFiatPriceUnavailable' });
    });

    it('returns a quote error when the verified market quote is more than ten minutes old', () => {
      expect(resolveDollarSend({ ...marketQuote, observedAt: Date.now() - 11 * 60_000 })).toMatchObject({
        kind: 'error',
        messageKey: 'commandAiFiatPriceUnavailable'
      });
    });

    it('drafts the amount using a fresh verified market quote', () => {
      expect(resolveDollarSend({ ...marketQuote, observedAt: Date.now() })).toMatchObject({
        kind: 'handoff',
        handoff: { action: 'send', draft: { amount: '0.02', tokenId: 'faucet-eth' } }
      });
    });
  });

  it('resolves "send 10 MIDEN to Alice" directly to /send/review with prefilled draft', () => {
    const ctx = createContext();
    const { map } = redactPrompt('send 10 MIDEN to Alice', { contacts: ctx.contacts });
    const res = compileOutputToResolution(
      {
        op: 'set_intent',
        action: 'send',
        amount: { kind: 'exact_ref', ref: 'AMT_1' },
        asset: 'MIDEN',
        to_asset: null,
        from_chain: null,
        to_chain: null,
        recipient_ref: 'CONTACT_1',
        provider: null,
        note_type: null,
        earn_op: null
      },
      map,
      ctx
    );

    expect(res.kind).toBe('handoff');
    if (res.kind !== 'handoff' || res.handoff.action !== 'send') return;
    expect(res.handoff.jumpToConfirm).toBe(true);
    expect(res.handoff.path).toContain('/send/review?');
    expect(res.handoff.draft).toEqual({
      amount: '10',
      recipientAddress: VALID_MIDEN_ALICE,
      tokenId: 'faucet-miden',
      privacy: 'private',
      reviewId: 'rev-123'
    });
  });

  it('never pads 0x02323 and offers saved address-book prefix chips or rejects cleanly', () => {
    const ctx = createContext();
    const { map } = redactPrompt('send 1 eth to 0x02323', { contacts: ctx.contacts });
    const res = compileOutputToResolution(
      {
        op: 'set_intent',
        action: 'send',
        amount: { kind: 'exact_ref', ref: 'AMT_1' },
        asset: 'ETH',
        to_asset: null,
        from_chain: null,
        to_chain: null,
        recipient_ref: 'ADDR_1',
        provider: null,
        note_type: null,
        earn_op: null
      },
      map,
      ctx
    );

    expect(res.kind).toBe('clarifying');
    if (res.kind !== 'clarifying') return;
    expect(res.chips).toHaveLength(1);
    expect(res.chips[0]?.label).toBe('Alice Work');

    const picked = applyChipSelection(res, res.chips[0]!, ctx);
    expect(picked.kind).toBe('handoff');
    if (picked.kind !== 'handoff' || picked.handoff.action !== 'send') return;
    expect(picked.handoff.draft.recipientAddress).toBe(VALID_EVM_ALICE_WORK);
  });

  it('rejects unknown partial hex prefix without guessing', () => {
    const ctx = createContext();
    const { map } = redactPrompt('send 1 eth to 0x99999', { contacts: ctx.contacts });
    const res = compileOutputToResolution(
      {
        op: 'set_intent',
        action: 'send',
        amount: { kind: 'exact_ref', ref: 'AMT_1' },
        asset: 'ETH',
        to_asset: null,
        from_chain: null,
        to_chain: null,
        recipient_ref: 'ADDR_1',
        provider: null,
        note_type: null,
        earn_op: null
      },
      map,
      ctx
    );

    expect(res).toEqual({
      kind: 'error',
      messageKey: 'commandAiIncompleteAddress',
      messageParams: { address: '0x99999' },
      fallbackAction: 'send'
    });
  });

  it('labels routes that differ only by asset so no two bridge chips read the same', () => {
    const base = createContext();
    const route = (symbol: string) => ({
      id: `mainnet:agglayer:${symbol.toLowerCase()}:faucet-${symbol.toLowerCase()}:receive`,
      provider: 'agglayer' as const,
      mode: 'receive' as const,
      sourceSymbol: symbol,
      sourceNetwork: 'ethereum',
      destinationSymbol: symbol,
      destinationNetwork: 'miden-mainnet'
    });
    const ctx = { ...base, bridgeRoutes: ['ETH', 'USDC', 'USDT', 'WBTC', 'LINK', 'DAI'].map(route) };
    const { map } = redactPrompt('bridge in 10 usdcx', { contacts: ctx.contacts });
    const clarifying = compileOutputToResolution(
      {
        op: 'set_intent',
        action: 'bridge',
        amount: { kind: 'exact_ref', ref: 'AMT_1' },
        asset: 'USDCX',
        to_asset: null,
        from_chain: null,
        to_chain: 'miden',
        recipient_ref: null,
        provider: null,
        note_type: null,
        earn_op: null
      },
      map,
      ctx
    );

    expect(clarifying.kind).toBe('clarifying');
    if (clarifying.kind !== 'clarifying') return;
    const labels = clarifying.chips.map(chip => chip.label);
    expect(labels).toHaveLength(6);
    expect(new Set(labels).size).toBe(6);
    expect(labels[1]).toBe('USDC → USDC');
    expect(clarifying.chips[1]?.route).toBe(ctx.bridgeRoutes[1]);
    expect(clarifying.chips[1]?.addressHint).toBeUndefined();
  });

  it('answers a one-option clarification with that option instead of asking', () => {
    const base = createContext();
    const ctx = { ...base, swapTokens: [{ symbol: 'USDCx', faucetId: 'faucet-usdcx', decimals: 6 }] };
    const { map } = redactPrompt('swap 10', { contacts: ctx.contacts });
    const res = compileOutputToResolution(
      {
        op: 'set_intent',
        action: 'swap',
        amount: { kind: 'exact_ref', ref: 'AMT_1' },
        asset: null,
        to_asset: null,
        from_chain: null,
        to_chain: null,
        recipient_ref: null,
        provider: null,
        note_type: null,
        earn_op: null
      },
      map,
      ctx
    );

    // The only swap token was picked as the asset; with no partner left the swap is unavailable, not asked.
    expect(res.kind).toBe('error');
    if (res.kind !== 'error') return;
    expect(res.messageKey).toBe('commandAiSwapUnavailable');
  });

  it('still asks for the recipient when a single saved contact could be offered', () => {
    const base = createContext();
    const ctx = { ...base, contacts: base.contacts.slice(0, 1) };
    const { map } = redactPrompt('send 10 MIDEN', { contacts: ctx.contacts });
    const res = compileOutputToResolution(
      {
        op: 'set_intent',
        action: 'send',
        amount: { kind: 'exact_ref', ref: 'AMT_1' },
        asset: 'MIDEN',
        to_asset: null,
        from_chain: null,
        to_chain: null,
        recipient_ref: null,
        provider: null,
        note_type: null,
        earn_op: null
      },
      map,
      ctx
    );

    expect(res.kind).toBe('clarifying');
    if (res.kind !== 'clarifying') return;
    expect(res.slot).toBe('recipient');
    expect(res.chips).toHaveLength(1);
  });

  it.each([
    ['a saved contact address', VALID_MIDEN_ALICE],
    ['an address that is not in the contacts', 'mtst1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqnew']
  ])('uses a complete typed address without asking: %s', (_label, address) => {
    const base = createContext();
    const ctx = { ...base, contacts: base.contacts.slice(0, 1) };
    const { map } = redactPrompt(`send 10 MIDEN to ${address}`, { contacts: ctx.contacts });
    const res = compileOutputToResolution(
      {
        op: 'set_intent',
        action: 'send',
        amount: { kind: 'exact_ref', ref: 'AMT_1' },
        asset: 'MIDEN',
        to_asset: null,
        from_chain: null,
        to_chain: null,
        recipient_ref: 'ADDR_1',
        provider: null,
        note_type: null,
        earn_op: null
      },
      map,
      ctx
    );

    expect(res.kind).toBe('handoff');
    if (res.kind !== 'handoff' || res.handoff.action !== 'send') return;
    expect(res.handoff.draft.recipientAddress).toBe(address);
  });

  it('surfaces bridge clarification chips and completes via chip click or patch_slots', () => {
    const ctx = createContext();
    const { map } = redactPrompt('bridge 500 usdc to miden', { contacts: ctx.contacts });
    const clarifying = compileOutputToResolution(
      {
        op: 'set_intent',
        action: 'bridge',
        amount: { kind: 'exact_ref', ref: 'AMT_1' },
        asset: 'USDC',
        to_asset: null,
        from_chain: null,
        to_chain: 'miden',
        recipient_ref: null,
        provider: null,
        note_type: null,
        earn_op: null
      },
      map,
      ctx
    );

    expect(clarifying.kind).toBe('clarifying');
    if (clarifying.kind !== 'clarifying') return;
    expect(clarifying.questionKey).toBe('commandAiChooseBridge');
    expect(clarifying.chips).toHaveLength(3);

    // Clicking a chip completes with 0 LLM calls.
    const byChip = applyChipSelection(clarifying, clarifying.chips[0]!, ctx);
    expect(byChip.kind).toBe('handoff');
    if (byChip.kind !== 'handoff' || byChip.handoff.action !== 'bridge') return;
    expect(byChip.handoff.draft.route).toBe('testnet:epoch:usdc:faucet-usdcx:receive');
    expect(byChip.handoff.draft.amount).toBe('500');
    expect(byChip.handoff.draft.autoReview).toBe(true);

    // Or typing a patch updates both provider and amount without losing earlier context.
    const followUp = redactPrompt('use agglayer and make it 400', { contacts: ctx.contacts });
    const mergedMap = mergeRedactionMaps(clarifying.map, followUp.map);
    const byPatch = compileOutputToResolution(
      {
        op: 'patch_slots',
        patch: {
          action: null,
          amount: { kind: 'exact_ref', ref: 'AMT_1' },
          asset: null,
          to_asset: null,
          from_chain: null,
          to_chain: null,
          recipient_ref: null,
          provider: 'agglayer',
          note_type: null,
          earn_op: null
        }
      },
      mergedMap,
      ctx,
      clarifying.draft
    );
    expect(byPatch.kind).toBe('handoff');
    if (byPatch.kind !== 'handoff' || byPatch.handoff.action !== 'bridge') return;
    expect(byPatch.handoff.draft.route).toBe('testnet:agglayer:usdc:faucet-usdcx:receive');
    expect(byPatch.handoff.draft.amount).toBe('400');
  });

  it('computes "half my ETH" locally using bigint arithmetic without exposing balance', () => {
    const ctx = createContext();
    const { map } = redactPrompt('send half my ETH to Alice', { contacts: ctx.contacts });
    const res = compileOutputToResolution(
      {
        op: 'set_intent',
        action: 'send',
        amount: { kind: 'fraction', numerator: 1, denominator: 2 },
        asset: 'ETH',
        to_asset: null,
        from_chain: null,
        to_chain: null,
        recipient_ref: 'CONTACT_1',
        provider: null,
        note_type: null,
        earn_op: null
      },
      map,
      ctx
    );

    expect(res.kind).toBe('handoff');
    if (res.kind !== 'handoff' || res.handoff.action !== 'send') return;
    expect(res.handoff.draft.amount).toBe('1.2');
    expect(res.handoff.draft.recipientAddress).toBe(VALID_MIDEN_ALICE);
  });

  it('disambiguates identical contact names and defaults cross-chain network for EVM contacts', () => {
    const baseCtx = createContext();
    const ctx: OrchestratorWalletContext = {
      ...baseCtx,
      contacts: [
        { id: 'c-1', name: 'Alice', address: VALID_MIDEN_ALICE },
        { id: 'c-2', name: 'Alice', address: VALID_EVM_ALICE_WORK, network: 'base-sepolia' }
      ]
    };
    const { map } = redactPrompt('send 2 USDCx to Alice', { contacts: ctx.contacts });
    const clarifying = compileOutputToResolution(
      {
        op: 'set_intent',
        action: 'send',
        amount: { kind: 'exact_ref', ref: 'AMT_1' },
        asset: 'USDCx',
        to_asset: null,
        from_chain: null,
        to_chain: null,
        recipient_ref: 'CONTACT_1',
        provider: null,
        note_type: null,
        earn_op: null
      },
      map,
      ctx
    );

    expect(clarifying.kind).toBe('clarifying');
    if (clarifying.kind !== 'clarifying') return;
    expect(clarifying.questionKey).toBe('commandAiDisambiguateContact');
    expect(clarifying.chips).toHaveLength(2);

    const handoff = applyChipSelection(clarifying, clarifying.chips[1]!, ctx);
    expect(handoff.kind).toBe('handoff');
    if (handoff.kind !== 'handoff' || handoff.handoff.action !== 'send') return;
    expect(handoff.handoff.draft.bridgeNetwork).toBe('base-sepolia');
    expect(handoff.handoff.path).toContain('network=base-sepolia');
  });

  it('disables bridge autoReview when outbound destination or balance is missing', () => {
    const baseCtx = createContext();
    const outRoute = {
      id: 'testnet:xreserve:usdcx:sepolia:send',
      provider: 'xreserve',
      mode: 'send' as const,
      sourceSymbol: 'USDCx',
      sourceNetwork: 'miden-testnet',
      destinationSymbol: 'USDC',
      destinationNetwork: 'sepolia'
    };
    const ctx: OrchestratorWalletContext = {
      ...baseCtx,
      bridgeRoutes: [outRoute],
      externalEvmAddress: undefined
    };
    const { map } = redactPrompt('bridge 5000 usdcx to sepolia', { contacts: ctx.contacts });
    const res = compileOutputToResolution(
      {
        op: 'set_intent',
        action: 'bridge',
        amount: { kind: 'exact_ref', ref: 'AMT_1' },
        asset: 'USDCx',
        to_asset: null,
        from_chain: 'miden',
        to_chain: 'sepolia',
        recipient_ref: null,
        provider: null,
        note_type: null,
        earn_op: null
      },
      map,
      ctx
    );

    expect(res.kind).toBe('handoff');
    if (res.kind !== 'handoff' || res.handoff.action !== 'bridge') return;
    expect(res.handoff.jumpToConfirm).toBe(false);
    expect(res.handoff.draft.autoReview).toBe(false);
  });

  it('keeps outbound direction when selecting a bridge-out clarification chip with miden-testnet sourceNetwork', () => {
    const baseCtx = createContext();
    const ctx: OrchestratorWalletContext = {
      ...baseCtx,
      externalEvmAddress: VALID_EVM_ALICE_WORK,
      bridgeRoutes: [
        ...baseCtx.bridgeRoutes,
        {
          id: 'testnet:agglayer:usdcx:sepolia:send',
          provider: 'agglayer',
          mode: 'send',
          sourceSymbol: 'USDCx',
          sourceNetwork: 'miden-testnet',
          destinationSymbol: 'USDC',
          destinationNetwork: 'sepolia',
          estimateFee: '$0.25',
          etaLabel: '~2m'
        },
        {
          id: 'testnet:xreserve:usdcx:sepolia:send',
          provider: 'xreserve',
          mode: 'send',
          sourceSymbol: 'USDCx',
          sourceNetwork: 'miden-testnet',
          destinationSymbol: 'USDC',
          destinationNetwork: 'sepolia',
          estimateFee: '$0.10',
          etaLabel: '~1m'
        }
      ]
    };

    const { map } = redactPrompt('bridge out 10 usdcx to sepolia', { contacts: ctx.contacts });
    const clarifying = compileOutputToResolution(
      {
        op: 'set_intent',
        action: 'bridge',
        amount: { kind: 'exact_ref', ref: 'AMT_1' },
        asset: 'usdcx',
        to_asset: null,
        from_chain: null,
        to_chain: 'sepolia',
        recipient_ref: null,
        provider: null,
        note_type: null,
        earn_op: null
      },
      map,
      ctx
    );

    expect(clarifying.kind).toBe('clarifying');
    if (clarifying.kind !== 'clarifying') return;
    expect(clarifying.chips.map(c => c.id)).toEqual([
      'testnet:agglayer:usdcx:sepolia:send',
      'testnet:xreserve:usdcx:sepolia:send'
    ]);

    const handoff = applyChipSelection(clarifying, clarifying.chips[1]!, ctx);
    expect(handoff.kind).toBe('handoff');
    if (handoff.kind !== 'handoff' || handoff.handoff.action !== 'bridge') return;
    expect(handoff.handoff.draft.direction).toBe('out');
    expect(handoff.handoff.draft.route).toBe('testnet:xreserve:usdcx:sepolia:send');
    expect(handoff.handoff.draft.amount).toBe('10');
  });

  it('compiles chained set_plan outputs and carries resolved output amount into the next step', () => {
    const baseCtx = createContext();
    const ctx: OrchestratorWalletContext = {
      ...baseCtx,
      balances: [
        ...baseCtx.balances,
        {
          tokenId: 'faucet-eth',
          tokenSlug: 'ETH',
          balance: 1,
          balanceBaseUnits: '1000000000000000000',
          fiatPrice: 2000,
          change24h: 0,
          metadata: { symbol: 'ETH', name: 'Ethereum', decimals: 18 }
        }
      ],
      tokenPrices: { ETH: { price: 2000, observedAt: Date.now(), kind: 'market' as const } as never },
      swapTokens: [
        { symbol: 'ETH', faucetId: 'faucet-eth', decimals: 18 },
        { symbol: 'USDCx', faucetId: 'faucet-usdcx', decimals: 6 }
      ],
      bridgeRoutes: [
        {
          id: 'testnet:agglayer:eth:faucet-eth:receive',
          provider: 'agglayer',
          mode: 'receive',
          sourceSymbol: 'ETH',
          sourceNetwork: 'sepolia',
          destinationSymbol: 'ETH',
          destinationNetwork: 'miden-testnet'
        }
      ]
    };

    const { map } = redactPrompt('bridge $10 ETH in, then swap it for USDCX', { contacts: ctx.contacts });
    const planRes = compileOutputToResolution(
      {
        op: 'set_plan',
        steps: [
          {
            action: 'bridge',
            amount: { kind: 'fiat_ref', ref: 'FIAT_AMT_1', currency: 'USD' },
            asset: 'ETH',
            to_asset: null,
            from_chain: null,
            to_chain: 'miden',
            recipient_ref: null,
            provider: null,
            note_type: null,
            earn_op: null
          },
          {
            action: 'swap',
            amount: { kind: 'previous_output' },
            asset: 'ETH',
            to_asset: 'USDCX',
            from_chain: null,
            to_chain: null,
            recipient_ref: null,
            provider: null,
            note_type: null,
            earn_op: null
          }
        ]
      },
      map,
      ctx
    );

    expect(planRes.kind).toBe('plan');
    if (planRes.kind !== 'plan') return;
    expect(planRes.steps).toHaveLength(2);

    const step1Handoff = resolveDraftToAction(planRes.steps[0]!, planRes.map, ctx);
    expect(step1Handoff.kind).toBe('handoff');
    if (step1Handoff.kind !== 'handoff' || step1Handoff.handoff.action !== 'bridge') return;
    expect(step1Handoff.handoff.draft.amount).toBe('0.005');

    const carriedStep2 = carryForwardAmount(planRes.steps[1]!, {
      ...planRes.steps[0]!,
      amount: step1Handoff.handoff.draft.amount
    });
    const step2Handoff = resolveDraftToAction(carriedStep2, planRes.map, ctx);
    expect(step2Handoff.kind).toBe('handoff');
    if (step2Handoff.kind !== 'handoff' || step2Handoff.handoff.action !== 'swap') return;
    expect(step2Handoff.handoff.draft.payAmount).toBe('0.005');
    expect(step2Handoff.handoff.draft.payTokenId).toBe('faucet-eth');
    expect(step2Handoff.handoff.draft.receiveTokenId).toBe('faucet-usdcx');
  });

  describe('bridge request with no matching route', () => {
    const inRoute = (id: string, symbol: string, network: string, provider = 'agglayer') => ({
      id,
      provider,
      mode: 'receive' as const,
      sourceSymbol: symbol,
      sourceNetwork: network,
      destinationSymbol: symbol === 'USDC' ? 'USDCx' : symbol,
      destinationNetwork: 'miden-testnet'
    });
    const usdc = inRoute('in-usdc', 'USDC', 'sepolia', 'xreserve');
    const eth = inRoute('in-eth', 'ETH', 'base-sepolia');
    const out = {
      id: 'out-usdcx',
      provider: 'xreserve',
      mode: 'send' as const,
      sourceSymbol: 'USDCx',
      sourceNetwork: 'miden-testnet',
      destinationSymbol: 'USDC',
      destinationNetwork: 'sepolia'
    };
    const context = () => ({ ...createContext(), bridgeRoutes: [usdc, eth, out] });
    const request = (draft: Partial<Parameters<typeof resolveDraftToAction>[0]>) =>
      resolveDraftToAction(
        { action: 'bridge', amount: '5', ...draft },
        redactPrompt('bridge', { contacts: [] }).map,
        context()
      );
    const expectNoRoute = (res: ReturnType<typeof request>, offered: string[]) => {
      if (res.kind !== 'clarifying') throw new Error(`expected a clarification, got ${res.kind}`);
      expect(res.questionKey).toBe('commandAiBridgeNoRoute');
      expect(res.chips.map(chip => chip.id)).toEqual(offered);
      return res;
    };

    it.each([
      ['an unlisted asset', { assetQuery: 'WBTC', toChain: 'miden' }, ['in-usdc', 'in-eth']],
      ['an asset and network that never meet', { assetQuery: 'ETH', fromChain: 'sepolia' }, ['in-usdc', 'in-eth']],
      ['an unlisted source network', { fromChain: 'solana', toChain: 'miden' }, ['in-usdc', 'in-eth']],
      [
        'an unlisted destination pair',
        { assetQuery: 'USDC', toAssetQuery: 'ETH', toChain: 'miden' },
        ['in-usdc', 'in-eth']
      ],
      [
        'a provider that does not serve it',
        { assetQuery: 'ETH', provider: 'epoch', toChain: 'miden' },
        ['in-usdc', 'in-eth']
      ],
      // One other route must still be offered, never picked for the user.
      [
        'an asset with a single other route',
        { assetQuery: 'USDCx', fromChain: 'miden', toChain: 'solana' },
        ['out-usdcx']
      ],
      ['a route that left the catalog', { routeId: 'gone' }, ['in-usdc', 'in-eth', 'out-usdcx']]
    ])('says there is no route for %s and offers the others', (_label, draft, offered) => {
      expect(expectNoRoute(request(draft), offered).slot).toBe('route');
    });

    it('does not carry an amount over to a different asset', () => {
      const res = expectNoRoute(request({ assetQuery: 'WBTC', tokenId: 'faucet-wbtc', toChain: 'miden' }), [
        'in-usdc',
        'in-eth'
      ]);
      const next = applyChipSelection(res, res.chips[1]!, context());
      if (next.kind !== 'clarifying') throw new Error(`expected a clarification, got ${next.kind}`);
      expect(next.slot).toBe('amount');
      expect(next.draft.amount).toBeUndefined();
      expect(next.draft.tokenId).toBeUndefined();
    });

    it('keeps the amount when the chosen route moves the requested asset', () => {
      const res = expectNoRoute(request({ assetQuery: 'ETH', fromChain: 'sepolia' }), ['in-usdc', 'in-eth']);
      const next = applyChipSelection(res, res.chips[1]!, context());
      if (next.kind !== 'handoff' || next.handoff.action !== 'bridge') throw new Error('expected a bridge handoff');
      expect(next.handoff.draft).toMatchObject({ route: 'in-eth', amount: '5' });
    });

    it('still reports unavailable when there is no route at all', () => {
      const res = resolveDraftToAction(
        { action: 'bridge', amount: '5' },
        redactPrompt('bridge', { contacts: [] }).map,
        { ...createContext(), bridgeRoutes: [] }
      );
      expect(res).toMatchObject({ kind: 'error', messageKey: 'commandAiBridgeUnavailable' });
    });

    const patch = (fields: Partial<Record<'asset' | 'to_asset' | 'from_chain' | 'to_chain', string>>) => ({
      op: 'patch_slots' as const,
      patch: {
        action: null,
        amount: null,
        asset: null,
        to_asset: null,
        from_chain: null,
        to_chain: null,
        recipient_ref: null,
        provider: null,
        note_type: null,
        earn_op: null,
        ...fields
      }
    });

    it.each([{ asset: 'WBTC' }, { to_asset: 'WBTC' }, { from_chain: 'solana' }, { to_chain: 'solana' }])(
      'drops the chosen route when a follow-up changes it to %o',
      fields => {
        const res = compileOutputToResolution(patch(fields), redactPrompt('x', { contacts: [] }).map, context(), {
          action: 'bridge',
          routeId: 'in-eth',
          assetQuery: 'ETH',
          fromChain: 'base-sepolia',
          toChain: 'miden-testnet'
        });
        expect(res).toMatchObject({ kind: 'clarifying', questionKey: 'commandAiBridgeNoRoute' });
      }
    );

    it('reads a network written with spaces or a mainnet suffix', () => {
      const intent = (from_chain: string) =>
        compileOutputToResolution(
          { ...patch({}).patch, op: 'set_intent', action: 'bridge', from_chain, to_chain: 'Miden Testnet' },
          redactPrompt('x', { contacts: [] }).map,
          context()
        );
      expect(intent('Base Sepolia')).toMatchObject({
        kind: 'clarifying',
        slot: 'amount',
        draft: { routeId: 'in-eth' }
      });
      expect(
        compileOutputToResolution(
          { ...patch({}).patch, op: 'set_intent', action: 'bridge', from_chain: 'Ethereum Mainnet', to_chain: null },
          redactPrompt('x', { contacts: [] }).map,
          { ...createContext(), bridgeRoutes: [inRoute('main-eth', 'ETH', 'ethereum'), usdc] }
        )
      ).toMatchObject({ kind: 'clarifying', slot: 'amount', draft: { routeId: 'main-eth' } });
    });

    const intent = (from_chain: string, bridgeRoutes: ReturnType<typeof context>['bridgeRoutes']) =>
      compileOutputToResolution(
        { ...patch({}).patch, op: 'set_intent', action: 'bridge', from_chain, to_chain: 'Miden Testnet' },
        redactPrompt('x', { contacts: [] }).map,
        { ...createContext(), bridgeRoutes }
      );

    it.each([
      ['a Miden network no route is on', { toChain: 'miden-devnet' }],
      ['a bridge from Miden to Miden', { fromChain: 'miden', toChain: 'miden' }]
    ])('says there is no route for %s', (_label, draft) => {
      expect(expectNoRoute(request(draft), ['in-usdc', 'in-eth']).slot).toBe('route');
    });

    it('does not take a testnet route for a stated mainnet', () => {
      const res = intent('Base Mainnet', [usdc, eth]);
      expect(res).toMatchObject({ kind: 'clarifying', slot: 'route', questionKey: 'commandAiBridgeNoRoute' });
    });

    it('does not take a testnet route when a follow-up states mainnet', () => {
      const res = compileOutputToResolution(
        patch({ from_chain: 'Base Mainnet' }),
        redactPrompt('x', { contacts: [] }).map,
        context(),
        { action: 'bridge', routeId: 'in-eth', fromChain: 'base-sepolia', toChain: 'miden-testnet' }
      );
      expect(res).toMatchObject({ kind: 'clarifying', slot: 'route', questionKey: 'commandAiBridgeNoRoute' });
    });

    it('selects the mainnet route for a stated mainnet and keeps the testnet variant for a bare name', () => {
      const base = inRoute('main-base', 'ETH', 'base');
      expect(intent('Base Mainnet', [base, eth])).toMatchObject({ draft: { routeId: 'main-base' } });
      expect(intent('base', [usdc, eth])).toMatchObject({ draft: { routeId: 'in-eth' } });
      const miden = { ...usdc, id: 'main-miden', destinationNetwork: 'miden-mainnet' };
      expect(
        resolveDraftToAction(
          { action: 'bridge', amount: '5', toChain: 'miden-mainnet' },
          redactPrompt('bridge', { contacts: [] }).map,
          { ...createContext(), bridgeRoutes: [miden, eth] }
        )
      ).toMatchObject({ handoff: { draft: { route: 'main-miden' } } });
    });

    it('names a send network without the mainnet suffix', () => {
      const res = compileOutputToResolution(
        {
          ...patch({}).patch,
          op: 'set_intent',
          action: 'send',
          amount: { kind: 'exact_ref', ref: 'AMT_1' },
          asset: 'USDCx',
          to_chain: 'Ethereum Mainnet',
          recipient_ref: 'CONTACT_1'
        },
        redactPrompt('send 2 USDCx to Alice Work', { contacts: createContext().contacts }).map,
        createContext()
      );
      expect(res).toMatchObject({ handoff: { draft: { bridgeNetwork: 'ethereum' } } });
    });
  });

  describe('a clarification reply about the asset', () => {
    type Question = Extract<ReturnType<typeof compileOutputToResolution>, { kind: 'clarifying' }>;
    const row = (tokenId: string, symbol: string, balance: number) => ({
      tokenId,
      tokenSlug: symbol,
      balance,
      balanceBaseUnits: String(balance * 1_000_000),
      fiatPrice: 1,
      change24h: 0,
      metadata: { symbol, name: symbol, decimals: 6 }
    });
    const [usdcx, miden, eth] = ['faucet-usdcx', 'faucet-miden', 'faucet-eth'];
    const context = (extra: ReturnType<typeof row>[] = []): OrchestratorWalletContext => ({
      ...createContext(),
      balances: [row(miden!, 'MIDEN', 100), row(usdcx!, 'USDCx', 1000), row('faucet-foo', 'FOO', 50), ...extra],
      swapTokens: [
        { symbol: 'MIDEN', faucetId: miden!, decimals: 6 },
        { symbol: 'USDCx', faucetId: usdcx!, decimals: 6 },
        { symbol: 'ETH', faucetId: eth!, decimals: 8 }
      ]
    });
    const empty: Omit<PatchIntentSlots, 'action'> = {
      amount: null,
      asset: null,
      to_asset: null,
      from_chain: null,
      to_chain: null,
      recipient_ref: null,
      provider: null,
      note_type: null,
      earn_op: null
    };
    const amount = { kind: 'exact_ref' as const, ref: 'AMT_1' };
    const redact = (text: string, ctx: OrchestratorWalletContext) =>
      redactPrompt(text, {
        contacts: ctx.contacts,
        heldNicheTickers: ctx.balances
          .filter(b => b.metadata.symbol === 'FOO')
          .map(b => ({ symbol: b.metadata.symbol, tokenId: b.tokenId }))
      });
    function question(res: ReturnType<typeof compileOutputToResolution>): Question {
      if (res.kind !== 'clarifying') throw new Error(`expected a clarification, got ${JSON.stringify(res)}`);
      return res;
    }
    const ask = (text: string, slots: Partial<typeof empty> & { action: 'send' | 'swap' }, ctx = context()): Question =>
      question(
        compileOutputToResolution(
          { op: 'set_intent', ...empty, ...slots } as AiCompilerOutput,
          redact(text, ctx).map,
          ctx
        )
      );
    const reply = (prev: Question, text: string, slots: Partial<typeof empty>, ctx = context()) =>
      compileOutputToResolution(
        { op: 'patch_slots', patch: { action: null, ...empty, ...slots } },
        mergeRedactionMaps(prev.map, redact(text, ctx).map),
        ctx,
        prev.draft
      );
    const pick = (prev: Question, id: string, ctx = context()) =>
      applyChipSelection(prev, prev.chips.find(chip => chip.id === id)!, ctx);
    const review = (draft: object) => ({ kind: 'handoff', handoff: { jumpToConfirm: true, draft } });

    const sendAmountQuestion = () =>
      ask('send MIDEN to Alice', { action: 'send', asset: 'MIDEN', recipient_ref: 'CONTACT_1' });

    it('sizes the amount chips by the new token', () => {
      const next = question(reply(sendAmountQuestion(), 'use USDCx', { asset: 'USDCx' }));
      expect(next.draft).toMatchObject({ assetQuery: 'USDCx', tokenId: usdcx });
      expect(pick(next, '50pct')).toMatchObject(review({ tokenId: usdcx, amount: '500' }));
    });

    it('reports a token the wallet does not hold instead of reviewing the old one', () => {
      expect(reply(sendAmountQuestion(), 'send 5 DAI instead', { amount, asset: 'DAI' })).toMatchObject({
        kind: 'error',
        messageKey: 'commandAiAssetNotFound',
        messageParams: { asset: 'DAI' }
      });
    });

    it("converts a dollar amount at the new token's price", () => {
      jest.mocked(peekTokenPriceAssets).mockReturnValue(
        new Map([
          [miden!, 'ETH'],
          [usdcx!, 'SOL']
        ])
      );
      const quote = (price: number) => ({
        price,
        change24h: 0,
        percentageChange24h: 0,
        kind: 'market' as const,
        observedAt: Date.now()
      });
      const priced = { ...context(), tokenPrices: { ETH: quote(2), SOL: quote(1) } };
      const first = ask('send MIDEN to Alice', { action: 'send', asset: 'MIDEN', recipient_ref: 'CONTACT_1' }, priced);
      const fiat = { kind: 'fiat_ref' as const, ref: 'FIAT_AMT_1', currency: 'USD' as const };
      expect(reply(first, 'send $10 of USDCx', { amount: fiat, asset: 'USDCx' }, priced)).toMatchObject(
        review({
          tokenId: usdcx,
          amount: '10'
        })
      );
      jest.mocked(peekTokenPriceAssets).mockReset();
    });

    // Two holdings share a symbol, so only the id says which one the user picked.
    const twins = () => context([row('faucet-foo-2', 'FOO', 8)]);

    it.each(['FOO', 'foo', 'TOKEN_1'])('keeps the picked holding when the reply repeats its symbol as %s', asset => {
      const assets = ask('send to Alice', { action: 'send', recipient_ref: 'CONTACT_1' }, twins());
      const next = question(pick(assets, 'faucet-foo-2', twins()));
      expect(reply(next, 'send 3 FOO', { amount, asset }, twins())).toMatchObject(review({ tokenId: 'faucet-foo-2' }));
    });

    it('does not swap into the only partner when the named receive token is not listed', () => {
      const ctx = context();
      ctx.swapTokens = ctx.swapTokens.slice(0, 2);
      const first = ask('swap MIDEN to USDCx', { action: 'swap', asset: 'MIDEN', to_asset: 'USDCx' }, ctx);
      expect(reply(first, '10, and receive DAI', { amount, to_asset: 'DAI' }, ctx)).toMatchObject({
        kind: 'error',
        messageKey: 'commandAiSwapUnavailable'
      });
    });

    it('keeps the picked holding when a bridge follow-up repeats its symbol and changes the chain', () => {
      const ctx = {
        ...twins(),
        bridgeRoutes: [
          {
            id: 'foo-out',
            provider: 'agglayer',
            mode: 'send' as const,
            sourceSymbol: 'FOO',
            sourceNetwork: 'miden-testnet',
            destinationSymbol: 'FOO',
            destinationNetwork: 'sepolia'
          }
        ]
      };
      const res = compileOutputToResolution(
        { op: 'patch_slots', patch: { action: null, ...empty, asset: 'FOO', to_chain: 'sepolia' } },
        redact('x', ctx).map,
        ctx,
        {
          action: 'bridge',
          assetQuery: 'FOO',
          tokenId: 'faucet-foo-2',
          amountFraction: { numerator: 1, denominator: 2 }
        }
      );
      expect(res).toMatchObject({ handoff: { draft: { route: 'foo-out', amount: '4' } } });
    });

    const resolve = (draft: Parameters<typeof resolveDraftToAction>[0], ctx = context()) =>
      resolveDraftToAction(draft, redact('x', ctx).map, ctx);
    const sendRoute = (id: string, symbol: string) => ({
      id,
      provider: 'agglayer',
      mode: 'send' as const,
      sourceSymbol: symbol,
      sourceNetwork: 'miden-testnet',
      destinationSymbol: symbol,
      destinationNetwork: 'sepolia'
    });
    // 'faucet-foo-2' is the picked holding. Unless a case lists it, only its same-symbol sibling is left.
    const gone = { assetQuery: 'FOO', tokenId: 'faucet-foo-2' };
    const swapListing = (fooId: string) => [
      ...context().swapTokens.slice(0, 2),
      { symbol: 'FOO', faucetId: fooId, decimals: 6 }
    ];

    it('does not send another holding when the picked one is gone from the balances', () => {
      const assets = ask('send to Alice', { action: 'send', recipient_ref: 'CONTACT_1' }, twins());
      const next = question(pick(assets, 'faucet-foo-2', twins()));
      expect(reply(next, 'send 3 FOO', { amount, asset: 'FOO' })).toMatchObject({
        kind: 'error',
        messageKey: 'commandAiAssetNotFound'
      });
    });

    it('asks again when the picked swap token is no longer listed', () => {
      const ctx = { ...context(), swapTokens: swapListing('faucet-foo') };
      expect(resolve({ action: 'swap', ...gone, toAssetQuery: 'USDCx', amount: '1' }, ctx)).toMatchObject({
        kind: 'clarifying',
        questionKey: 'commandAiChooseAsset'
      });
    });

    it('does not size a swap from another holding with the same symbol', () => {
      const ctx = { ...context(), swapTokens: swapListing('faucet-foo-2') };
      expect(resolve({ action: 'swap', ...gone, toAssetQuery: 'USDCx', amountIsMax: true }, ctx)).toMatchObject({
        kind: 'clarifying',
        slot: 'amount'
      });
    });

    it('asks again when the picked receive token of a swap is no longer listed', () => {
      const ctx = { ...context(), swapTokens: swapListing('faucet-foo') };
      const draft = { action: 'swap' as const, assetQuery: 'MIDEN', tokenId: miden!, amount: '1' };
      expect(resolve({ ...draft, toAssetQuery: 'FOO', toTokenId: 'faucet-foo-2' }, ctx)).toMatchObject({
        kind: 'clarifying',
        questionKey: 'commandAiChooseSwapTarget'
      });
    });

    it.each([
      ['FOO', 'FOO', 'faucet-foo-2'],
      ['USDC', 'USDCx', 'faucet-usdc']
    ])('does not size a %s bridge from another holding when the picked one is gone', (query, symbol, tokenId) => {
      const ctx = { ...context(), bridgeRoutes: [sendRoute('out', symbol)] };
      const draft = { action: 'bridge' as const, assetQuery: query, tokenId, toChain: 'sepolia', amountIsMax: true };
      expect(resolve(draft, ctx)).toMatchObject({ kind: 'clarifying', slot: 'amount' });
    });

    const earnFrom = (collateralFaucetId: string) => ({
      ...context(),
      earnVaults: [{ id: 'vault-1', name: 'FOO vault', symbol: 'FOO', collateralFaucetId }]
    });

    it('does not size an Earn deposit from a token that only shares the collateral symbol', () => {
      expect(resolve({ action: 'earn', amountIsMax: true }, earnFrom('faucet-foo-2'))).toMatchObject({
        kind: 'handoff',
        handoff: { draft: { amount: '' } }
      });
    });

    it('sizes an Earn deposit when the collateral faucet is spelled differently from the balance key', () => {
      const normalize = jest.mocked(normalizedFaucetId);
      const actual = normalize.getMockImplementation()!;
      normalize.mockImplementation(id => id.replace(/^0x-/, 'faucet-'));
      expect(resolve({ action: 'earn', amountIsMax: true }, earnFrom('0x-foo'))).toMatchObject({
        handoff: { draft: { amount: '50' } }
      });
      normalize.mockImplementation(actual);
    });

    it('opens Receive with no token when the picked one is gone', () => {
      expect(resolve({ action: 'receive', ...gone })).toEqual({
        kind: 'handoff',
        handoff: { action: 'receive', path: '/receive', jumpToConfirm: false }
      });
    });

    it('keeps the picked holding on a same-symbol route offered when no route matches', () => {
      const ctx = { ...twins(), bridgeRoutes: [sendRoute('foo-out', 'FOO')] };
      const half = { numerator: 1, denominator: 2 };
      const offered = question(resolve({ action: 'bridge', ...gone, amountFraction: half, toChain: 'base' }, ctx));
      expect(pick(offered, 'foo-out', ctx)).toMatchObject({ handoff: { draft: { amount: '4' } } });
    });
  });
});

describe('createClarificationSnapshot', () => {
  const ids = [
    `contact:${VALID_MIDEN_ALICE}`,
    `account:${VALID_EVM_ALICE_WORK}`,
    'faucet-of-a-held-token',
    'mtst1owner-1-lender-market'
  ];

  it('sends numbered option ids and only common-ticker symbols', () => {
    const snapshot = createClarificationSnapshot(
      { action: 'swap', assetQuery: 'PEPE', tokenId: 'faucet-of-a-held-token', toAssetQuery: 'usdcx' },
      'amount',
      ids
    );

    expect(snapshot.allowedOptionIds).toEqual(['option_1', 'option_2', 'option_3', 'option_4']);
    expect(snapshot.draft).toMatchObject({ asset: null, to_asset: 'usdcx' });
  });

  it('caps allowedOptionIds at 12 to keep snapshots bounded', () => {
    const manyIds = Array.from({ length: 25 }, (_, i) => `contact:id-${i}`);
    const snapshot = createClarificationSnapshot({ action: 'send', assetQuery: 'USDC' }, 'recipient', manyIds);
    expect(snapshot.allowedOptionIds).toHaveLength(12);
    expect(snapshot.allowedOptionIds[0]).toBe('option_1');
    expect(snapshot.allowedOptionIds[11]).toBe('option_12');
    const sent = JSON.stringify(snapshot);
    for (const localValue of [...ids, 'PEPE']) expect(sent).not.toContain(localValue);
  });

  it('applies the same rule to the target symbol', () => {
    const snapshot = createClarificationSnapshot({ action: 'swap', toAssetQuery: 'PEPE' }, 'amount', []);

    expect(snapshot.draft).toMatchObject({ asset: null, to_asset: null });
  });
});

describe('the token id behind a bridge route', () => {
  const empty = redactPrompt('', { contacts: [] }).map;
  const route = (provider: string) => ({
    id: `testnet:${provider}:usdcx:sepolia:send`,
    provider,
    mode: 'send' as const,
    sourceSymbol: 'USDCx',
    sourceNetwork: 'miden-testnet',
    destinationSymbol: 'USDC',
    destinationNetwork: 'sepolia'
  });
  const context = (...providers: string[]): OrchestratorWalletContext => {
    const base = createContext();
    return {
      ...base,
      balances: [
        ...base.balances,
        {
          tokenId: 'faucet-usdcx-other',
          tokenSlug: 'USDCx',
          balance: 5,
          balanceBaseUnits: '5000000',
          fiatPrice: 1,
          change24h: 0,
          metadata: { symbol: 'USDCx', name: 'Other USDCx', decimals: 6 }
        },
        {
          tokenId: 'faucet-usdc',
          tokenSlug: 'USDC',
          balance: 7,
          balanceBaseUnits: '7000000',
          fiatPrice: 1,
          change24h: 0,
          metadata: { symbol: 'USDC', name: 'USDC', decimals: 6 }
        }
      ],
      externalEvmAddress: VALID_EVM_ALICE_WORK,
      bridgeRoutes: providers.map(route)
    };
  };
  // USDC names these routes by their destination, while their source asset is USDCx.
  const held = {
    action: 'bridge' as const,
    assetQuery: 'USDC',
    tokenId: 'faucet-usdc',
    fromChain: 'miden',
    toChain: 'sepolia'
  };

  it('is dropped when a bridge chip names a different source symbol', () => {
    const ctx = context('agglayer', 'xreserve');
    const asked = resolveDraftToAction(held, empty, ctx);
    if (asked.kind !== 'clarifying') throw new Error(asked.kind);
    const picked = applyChipSelection(asked, asked.chips[1]!, ctx);

    expect(picked).toMatchObject({ kind: 'clarifying', slot: 'amount', draft: { assetQuery: 'USDCx' } });
    if (picked.kind !== 'clarifying') return;
    expect(picked.draft.tokenId).toBeUndefined();
  });

  it('does not pick the balance for a max amount when it holds a different asset', () => {
    const res = resolveDraftToAction({ ...held, amountIsMax: true }, empty, context('xreserve'));

    expect(res).toMatchObject({ kind: 'handoff', handoff: { draft: { amount: '1000' } } });
  });

  it('stays selected when the route source symbol is the same asset', () => {
    const ctx = context('agglayer', 'xreserve');
    const draft = { ...held, assetQuery: 'usdcx', tokenId: 'faucet-usdcx-other', amountIsMax: true };
    const asked = resolveDraftToAction(draft, empty, ctx);
    if (asked.kind !== 'clarifying') throw new Error(asked.kind);

    expect(applyChipSelection(asked, asked.chips[1]!, ctx)).toMatchObject({
      kind: 'handoff',
      handoff: { draft: { amount: '5' } }
    });
  });
});

describe('a follow-up that names an asset', () => {
  const noPatch = {
    action: null,
    amount: null,
    asset: null,
    to_asset: null,
    from_chain: null,
    to_chain: null,
    recipient_ref: null,
    provider: null,
    note_type: null,
    earn_op: null
  };
  const base = {
    action: 'swap' as const,
    assetQuery: 'PEPE',
    tokenId: 'faucet-pepe',
    toAssetQuery: 'ZORK',
    toTokenId: 'faucet-zork'
  };
  const empty = redactPrompt('', { contacts: [] }).map;

  it('drops the old token ids when the assets change', () => {
    const next = applyPatchToDraft(base, { ...noPatch, asset: 'USDC', to_asset: 'MIDEN' }, empty);

    expect(next).toMatchObject({ assetQuery: 'USDC', toAssetQuery: 'MIDEN' });
    expect(next.tokenId).toBeUndefined();
    expect(next.toTokenId).toBeUndefined();
  });

  it('compares and stores a padded symbol without its padding', () => {
    expect(applyPatchToDraft(base, { ...noPatch, asset: ' PEPE ', to_asset: ' ZORK ' }, empty)).toMatchObject({
      assetQuery: 'PEPE',
      tokenId: 'faucet-pepe',
      toAssetQuery: 'ZORK',
      toTokenId: 'faucet-zork'
    });
    const changed = applyPatchToDraft(base, { ...noPatch, asset: ' USDC ' }, empty);
    expect(changed).toMatchObject({ assetQuery: 'USDC', toTokenId: 'faucet-zork' });
    expect(changed.tokenId).toBeUndefined();
  });

  it('keeps the token id when the same symbol is repeated or no asset is named', () => {
    expect(applyPatchToDraft(base, { ...noPatch, asset: 'pepe' }, empty)).toMatchObject({
      tokenId: 'faucet-pepe',
      toTokenId: 'faucet-zork'
    });
    expect(applyPatchToDraft(base, noPatch, empty)).toMatchObject({ tokenId: 'faucet-pepe' });
  });
});

// The whole path of a follow-up: the typed symbol is a placeholder, resolution restores it into the
// draft, and the snapshot built from that draft must not carry it.
describe('the follow-up snapshot after an unlisted token was typed', () => {
  const slots = {
    amount: null,
    asset: null,
    to_asset: null,
    from_chain: null,
    to_chain: null,
    recipient_ref: null,
    provider: null,
    note_type: null,
    earn_op: null
  };
  const context = (): OrchestratorWalletContext => {
    const base = createContext();
    return {
      ...base,
      balances: [
        ...base.balances,
        {
          tokenId: 'faucet-foo',
          tokenSlug: 'FOO',
          balance: 50,
          balanceBaseUnits: '50000000',
          fiatPrice: 1,
          change24h: 0,
          metadata: { symbol: 'FOO', name: 'Foo', decimals: 6 }
        }
      ],
      swapTokens: [...base.swapTokens, { symbol: 'FOO', faucetId: 'faucet-foo', decimals: 6 }]
    };
  };
  const heldNicheTickers = [{ symbol: 'FOO', tokenId: 'faucet-foo' }];

  it.each([
    [
      'asset',
      'send 5 FOO',
      { action: 'send' as const, amount: { kind: 'exact_ref' as const, ref: 'AMT_1' }, asset: 'TOKEN_1' },
      { asset: null }
    ],
    [
      'to_asset',
      'swap MIDEN to FOO',
      { action: 'swap' as const, asset: 'MIDEN', to_asset: 'TOKEN_1' },
      { asset: 'MIDEN', to_asset: null }
    ]
  ])('leaves it out of %s', (_side, typed, intent, expected) => {
    const { redactedText, map } = redactPrompt(typed, { contacts: [], heldNicheTickers });
    expect(redactedText).toContain('<TOKEN_1>');
    const asked = compileOutputToResolution({ op: 'set_intent', ...slots, ...intent }, map, context());
    if (asked.kind !== 'clarifying') throw new Error(asked.kind);
    expect([asked.draft.assetQuery, asked.draft.toAssetQuery]).toContain('FOO');

    const snapshot = createClarificationSnapshot(asked.draft, asked.slot, asked.allowedOptionIds);

    expect(snapshot.draft).toMatchObject(expected);
    expect(JSON.stringify(snapshot)).not.toMatch(/foo/i);
  });
});

describe('orchestrator branch coverage', () => {
  const emptyMap = redactPrompt('', { contacts: [] }).map;
  const noPatch: PatchIntentSlots = {
    action: null,
    amount: null,
    asset: null,
    to_asset: null,
    from_chain: null,
    to_chain: null,
    recipient_ref: null,
    provider: null,
    note_type: null,
    earn_op: null
  };

  it('validates ENS, incomplete Miden, Ethereum, NEAR, wrong-network, and invalid addresses', () => {
    expect(defaultValidateAddress('vitalik.eth')).toEqual({ kind: 'ens', raw: 'vitalik.eth' });
    expect(defaultValidateAddress('mtst1abc')).toEqual({ kind: 'incomplete-prefix', raw: 'mtst1abc' });
    expect(defaultValidateAddress(VALID_EVM_ALICE_WORK)).toEqual({ kind: 'valid', chain: 'ethereum' });
    expect(defaultValidateAddress(`0x${'z'.repeat(40)}`)).toEqual({
      kind: 'invalid',
      raw: `0x${'z'.repeat(40)}`
    });
    expect(defaultValidateAddress('alice.near')).toEqual({ kind: 'valid', chain: 'near' });
    expect(defaultValidateAddress('not-an-address')).toEqual({ kind: 'invalid', raw: 'not-an-address' });

    jest.mocked(isValidMidenAddress).mockImplementationOnce(() => {
      throw new MidenAddressError('wrong-network');
    });
    expect(defaultValidateAddress('mm1qqqqqqqqqqqqqqqqqqqqqqqqqqqq')).toEqual({ kind: 'wrong-network' });
  });

  it('normalizes chain aliases and unknown providers and patches action, note_type, earn_op, and recipient', () => {
    const ctx = createContext();
    const { map } = redactPrompt(`send 1 to Alice or ${VALID_EVM_ALICE_WORK}`, { contacts: ctx.contacts });

    const patchedContact = applyPatchToDraft(
      { action: 'swap', recipientLabel: 'Old', recipientNetwork: 'sepolia' },
      {
        ...noPatch,
        action: 'send',
        amount: { kind: 'max' },
        from_chain: 'arb',
        to_chain: 'poly',
        provider: 'custom-bridge',
        note_type: 'public',
        earn_op: 'withdraw',
        recipient_ref: 'CONTACT_1'
      },
      map
    );
    expect(patchedContact).toMatchObject({
      action: 'send',
      amountIsMax: true,
      fromChain: 'arbitrum',
      toChain: 'polygon',
      provider: 'custom-bridge',
      noteType: 'public',
      earnOp: 'withdraw',
      recipient: VALID_MIDEN_ALICE,
      recipientLabel: 'Alice'
    });

    const patchedAddr = applyPatchToDraft(
      patchedContact,
      { ...noPatch, from_chain: 'eth', to_chain: 'mainnet', recipient_ref: 'ADDR_1' },
      map
    );
    expect(patchedAddr).toMatchObject({
      fromChain: 'ethereum',
      toChain: 'ethereum',
      recipient: VALID_EVM_ALICE_WORK,
      recipientLabel: undefined,
      recipientNetwork: undefined
    });
  });

  it('handles spendableBaseUnits edge cases and symbolic fiat/fraction/max amount branches', () => {
    const ctx = createContext();
    const unknownScaleBalance = {
      tokenId: 'faucet-unknown',
      tokenSlug: 'UNK',
      balance: 10,
      balanceBaseUnits: '10',
      fiatPrice: 1,
      change24h: 0,
      metadata: { symbol: 'UNK', name: 'Unknown', decimals: 6, scaleIsUnknown: true }
    };
    const stringBalance = {
      tokenId: 'faucet-str',
      tokenSlug: 'STR',
      balance: 5,
      balanceBaseUnits: '',
      fiatPrice: 4,
      change24h: 0,
      metadata: { symbol: 'STR', name: 'Str', decimals: 6 }
    };
    const badBalance = {
      ...stringBalance,
      tokenId: 'faucet-bad',
      tokenSlug: 'BAD',
      balance: Number.NaN,
      metadata: { symbol: 'BAD', name: 'Bad', decimals: 6 }
    };
    const zeroBalance = {
      ...stringBalance,
      tokenId: 'faucet-zero',
      tokenSlug: 'ZERO',
      balance: 0,
      balanceBaseUnits: '0',
      fiatPrice: 0,
      metadata: { symbol: 'ZERO', name: 'Zero', decimals: 6 }
    };
    const dustBalance = {
      ...stringBalance,
      tokenId: 'faucet-dust',
      tokenSlug: 'DUST',
      balance: 0.000001,
      balanceBaseUnits: '1',
      fiatPrice: 1_000_000_000,
      metadata: { symbol: 'DUST', name: 'Dust', decimals: 6 }
    };

    const sendCtx: OrchestratorWalletContext = {
      ...ctx,
      balances: [unknownScaleBalance, stringBalance, badBalance, zeroBalance, dustBalance],
      tokenPrices: {
        Str: { price: 2, change24h: 0, percentageChange24h: 0, kind: 'market' }
      }
    };

    // Unknown scale balance triggers preflight edit handoff
    expect(
      resolveDraftToAction(
        { action: 'send', tokenId: 'faucet-unknown', amount: '1', recipient: VALID_MIDEN_ALICE },
        emptyMap,
        sendCtx
      )
    ).toMatchObject({ kind: 'handoff', handoff: { action: 'send', path: '/send', jumpToConfirm: false } });

    // String balance without balanceBaseUnits computes spendable via stringToBigInt
    expect(
      resolveDraftToAction(
        { action: 'send', tokenId: 'faucet-str', amountIsMax: true, recipient: VALID_MIDEN_ALICE },
        emptyMap,
        sendCtx
      )
    ).toMatchObject({ kind: 'handoff', handoff: { action: 'send', jumpToConfirm: true, draft: { amount: '5' } } });

    // Unparseable balance falls back to 0n and lands on /send edit
    expect(
      resolveDraftToAction(
        { action: 'send', tokenId: 'faucet-bad', amountIsMax: true, recipient: VALID_MIDEN_ALICE },
        emptyMap,
        sendCtx
      )
    ).toMatchObject({ kind: 'handoff', handoff: { path: '/send', jumpToConfirm: false, draft: { amount: '' } } });

    // Fraction with 0 spendable and fraction that truncates to 0n
    expect(
      resolveDraftToAction(
        {
          action: 'send',
          tokenId: 'faucet-zero',
          amountFraction: { numerator: 1, denominator: 2 },
          recipient: VALID_MIDEN_ALICE
        },
        emptyMap,
        sendCtx
      )
    ).toMatchObject({ kind: 'handoff', handoff: { path: '/send', jumpToConfirm: false } });

    expect(
      resolveDraftToAction(
        {
          action: 'send',
          tokenId: 'faucet-dust',
          amountFraction: { numerator: 1, denominator: 2 },
          recipient: VALID_MIDEN_ALICE
        },
        emptyMap,
        sendCtx
      )
    ).toMatchObject({ kind: 'handoff', handoff: { path: '/send', jumpToConfirm: false } });

    // Amount exceeding balance lands on /send edit with the typed amount
    expect(
      resolveDraftToAction(
        { action: 'send', tokenId: 'faucet-str', amount: '999', recipient: VALID_MIDEN_ALICE },
        emptyMap,
        sendCtx
      )
    ).toMatchObject({ kind: 'handoff', handoff: { path: '/send', jumpToConfirm: false, draft: { amount: '999' } } });

    // Non-send fiat conversion: balance.fiatPrice fallback, zero USD, tiny rounded-to-0, mixed-case feedQuote, unavailable
    const bridgeCtx: OrchestratorWalletContext = {
      ...sendCtx,
      bridgeRoutes: [
        {
          id: 'r-str',
          provider: 'epoch',
          mode: 'receive',
          sourceSymbol: 'STR',
          sourceNetwork: 'sepolia',
          destinationSymbol: 'STR',
          destinationNetwork: 'miden-testnet'
        },
        {
          id: 'r-zero',
          provider: 'epoch',
          mode: 'receive',
          sourceSymbol: 'ZERO',
          sourceNetwork: 'sepolia',
          destinationSymbol: 'ZERO',
          destinationNetwork: 'miden-testnet'
        },
        {
          id: 'r-dust',
          provider: 'epoch',
          mode: 'receive',
          sourceSymbol: 'DUST',
          sourceNetwork: 'sepolia',
          destinationSymbol: 'DUST',
          destinationNetwork: 'miden-testnet'
        },
        {
          id: 'r-missing',
          provider: 'epoch',
          mode: 'receive',
          sourceSymbol: 'MISS',
          sourceNetwork: 'sepolia',
          destinationSymbol: 'MISS',
          destinationNetwork: 'miden-testnet'
        }
      ]
    };

    expect(
      resolveDraftToAction({ action: 'bridge', assetQuery: 'STR', fiatUsdAmount: '8', toChain: 'miden' }, emptyMap, {
        ...bridgeCtx,
        tokenPrices: {}
      })
    ).toMatchObject({ kind: 'handoff', handoff: { draft: { amount: '2' } } });

    expect(
      resolveDraftToAction({ action: 'bridge', assetQuery: 'STR', fiatUsdAmount: '8', toChain: 'miden' }, emptyMap, {
        ...bridgeCtx,
        balances: [
          {
            ...stringBalance,
            metadata: { symbol: 'Str', name: 'Str', decimals: 6 }
          }
        ],
        tokenPrices: { Str: { price: 2, change24h: 0, percentageChange24h: 0, kind: 'market' } }
      })
    ).toMatchObject({ kind: 'handoff', handoff: { draft: { amount: '4' } } });

    expect(
      resolveDraftToAction(
        { action: 'bridge', assetQuery: 'STR', fiatUsdAmount: '0', toChain: 'miden' },
        emptyMap,
        bridgeCtx
      )
    ).toMatchObject({ kind: 'clarifying', slot: 'amount' });

    expect(
      resolveDraftToAction(
        { action: 'bridge', assetQuery: 'DUST', fiatUsdAmount: '0.01', toChain: 'miden' },
        emptyMap,
        bridgeCtx
      )
    ).toMatchObject({ kind: 'handoff', handoff: { draft: { amount: '0' } } });

    expect(
      resolveDraftToAction(
        { action: 'bridge', assetQuery: 'ZERO', fiatUsdAmount: '5', toChain: 'miden' },
        emptyMap,
        bridgeCtx
      )
    ).toMatchObject({ kind: 'clarifying', slot: 'amount' });

    expect(
      resolveDraftToAction(
        { action: 'bridge', assetQuery: 'MISS', fiatUsdAmount: '5', toChain: 'miden' },
        emptyMap,
        bridgeCtx
      )
    ).toMatchObject({ kind: 'clarifying', slot: 'amount' });
  });

  it('covers send defaults, ENS alias/error, wrong-network/invalid, single-balance auto-pick, cross-chain routes, and randomUUID fallback', () => {
    const baseCtx = createContext();

    // Missing recipient with no contacts
    expect(
      resolveDraftToAction({ action: 'send', assetQuery: 'MIDEN', amount: '1' }, emptyMap, {
        ...baseCtx,
        contacts: []
      })
    ).toEqual({ kind: 'error', messageKey: 'commandAiMissingRecipient', fallbackAction: 'send' });

    // Missing asset with empty balances
    expect(
      resolveDraftToAction({ action: 'send', recipient: VALID_MIDEN_ALICE, amount: '1' }, emptyMap, {
        ...baseCtx,
        balances: []
      })
    ).toMatchObject({ kind: 'error', messageKey: 'commandAiAssetNotFound', messageParams: { asset: '' } });

    // Single spendable balance auto-picked when assetQuery is omitted
    const singleCtx = { ...baseCtx, balances: [baseCtx.balances[2]!] };
    expect(
      resolveDraftToAction({ action: 'send', recipient: VALID_MIDEN_ALICE, amount: '5' }, emptyMap, singleCtx)
    ).toMatchObject({ kind: 'handoff', handoff: { draft: { tokenId: 'faucet-usdcx', amount: '5' } } });

    // Default validateAddress path (validateAddress omitted) + invalid/ens/wrong-network
    const noValidateCtx: OrchestratorWalletContext = {
      ...baseCtx,
      validateAddress: undefined,
      generateReviewId: undefined,
      contacts: [{ id: 'c-ens', name: 'vitalik.eth', address: VALID_EVM_ALICE_WORK }]
    };
    expect(
      resolveDraftToAction({ action: 'send', assetQuery: 'USDCx', amount: '1', recipient: 'unknown.eth' }, emptyMap, {
        ...noValidateCtx,
        contacts: []
      })
    ).toMatchObject({ kind: 'error', messageKey: 'commandAiEnsUnsupported', messageParams: { name: 'unknown.eth' } });

    expect(
      resolveDraftToAction({ action: 'send', assetQuery: 'USDCx', amount: '1', recipient: 'bad' }, emptyMap, {
        ...noValidateCtx,
        contacts: []
      })
    ).toEqual({ kind: 'error', messageKey: 'commandAiInvalidAddress', fallbackAction: 'send' });

    // Matching ENS contact falls through to detectAddressChain + fallback makeReviewId when randomUUID missing
    const origRandomUUID = crypto.randomUUID;
    Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: undefined });
    try {
      expect(
        resolveDraftToAction(
          { action: 'send', assetQuery: 'USDCx', amount: '1', recipient: 'vitalik.eth' },
          emptyMap,
          noValidateCtx
        )
      ).toMatchObject({ kind: 'handoff', handoff: { jumpToConfirm: true } });
    } finally {
      Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: origRandomUUID });
    }

    // Wrong-network error from validateAddress
    expect(
      resolveDraftToAction({ action: 'send', assetQuery: 'USDCx', amount: '1', recipient: 'mm1x' }, emptyMap, {
        ...baseCtx,
        validateAddress: () => ({ kind: 'wrong-network' })
      })
    ).toEqual({ kind: 'error', messageKey: 'commandAiWrongNetworkAddress', fallbackAction: 'send' });

    // Mainnet Ethereum default network + explicit bridge provider route
    const mainnetEth = resolveDraftToAction(
      {
        action: 'send',
        assetQuery: 'USDCx',
        amount: '1',
        recipient: VALID_EVM_ALICE_WORK,
        provider: 'epoch'
      },
      emptyMap,
      { ...baseCtx, networkName: 'mainnet' }
    );
    expect(mainnetEth).toMatchObject({
      kind: 'handoff',
      handoff: { draft: { bridgeNetwork: 'ethereum', bridgeRoute: 'epoch' } }
    });

    // Testnet Ethereum default + Solana near-intents route
    expect(
      resolveDraftToAction(
        { action: 'send', assetQuery: 'USDCx', amount: '1', recipient: VALID_EVM_ALICE_WORK },
        emptyMap,
        baseCtx
      )
    ).toMatchObject({ handoff: { draft: { bridgeNetwork: 'sepolia' } } });

    expect(
      resolveDraftToAction({ action: 'send', assetQuery: 'USDCx', amount: '1', recipient: 'sol-addr' }, emptyMap, {
        ...baseCtx,
        validateAddress: () => ({ kind: 'valid', chain: 'solana' })
      })
    ).toMatchObject({ handoff: { draft: { bridgeNetwork: 'solana', bridgeRoute: 'near-intents' } } });
  });

  it('covers bridge fallback catalog, swap empty/partner paths, earn withdraw/disambiguation, receive, carryForwardAmount, and compileOutputToResolution errors', () => {
    const baseCtx = createContext();

    // Bridge with no routes in the requested direction falls back to all bridgeRoutes
    const sendOnlyOut = resolveDraftToAction(
      { action: 'bridge', fromChain: 'miden', toChain: 'sepolia' },
      emptyMap,
      baseCtx
    );
    expect(sendOnlyOut).toMatchObject({ kind: 'clarifying', slot: 'route' });
    if (sendOnlyOut.kind !== 'clarifying') throw new Error(sendOnlyOut.kind);
    expect(sendOnlyOut.chips).toHaveLength(baseCtx.bridgeRoutes.length);

    // Swap with empty token catalog
    expect(resolveDraftToAction({ action: 'swap' }, emptyMap, { ...baseCtx, swapTokens: [] })).toEqual({
      kind: 'error',
      messageKey: 'commandAiSwapUnavailable',
      fallbackAction: 'swap'
    });

    // Swap auto-picks the single partner returned by getSwapPartners
    jest.mocked(getSwapPartners).mockReturnValueOnce([baseCtx.swapTokens[1]!]);
    expect(resolveDraftToAction({ action: 'swap', assetQuery: 'MIDEN', amount: '1' }, emptyMap, baseCtx)).toMatchObject(
      {
        kind: 'handoff',
        handoff: { action: 'swap', draft: { payTokenId: 'faucet-miden', receiveTokenId: 'faucet-usdcx' } }
      }
    );

    // Earn withdraw unavailable when no positions
    expect(resolveDraftToAction({ action: 'earn', earnOp: 'withdraw' }, emptyMap, baseCtx)).toEqual({
      kind: 'error',
      messageKey: 'commandAiEarnUnavailable',
      fallbackAction: 'earn'
    });

    // Earn withdraw with single position: no amount and with amount
    const earnCtx: OrchestratorWalletContext = {
      ...baseCtx,
      earnVaults: [
        { id: 'v1', name: 'Alpha USDCx', symbol: 'USDCx' },
        { id: 'v2', name: 'Beta ETH', symbol: 'ETH' }
      ],
      earnPositions: [{ id: 'p1', name: 'Pos USDCx', symbol: 'USDCx', collateralFaucetId: 'faucet-usdcx' }]
    };
    expect(resolveDraftToAction({ action: 'earn', earnOp: 'withdraw' }, emptyMap, earnCtx)).toMatchObject({
      kind: 'handoff',
      handoff: { action: 'earn', path: '/earn/positions/p1/withdraw', jumpToConfirm: false }
    });
    expect(resolveDraftToAction({ action: 'earn', earnOp: 'withdraw', amount: '5' }, emptyMap, earnCtx)).toMatchObject({
      kind: 'handoff',
      handoff: { action: 'earn', path: '/earn/positions/p1/withdraw/review?amount=5', jumpToConfirm: true }
    });

    // Earn deposit disambiguation, assetQuery single match, earnSubjectId match, and vault without collateralFaucetId
    expect(resolveDraftToAction({ action: 'earn', earnOp: 'deposit' }, emptyMap, earnCtx)).toMatchObject({
      kind: 'clarifying',
      slot: 'earn_subject',
      questionKey: 'commandAiChooseEarnVault'
    });
    expect(
      resolveDraftToAction({ action: 'earn', earnOp: 'deposit', assetQuery: 'Beta', amount: '1' }, emptyMap, earnCtx)
    ).toMatchObject({
      kind: 'handoff',
      handoff: { path: '/earn/vaults/v2/deposit', jumpToConfirm: false }
    });
    expect(
      resolveDraftToAction({ action: 'earn', earnOp: 'deposit', earnSubjectId: 'v1', amount: '2' }, emptyMap, earnCtx)
    ).toMatchObject({
      kind: 'handoff',
      handoff: { path: '/earn/vaults/v1/deposit', jumpToConfirm: false }
    });

    // Earn withdraw disambiguation with multiple positions
    expect(
      resolveDraftToAction({ action: 'earn', earnOp: 'withdraw' }, emptyMap, {
        ...earnCtx,
        earnPositions: [
          { id: 'p1', name: 'Pos 1', symbol: 'USDCx' },
          { id: 'p2', name: 'Pos 2', symbol: 'ETH' }
        ]
      })
    ).toMatchObject({
      kind: 'clarifying',
      slot: 'earn_subject',
      questionKey: 'commandAiChooseEarnPosition'
    });

    // Receive with matching balance sets faucetId
    expect(resolveDraftToAction({ action: 'receive', assetQuery: 'MIDEN' }, emptyMap, baseCtx)).toEqual({
      kind: 'handoff',
      handoff: { action: 'receive', path: '/receive', jumpToConfirm: false, draft: { faucetId: 'faucet-miden' } }
    });

    // carryForwardAmount with missing prevDraft, fiatUsdAmount, and empty prevDraft
    expect(carryForwardAmount({ action: 'swap', amountFromPrevious: true }, undefined)).toEqual({
      action: 'swap',
      amountFromPrevious: true
    });
    expect(
      carryForwardAmount({ action: 'swap', amountFromPrevious: true }, { action: 'bridge', fiatUsdAmount: '10' })
    ).toEqual({
      action: 'swap',
      fiatUsdAmount: '10'
    });
    expect(carryForwardAmount({ action: 'swap', amountFromPrevious: true }, { action: 'bridge' })).toEqual({
      action: 'swap'
    });

    // compileOutputToResolution error/provenance/patch_slots/query throws
    expect(
      compileOutputToResolution(
        { op: 'set_intent', ...noPatch, action: 'send', amount: { kind: 'exact_ref', ref: 'AMT_9' } },
        emptyMap,
        baseCtx
      )
    ).toEqual({ kind: 'error', messageKey: 'commandAiInvalidModelOutput' });

    expect(compileOutputToResolution({ op: 'patch_slots', patch: noPatch }, emptyMap, baseCtx)).toEqual({
      kind: 'error',
      messageKey: 'commandAiNoActiveDraft'
    });

    expect(() =>
      compileOutputToResolution(
        { op: 'query_ledger', query: { kind: 'recent' } } as unknown as AiCompilerOutput,
        emptyMap,
        baseCtx
      )
    ).toThrow('Use executeLocalLedgerQuery');
    expect(() =>
      compileOutputToResolution({ op: 'query_performance' } as unknown as AiCompilerOutput, emptyMap, baseCtx)
    ).toThrow('Use loadPerformance');
    expect(() =>
      compileOutputToResolution({ op: 'explain', topic: 'fees' } as unknown as AiCompilerOutput, emptyMap, baseCtx)
    ).toThrow('Render explanations separately');
  });
});
