import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { usePerpsStore } from 'lib/perps/store';

import { TradingAddressSwitcher } from '../TradingAddressSwitcher';

jest.mock('lib/markets/hooks', () => ({
  useHideBalances: jest.fn(() => false),
  formatPrivateAmount: (val: string, hide: boolean) => (hide ? '••••••' : val)
}));
jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
}));
jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticSelection: jest.fn(),
  hapticMedium: jest.fn()
}));
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ open, children }: { open?: boolean; children: React.ReactNode }) =>
    open ? <div data-testid="drawer">{children}</div> : null,
  DrawerContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));

const mockCreateBurner = jest.fn();
const mockRenameBurner = jest.fn();
jest.mock('lib/store', () => ({
  useWalletStore: Object.assign(
    (sel: (s: unknown) => unknown) =>
      sel({
        perpsCreateBurner: mockCreateBurner,
        perpsRenameBurner: mockRenameBurner
      }),
    {
      subscribe: jest.fn(),
      getState: () => ({ perpsCreateBurner: mockCreateBurner, perpsRenameBurner: mockRenameBurner })
    }
  )
}));

describe('TradingAddressSwitcher', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    usePerpsStore.setState({
      activeBurnerIndex: 0,
      burners: [
        { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main Perps', createdAt: 1 },
        { index: 1, address: '0x2222222222222222222222222222222222222222', alias: '', createdAt: 2 }
      ],
      burnerSnapshots: {
        0: {
          burnerIndex: 0,
          address: '0x1111111111111111111111111111111111111111',
          userRole: 'user',
          activated: true,
          accountValueUsd: '250',
          withdrawableUsd: '200',
          spotUsdcUsd: '0',
          clearinghouse: null,
          openOrders: [],
          updatedAt: 1
        },
        1: {
          burnerIndex: 1,
          address: '0x2222222222222222222222222222222222222222',
          userRole: 'missing',
          activated: false,
          accountValueUsd: '0',
          withdrawableUsd: '0',
          spotUsdcUsd: '0',
          clearinghouse: null,
          openOrders: [],
          updatedAt: 1
        }
      }
    });
  });

  it('shows live Activated vs New $1 init fee badges, switches burner, and warns before creating new burner', async () => {
    mockCreateBurner.mockResolvedValue({
      index: 2,
      address: '0x3333333333333333333333333333333333333333',
      createdAt: 3
    });

    const onOpenChange = jest.fn();
    render(<TradingAddressSwitcher open onOpenChange={onOpenChange} accountPublicKey="mid1acct" />);

    expect(screen.getByText('perpsActivatedBadge')).toBeInTheDocument();
    expect(screen.getByText('perpsUnactivatedBadge')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('perps-burner-row-1'));
    expect(usePerpsStore.getState().activeBurnerIndex).toBe(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);

    fireEvent.click(screen.getByTestId('perps-create-burner-button'));
    expect(screen.getByText('perpsCreateWarningTitle')).toBeInTheDocument();
    expect(mockCreateBurner).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-create-burner-confirm'));
    });

    await waitFor(() => expect(mockCreateBurner).toHaveBeenCalledWith('mid1acct'));
    expect(usePerpsStore.getState().activeBurnerIndex).toBe(2);
  });

  it('supports inline alias rename via perpsRenameBurner', async () => {
    mockRenameBurner.mockResolvedValue([
      { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Swing', createdAt: 1 }
    ]);

    render(<TradingAddressSwitcher open onOpenChange={jest.fn()} accountPublicKey="mid1acct" />);
    fireEvent.click(screen.getByTestId('perps-rename-burner-0'));
    fireEvent.change(screen.getByTestId('perps-rename-input-0'), { target: { value: 'Swing' } });

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-rename-save-0'));
    });

    expect(mockRenameBurner).toHaveBeenCalledWith('mid1acct', 0, 'Swing');
  });

  it('enforces consecutive-unfunded cap < 5 on Create New Address', () => {
    const burners = Array.from({ length: 5 }, (_, index) => ({
      index,
      address: `0x${String(index + 1).repeat(40)}` as `0x${string}`,
      alias: '',
      createdAt: index + 1
    }));
    const burnerSnapshots = Object.fromEntries(
      burners.map(b => [
        b.index,
        {
          burnerIndex: b.index,
          address: b.address,
          userRole: 'missing' as const,
          activated: false,
          accountValueUsd: '0',
          withdrawableUsd: '0',
          spotUsdcUsd: '0',
          clearinghouse: null,
          openOrders: [],
          updatedAt: 1
        }
      ])
    );
    usePerpsStore.setState({ burners, burnerSnapshots });

    render(<TradingAddressSwitcher open onOpenChange={jest.fn()} accountPublicKey="mid1acct" />);
    expect(screen.getByTestId('perps-create-burner-button')).toBeDisabled();
    expect(screen.getByText('perpsCreateAddressCapReached')).toBeInTheDocument();
  });

  it('redacts burner equity when hideBalances is enabled', () => {
    const hooks = jest.requireMock('lib/markets/hooks') as { useHideBalances: jest.Mock };
    hooks.useHideBalances.mockReturnValue(true);

    render(<TradingAddressSwitcher open onOpenChange={jest.fn()} accountPublicKey="mid1acct" />);
    expect(screen.getAllByText('••••••').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText('$250.00')).not.toBeInTheDocument();
    hooks.useHideBalances.mockReturnValue(false);
  });
});
