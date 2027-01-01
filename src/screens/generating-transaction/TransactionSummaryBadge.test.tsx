import React from 'react';

import { readFileSync } from 'fs';
import { join } from 'path';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';

import {
  publishMockBridgeSnapshot,
  TEST_BRIDGE_CONFIG_SNAPSHOT,
  TEST_EARN_MARKET,
  TEST_MIDEN_USDC_FAUCET
} from 'lib/epoch/testing/bridge-config';
import { formatAmountDisplay } from 'lib/i18n/amount-display';
import { ITransaction } from 'lib/miden/db/types';
import { TEST_TOKEN_IETH, TEST_TOKEN_IMIDEN } from 'lib/miden/swap/testing/registry';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import {
  ArrowFill,
  TransactionSummaryBadge,
  arrowInkFor,
  earnMarketLabel,
  useTransactionSummaryBadgeContent
} from './TransactionSummaryBadge';

describe('earnMarketLabel', () => {
  // A realm with no accepted document: no vault is listed, so every market is named from its lender key.
  const UNLISTED: BridgeConfigSnapshot = { ...TEST_BRIDGE_CONFIG_SNAPSHOT, config: null };

  it("names a market the document lists by the vault's name, whatever the case of its uid", () => {
    expect(earnMarketLabel(TEST_BRIDGE_CONFIG_SNAPSHOT, TEST_EARN_MARKET.marketUid)).toBe('Dummy Lending USDC');
    expect(earnMarketLabel(TEST_BRIDGE_CONFIG_SNAPSHOT, TEST_EARN_MARKET.marketUid.toLowerCase())).toBe(
      'Dummy Lending USDC'
    );
    expect(earnMarketLabel(UNLISTED, TEST_EARN_MARKET.marketUid)).toBe('Dummy Lending');
  });

  it.each<[string, string | undefined]>([
    ['AAVE_V3:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 'Aave V3'],
    ['COMPOUND_V3_USDC:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 'Compound V3 USDC'],
    // A Morpho Blue key carries the 32-byte market id, which shows shortened so no label can spill out of a pill.
    [
      'MORPHO_BLUE_D7520AD198B497B6EB75BC690268F4597630DBC12E305E9D4105843BAB36E41D:8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
      'Morpho d752…6e41d'
    ],
    ['DUMMY_LENDING:11155111:0xabc', 'Dummy Lending'],
    ['NEW_LENDER:11155111:0xabc', 'NEW-LENDER'],
    [':11155111:0xabc', undefined]
  ])('names the market of %s, which no document lists, from its lender key', (marketUid, label) => {
    expect(earnMarketLabel(UNLISTED, marketUid)).toBe(label);
    expect(earnMarketLabel(TEST_BRIDGE_CONFIG_SNAPSHOT, marketUid)).toBe(label);
  });
});

// One `t` across renders, as react-i18next gives, so a memo keyed on it recomputes only when its other inputs move.
const mockT = (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key;
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockT })
}));

jest.mock('lib/miden/metadata', () => ({
  MIDEN_METADATA: { symbol: 'MIDEN', decimals: 6 },
  // Real values. A claim's secondary faucets are exactly the ones the wallet has
  // no metadata for, so the unresolved fallback is load-bearing here, not filler.
  DEFAULT_TOKEN_METADATA: { symbol: 'Unknown', decimals: 6, scaleIsUnknown: true }
}));

// The native faucet is the ONE unresolved faucet that may read MIDEN; every
// other must read Unknown. Drive it per-test rather than through the real
// module's process-lifetime memo cache.
let mockNativeAssetId: string | null = null;
let mockNativeMetadata = { symbol: 'MIDEN', decimals: 6 };

// The native id now arrives through `useMidenFaucetId`, which re-renders when
// discovery lands — the point of the change. Mocking the hook rather than the
// sync accessor is what lets a test distinguish "not known yet" from "not
// native", which the old accessor collapsed into the same `null`.
jest.mock('lib/miden-chain/native-asset', () => ({
  getNativeAssetIdSync: () => mockNativeAssetId,
  getNativeAssetMetadataSync: () => mockNativeMetadata
}));

jest.mock('app/hooks/useMidenFaucetId', () => ({
  __esModule: true,
  default: () => mockNativeAssetId
}));

jest.mock('lib/i18n/amount-display', () => {
  const actual = jest.requireActual<typeof import('lib/i18n/amount-display')>('lib/i18n/amount-display');
  return { ...actual, formatAmountDisplay: jest.fn(actual.formatAmountDisplay) };
});
const mockFormatAmount = jest.mocked(formatAmountDisplay);

const mockState = {
  assetsMetadata: {} as
    | Record<string, { symbol?: string; name?: string; decimals?: number; scaleIsUnknown?: boolean }>
    | undefined
};

jest.mock('lib/store', () => ({
  useWalletStore: (selector?: (state: typeof mockState) => unknown) => (selector ? selector(mockState) : mockState)
}));

// The Earn collateral the deposit fallback reads comes from the bridge config. The snapshot hook follows the runtime
// mock below, which the labels read.
let mockCollateral: { faucetId: string; symbol: string; decimals: number } | null = null;
jest.mock('lib/remote-config/use-feature-availability', () => {
  const { useSyncExternalStore } = jest.requireActual<typeof import('react')>('react');
  const runtime = jest.requireMock<typeof import('lib/remote-config/runtime')>('lib/remote-config/runtime');
  return {
    useBridgeConfigSnapshot: () => useSyncExternalStore(runtime.subscribeBridgeConfig, runtime.getBridgeConfigSnapshot)
  };
});
jest.mock('lib/remote-config/values', () => ({
  ...jest.requireActual<typeof import('lib/remote-config/values')>('lib/remote-config/values'),
  selectMidenUsdc: () => mockCollateral
}));

