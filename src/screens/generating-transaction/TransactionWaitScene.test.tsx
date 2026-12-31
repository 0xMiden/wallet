import React from 'react';

import { render, screen } from '@testing-library/react';

import { cancelSpring, playBreadWait, playSpring } from 'lib/animation';
import { type ITransaction, ITransactionStatus } from 'lib/miden/db/types';

import { TransactionHeroSlot } from './TransactionWaitScene';

let mockReduceMotion = false;
const mockStop = jest.fn();

jest.mock('framer-motion', () => ({
  ...jest.requireActual('framer-motion'),
  useReducedMotion: () => mockReduceMotion
}));
jest.mock('lib/animation', () => ({
  ...jest.requireActual('lib/animation'),
  cancelSpring: jest.fn(),
  playBreadWait: jest.fn(() => mockStop),
  playSpring: jest.fn()
}));
jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values: Record<string, string | number> = {}) => [key, ...Object.values(values)].join(' ')
  })
}));
jest.mock('app/hooks/useMidenFaucetId', () => ({ __esModule: true, default: () => 'native' }));
jest.mock('lib/remote-config/use-feature-availability', () => ({ useBridgeConfigSnapshot: () => ({}) }));
jest.mock('lib/remote-config/token-labels', () => ({
  midenTokenLabel: (_snapshot: object, _faucetId: string, symbol: string) => symbol
}));
jest.mock('lib/store', () => ({
  useWalletStore: (select: (state: object) => object) => select({ assetsMetadata: {} })
}));
jest.mock('./TransactionSummaryBadge', () => ({
  formatConsumeAssetParts: (_config: object, tx: { faucetId?: string }) => (tx.faucetId ? ['5 USDCx'] : []),
  resolveSwapAsset: (faucetId: string) =>
    faucetId === 'unknown-scale' ? { symbol: 'NEW' } : { symbol: 'USDCx', decimals: 6 }
}));

const tx = (overrides: Partial<ITransaction>): ITransaction => ({
  id: 'ahead',
  type: 'consume',
  accountId: 'account-a',
  status: ITransactionStatus.GeneratingTransaction,
  initiatedAt: 1,
  displayIcon: 'RECEIVE',
  amount: 5_000_000n,
  faucetId: 'usdcx',
  ...overrides
});

beforeEach(() => {
  mockReduceMotion = false;
  jest.clearAllMocks();
});

it.each([
  ['one note', tx({ noteIds: ['a'] }), 'aheadClaimingNote 5 USDCx'],
  ['several notes', tx({ noteIds: ['a', 'b'] }), 'aheadClaimingNotes 5 USDCx 2'],
  ['a claim with no known amount', tx({ faucetId: undefined }), 'aheadClaimStep'],
  ['a send', tx({ type: 'send' }), 'aheadSending 5 USDCx'],
  ['a swap', tx({ type: 'swap' }), 'aheadSwapping 5 USDCx'],
  ['a send of a token with an unknown scale', tx({ type: 'send', faucetId: 'unknown-scale' }), 'aheadSending NEW'],
  ['a send with no amount', tx({ type: 'send', amount: undefined }), 'aheadOther'],
  ['a swap with no amount', tx({ type: 'swap', amount: undefined }), 'aheadOther'],
  ['another type', tx({ type: 'execute' }), 'aheadOther'],
  ['a transaction the wallet cannot name', undefined, 'aheadOther']
])('says what runs first: %s', (_name, ahead, caption) => {
  render(<TransactionHeroSlot wait={{ ahead }} />);
  expect(screen.getByTestId('transaction-wait').textContent).toBe(caption);
});

it.each(['send', 'bridged-send'] as const)(
  'uses the saved quote for a NEAR Intents %s row even without faucet metadata',
  type => {
    const ahead = tx({
      type,
      faucetId: 'unknown-scale',
      amount: 1n,
      extraInputs: {
        ...(type === 'bridged-send' ? { provider: 'near-intents' } : {}),
        oneClick: {
          direction: 'miden-to-evm',
          originAsset: { symbol: 'USDC', decimals: 6 },
          destinationAsset: { symbol: 'ETH', decimals: 18 },
          quote: { quote: { amountIn: '2500000', amountOut: '1000', minAmountOut: '900' } }
        }
      } as ITransaction['extraInputs']
    });
    render(<TransactionHeroSlot wait={{ ahead }} />);
    expect(screen.getByTestId('transaction-wait').textContent).toBe('aheadSending 2.5 USDC');
  }
);

it('falls back to generic wait copy when a NEAR Intents quote lacks a formatted amount', () => {
  const ahead = tx({
    type: 'send',
    faucetId: 'unknown-scale',
    extraInputs: {
      oneClick: {
        direction: 'miden-to-evm',
        originAsset: { symbol: 'USDC', decimals: 6 },
        destinationAsset: { symbol: 'ETH', decimals: 18 },
        quote: { quote: { amountIn: '', amountOut: '1000', minAmountOut: '900' } }
      }
    } as ITransaction['extraInputs']
  });
  render(<TransactionHeroSlot wait={{ ahead }} />);
  expect(screen.getByTestId('transaction-wait').textContent).toBe('aheadOther');
});

