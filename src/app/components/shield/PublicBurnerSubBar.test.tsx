import React from 'react';

import { render, screen } from '@testing-library/react';

import { useShieldBurnerBalances, useShieldTabState } from 'lib/miden/front/use-shield';

import { PublicBurnerSubBar } from './PublicBurnerSubBar';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

jest.mock('lib/miden/front/use-shield', () => ({
  useShieldTabState: jest.fn(),
  useShieldBurnerBalances: jest.fn()
}));

const SESSION: any = { id: 's-1', url: 'https://app.uniswap.org/swap', origin: 'https://app.uniswap.org' };

describe('PublicBurnerSubBar', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (useShieldBurnerBalances as jest.Mock).mockReturnValue({
      loading: false,
      usdcFormatted: '20.00',
      nativeFormatted: '0',
      refresh: jest.fn()
    });
  });

  it('renders null in Private Zone', () => {
    (useShieldTabState as jest.Mock).mockReturnValue({
      isReady: true,
      accountPublicKey: 'pk-1',
      state: { origin: 'https://app.uniswap.org', zone: 'private', burner: null },
      actions: { listBurners: jest.fn().mockResolvedValue([]) }
    });
    const { container } = render(<PublicBurnerSubBar session={SESSION} />);
    expect(container.firstChild).toBeNull();
  });

  it('renders cool indigo Public Burner sub-bar and expandable mobile controls tray when origin is in Public Zone', () => {
    const onDrawerOpenChange = jest.fn();
    (useShieldTabState as jest.Mock).mockReturnValue({
      isReady: true,
      accountPublicKey: 'pk-1',
      state: {
        origin: 'https://app.uniswap.org',
        zone: 'public',
        burner: {
          origin: 'https://app.uniswap.org',
          address: '0x1111111111111111111111111111111111111111',
          chainId: 8453,
          mode: 'sticky'
        }
      },
      actions: {
        listBurners: jest.fn().mockResolvedValue([]),
        switchChain: jest.fn().mockResolvedValue({}),
        setMode: jest.fn().mockResolvedValue({}),
        disconnectTab: jest.fn().mockResolvedValue({})
      }
    });

    const { fireEvent } = require('@testing-library/react');
    render(<PublicBurnerSubBar session={SESSION} onDrawerOpenChange={onDrawerOpenChange} />);
    expect(screen.getByTestId('public-burner-subbar')).toBeInTheDocument();
    expect(screen.getByTestId('mobile-shield-fund-btn')).toBeInTheDocument();
    expect(screen.getByTestId('mobile-shield-sweep-btn')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('mobile-shield-toggle-controls'));
    expect(screen.getByTestId('mobile-shield-controls-tray')).toBeInTheDocument();
    expect(screen.getByTestId('mobile-shield-chain-select')).toBeInTheDocument();
    expect(screen.getByTestId('mobile-shield-mode-oneshot')).toBeInTheDocument();
    expect(screen.getByTestId('mobile-shield-rotate-btn')).toBeInTheDocument();
    expect(screen.getByTestId('mobile-shield-disconnect-btn')).toBeInTheDocument();
    expect(onDrawerOpenChange).toHaveBeenCalledWith(true);
  });

  it('resets controlsOpen/modal and calls onDrawerOpenChange(false) when burner becomes null', () => {
    const { fireEvent, waitFor } = require('@testing-library/react');
    const onDrawerOpenChange = jest.fn();
    const publicReturn = {
      isReady: true,
      accountPublicKey: 'pk-1',
      state: {
        origin: 'https://app.uniswap.org',
        zone: 'public',
        burner: {
          origin: 'https://app.uniswap.org',
          address: '0x1111111111111111111111111111111111111111',
          chainId: 8453,
          mode: 'sticky'
        }
      },
      actions: {
        listBurners: jest.fn().mockResolvedValue([]),
        switchChain: jest.fn().mockResolvedValue({}),
        setMode: jest.fn().mockResolvedValue({}),
        disconnectTab: jest.fn().mockResolvedValue({})
      }
    };
    (useShieldTabState as jest.Mock).mockReturnValue(publicReturn);
    const { rerender } = render(<PublicBurnerSubBar session={SESSION} onDrawerOpenChange={onDrawerOpenChange} />);

    fireEvent.click(screen.getByTestId('mobile-shield-toggle-controls'));
    expect(onDrawerOpenChange).toHaveBeenLastCalledWith(true);

    (useShieldTabState as jest.Mock).mockReturnValue({
      ...publicReturn,
      state: { origin: 'https://app.uniswap.org', zone: 'private', burner: null }
    });
    rerender(<PublicBurnerSubBar session={SESSION} onDrawerOpenChange={onDrawerOpenChange} />);
    expect(onDrawerOpenChange).toHaveBeenLastCalledWith(false);

    (useShieldTabState as jest.Mock).mockReturnValue(publicReturn);
    rerender(<PublicBurnerSubBar session={SESSION} onDrawerOpenChange={onDrawerOpenChange} />);
    expect(screen.queryByTestId('mobile-shield-controls-tray')).toBeNull();
    return waitFor(() => expect(onDrawerOpenChange).toHaveBeenLastCalledWith(false));
  });

  it('clears burner and closes controls immediately when switching directly between two public origins', async () => {
    const { fireEvent, waitFor } = require('@testing-library/react');
    const onDrawerOpenChange = jest.fn();
    let resolveList: (v: unknown[]) => void = () => {};
    const listBurners = jest.fn(
      () =>
        new Promise(res => {
          resolveList = res;
        })
    );
    (useShieldTabState as jest.Mock).mockReturnValue({
      isReady: true,
      accountPublicKey: 'pk-1',
      state: {
        origin: 'https://app.uniswap.org',
        zone: 'public',
        burner: {
          origin: 'https://app.uniswap.org',
          address: '0x1111111111111111111111111111111111111111',
          chainId: 8453,
          mode: 'sticky'
        }
      },
      actions: {
        listBurners,
        switchChain: jest.fn().mockResolvedValue({}),
        setMode: jest.fn().mockResolvedValue({}),
        disconnectTab: jest.fn().mockResolvedValue({})
      }
    });

    const { rerender } = render(<PublicBurnerSubBar session={SESSION} onDrawerOpenChange={onDrawerOpenChange} />);
    fireEvent.click(screen.getByTestId('mobile-shield-toggle-controls'));
    expect(screen.getByTestId('mobile-shield-controls-tray')).toBeInTheDocument();

    const otherSession: any = { id: 's-2', url: 'https://aave.example/app', origin: 'https://aave.example' };
    rerender(<PublicBurnerSubBar session={otherSession} onDrawerOpenChange={onDrawerOpenChange} />);
    expect(screen.queryByTestId('public-burner-subbar')).toBeNull();
    expect(screen.queryByTestId('mobile-shield-controls-tray')).toBeNull();
    await waitFor(() => expect(onDrawerOpenChange).toHaveBeenLastCalledWith(false));

    resolveList([]);
  });
});
