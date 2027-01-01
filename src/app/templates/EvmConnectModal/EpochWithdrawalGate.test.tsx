import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import {
  compactLockId,
  readCompactLockConfig,
  readCompactLockState,
  type CompactLockState
} from 'lib/epoch/bridge-in-lock-scan';
import { cancelLockWithdrawal } from 'lib/epoch/bridge-in-recovery';
import { requestLockRescan } from 'lib/epoch/lock-scan-refresh';

import { EpochWithdrawalGate } from './EpochWithdrawalGate';

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));
jest.mock('lib/walletconnect/config', () => ({ getChain: () => ({ name: 'Polygon' }) }));
jest.mock('lib/epoch/bridge-in-lock-scan', () => ({
  compactLockId: jest.fn(() => 42n),
  readCompactLockConfig: jest.fn(),
  readCompactLockState: jest.fn()
}));
// True while the sponsor is a deposit address of this wallet: an external wallet unless a case sets it.
let mockRelaySponsor = false;
let mockRelaySponsored = true;
const mockUseRelayRecoverySponsored = jest.fn((_sponsor: string | null, _chainId: number) => mockRelaySponsored);
jest.mock('lib/evm-relay/use-relay-account', () => ({
  useRelayRecoverySponsored: (sponsor: string | null, chainId: number) =>
    mockUseRelayRecoverySponsored(sponsor, chainId)
}));
jest.mock('lib/epoch/bridge-in-recovery', () => ({
  cancelLockWithdrawal: jest.fn(),
  isRelaySponsor: () => mockRelaySponsor
}));
jest.mock('lib/epoch/lock-scan-refresh', () => ({ requestLockRescan: jest.fn() }));
const mockErrorContext = jest.fn();
jest.mock('./locked-deposit-error-text', () => ({
  lockedDepositErrorDisplay: (cause: Error, _t: unknown, context: unknown) => {
    mockErrorContext(context);
    return { text: cause.message, id: 'raw_bridge_deposit_failed' };
  }
}));

const SPONSOR = '0x00000000000000000000000000000000000000AA';
const TOKEN = '0x0000000000000000000000000000000000000002';
const ALLOCATOR = '0x0000000000000000000000000000000000000003';
const COMPACT = '0x0000000000000000000000000000000000000004';
const mockOnDisabled = jest.fn<Promise<void>, []>();
const props = {
  chainId: 137,
  tokenAddress: TOKEN,
  tokenLabel: 'USDC',
  sponsorAddress: SPONSOR,
  allocatorUrl: 'https://allocator.test',
  onDisabled: mockOnDisabled
};

const renderGate = () =>
  render(
    <EpochWithdrawalGate {...props}>
      <button>Continue bridge</button>
    </EpochWithdrawalGate>
  );

beforeEach(() => {
  jest.clearAllMocks();
  // A case that fails early must not leave a queued one-time result for the next case.
  jest.mocked(readCompactLockState).mockReset();
  jest.mocked(cancelLockWithdrawal).mockReset();
  jest.mocked(readCompactLockConfig).mockResolvedValue({
    chainId: 137,
    compact: COMPACT,
    allocator: ALLOCATOR,
    resetPeriod: 2,
    scope: 0
  });
  jest.mocked(readCompactLockState).mockResolvedValue({ balance: 0n, withdrawal: { status: 'Disabled' } });
  jest.mocked(cancelLockWithdrawal).mockResolvedValue(undefined);
  mockOnDisabled.mockResolvedValue(undefined);
  mockRelaySponsor = false;
  mockRelaySponsored = true;
  mockUseRelayRecoverySponsored.mockImplementation(() => mockRelaySponsored);
});

