import React, { useState } from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { FlowPresentationProvider } from 'components/flow/FlowPresentation';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

import type { SendNetwork } from './bridge-networks';
import { NetworkField } from './NetworkField';
import {
  selectContactNetwork,
  selectSendNetwork,
  type ContactNetworkPage
} from '../../../playwright/e2e/helpers/contact-network';

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('./bridge-networks', () => ({ BRIDGE_NETWORKS: [] }));
const networks: SendNetwork[] = [
  { id: 'base', name: 'Base', kind: 'evm', chainId: 8453, bridge: true },
  { id: 'arbitrum', name: 'Arbitrum', kind: 'evm', chainId: 42161, bridge: true }
];
// The union list: EVM networks and the NEAR Intents chains of other address kinds.
const unionNetworks: SendNetwork[] = [
  ...networks,
  { id: 'solana', name: 'Solana', kind: 'solana', nearIntentsChainId: 'sol', bridge: false },
  { id: 'bitcoin', name: 'Bitcoin', kind: 'bitcoin', nearIntentsChainId: 'btc', bridge: false }
];

it('shows a Solana address its one network as a fixed row with no picker', () => {
  render(
    <NetworkField chain="solana" networks={unionNetworks} network="solana" onSelect={jest.fn()} testIdPrefix="send" />
  );
  expect(screen.getByTestId('send-network-solana')).toHaveTextContent('Solana');
  expect(screen.queryByTestId('send-network-picker')).not.toBeInTheDocument();
  expect(screen.queryByText('Base')).not.toBeInTheDocument();
});

it('offers an EVM address only the EVM networks of the union list', () => {
  render(
    <NetworkField chain="ethereum" networks={unionNetworks} network="base" onSelect={jest.fn()} testIdPrefix="send" />
  );
  fireEvent.click(screen.getByTestId('send-network-picker'));
  expect(screen.getByTestId('send-network-arbitrum')).toBeInTheDocument();
  expect(screen.queryByTestId('send-network-solana')).not.toBeInTheDocument();
  expect(screen.queryByTestId('send-network-bitcoin')).not.toBeInTheDocument();
});

it('opens the destination list, changes network and closes the picker', () => {
  const select = jest.fn();
  render(<NetworkField chain="ethereum" networks={networks} network="base" onSelect={select} testIdPrefix="send" />);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  fireEvent.click(screen.getByTestId('send-network-picker'));
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  expect(screen.getByTestId('send-network-base')).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(screen.getByTestId('send-network-arbitrum'));
  expect(select).toHaveBeenCalledWith('arbitrum');
  expect(screen.getByRole('dialog')).toHaveAttribute('data-state', 'closed');
});

it('in Command, opens the destination list as a dropdown under the row, not a sheet', async () => {
  const select = jest.fn();
  render(
    <FlowPresentationProvider value="command">
      <NetworkField chain="ethereum" networks={networks} network="base" onSelect={select} testIdPrefix="send" />
    </FlowPresentationProvider>
  );
  const anchor = screen.getByTestId('send-network-picker');
  // The open list repeats the button label, so the spy matches this element. jsdom's document client
  // box is 0×0, which would flip and shift a zero-size panel off the row.
  const clientBox = (element: HTMLElement) => {
    Object.defineProperty(element, 'clientWidth', { configurable: true, get: () => 1024 });
    Object.defineProperty(element, 'clientHeight', { configurable: true, get: () => 768 });
  };
  clientBox(document.documentElement);
  clientBox(document.body);
  const bounds = jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    return this === anchor ? new DOMRect(48, 100, 172, 40) : new DOMRect(0, 0, 0, 0);
  });
  try {
    fireEvent.click(anchor);
    const menu = screen.getByRole('dialog', { name: 'selectNetwork' });
    await waitFor(() => {
      expect(menu.style.top).toBe('148px');
      expect(menu.style.left).toBe('48px');
    });
    expect(menu).toHaveAttribute('data-command-popover');
    expect(document.querySelector('[data-slot="drawer-content"]')).toBeNull();
    fireEvent.click(screen.getByTestId('send-network-arbitrum'));
    expect(select).toHaveBeenCalledWith('arbitrum');
    await waitFor(() => expect(document.querySelector('[data-command-popover]')).toBeNull());
  } finally {
    bounds.mockRestore();
    Reflect.deleteProperty(document.documentElement, 'clientWidth');
    Reflect.deleteProperty(document.documentElement, 'clientHeight');
    Reflect.deleteProperty(document.body, 'clientWidth');
    Reflect.deleteProperty(document.body, 'clientHeight');
  }
});

it('shows a single available destination as a fact', () => {
  render(
    <NetworkField
      chain="ethereum"
      networks={networks.slice(0, 1)}
      network="base"
      onSelect={jest.fn()}
      testIdPrefix="send"
    />
  );
  expect(screen.getByTestId('send-network-base')).toHaveTextContent('Base');
  expect(screen.queryByTestId('send-network-picker')).not.toBeInTheDocument();
});

it('treats plain BridgeNetwork entries without kind as evm options', () => {
  const plainEvm = [{ id: 'base', name: 'Base', chainId: 8453 }];
  render(<NetworkField chain="ethereum" networks={plainEvm} network="base" onSelect={jest.fn()} testIdPrefix="send" />);
  expect(screen.getByTestId('send-network-base')).toHaveTextContent('Base');
});

