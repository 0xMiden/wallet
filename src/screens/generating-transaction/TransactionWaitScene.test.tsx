import React from 'react';

import { render, screen } from '@testing-library/react';

import { playBreadWait, playSpring } from 'lib/animation';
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

  it('slides the content under the slot by the height it lost', () => {
    swapHeights();
    expect(screen.getByText('hero')).toBeTruthy();
    expect(jest.mocked(playSpring).mock.calls.map(([el, , from, to]) => [el.textContent, from, to])).toEqual([
      ['title', 92, 0],
      ['steps', 92, 0]
    ]);
  });

  it('does not slide under reduced motion', () => {
    mockReduceMotion = true;
    swapHeights();
    expect(playSpring).not.toHaveBeenCalled();
  });
});