describe.each([
  {
    sponsor: 'an external wallet',
    relay: false,
    texts: {
      checking: 'bridgeWithdrawalChecking',
      effect: 'bridgeWithdrawalEffect',
      busy: 'bridgeWithdrawalWalletPrompt'
    },
    absent: /bridgeWithdrawalRelay|epochDepositRelay/
  },
  {
    sponsor: 'a deposit address',
    relay: true,
    texts: {
      checking: 'bridgeWithdrawalRelayChecking',
      effect: 'bridgeWithdrawalRelayEffect',
      busy: 'epochDepositRelaySending'
    },
    absent: /bridgeWithdrawalChecking|bridgeWithdrawalEffect|bridgeWithdrawalWalletPrompt/
  }
])('the texts for $sponsor', ({ relay, texts, absent }) => {
  it('follow the check, the action and its run', async () => {
    mockRelaySponsor = relay;
    jest.mocked(readCompactLockState).mockResolvedValue({ withdrawal: { status: 'Enabled' } });
    let refuse: (cause: Error) => void = () => {};
    jest.mocked(cancelLockWithdrawal).mockReturnValue(
      new Promise((_resolve, reject) => {
        refuse = reject;
      })
    );
    renderGate();
    expect(screen.getByText(texts.checking)).toBeInTheDocument();
    expect(screen.queryByText(absent)).not.toBeInTheDocument();

    expect(await screen.findByText(texts.effect)).toBeInTheDocument();
    expect(screen.queryByText(absent)).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('bridge-withdrawal-disable'));
    expect(screen.getByText(texts.busy)).toBeInTheDocument();
    expect(screen.queryByText(absent)).not.toBeInTheDocument();

    await act(async () => refuse(new Error('refused')));
    expect(screen.getByTestId('bridge-withdrawal-error')).toHaveTextContent('refused');
    // The lock can be empty here, so the sentence must know that the action turns the withdrawal off.
    expect(mockErrorContext).toHaveBeenCalledWith(expect.objectContaining({ disabling: true }));
  });
});

it('omits the fee-payment promise when the relay does not sponsor recovery on the chain', async () => {
  mockRelaySponsor = true;
  mockRelaySponsored = false;
  jest.mocked(readCompactLockState).mockResolvedValue({ withdrawal: { status: 'Enabled' } });
  let refuse: (cause: Error) => void = () => {};
  jest.mocked(cancelLockWithdrawal).mockReturnValue(
    new Promise((_resolve, reject) => {
      refuse = reject;
    })
  );
  renderGate();

  expect(await screen.findByText('bridgeWithdrawalRelayEffectNoFee')).toBeInTheDocument();
  expect(screen.queryByText('bridgeWithdrawalRelayEffect')).not.toBeInTheDocument();

  fireEvent.click(screen.getByTestId('bridge-withdrawal-disable'));
  expect(screen.getByText('epochDepositRelaySending')).toBeInTheDocument();
  await act(async () => refuse(new Error('refused')));
});

it('queries relay sponsorship only when the lock check is ready with an active withdrawal', async () => {
  mockRelaySponsor = true;
  let finishRead: (state: CompactLockState) => void = () => {};
  jest.mocked(readCompactLockState).mockReturnValueOnce(
    new Promise(resolve => {
      finishRead = resolve;
    })
  );
  const view = renderGate();
  expect(mockUseRelayRecoverySponsored).toHaveBeenLastCalledWith(null, 137);

  await act(async () => finishRead({ balance: 0n, withdrawal: { status: 'Disabled' } }));
  expect(screen.getByRole('button', { name: 'Continue bridge' })).toBeInTheDocument();
  expect(mockUseRelayRecoverySponsored).toHaveBeenLastCalledWith(null, 137);

  jest.mocked(readCompactLockState).mockResolvedValueOnce({ balance: 0n, withdrawal: { status: 'Enabled' } });
  view.rerender(
    <EpochWithdrawalGate {...props} key="active">
      <button>Continue bridge</button>
    </EpochWithdrawalGate>
  );
  await screen.findByRole('button', { name: 'bridgeWithdrawalDisable' });
  expect(mockUseRelayRecoverySponsored).toHaveBeenLastCalledWith(SPONSOR, 137);
});

it('holds submission while the status read is pending, then opens a disabled lock without signing', async () => {
  let finishRead: (state: CompactLockState) => void = () => {};
  jest.mocked(readCompactLockState).mockReturnValue(
    new Promise(resolve => {
      finishRead = resolve;
    })
  );
  renderGate();

  expect(screen.queryByRole('button', { name: 'Continue bridge' })).not.toBeInTheDocument();
  expect(screen.getByTestId('bridge-withdrawal-disable')).toBeDisabled();
  await waitFor(() => expect(readCompactLockState).toHaveBeenCalledWith(137, SPONSOR, 42n, COMPACT));
  await act(async () => finishRead({ withdrawal: { status: 'Disabled' } }));

  expect(screen.getByRole('button', { name: 'Continue bridge' })).toBeInTheDocument();
  expect(readCompactLockConfig).toHaveBeenCalledTimes(1);
  expect(readCompactLockConfig).toHaveBeenCalledWith(props.allocatorUrl, 137);
  expect(compactLockId).toHaveBeenCalledWith(ALLOCATOR, 2, 0, TOKEN);
  expect(cancelLockWithdrawal).not.toHaveBeenCalled();
});