// This realm's bridge config: the real, unloaded one, or the loaded testnet one a case sets.
let mockBridgeSnapshot: BridgeConfigSnapshot | undefined;
jest.mock('lib/remote-config/runtime', () =>
  jest
    .requireActual<typeof import('lib/epoch/testing/bridge-config')>('lib/epoch/testing/bridge-config')
    .remoteConfigRuntimeMock(() => mockBridgeSnapshot)
);
// The wallet's own token labels are testnet-only; pin the network rather than lean on the build default.
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  getTestNetworkNameKey: () => 'testnet'
}));
afterEach(() => {
  mockBridgeSnapshot = undefined;
});

const baseTransaction = (overrides: Partial<ITransaction> = {}): ITransaction =>
  ({
    id: 'tx-1',
    type: 'send',
    accountId: 'acct',
    status: 0,
    initiatedAt: 0,
    displayIcon: 'SEND',
    ...overrides
  }) as ITransaction;

describe('TransactionSummaryBadge component', () => {
  beforeAll(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterAll(() => {
    delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  });

  const renderInto = async (element: React.ReactElement) => {
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => {
      root.render(element);
    });
    return { container, root };
  };

  it('keeps passive transaction summaries token-only without price conversion lines', async () => {
    const { container, root } = await renderInto(<TransactionSummaryBadge lhs="10 TST" rhs="mtst1apx...xclasaf0" />);
    expect(container.textContent).toBe('10 TSTmtst1apx...xclasaf0');
    expect(container.textContent).not.toMatch(/USD|\$|≈/);
    act(() => root.unmount());
  });

  it('renders the pill with both sides and an arrow when lhs and rhs are provided', async () => {
    const { container, root } = await renderInto(
      <TransactionSummaryBadge lhs="100 TST" rhs="mtst1a...uyph" className="mt-6" />
    );
    expect(container.textContent).toContain('100 TST');
    expect(container.textContent).toContain('mtst1a...uyph');
    // Arrow glyph is rendered.
    expect(container.querySelector('svg')).not.toBeNull();
    // Caller-provided className lands on the pill root.
    expect(container.querySelector('.mt-6')).not.toBeNull();
    act(() => root.unmount());
  });

  // The disc takes the ACTIVITY token rather than the brand action colour: the two are the same in
  // light, but the action colour flips to a pastel in dark (design-tokens.test.ts pins the resolved
  // value), and the arrow's ink comes from `arrowInkFor` either way.
  it.each<[ArrowFill | undefined, string]>([
    [undefined, 'var(--tx-sent)'],
    ['var(--tx-swap)', 'var(--tx-swap)']
  ])('fills the arrow circle in the activity token of its flow (%s)', async (fillForArrow, expected) => {
    const { container, root } = await renderInto(
      <TransactionSummaryBadge lhs="a" rhs="b" fillForArrow={fillForArrow} />
    );
    expect(container.querySelector('rect')?.style.fill).toBe(expected);
    act(() => root.unmount());
  });

  it.each<[ArrowFill, string]>([
    ['#BA839F', '#191919'],
    ['var(--action-swap)', 'var(--accent-swap-on)'],
    ['var(--tx-bridge)', '#ffffff']
  ])('strokes the arrow on a %s fill in the ink derived from it', async (fillForArrow, ink) => {
    const { container, root } = await renderInto(
      <TransactionSummaryBadge lhs="a" rhs="b" fillForArrow={fillForArrow} />
    );
    const strokes = Array.from(container.querySelectorAll('path')).map(path => path.getAttribute('stroke'));
    expect(strokes).toEqual([ink, ink]);
    act(() => root.unmount());
  });

  it.each([
    ['lhs null', null, 'rhs'],
    ['lhs undefined', undefined, 'rhs'],
    ['lhs false', false, 'rhs'],
    ['rhs null', 'lhs', null],
    ['rhs undefined', 'lhs', undefined],
    ['rhs false', 'lhs', false]
  ])('renders nothing when %s', async (_label, lhs, rhs) => {
    const { container, root } = await renderInto(
      <TransactionSummaryBadge lhs={lhs as React.ReactNode} rhs={rhs as React.ReactNode} />
    );
    expect(container.querySelector('svg')).toBeNull();
    expect(container.textContent).toBe('');
    act(() => root.unmount());
  });
});