it('closes a nested network picker while preserving its parent sheet', () => {
  render(
    <Drawer open onOpenChange={jest.fn()}>
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>Contact</DrawerTitle>
        </DrawerHeader>
        <NetworkField chain="ethereum" networks={networks} network="base" onSelect={jest.fn()} testIdPrefix="contact" />
      </DrawerContent>
    </Drawer>
  );
  fireEvent.click(screen.getByTestId('contact-network-picker'));
  expect(screen.getByRole('dialog', { name: 'selectNetwork' })).toBeInTheDocument();
  fireEvent.click(screen.getByTestId('contact-network-arbitrum'));
  expect(screen.getByText('Contact').closest('[role="dialog"]')).toHaveAttribute('data-state', 'open');
  expect(screen.getByRole('dialog', { name: 'selectNetwork' })).toHaveAttribute('data-state', 'closed');
});

// Adapt the drivers' locator boundary to the real rendered component. A helper must open the
// nested sheet and change React state; a click that leaves the previous network cannot pass.
const fieldPage: ContactNetworkPage = {
  getByTestId: id => ({
    isVisible: async () => {
      const element = screen.queryByTestId(id);
      return element !== null && !element.closest('[data-state="closed"]');
    },
    waitFor: async ({ state } = {}) => {
      await waitFor(() => {
        const element = screen.queryByTestId(id);
        if (state === 'hidden') {
          expect(element === null || element.closest('[data-state="closed"]') !== null).toBe(true);
        } else {
          expect(element).toBeVisible();
          expect(element?.closest('[data-state="closed"]')).toBeNull();
        }
      });
    },
    textContent: async () => screen.queryByTestId(id)?.textContent ?? null,
    click: async () => {
      await act(async () => {
        fireEvent.click(screen.getByTestId(id));
      });
    }
  })
};

function NetworkFieldFixture({
  chain = 'ethereum',
  single = false,
  prefix = 'add-contact'
}: {
  chain?: 'miden' | 'ethereum';
  single?: boolean;
  prefix?: string;
}) {
  const [network, setNetwork] = useState('base');
  return (
    <NetworkField
      chain={chain}
      networks={single ? networks.slice(0, 1) : networks}
      network={network}
      onSelect={setNetwork}
      testIdPrefix={prefix}
    />
  );
}

it('the contact E2E driver opens the picker, changes network and verifies the closed summary', async () => {
  render(<NetworkFieldFixture />);
  await selectContactNetwork(fieldPage, { id: 'arbitrum', name: 'Arbitrum' }, 1000);
  expect(screen.getByTestId('add-contact-network-picker')).toHaveTextContent('Arbitrum');
  expect(screen.getByRole('dialog', { name: 'selectNetwork' })).toHaveAttribute('data-state', 'closed');
});

it('the contact E2E driver verifies a static Miden network without opening a picker', async () => {
  render(<NetworkFieldFixture chain="miden" />);
  await selectContactNetwork(fieldPage, { id: 'miden', name: 'miden' }, 1000);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

it('the contact E2E driver supports a single fixed EVM network', async () => {
  render(<NetworkFieldFixture single />);
  await selectContactNetwork(fieldPage, { id: 'base', name: 'Base' }, 1000);
  expect(screen.queryByTestId('add-contact-network-picker')).not.toBeInTheDocument();
});

it('the contact E2E driver rejects a choice that closed the picker without changing the selection', async () => {
  render(
    <NetworkField chain="ethereum" networks={networks} network="base" onSelect={jest.fn()} testIdPrefix="add-contact" />
  );
  await expect(selectContactNetwork(fieldPage, { id: 'arbitrum', name: 'Arbitrum' }, 1000)).rejects.toThrow(
    'Contact network selection stayed "Base", expected "Arbitrum".'
  );
});

it('the Send E2E driver opens the picker, changes network and verifies the closed summary', async () => {
  render(<NetworkFieldFixture prefix="send" />);
  await selectSendNetwork(fieldPage, { id: 'arbitrum', name: 'Arbitrum' }, 1000);
  expect(screen.getByTestId('send-network-picker')).toHaveTextContent('Arbitrum');
  expect(screen.getByRole('dialog', { name: 'selectNetwork' })).toHaveAttribute('data-state', 'closed');
});

it('the Send E2E driver reads a single network from its static row without opening a picker', async () => {
  render(<NetworkFieldFixture prefix="send" single />);
  await selectSendNetwork(fieldPage, { id: 'base', name: 'Base' }, 1000);
  expect(screen.queryByTestId('send-network-picker')).not.toBeInTheDocument();
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

it('the Send E2E driver rejects a choice that closed the picker without changing the selection', async () => {
  render(<NetworkField chain="ethereum" networks={networks} network="base" onSelect={jest.fn()} testIdPrefix="send" />);
  await expect(selectSendNetwork(fieldPage, { id: 'arbitrum', name: 'Arbitrum' }, 1000)).rejects.toThrow(
    'Send network selection stayed "Base", expected "Arbitrum".'
  );
});