it.each(['Pending', 'Enabled'])('offers cancellation for an empty lock with status %s', async status => {
  const withdrawalStatus = status === 'Pending' ? 'Pending' : 'Enabled';
  jest.mocked(readCompactLockState).mockResolvedValue({ balance: 0n, withdrawal: { status: withdrawalStatus } });
  renderGate();
  expect(await screen.findByRole('button', { name: 'bridgeWithdrawalDisable' })).toBeEnabled();
  expect(screen.getByText('bridgeWithdrawalEffect')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Continue bridge' })).not.toBeInTheDocument();
});

it('waits for wallet confirmation and a fresh quote before it opens the bridge', async () => {
  jest.mocked(readCompactLockState).mockResolvedValue({ withdrawal: { status: 'Enabled' } });
  let confirm: () => void = () => {};
  let quote: () => void = () => {};
  jest.mocked(cancelLockWithdrawal).mockReturnValue(
    new Promise(resolve => {
      confirm = resolve;
    })
  );
  mockOnDisabled.mockReturnValue(
    new Promise(resolve => {
      quote = resolve;
    })
  );
  renderGate();
  const disable = await screen.findByRole('button', { name: 'bridgeWithdrawalDisable' });
  fireEvent.click(disable);
  fireEvent.click(disable);

  expect(cancelLockWithdrawal).toHaveBeenCalledTimes(1);
  expect(cancelLockWithdrawal).toHaveBeenCalledWith({ chainId: 137, lockId: '42', sponsorAddress: SPONSOR });
  expect(screen.getByTestId('bridge-withdrawal-disable')).toBeDisabled();
  expect(screen.getByText('bridgeWithdrawalWalletPrompt')).toBeInTheDocument();
  expect(mockOnDisabled).not.toHaveBeenCalled();

  await act(async () => confirm());
  expect(requestLockRescan).toHaveBeenCalledTimes(1);
  expect(mockOnDisabled).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button', { name: 'Continue bridge' })).not.toBeInTheDocument();
  await act(async () => quote());
  expect(screen.getByRole('button', { name: 'Continue bridge' })).toBeInTheDocument();
});

it('keeps the action available after the wallet rejects the transaction', async () => {
  jest.mocked(readCompactLockState).mockResolvedValue({ withdrawal: { status: 'Pending' } });
  jest.mocked(cancelLockWithdrawal).mockRejectedValueOnce(new Error('User rejected the request'));
  renderGate();
  fireEvent.click(await screen.findByRole('button', { name: 'bridgeWithdrawalDisable' }));

  expect(await screen.findByTestId('bridge-withdrawal-error')).toHaveTextContent('User rejected the request');
  expect(screen.getByTestId('bridge-withdrawal-disable')).toBeEnabled();
  expect(mockOnDisabled).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('bridge-withdrawal-disable'));
  expect(await screen.findByRole('button', { name: 'Continue bridge' })).toBeInTheDocument();
});