describe('useTransactionSummaryBadgeContent', () => {
  beforeAll(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterAll(() => {
    delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  });

  beforeEach(() => {
    mockState.assetsMetadata = {};
    mockNativeAssetId = null;
    mockNativeMetadata = { symbol: 'MIDEN', decimals: 6 };
    mockCollateral = { faucetId: 'mtst1collateral', symbol: 'USDC', decimals: 6 };
  });

  const Probe: React.FC<{ tx?: ITransaction }> = ({ tx }) => {
    const content = useTransactionSummaryBadgeContent(tx);
    if (!content) return <div data-testid="out">UNDEFINED</div>;
    return (
      <div data-testid="out">
        <span data-testid="lhs">{content.lhs}</span>
        {/* The disc travels on `separator`/`fillForArrow`. A probe that forwards only lhs/rhs
            asserts the text and lets the colour drift back unobserved, which is how a retired
            hue survived in this file once already. */}
        <TransactionSummaryBadge
          lhs={content.lhs}
          rhs={content.rhs}
          separator={content.separator}
          fillForArrow={content.fillForArrow}
        />
      </div>
    );
  };

  const renderProbe = async (tx?: ITransaction) => {
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => {
      root.render(<Probe tx={tx} />);
    });
    return { container, root };
  };

  it('prefers Perps and Predictions deposit summaries over the NEAR Intents 1Click pill', async () => {
    const perps = await renderProbe(
      baseTransaction({
        type: 'bridged-send',
        amount: 50_000_000n,
        extraInputs: {
          provider: 'near-intents',
          oneClick: nearIntentsTracking,
          marketDeposit: {
            venue: 'perps',
            transferId: 'perps-1',
            burnerIndex: 0,
            burnerAddress: '0x1111111111111111111111111111111111111111',
            rail: 'near-intents',
            amountUsd: '50'
          }
        }
      })
    );
    expect(perps.container.querySelector('[data-testid="lhs"]')?.textContent).toBe('50 USDCx');
    expect(perps.container.textContent).toContain('Perps');
    expect(perps.container.textContent).not.toContain('1600 USDC');
    expect(perps.container.querySelector('rect')?.style.fill).toBe('var(--accent-perps)');
    act(() => perps.root.unmount());

    const preds = await renderProbe(
      baseTransaction({
        type: 'bridged-send',
        amount: 25_000_000n,
        extraInputs: {
          provider: 'usdcx',
          oneClick: nearIntentsTracking,
          marketDeposit: {
            venue: 'predictions',
            transferId: 'pred-1',
            burnerIndex: 0,
            burnerAddress: '0x2222222222222222222222222222222222222222',
            rail: 'usdcx-cctp',
            amountUsd: '25'
          }
        }
      })
    );
    expect(preds.container.querySelector('[data-testid="lhs"]')?.textContent).toBe('25 USDCx');
    expect(preds.container.textContent).toContain('Predictions');
    expect(preds.container.querySelector('rect')?.style.fill).toBe('var(--accent-predictions)');
    act(() => preds.root.unmount());

    mockFormatAmount.mockClear();
    const grouped = await renderProbe(
      baseTransaction({
        type: 'bridged-send',
        amount: 1_000_500_000n,
        extraInputs: {
          provider: 'near-intents',
          marketDeposit: {
            venue: 'perps',
            transferId: 'perps-grouped',
            burnerIndex: 0,
            burnerAddress: '0x1111111111111111111111111111111111111111',
            rail: 'near-intents',
            amountUsd: '1000.5'
          }
        }
      })
    );
    expect(grouped.container.querySelector('[data-testid="lhs"]')?.textContent).toBe('1,000.5 USDCx');
    expect(mockFormatAmount).toHaveBeenCalledWith('1000.5', expect.objectContaining({ formatting: 'exact' }));
    act(() => grouped.root.unmount());
  });

  it('returns undefined when there is no transaction', async () => {
    const { container, root } = await renderProbe(undefined);
    expect(container.textContent).toContain('UNDEFINED');
    act(() => root.unmount());
  });

  it('returns undefined for a transaction type with no variant', async () => {
    const { container, root } = await renderProbe(baseTransaction({ type: 'execute' }));
    expect(container.textContent).toContain('UNDEFINED');
    act(() => root.unmount());
  });

  it('builds "{amount} {symbol} -> Accepted" for a consume with an amount', async () => {
    mockState.assetsMetadata = { 'faucet-1': { symbol: 'TST', decimals: 6 } };
    const { container, root } = await renderProbe(
      baseTransaction({ type: 'consume', amount: 7n, faucetId: 'faucet-1' })
    );
    expect(container.querySelector('[data-testid="lhs"]')?.textContent).toBe('0.000007 TST');
    // The accept wording SendSuccess shows for the same transaction, not "Consumed".
    expect(container.textContent).toContain('Accepted');
    expect(container.textContent).not.toContain('Consumed');
    act(() => root.unmount());
  });

  it('scales and names a native claim from chain metadata before a stale MIDEN store row', async () => {
    mockNativeAssetId = 'faucet-native';
    mockNativeMetadata = { symbol: 'USDCX', decimals: 8 };
    mockState.assetsMetadata = { 'faucet-native': { symbol: 'MIDEN', decimals: 6 } };

    const { container, root } = await renderProbe(
      baseTransaction({ type: 'consume', amount: 100_000_000n, faucetId: 'faucet-native' })
    );
    expect(container.querySelector('[data-testid="lhs"]')?.textContent).toBe('1 USDCX');
    act(() => root.unmount());
  });

  it('paints the consume disc in the received activity token', async () => {
    mockState.assetsMetadata = { 'faucet-1': { symbol: 'TST', decimals: 6 } };
    const { container, root } = await renderProbe(
      baseTransaction({ type: 'consume', amount: 7n, faucetId: 'faucet-1' })
    );
    expect(container.querySelector('rect')?.style.fill).toBe('var(--tx-received)');
    act(() => root.unmount());
  });

  it('says what goes to a loan, in the Borrow colour and with no address', async () => {
    mockState.assetsMetadata = { 'faucet-eth': { symbol: 'ETH', decimals: 6 } };
    const { container, root } = await renderProbe(
      baseTransaction({
        type: 'bridged-send',
        amount: 500_000n,
        faucetId: 'faucet-eth',
        extraInputs: {
          provider: 'epoch',
          destinationAddress: '0x1111111111111111111111111111111111111111',
          destinationNetwork: 8453,
          borrow: { loanId: 'account:0', operationId: 'operation', kind: 'open' }
        }
      })
    );
    expect(container.querySelector('[data-testid="lhs"]')?.textContent).toBe('0.5 ETH');
    expect(container.textContent).toMatch(/borrowLoan|Loan/);
    expect(container.textContent).not.toContain('0x1111');
    expect(container.querySelector('rect')?.style.fill).toBe('var(--tx-borrow)');
    act(() => root.unmount());
  });

  it('paints the earn-deposit disc in the earn activity token', async () => {
    const { container, root } = await renderProbe(
      baseTransaction({
        type: 'earn-deposit',
        amount: 750n,
        faucetId: 'mtst1collateral',
        extraInputs: { marketUid: 'DUMMY_LENDING:11155111:0xabc' }
      })
    );
    expect(container.querySelector('rect')?.style.fill).toBe('var(--tx-earn)');
    act(() => root.unmount());
  });

  // The arrow sits directly under the transaction's own icon on the detail page, so it takes
  // that icon's colour. A claim from another account is the received green; a faucet mint is
  // the dusty rose `TransactionIcon` gives it, which the Receive action green used to contradict
  // on the very same screen.
  it("paints an ordinary claim's arrow with the received green", async () => {
    mockState.assetsMetadata = { 'faucet-1': { symbol: 'TST', decimals: 6 } };
    const { container, root } = await renderProbe(
      baseTransaction({ type: 'consume', amount: 7n, faucetId: 'faucet-1', secondaryAccountId: 'someone-else' })
    );
    expect(container.querySelector('rect')?.style.fill).toBe('var(--tx-received)');
    act(() => root.unmount());
  });

  it("paints a faucet mint's arrow with the faucet rose its icon carries", async () => {
    mockNativeAssetId = 'faucet-native';
    mockState.assetsMetadata = { 'faucet-native': { symbol: 'MIDEN', decimals: 6 } };
    const { container, root } = await renderProbe(
      baseTransaction({
        type: 'consume',
        amount: 7n,
        faucetId: 'faucet-native',
        // The faucet minted it and sent it to itself's owner: sender IS the faucet.
        secondaryAccountId: 'faucet-native'
      })
    );
    expect(container.querySelector('rect')?.style.fill).toBe('#BA839F');
    act(() => root.unmount());
  });

  it("paints a bridge-in claim's arrow with the bridge slate its Activity row wears", async () => {
    mockState.assetsMetadata = { 'faucet-1': { symbol: 'TST', decimals: 6 } };
    const { container, root } = await renderProbe(
      baseTransaction({
        type: 'consume',
        amount: 7n,
        faucetId: 'faucet-1',
        secondaryAccountId: 'bridge',
        extraInputs: { bridgeIn: { provider: 'agglayer' } }
      })
    );
    expect(container.querySelector('rect')?.style.fill).toBe('var(--tx-bridge)');
    act(() => root.unmount());
  });

  // Before discovery lands the wallet cannot tell a faucet mint from any other claim, so it
  // reads as the ordinary one rather than guessing the rose.
  it('leaves a claim green while the native faucet id is still unknown', async () => {
    mockNativeAssetId = null;
    const { container, root } = await renderProbe(
      baseTransaction({
        type: 'consume',
        amount: 7n,
        faucetId: 'faucet-native',
        secondaryAccountId: 'faucet-native'
      })
    );
    expect(container.querySelector('rect')?.style.fill).toBe('var(--tx-received)');
    act(() => root.unmount());
  });

  it('returns undefined for a consume without an amount', async () => {
    const { container, root } = await renderProbe(baseTransaction({ type: 'consume' }));
    expect(container.textContent).toContain('UNDEFINED');
    act(() => root.unmount());
  });

  // A "Claim All" sweeps up every claimable note, so a batch spanning faucets is
  // the normal case, not an edge one. Listing only `assetTotals[0]` understates
  // what arrived — the row would say "20 AAA" for a claim that also brought 10 B.
  it('lists every faucet of a batch claim, not just the row faucet', async () => {
    // Decimals deliberately NOT 6, so they differ from the Unknown fallback's:
    // with both at 6 the two assertions below cannot tell the two scales apart.
    mockState.assetsMetadata = { 'faucet-a': { symbol: 'AAA', decimals: 2 } };
    mockFormatAmount.mockClear();
    const { container, root } = await renderProbe(
      baseTransaction({
        type: 'consume',
        amount: 20n,
        faucetId: 'faucet-a',
        assetTotals: [
          { faucetId: 'faucet-a', amount: 20n },
          { faucetId: 'faucet-b', amount: 10n }
        ]
      })
    );

    // Secondary faucet has no metadata (the wallet has never held it) → Unknown,
    // NOT MIDEN: naming a foreign token after the native one misstates the asset.
    // And it gets NO number: with no decimals there is no honest scale, and the
    // unknown-token fallback's 6 would render an 18-decimal token 10^12 too large.
    expect(container.querySelector('[data-testid="lhs"]')?.textContent).toBe('0.2 AAA, Unknown');
    // The resolved asset uses its own scale.
    expect(mockFormatAmount).toHaveBeenCalledWith(20n, expect.objectContaining({ decimals: 2 }));
    // The unresolved one is never formatted at all — the guessed scale is the bug.
    expect(mockFormatAmount).not.toHaveBeenCalledWith(10n, expect.objectContaining({ decimals: 6 }));
    act(() => root.unmount());
  });

  // The native id is discovered asynchronously and is `null` on a cold render.
  // Reading it through the synchronous accessor meant a claim of the NATIVE
  // asset was labelled Unknown and stayed that way for the life of the screen,
  // while the activity row for the same claim — which awaits the id — said
  // MIDEN. Sourcing it from the hook re-renders when discovery lands.
  it('recovers the MIDEN label once the native faucet id is discovered', async () => {
    mockNativeAssetId = null;
    const claim = baseTransaction({
      type: 'consume',
      amount: 4n,
      faucetId: 'faucet-native',
      assetTotals: [{ faucetId: 'faucet-native', amount: 4n }]
    });

    // Before discovery this faucet is indistinguishable from a token the wallet
    // has never held, so it is Unknown and — having no decimals — unquantified.
    const cold = await renderProbe(claim);
    expect(cold.container.querySelector('[data-testid="lhs"]')?.textContent).toBe('Unknown');
    act(() => cold.root.unmount());

    mockNativeAssetId = 'faucet-native';

    const warm = await renderProbe(claim);
    expect(warm.container.querySelector('[data-testid="lhs"]')?.textContent).toBe('0.000004 MIDEN');
    act(() => warm.root.unmount());
  });

  it('labels an unresolved faucet MIDEN only when it IS the native faucet', async () => {
    mockNativeAssetId = 'faucet-native';
    const { container, root } = await renderProbe(
      baseTransaction({
        type: 'consume',
        amount: 4n,
        faucetId: 'faucet-native',
        assetTotals: [
          { faucetId: 'faucet-native', amount: 4n },
          { faucetId: 'faucet-b', amount: 6n }
        ]
      })
    );

    // MIDEN keeps its amount (its decimals are known); the unresolved faucet
    // is named but not quantified.
    expect(container.querySelector('[data-testid="lhs"]')?.textContent).toBe('0.000004 MIDEN, Unknown');
    act(() => root.unmount());
  });

  // Legacy rows predate `assetTotals`; they must still summarise from the scalar
  // pair rather than silently losing their pill.
  it('falls back to the scalar amount/faucet for a legacy consume row', async () => {
    mockState.assetsMetadata = { 'faucet-1': { symbol: 'TST', decimals: 6 } };
    const { container, root } = await renderProbe(
      baseTransaction({ type: 'consume', amount: 7n, faucetId: 'faucet-1', assetTotals: [] })
    );
    expect(container.querySelector('[data-testid="lhs"]')?.textContent).toBe('0.000007 TST');
    act(() => root.unmount());
  });

  // `ConsumeTransaction` produces exactly this row for a note with no faucet id:
  // a headline amount, no `assetTotals` (see `db/types.test.ts`). Summarising it
  // needs a token name, and the only one available would be the native symbol —
  // so it renders nothing rather than claiming an unidentified asset is MIDEN.
  it('renders no summary for a claim whose asset cannot be attributed to a faucet', async () => {
    const { container, root } = await renderProbe(
      baseTransaction({ type: 'consume', amount: 4n, faucetId: '', assetTotals: undefined })
    );

    expect(container.querySelector('[data-testid="lhs"]')).toBeNull();
    act(() => root.unmount());
  });

  it('builds content from faucet metadata, amount and recipient for a send', async () => {
    mockState.assetsMetadata = { 'faucet-1': { symbol: 'TST', decimals: 6 } };
    const { container, root } = await renderProbe(
      baseTransaction({ amount: 5000000n, faucetId: 'faucet-1', secondaryAccountId: 'mtst1aprecipient_addr1234' })
    );
    expect(container.querySelector('[data-testid="lhs"]')?.textContent).toBe('5 TST');
    expect(container.textContent).not.toContain('UNDEFINED');
    act(() => root.unmount());
  });

  const nearIntentsTracking = {
    direction: 'miden-to-evm',
    phase: 'processing',
    quote: { quote: { amountIn: '962490256881558', amountOut: '1600000000' } },
    config: { serviceUrl: 'https://one-click.example', midenAssets: [], chains: [] },
    originAsset: { assetId: 'miden-eth', blockchain: 'miden', symbol: 'ETH', decimals: 18, faucetId: 'faucet-eth' },
    destinationAsset: { assetId: 'sol-usdc', blockchain: 'sol', symbol: 'USDC', decimals: 6 }
  };

  it.each<[string, Partial<ITransaction>]>([
    [
      'bridged-send',
      { type: 'bridged-send', extraInputs: { provider: 'near-intents', oneClick: nearIntentsTracking } }
    ],
    ['send', { type: 'send', extraInputs: { oneClick: nearIntentsTracking } }]
  ])('names both sides of a NEAR Intents %s row from its own quote', async (_shape, row) => {
    // The wallet has no metadata for the faucet yet: the pill must not read "Unknown".
    mockState.assetsMetadata = {};
    const { container, root } = await renderProbe(
      baseTransaction({ amount: 962490256881558n, faucetId: 'faucet-eth', secondaryAccountId: 'mm1deposit', ...row })
    );

    // Rounded down to 6 decimal places, never the 18 that the token has.
    expect(container.querySelector('[data-testid="lhs"]')?.textContent).toBe('0.000962 ETH');
    expect(container.textContent).toContain('1600 USDC');
    expect(container.textContent).not.toContain('Unknown');
    expect(container.textContent).not.toContain('mm1deposit');
    expect(container.querySelector('rect')?.style.fill).toBe('var(--tx-bridge)');
    act(() => root.unmount());
  });

  it('names a claim and a send of the testnet bridge faucet by its label', async () => {
    mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
    mockState.assetsMetadata = { [TEST_MIDEN_USDC_FAUCET]: { symbol: 'USDC', decimals: 6 } };

    const claim = await renderProbe(baseTransaction({ type: 'consume', amount: 7n, faucetId: TEST_MIDEN_USDC_FAUCET }));
    expect(claim.container.querySelector('[data-testid="lhs"]')?.textContent).toBe('0.000007 Test Epoch USDC');
    act(() => claim.root.unmount());

    const send = await renderProbe(
      baseTransaction({ amount: 5n, faucetId: TEST_MIDEN_USDC_FAUCET, secondaryAccountId: 'mtst1aprecipient_addr1234' })
    );
    expect(send.container.querySelector('[data-testid="lhs"]')?.textContent).toBe('0.000005 Test Epoch USDC');
    act(() => send.root.unmount());
  });

  it('renames a send of the bridge faucet by its label once the bridge config publishes', async () => {
    mockState.assetsMetadata = { [TEST_MIDEN_USDC_FAUCET]: { symbol: 'USDC', decimals: 6 } };
    const { container, root } = await renderProbe(
      baseTransaction({ amount: 5n, faucetId: TEST_MIDEN_USDC_FAUCET, secondaryAccountId: 'mtst1aprecipient_addr1234' })
    );
    expect(container.querySelector('[data-testid="lhs"]')?.textContent).toBe('0.000005 USDC');

    act(() => {
      mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
      publishMockBridgeSnapshot();
    });

    expect(container.querySelector('[data-testid="lhs"]')?.textContent).toBe('0.000005 Test Epoch USDC');
    act(() => root.unmount());
  });

  it('names the registry iETH side of a swap "Test iETH" on either side (#477)', async () => {
    // The document lists IETH at the faucet the rows name.
    mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
    const requested = await renderProbe(
      baseTransaction({
        type: 'swap',
        amount: 5n,
        faucetId: TEST_TOKEN_IMIDEN.faucetId,
        extraInputs: { requestedFaucetId: TEST_TOKEN_IETH.faucetId, requestedAmount: 3n }
      })
    );
    expect(requested.container.textContent).toContain('Test iETH');
    expect(requested.container.querySelector('[data-testid="lhs"]')?.textContent).not.toContain('Test iETH');
    act(() => requested.root.unmount());

    const offered = await renderProbe(
      baseTransaction({
        type: 'swap',
        amount: 5n,
        faucetId: TEST_TOKEN_IETH.faucetId,
        extraInputs: { requestedFaucetId: TEST_TOKEN_IMIDEN.faucetId, requestedAmount: 3n }
      })
    );
    expect(offered.container.querySelector('[data-testid="lhs"]')?.textContent).toContain('Test iETH');
    act(() => offered.root.unmount());
  });

  it('keeps an Earn deposit of the bridge faucet on its symbol, as the Earn screens around it do', async () => {
    mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
    mockState.assetsMetadata = { [TEST_MIDEN_USDC_FAUCET]: { symbol: 'USDC', decimals: 6 } };

    const { container, root } = await renderProbe(
      baseTransaction({
        type: 'earn-deposit',
        amount: 750n,
        faucetId: TEST_MIDEN_USDC_FAUCET,
        extraInputs: { marketUid: 'DUMMY_LENDING:11155111:0xabc' }
      })
    );
    expect(container.querySelector('[data-testid="lhs"]')?.textContent).toBe('0.00075 USDC');
    act(() => root.unmount());
  });

  it('withholds quantity while the native identity is still unresolved', async () => {
    const { container, root } = await renderProbe(
      baseTransaction({ amount: 42n, secondaryAccountId: 'mtst1aprecipient_addr1234' })
    );
    expect(container.querySelector('[data-testid="lhs"]')?.textContent).toBe('USDCX');
    expect(container.querySelector('[data-testid="lhs"]')?.textContent).not.toContain('42');
    act(() => root.unmount());
  });

  it('returns undefined when the send has no amount', async () => {
    const { container, root } = await renderProbe(baseTransaction({ secondaryAccountId: 'mtst1aprecipient_addr1234' }));
    expect(container.textContent).toContain('UNDEFINED');
    act(() => root.unmount());
  });

  it('returns undefined when the send has no recipient', async () => {
    const { container, root } = await renderProbe(baseTransaction({ amount: 5n }));
    expect(container.textContent).toContain('UNDEFINED');
    act(() => root.unmount());
  });

  it('builds an earn-deposit summary with the market label and USDC fallback', async () => {
    const { container, root } = await renderProbe(
      baseTransaction({
        type: 'earn-deposit',
        amount: 750n,
        faucetId: 'mtst1collateral',
        extraInputs: { marketUid: 'DUMMY_LENDING:11155111:0xabc' }
      })
    );
    // lhs = "{amount} {symbol}" with the USDC fallback symbol.
    expect(container.querySelector('[data-testid="lhs"]')?.textContent).toBe('0.00075 USDC');
    // rhs = the lender family's display name derived from the marketUid lender key.
    expect(container.textContent).toContain('Dummy Lending');
    expect(container.textContent).not.toContain('UNDEFINED');
    act(() => root.unmount());
  });

  it('uses faucet metadata and an unknown lender key for an earn-deposit summary', async () => {
    mockState.assetsMetadata = { 'earn-faucet': { symbol: 'mUSDC', decimals: 4 } };
    const { container, root } = await renderProbe(
      baseTransaction({
        type: 'earn-deposit',
        amount: 125_000n,
        faucetId: 'earn-faucet',
        extraInputs: { marketUid: 'NEW_LENDER:11155111:0xabc' }
      })
    );

    expect(container.querySelector('[data-testid="lhs"]')?.textContent).toBe('12.5 mUSDC');
    expect(container.textContent).toContain('NEW-LENDER');
    act(() => root.unmount());
  });

  it('withholds the summary of a deposit whose faucet the config does not name', async () => {
    const { container, root } = await renderProbe(
      baseTransaction({
        type: 'earn-deposit',
        amount: 750n,
        faucetId: 'mtst1other',
        extraInputs: { marketUid: 'DUMMY_LENDING:11155111:0xabc' }
      })
    );
    expect(container.textContent).toContain('UNDEFINED');
    act(() => root.unmount());
  });

  it("scales a deposit without metadata by the configured collateral's decimals", async () => {
    mockCollateral = { faucetId: 'mtst1collateral', symbol: 'tUSDC', decimals: 2 };
    const { container, root } = await renderProbe(
      baseTransaction({
        type: 'earn-deposit',
        amount: 750n,
        faucetId: 'mtst1collateral',
        extraInputs: { marketUid: 'DUMMY_LENDING:11155111:0xabc' }
      })
    );
    expect(mockFormatAmount).toHaveBeenCalledWith(750n, expect.objectContaining({ decimals: 2 }));
    expect(container.querySelector('[data-testid="lhs"]')?.textContent).toBe('7.5 tUSDC');
    act(() => root.unmount());
  });

  // The unknown-token placeholder is not this faucet's scale. As the deposit receipt does, the
  // collateral the config names stands in, and without it the token and market are named alone.
  const placeholder = { symbol: 'Unknown', name: 'Unknown', decimals: 6, scaleIsUnknown: true };

  it("scales a deposit whose metadata is the placeholder by the configured collateral's decimals", async () => {
    mockFormatAmount.mockClear();
    mockCollateral = { faucetId: 'mtst1collateral', symbol: 'tUSDC', decimals: 2 };
    mockState.assetsMetadata = { mtst1collateral: placeholder };
    const { container, root } = await renderProbe(
      baseTransaction({
        type: 'earn-deposit',
        amount: 750n,
        faucetId: 'mtst1collateral',
        extraInputs: { marketUid: 'DUMMY_LENDING:11155111:0xabc' }
      })
    );
    expect(mockFormatAmount).toHaveBeenCalledWith(750n, expect.objectContaining({ decimals: 2 }));
    expect(mockFormatAmount).not.toHaveBeenCalledWith(750n, expect.objectContaining({ decimals: 6 }));
    expect(container.querySelector('[data-testid="lhs"]')?.textContent).toBe('7.5 tUSDC');
    act(() => root.unmount());
  });

  it('names the token and the market, and no amount, for a placeholder deposit the config does not name', async () => {
    mockFormatAmount.mockClear();
    mockState.assetsMetadata = { mtst1other: placeholder };
    const { container, root } = await renderProbe(
      baseTransaction({
        type: 'earn-deposit',
        amount: 750n,
        faucetId: 'mtst1other',
        extraInputs: { marketUid: 'DUMMY_LENDING:11155111:0xabc' }
      })
    );
    expect(container.querySelector('[data-testid="lhs"]')?.textContent).toBe('Unknown');
    expect(container.textContent).toContain('Dummy Lending');
    expect(mockFormatAmount).not.toHaveBeenCalled();
    act(() => root.unmount());
  });

  it('returns undefined for an earn-deposit with no marketUid', async () => {
    const { container, root } = await renderProbe(baseTransaction({ type: 'earn-deposit', amount: 750n }));
    expect(container.textContent).toContain('UNDEFINED');
    act(() => root.unmount());
  });

  // An empty store does not make a foreign faucet native. Naming it MIDEN would
  // also scale it by MIDEN's 6 decimals, which is the invented number this
  // whole path exists to avoid — so the asset is named and left unquantified.
  it('tolerates an undefined assetsMetadata store slice', async () => {
    mockState.assetsMetadata = undefined;
    const { container, root } = await renderProbe(
      baseTransaction({ amount: 8n, faucetId: 'faucet-x', secondaryAccountId: 'mtst1aprecipient_addr1234' })
    );
    expect(container.querySelector('[data-testid="lhs"]')?.textContent).toBe('Unknown');
    act(() => root.unmount());
  });

  // The native faucet is the one case an empty store must NOT withhold: MIDEN's
  // scale is fixed, so the amount stays.
  it('still quantifies the native faucet when the store slice is undefined', async () => {
    mockState.assetsMetadata = undefined;
    mockNativeAssetId = 'faucet-native';
    const { container, root } = await renderProbe(
      baseTransaction({ amount: 8n, faucetId: 'faucet-native', secondaryAccountId: 'mtst1aprecipient_addr1234' })
    );
    expect(container.querySelector('[data-testid="lhs"]')?.textContent).toBe('0.000008 MIDEN');
    act(() => root.unmount());
  });

  it('builds "{name} · {price} USDCX" for a register-name row', async () => {
    const { container, root } = await renderProbe(
      baseTransaction({
        type: 'register-name',
        amount: 20000000n,
        faucetId: 'faucet-miden',
        secondaryAccountId: 'mtst1registry',
        extraInputs: { label: 'alice', phase: 'requested' }
      })
    );
    expect(container.querySelector('[data-testid="lhs"]')?.textContent).toBe('alice.miden');
    expect(container.textContent).toContain('·');
    expect(container.textContent).toContain('20 USDCX');
    expect(mockFormatAmount).toHaveBeenLastCalledWith(20000000n, { decimals: 6, rounding: 'down' });
    act(() => root.unmount());
  });

  it('returns undefined for a register-name row with no label', async () => {
    const { container, root } = await renderProbe(
      baseTransaction({ type: 'register-name', amount: 20000000n, faucetId: 'faucet-miden' })
    );
    expect(container.textContent).toContain('UNDEFINED');
    act(() => root.unmount());
  });
});