it('plays one loop while it waits, and stops it with the scene', () => {
  const { rerender, unmount } = render(<TransactionHeroSlot wait={{ ahead: tx({}) }} />);
  rerender(<TransactionHeroSlot wait={{ ahead: tx({ type: 'send' }) }} />);
  expect(playBreadWait).toHaveBeenCalledTimes(1);
  unmount();
  expect(mockStop).toHaveBeenCalledTimes(1);
});

it('stands still under reduced motion', () => {
  mockReduceMotion = true;
  render(<TransactionHeroSlot wait={{}} />);
  expect(screen.getByTestId('waiting-bread')).toBeTruthy();
  expect(playBreadWait).not.toHaveBeenCalled();
});

describe('when the wait gives way to the hero', () => {
  const page = (wait?: object) => (
    <div>
      <TransactionHeroSlot wait={wait}>
        <span>hero</span>
      </TransactionHeroSlot>
      <h2>title</h2>
      <p>steps</p>
    </div>
  );

  const swapHeights = () => {
    const height = jest.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(156);
    const { rerender } = render(page({}));
    height.mockReturnValue(64);
    rerender(page());
    height.mockRestore();
  };

  const origResizeObserver = globalThis.ResizeObserver;
  const origDOMMatrixReadOnly = globalThis.DOMMatrixReadOnly;
  let resizeCallback: ResizeObserverCallback | undefined;
  const disconnect = jest.fn();

  beforeEach(() => {
    resizeCallback = undefined;
    disconnect.mockClear();
    globalThis.ResizeObserver = jest.fn((callback: ResizeObserverCallback) => {
      resizeCallback = callback;
      return { observe: jest.fn(), unobserve: jest.fn(), disconnect };
    }) as unknown as typeof ResizeObserver;
    if (typeof globalThis.DOMMatrixReadOnly !== 'function') {
      globalThis.DOMMatrixReadOnly = class {
        m42: number;
        constructor(transform: string) {
          const match = /matrix\([^,]+,[^,]+,[^,]+,[^,]+,[^,]+,\s*([^)]+)\)/.exec(transform);
          this.m42 = match ? Number(match[1]) : 0;
        }
      } as unknown as typeof DOMMatrixReadOnly;
    }
  });

  afterEach(() => {
    globalThis.ResizeObserver = origResizeObserver;
    globalThis.DOMMatrixReadOnly = origDOMMatrixReadOnly;
  });

  it('slides the content under the slot by the height it lost', () => {
    swapHeights();
    expect(screen.getByText('hero')).toBeTruthy();
    expect(jest.mocked(playSpring).mock.calls.map(([el, , from, to]) => [el.textContent, from, to])).toEqual([
      ['title', 92, 0],
      ['steps', 92, 0]
    ]);
  });

  it('slides siblings when the slot height changes mid-wait', () => {
    const height = jest.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(156);
    render(page({}));
    expect(resizeCallback).toBeDefined();
    height.mockReturnValue(180);
    resizeCallback?.([], {} as ResizeObserver);
    height.mockRestore();

    expect(jest.mocked(playSpring).mock.calls.map(([el, , from, to]) => [el.textContent, from, to])).toEqual([
      ['title', -24, 0],
      ['steps', -24, 0]
    ]);
  });

  it('adds drawn translateY to the height delta on a mid-flight reversal', () => {
    const height = jest.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(156);
    const { rerender } = render(page({}));
    height.mockReturnValue(64);
    rerender(page());

    const origGetComputedStyle = window.getComputedStyle.bind(window);
    const styleSpy = jest.spyOn(window, 'getComputedStyle').mockImplementation(el => {
      if (el.tagName === 'H2' || el.tagName === 'P') {
        return { ...origGetComputedStyle(el), transform: 'matrix(1, 0, 0, 1, 0, 40)' } as CSSStyleDeclaration;
      }
      return origGetComputedStyle(el);
    });
    jest.mocked(playSpring).mockClear();

    height.mockReturnValue(156);
    rerender(page({}));
    styleSpy.mockRestore();
    height.mockRestore();

    expect(jest.mocked(playSpring).mock.calls.map(([el, , from, to]) => [el.textContent, from, to])).toEqual([
      ['title', -52, 0],
      ['steps', -52, 0]
    ]);
  });

  it('cancels sibling springs when reduced motion turns on and on unmount', () => {
    const height = jest.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(156);
    const { rerender, unmount } = render(page({}));
    height.mockReturnValue(64);
    rerender(page());
    height.mockRestore();

    expect(playSpring).toHaveBeenCalledTimes(2);
    mockReduceMotion = true;
    rerender(page());
    expect(jest.mocked(cancelSpring).mock.calls.map(([el]) => el.textContent)).toEqual(['title', 'steps']);

    jest.mocked(cancelSpring).mockClear();
    unmount();
    expect(disconnect).toHaveBeenCalled();
  });

  it('cancels active sibling springs on unmount', () => {
    const height = jest.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(156);
    const { rerender, unmount } = render(page({}));
    height.mockReturnValue(64);
    rerender(page());
    height.mockRestore();

    expect(cancelSpring).not.toHaveBeenCalled();
    unmount();
    expect(jest.mocked(cancelSpring).mock.calls.map(([el]) => el.textContent)).toEqual(['title', 'steps']);
    expect(disconnect).toHaveBeenCalled();
  });

  it('does not slide under reduced motion', () => {
    mockReduceMotion = true;
    swapHeights();
    expect(playSpring).not.toHaveBeenCalled();
  });
});
