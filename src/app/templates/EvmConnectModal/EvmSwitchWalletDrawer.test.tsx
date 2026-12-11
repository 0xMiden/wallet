import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { EvmSwitchWalletDrawer } from './EvmSwitchWalletDrawer';

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('@reown/appkit/react', () => ({ useWalletInfo: () => ({ walletInfo: { name: 'Test Wallet' } }) }));
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));
jest.mock('app/icons/v2', () => ({
  Icon: () => null,
  IconName: { Wallet: 'Wallet', Add: 'Add', Globe: 'Globe' }
}));

const ADDRESS = '0x1111111111111111111111111111111111111111';

function renderDrawer(onOtherChain?: () => void) {
  const onOpenChange = jest.fn();
  const onConnectAnother = jest.fn();
  render(
    <EvmSwitchWalletDrawer
      open
      onOpenChange={onOpenChange}
      address={ADDRESS}
      ethBalance="0.50"
      onConnectAnother={onConnectAnother}
      onOtherChain={onOtherChain}
    />
  );
  return { onOpenChange, onConnectAnother };
}

describe('EvmSwitchWalletDrawer', () => {
  it('shows the connected wallet and reopens the wallet picker', () => {
    const { onOpenChange, onConnectAnother } = renderDrawer();

    expect(screen.getByText('Test Wallet')).toBeInTheDocument();
    expect(screen.getByText('0.50 ETH')).toBeInTheDocument();

    fireEvent.click(screen.getByText('connectAnotherWallet'));

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onConnectAnother).toHaveBeenCalledTimes(1);
  });

  it('shows no NEAR Intents action without its handler', () => {
    renderDrawer();

    expect(screen.queryByTestId('switch-wallet-other-chain')).not.toBeInTheDocument();
  });

  it('closes the sheet and opens the NEAR Intents deposit', () => {
    const onOtherChain = jest.fn();
    const { onOpenChange, onConnectAnother } = renderDrawer(onOtherChain);

    expect(screen.getByText('bridgeConnectOtherChainHint')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('switch-wallet-other-chain'));

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onOtherChain).toHaveBeenCalledTimes(1);
    expect(onConnectAnother).not.toHaveBeenCalled();
  });
});