// The activity hues live in main.css, are mirrored in TRANSACTION_COLORS, and were mirrored a
// THIRD time as literals in this file - which is why the badge kept painting the retired send and
// swap colours after the tokens moved, under white arrow strokes that owe WCAG 1.4.11's 3:1.
//
// The drift guard in transactionUtils.test.ts cannot catch that: it compares TRANSACTION_COLORS
// against main.css and never opens this file. So the guard belongs here, and it is a source
// assertion for the same reason the network-banner registry is one - the fills are attributes on
// an inline SVG, and jsdom does not resolve `var()` in an attribute, so a render assertion would
// only ever read the literal string back.
describe('the badge paints no activity hue of its own', () => {
  const source = readFileSync(join(__dirname, 'TransactionSummaryBadge.tsx'), 'utf8');

  it('takes the send arrow from the activity token', () => {
    expect(source).toContain("style={{ fill: fill ?? 'var(--tx-sent)' }}");
  });

  it('takes the swap arrow from the CSS token, which has no JS mirror to import', () => {
    expect(source).toContain("fillForArrow: 'var(--tx-swap)'");
  });

  // Hex colours live in one place: ARROW_INK, whose hex keys are the fill spellings a caller can pass
  // (TRANSACTION_COLORS' and main.css's lowercase faucet rose) and whose values are fixed arrow inks.
  // Anywhere else a hex is a mirrored hue, retired or current, in any case and any CSS length. Comments
  // are dropped first, since an issue cited as #1074 reads as a hex; the lookbehind keeps a URL's `//`.
  const HEX = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b/gi;
  const hexIn = (text: string) => text.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm, '').match(HEX) ?? [];
  const start = source.indexOf('export const ARROW_INK = {');
  const end = source.indexOf('} as const satisfies', start);
  const table = start === -1 || end === -1 ? '' : source.slice(start, end);

  it('holds no hex colour outside the arrow-ink table', () => {
    expect(table).not.toBe('');
    expect(hexIn(source.replace(table, ''))).toEqual([]);
  });

  it('reads a hex in code, and not an issue cited in a comment', () => {
    const fixture = [
      '// see #1074',
      '/** (#775) */',
      "const ink = '#91acc1'; // #1234",
      "const ns = 'http://www.w3.org/2000/svg', hue = '#abc';",
      "const id = '#12345';"
    ].join('\n');
    expect(hexIn(fixture)).toEqual(['#91acc1', '#abc']);
  });

  it('keeps only the allowed fill spellings and inks in the arrow-ink table', () => {
    expect([...new Set(hexIn(table))].sort()).toEqual(['#191919', '#BA839F', '#ba839f', '#ffffff'].sort());
  });
});

// C-24: the two spellings F-054 named as unrecognised - the faucet rose's var() form and the
// accent alias a swap badge can be given - must map to a real ink, not the white fallback.
describe('arrowInkFor', () => {
  it('reads the faucet rose var() as the same ink as its hex spelling', () => {
    expect(arrowInkFor('var(--tx-faucet)')).toBe('#191919');
  });

  it("reads the swap accent alias as the swap flow's on-colour", () => {
    expect(arrowInkFor('var(--accent-swap)')).toBe('var(--accent-swap-on)');
  });

  it('reads the faucet rose in the exact spelling TRANSACTION_COLORS uses', () => {
    expect(arrowInkFor('#BA839F')).toBe('#191919');
  });

  it('refuses at compile time a fill that has no ink', () => {
    // @ts-expect-error - a fill with no ARROW_INK entry is not an ArrowFill, so yarn ts fails if the prop accepts it
    const badge = <TransactionSummaryBadge lhs="a" rhs="b" fillForArrow="var(--unknown)" />;
    expect(badge.props.fillForArrow).toBe('var(--unknown)');
  });
});
