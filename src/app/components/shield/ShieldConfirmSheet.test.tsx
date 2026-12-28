import React from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { decodeFunctionData, encodeFunctionData, erc20Abi, maxUint256, parseUnits, type Address } from 'viem';

import type { ShieldPendingConfirmView } from 'lib/shield/bridge-types';

import { ShieldConfirmSheet, ShieldConfirmStandalone } from './ShieldConfirmSheet';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key)
  })
}));

jest.mock('lib/store', () => ({
  useWalletStore: jest.fn(() => [])
}));

const BURNER: Address = '0x1111111111111111111111111111111111111111';
const USDC_TOKEN: Address = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const SPENDER: Address = '0x2222222222222222222222222222222222222222';

describe('ShieldConfirmSheet', () => {
  const actions = {
    connectTab: jest.fn(),
    disconnectTab: jest.fn(),
    switchChain: jest.fn(),
    setMode: jest.fn(),
    rotateBurner: jest.fn(),
    retireBurner: jest.fn(),
    updateBurner: jest.fn(),
    listBurners: jest.fn(),
    resolveConfirm: jest.fn().mockResolvedValue(true),
    getPendingConfirm: jest.fn(),
    previewAddresses: jest.fn(),
    getTransitRingStatus: jest.fn(),
    ensureTransitRing: jest.fn(),
    submitInternalBatch: jest.fn(),
    refreshState: jest.fn()
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders simulation diff, limitedSimulation warning, unlimited approval 1-tap clamp, and resolves clamped calldata', async () => {
    const unlimitedCall = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'approve',
      args: [SPENDER, maxUint256]
    });

    const confirm: ShieldPendingConfirmView = {
      id: 'sh_cfm_1',
      kind: 'tx',
      origin: 'https://app.uniswap.org',
      chainId: 8453,
      burnerAddress: BURNER,
      mode: 'sticky',
      dirtyApprovals: false,
      calls: [{ to: USDC_TOKEN, value: '0', data: unlimitedCall }],
      simulation: {
        ok: true,
        gasEstimate: '120000',
        limitedSimulation: true,
        assetChanges: [{ token: USDC_TOKEN, amount: '50000000', direction: 'out', tokenType: 'erc20' }],
        approvalChanges: []
      },
      detectedApprovals: [
        {
          callIndex: 0,
          standard: 'erc20',
          token: USDC_TOKEN,
          spender: SPENDER,
          amount: maxUint256.toString(),
          isUnlimited: true,
          tokenSymbol: 'USDC',
          tokenDecimals: 6
        }
      ],
      feeEstimateUsd: '$0.02',
      createdAt: 1_800_000_000_000
    };

    render(<ShieldConfirmSheet confirm={confirm} accountPublicKey="pk-1" actions={actions} />);

    expect(screen.getByTestId('shield-simulation-diff')).toHaveTextContent('-50.00');
    expect(screen.getByTestId('shield-limited-sim-banner')).toBeInTheDocument();
    expect(screen.getByTestId('shield-unlimited-approval-0')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('shield-clamp-toggle-0'));
    fireEvent.change(screen.getByTestId('shield-clamp-input-0'), { target: { value: '25.5' } });
    fireEvent.click(screen.getByTestId('shield-confirm-approve'));

    await waitFor(() => expect(actions.resolveConfirm).toHaveBeenCalledTimes(1));
    const [cid, approved, clampedCalls] = actions.resolveConfirm.mock.calls[0];
    expect(cid).toBe('sh_cfm_1');
    expect(approved).toBe(true);
    expect(clampedCalls).toHaveLength(1);
    const decoded = decodeFunctionData({ abi: erc20Abi, data: clampedCalls[0].data });
    expect(decoded.functionName).toBe('approve');
    expect(decoded.args).toEqual([SPENDER, parseUnits('25.5', 6)]);
  });

  it('rejects confirmation when Reject is clicked and opens inline Fund-First drawer', async () => {
    const confirm: ShieldPendingConfirmView = {
      id: 'sh_cfm_2',
      kind: 'tx',
      origin: 'https://app.uniswap.org',
      chainId: 8453,
      burnerAddress: BURNER,
      mode: 'oneshot',
      dirtyApprovals: false,
      calls: [{ to: SPENDER, value: '0', data: '0x' }],
      createdAt: 1_800_000_000_000
    };

    render(
      <ShieldConfirmSheet
        confirm={confirm}
        accountPublicKey="pk-1"
        actions={actions}
        availableMidenBaseUnitsOverride={100_000_000n}
      />
    );

    fireEvent.click(screen.getByTestId('shield-confirm-open-fund'));
    expect(screen.getByTestId('shield-fund-drawer')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('shield-confirm-reject'));
    await waitFor(() => expect(actions.resolveConfirm).toHaveBeenCalledWith('sh_cfm_2', false, undefined));
  });

  it('disables clamp when tokenDecimals is missing, renders Permit2/NFT-all warnings, and shows neutral Unavailable badge', () => {
    const confirm: ShieldPendingConfirmView = {
      id: 'sh_cfm_3',
      kind: 'tx',
      origin: 'https://app.uniswap.org',
      chainId: 8453,
      burnerAddress: BURNER,
      mode: 'sticky',
      dirtyApprovals: false,
      calls: [{ to: USDC_TOKEN, value: '0', data: '0x' }],
      simulation: {
        ok: false,
        gasEstimate: null,
        limitedSimulation: true,
        assetChanges: [],
        approvalChanges: []
      },
      detectedApprovals: [
        {
          callIndex: 0,
          standard: 'erc20',
          token: USDC_TOKEN,
          spender: SPENDER,
          amount: maxUint256.toString(),
          isUnlimited: true
        },
        {
          callIndex: 1,
          standard: 'permit2',
          token: USDC_TOKEN,
          spender: SPENDER,
          amount: maxUint256.toString(),
          isUnlimited: true
        },
        {
          callIndex: 2,
          standard: 'nft-all',
          token: '0x4444444444444444444444444444444444444444',
          spender: SPENDER,
          amount: '1',
          isUnlimited: true
        }
      ],
      createdAt: 1_800_000_000_000
    };

    render(<ShieldConfirmSheet confirm={confirm} accountPublicKey="pk-1" actions={actions} />);
    expect(screen.getByTestId('shield-simulation-status')).toHaveTextContent('shieldSimulationUnavailableShort');
    expect(screen.getByTestId('shield-clamp-toggle-0')).toBeDisabled();
    expect(screen.getByText('shieldClampDecimalsUnavailable')).toBeInTheDocument();
    expect(screen.getByTestId('shield-permit2-approval-1')).toBeInTheDocument();
    expect(screen.getByTestId('shield-nft-all-approval-2')).toBeInTheDocument();
  });

  it('formats ERC-20 assetChanges with resolved tokenDecimals/tokenSymbol and falls back to raw units when unknown', () => {
    const UNKNOWN_TOKEN: Address = '0x9999999999999999999999999999999999999999';
    const WETH_TOKEN: Address = '0x4200000000000000000000000000000000000006';
    const confirm: ShieldPendingConfirmView = {
      id: 'sh_cfm_dec',
      kind: 'tx',
      origin: 'https://app.uniswap.org',
      chainId: 8453,
      burnerAddress: BURNER,
      mode: 'sticky',
      dirtyApprovals: false,
      calls: [{ to: WETH_TOKEN, value: '0', data: '0x' }],
      simulation: {
        ok: true,
        gasEstimate: '100000',
        limitedSimulation: false,
        assetChanges: [
          {
            token: WETH_TOKEN,
            amount: '25000000000000000',
            direction: 'in',
            tokenType: 'erc20',
            tokenSymbol: 'WETH',
            tokenDecimals: 18
          },
          {
            token: UNKNOWN_TOKEN,
            amount: '12345',
            direction: 'out',
            tokenType: 'erc20'
          }
        ],
        approvalChanges: []
      },
      createdAt: 1_800_000_000_000
    };

    render(<ShieldConfirmSheet confirm={confirm} accountPublicKey="pk-1" actions={actions} />);
    const diff = screen.getByTestId('shield-simulation-diff');
    expect(diff).toHaveTextContent('WETH');
    expect(diff).toHaveTextContent('+0.025');
    expect(diff).toHaveTextContent('-12345 units');
  });

  it.each([
    { raw: '50000000', expected: '50' },
    { raw: '100000000', expected: '100' },
    { raw: '12500000', expected: '12.5' },
    { raw: '0', expected: '0' }
  ])('prefills exact suggested clamp amount $expected for raw amount $raw', ({ raw, expected }) => {
    const confirm: ShieldPendingConfirmView = {
      id: `sh_cfm_clamp_${raw}`,
      kind: 'tx',
      origin: 'https://app.uniswap.org',
      chainId: 8453,
      burnerAddress: BURNER,
      mode: 'sticky',
      dirtyApprovals: false,
      calls: [
        {
          to: USDC_TOKEN,
          value: '0',
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, maxUint256] })
        }
      ],
      simulation: {
        ok: true,
        gasEstimate: '100000',
        limitedSimulation: false,
        assetChanges: [{ token: USDC_TOKEN, amount: raw, direction: 'out', tokenType: 'erc20' }],
        approvalChanges: []
      },
      detectedApprovals: [
        {
          callIndex: 0,
          standard: 'erc20',
          token: USDC_TOKEN,
          spender: SPENDER,
          amount: maxUint256.toString(),
          isUnlimited: true,
          tokenSymbol: 'USDC',
          tokenDecimals: 6
        }
      ],
      createdAt: 1_800_000_000_000
    };

    render(<ShieldConfirmSheet confirm={confirm} accountPublicKey="pk-1" actions={actions} />);
    fireEvent.click(screen.getByTestId('shield-clamp-toggle-0'));
    expect((screen.getByTestId('shield-clamp-input-0') as HTMLInputElement).value).toBe(expected);
  });

  it('formats >2^53 asset changes without IEEE-754 rounding and rounds outgoing debits up', () => {
    const WETH_TOKEN: Address = '0x4200000000000000000000000000000000000006';
    const confirm: ShieldPendingConfirmView = {
      id: 'sh_cfm_big',
      kind: 'tx',
      origin: 'https://app.uniswap.org',
      chainId: 8453,
      burnerAddress: BURNER,
      mode: 'sticky',
      dirtyApprovals: false,
      calls: [{ to: USDC_TOKEN, value: '0', data: '0x' }],
      simulation: {
        ok: true,
        gasEstimate: '100000',
        limitedSimulation: false,
        assetChanges: [
          {
            token: USDC_TOKEN,
            amount: '9007199254740993123456',
            direction: 'out',
            tokenType: 'erc20',
            tokenSymbol: 'USDC',
            tokenDecimals: 6
          },
          {
            token: USDC_TOKEN,
            amount: '9999',
            direction: 'out',
            tokenType: 'erc20',
            tokenSymbol: 'USDC',
            tokenDecimals: 6
          },
          {
            token: USDC_TOKEN,
            amount: '1999999',
            direction: 'out',
            tokenType: 'erc20',
            tokenSymbol: 'USDC',
            tokenDecimals: 6
          },
          {
            token: WETH_TOKEN,
            amount: '999999000000',
            direction: 'out',
            tokenType: 'erc20',
            tokenSymbol: 'WETH',
            tokenDecimals: 18
          }
        ],
        approvalChanges: []
      },
      createdAt: 1_800_000_000_000
    };

    render(<ShieldConfirmSheet confirm={confirm} accountPublicKey="pk-1" actions={actions} />);
    const diff = screen.getByTestId('shield-simulation-diff');
    expect(diff).toHaveTextContent('-9007199254740993.13');
    expect(diff).toHaveTextContent('-0.01');
    expect(diff).toHaveTextContent('-2.00');
    expect(diff).toHaveTextContent('-0.000001');
  });

  it('matches exact burnerAddress before origin in ShieldConfirmStandalone', async () => {
    const { useWalletStore } = require('lib/store');
    const retiredOriginMatch = {
      origin: 'https://app.uniswap.org',
      accountPublicKey: 'pk-1',
      siteIndex: 0,
      epoch: 0,
      retry: 0,
      address: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      mode: 'sticky',
      chainId: 8453,
      dirtyApprovals: false,
      activeApprovals: [],
      createdAt: 1_000,
      lastActiveAt: 1_000,
      retiredAt: 2_000
    };
    const exactMatch = {
      ...retiredOriginMatch,
      epoch: 1,
      address: BURNER,
      retiredAt: undefined
    };
    const mockListBurners = jest.fn().mockResolvedValue([retiredOriginMatch, exactMatch]);
    (useWalletStore as jest.Mock).mockImplementation((sel: (s: unknown) => unknown) =>
      sel({ currentAccount: { publicKey: 'pk-1' }, balances: {} })
    );
    (useWalletStore as unknown as { getState: () => unknown }).getState = () => ({
      shieldGetPendingConfirm: jest.fn().mockResolvedValue({
        id: 'sh_cfm_standalone_1',
        kind: 'tx',
        origin: 'https://app.uniswap.org',
        chainId: 8453,
        burnerAddress: BURNER,
        mode: 'sticky',
        dirtyApprovals: false,
        calls: [{ to: USDC_TOKEN, value: '0', data: '0x' }],
        createdAt: 1_800_000_000_000
      }),
      shieldListBurners: mockListBurners
    });

    render(<ShieldConfirmStandalone confirmId="sh_cfm_standalone_1" />);
    await waitFor(() => expect(mockListBurners).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('shield-confirm-open-fund')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('shield-confirm-open-fund'));
    await waitFor(() => expect(screen.getByTestId('shield-fund-drawer')).toHaveTextContent('0x1111...1111'));
  });

  it('uses token-agnostic shieldClampAmountRequired copy on non-USDC clamp error', async () => {
    const WETH_TOKEN: Address = '0x4200000000000000000000000000000000000006';
    const confirm: ShieldPendingConfirmView = {
      id: 'sh_cfm_weth_clamp',
      kind: 'tx',
      origin: 'https://app.uniswap.org',
      chainId: 8453,
      burnerAddress: BURNER,
      mode: 'sticky',
      dirtyApprovals: false,
      calls: [
        {
          to: WETH_TOKEN,
          value: '0',
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, maxUint256] })
        }
      ],
      detectedApprovals: [
        {
          callIndex: 0,
          standard: 'erc20',
          token: WETH_TOKEN,
          spender: SPENDER,
          amount: maxUint256.toString(),
          isUnlimited: true,
          tokenSymbol: 'WETH',
          tokenDecimals: 18
        }
      ],
      createdAt: 1_800_000_000_000
    };

    render(<ShieldConfirmSheet confirm={confirm} accountPublicKey="pk-1" actions={actions} />);
    fireEvent.click(screen.getByTestId('shield-clamp-toggle-0'));
    fireEvent.change(screen.getByTestId('shield-clamp-input-0'), { target: { value: '0' } });
    fireEvent.click(screen.getByTestId('shield-confirm-approve'));
    await waitFor(() =>
      expect(screen.getByTestId('shield-confirm-error')).toHaveTextContent('shieldClampAmountRequired')
    );
  });
});