describe('after a failed cancel the gate reads the status again', () => {
  it('opens the bridge after a fresh quote when the chain shows the withdrawal is off', async () => {
    jest
      .mocked(readCompactLockState)
      .mockResolvedValueOnce({ withdrawal: { status: 'Enabled' } })
      .mockResolvedValueOnce({ withdrawal: { status: 'Disabled' } });
    jest.mocked(cancelLockWithdrawal).mockRejectedValueOnce(new Error('Compact refused the write'));
    let quote: () => void = () => {};
    mockOnDisabled.mockReturnValue(
      new Promise(resolve => {
        quote = resolve;
      })
    );
    renderGate();
    fireEvent.click(await screen.findByRole('button', { name: 'bridgeWithdrawalDisable' }));

    await waitFor(() => expect(mockOnDisabled).toHaveBeenCalledTimes(1));
    expect(readCompactLockState).toHaveBeenCalledTimes(2);
    expect(readCompactLockState).toHaveBeenNthCalledWith(1, 137, SPONSOR, 42n, COMPACT);
    expect(readCompactLockState).toHaveBeenLastCalledWith(137, SPONSOR, 42n, COMPACT);
    // The settings of the allocator are read once for the check, not again for the status read after the failure.
    expect(readCompactLockConfig).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Continue bridge' })).not.toBeInTheDocument();
    await act(async () => quote());

    expect(screen.getByRole('button', { name: 'Continue bridge' })).toBeInTheDocument();
    expect(requestLockRescan).toHaveBeenCalledTimes(1);
  });

  it('keeps the error and the Disable button when the chain shows the withdrawal is still on', async () => {
    jest.mocked(readCompactLockState).mockResolvedValue({ withdrawal: { status: 'Enabled' } });
    jest.mocked(cancelLockWithdrawal).mockRejectedValueOnce(new Error('User rejected the request'));
    renderGate();
    fireEvent.click(await screen.findByRole('button', { name: 'bridgeWithdrawalDisable' }));

    expect(await screen.findByTestId('bridge-withdrawal-error')).toHaveTextContent('User rejected the request');
    await waitFor(() => expect(readCompactLockState).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('bridge-withdrawal-disable')).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Continue bridge' })).not.toBeInTheDocument();
    expect(mockOnDisabled).not.toHaveBeenCalled();
  });

  it('keeps the error and the Disable button when the second read fails', async () => {
    jest
      .mocked(readCompactLockState)
      .mockResolvedValueOnce({ withdrawal: { status: 'Enabled' } })
      .mockRejectedValueOnce(new Error('rpc down'));
    jest.mocked(cancelLockWithdrawal).mockRejectedValueOnce(new Error('User rejected the request'));
    renderGate();
    fireEvent.click(await screen.findByRole('button', { name: 'bridgeWithdrawalDisable' }));

    expect(await screen.findByTestId('bridge-withdrawal-error')).toHaveTextContent('User rejected the request');
    await waitFor(() => expect(readCompactLockState).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('bridge-withdrawal-disable')).toBeEnabled();
    expect(mockOnDisabled).not.toHaveBeenCalled();
  });

  it('ignores the result of the second read after unmount', async () => {
    let finishRecheck: (state: CompactLockState) => void = () => {};
    jest
      .mocked(readCompactLockState)
      .mockResolvedValueOnce({ withdrawal: { status: 'Enabled' } })
      .mockReturnValueOnce(
        new Promise(resolve => {
          finishRecheck = resolve;
        })
      );
    jest.mocked(cancelLockWithdrawal).mockRejectedValueOnce(new Error('Compact refused the write'));
    const view = renderGate();
    fireEvent.click(await screen.findByRole('button', { name: 'bridgeWithdrawalDisable' }));
    await waitFor(() => expect(readCompactLockState).toHaveBeenCalledTimes(2));

    view.unmount();
    await act(async () => finishRecheck({ withdrawal: { status: 'Disabled' } }));

    expect(mockOnDisabled).not.toHaveBeenCalled();
  });
});

it('holds an unreadable status and can retry without a wallet transaction', async () => {
  jest.mocked(readCompactLockState).mockResolvedValueOnce({ balance: 0n });
  renderGate();
  fireEvent.click(await screen.findByRole('button', { name: 'retry' }));
  expect(await screen.findByRole('button', { name: 'Continue bridge' })).toBeInTheDocument();
  expect(cancelLockWithdrawal).not.toHaveBeenCalled();
});

it('can retry a failed configuration read', async () => {
  jest.mocked(readCompactLockConfig).mockRejectedValueOnce(new Error('Unavailable'));
  renderGate();
  fireEvent.click(await screen.findByRole('button', { name: 'retry' }));
  expect(await screen.findByRole('button', { name: 'Continue bridge' })).toBeInTheDocument();
});

// A new key mounts a new gate, so this case covers only the read of the new lock. The two same-instance cases below
// cover the stale-read guard.
it('reads the new lock when a new gate is mounted for it', async () => {
  let finishRead: (state: CompactLockState) => void = () => {};
  jest.mocked(readCompactLockState).mockReturnValueOnce(
    new Promise(resolve => {
      finishRead = resolve;
    })
  );
  const view = renderGate();
  await waitFor(() => expect(readCompactLockState).toHaveBeenCalledTimes(1));
  view.rerender(
    <EpochWithdrawalGate {...props} key="new-chain" chainId={1}>
      <button>Continue bridge</button>
    </EpochWithdrawalGate>
  );
  expect(await screen.findByRole('button', { name: 'Continue bridge' })).toBeInTheDocument();
  await act(async () => finishRead({ withdrawal: { status: 'Enabled' } }));
  expect(screen.queryByTestId('bridge-withdrawal-disable')).not.toBeInTheDocument();
  expect(readCompactLockState).toHaveBeenLastCalledWith(1, SPONSOR, 42n, COMPACT);
});

// The same mounted gate gets a new chain, so only the effect cleanup can tell that the old read is stale.
const renderOnChain = (chainId: number) => (
  <EpochWithdrawalGate {...props} chainId={chainId}>
    <button>Continue bridge</button>
  </EpochWithdrawalGate>
);

it('ignores a conflicting result of an old read after the same gate moved to a new chain', async () => {
  let finishOldRead: (state: CompactLockState) => void = () => {};
  jest.mocked(readCompactLockState).mockReturnValueOnce(
    new Promise(resolve => {
      finishOldRead = resolve;
    })
  );
  const view = render(renderOnChain(137));
  await waitFor(() => expect(readCompactLockState).toHaveBeenCalledTimes(1));

  view.rerender(renderOnChain(1));
  expect(await screen.findByRole('button', { name: 'Continue bridge' })).toBeInTheDocument();
  expect(readCompactLockState).toHaveBeenLastCalledWith(1, SPONSOR, 42n, COMPACT);

  await act(async () => finishOldRead({ withdrawal: { status: 'Enabled' } }));

  expect(screen.getByRole('button', { name: 'Continue bridge' })).toBeInTheDocument();
  expect(screen.queryByTestId('bridge-withdrawal-disable')).not.toBeInTheDocument();
});

it('ignores a failure of an old read after the same gate moved to a new chain', async () => {
  let failOldRead: (cause: Error) => void = () => {};
  jest.mocked(readCompactLockState).mockReturnValueOnce(
    new Promise((_resolve, reject) => {
      failOldRead = reject;
    })
  );
  const view = render(renderOnChain(137));
  await waitFor(() => expect(readCompactLockState).toHaveBeenCalledTimes(1));

  view.rerender(renderOnChain(1));
  expect(await screen.findByRole('button', { name: 'Continue bridge' })).toBeInTheDocument();

  await act(async () => failOldRead(new Error('Old read failed')));

  expect(screen.getByRole('button', { name: 'Continue bridge' })).toBeInTheDocument();
  expect(screen.queryByTestId('bridge-withdrawal-disable')).not.toBeInTheDocument();
});

it('does not refresh another flow when an old wallet request completes after unmount', async () => {
  jest.mocked(readCompactLockState).mockResolvedValue({ withdrawal: { status: 'Enabled' } });
  let confirm: () => void = () => {};
  jest.mocked(cancelLockWithdrawal).mockReturnValue(
    new Promise(resolve => {
      confirm = resolve;
    })
  );
  const view = renderGate();
  fireEvent.click(await screen.findByRole('button', { name: 'bridgeWithdrawalDisable' }));
  view.unmount();
  await act(async () => confirm());
  expect(mockOnDisabled).not.toHaveBeenCalled();
  expect(requestLockRescan).toHaveBeenCalledTimes(1);
});

it('lets the user choose another available route without cancelling recovery', async () => {
  jest.mocked(readCompactLockState).mockResolvedValue({ withdrawal: { status: 'Enabled' } });
  const onSelect = jest.fn();
  render(
    <EpochWithdrawalGate {...props} alternative={{ label: 'Use Circle', onSelect }}>
      Bridge
    </EpochWithdrawalGate>
  );
  await screen.findByRole('button', { name: 'bridgeWithdrawalDisable' });
  fireEvent.click(screen.getByRole('button', { name: 'Use Circle' }));
  expect(onSelect).toHaveBeenCalledTimes(1);
  expect(cancelLockWithdrawal).not.toHaveBeenCalled();
});
