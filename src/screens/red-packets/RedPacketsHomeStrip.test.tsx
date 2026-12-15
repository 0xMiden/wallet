import React from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import * as Repo from 'lib/miden/repo';
import * as FeatureAvailability from 'lib/remote-config/use-feature-availability';
import { navigate } from 'lib/woozie';

import { RedPacketsHomeStrip } from './RedPacketsHomeStrip';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, vars?: Record<string, unknown>) => `${key}:${JSON.stringify(vars ?? {})}` })
}));
jest.mock('lib/woozie', () => ({ navigate: jest.fn() }));
jest.mock('app/icons/v2', () => ({
  Icon: ({ name }: { name: string }) => <span data-icon={name} />,
  IconName: { Send: 'send', ChevronRightLucide: 'chevron-right-lucide' }
}));
jest.mock('lib/remote-config/use-feature-availability', () => {
  const actual = jest.requireActual('lib/remote-config/use-feature-availability');
  return {
    __esModule: true,
    ...actual,
    useBridgeConfigSnapshot: jest.fn(actual.useBridgeConfigSnapshot)
  };
});

describe('RedPacketsHomeStrip', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    await Repo.db.open();
    await Repo.claimPackets.clear();
  });

  it('updates the active packet badge while mounted and navigates to /red-packets', async () => {
    await Repo.claimPackets.put({
      packId: 'p1',
      role: 'sent',
      mode: 'group',
      network: 'testnet',
      senderAccountId: '0x11',
      faucetId: '0x22',
      totalAmount: '100',
      slotCount: 1,
      createdAtBlock: 10,
      reclaimHeight: 50,
      createdAt: 1,
      updatedAt: 1,
      slots: [
        {
          index: 0,
          noteId: '0xn1',
          nullifier: '0xnu1',
          serialHex: '0x1',
          digestHex: '0x2',
          tag: 1,
          amount: '100',
          status: 'unclaimed'
        }
      ]
    });

    render(<RedPacketsHomeStrip reveal />);
    const strip = screen.getByTestId('red-packets-home-strip');
    expect(strip).toHaveTextContent('redPacketsTitle');

    await waitFor(() => {
      expect(screen.getByTestId('red-packets-active-badge')).toHaveTextContent('redPacketsActiveCount:{"count":1}');
    });

    const packet = await Repo.claimPackets.get('p1');
    if (!packet) throw new Error('Expected the active fixture packet');
    await Repo.claimPackets.update('p1', { slots: packet.slots.map(slot => ({ ...slot, status: 'claimed' })) });
    await waitFor(() => expect(screen.queryByTestId('red-packets-active-badge')).not.toBeInTheDocument());

    fireEvent.click(strip);
    expect(navigate).toHaveBeenCalledWith('/red-packets');
  });

  it('survives claimPackets read failures and cancellation gracefully', async () => {
    const spy = jest.spyOn(Repo.claimPackets, 'toArray').mockRejectedValueOnce(new Error('closed'));
    const { unmount } = render(<RedPacketsHomeStrip />);
    expect(screen.queryByTestId('red-packets-active-badge')).not.toBeInTheDocument();
    unmount();
    spy.mockRestore();

    let resolveLate!: (rows: never[]) => void;
    const lateSpy = jest.spyOn(Repo.claimPackets, 'toArray').mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveLate = resolve as (rows: never[]) => void;
        }) as unknown as ReturnType<typeof Repo.claimPackets.toArray>
    );
    const lateView = render(<RedPacketsHomeStrip />);
    await waitFor(() => expect(lateSpy).toHaveBeenCalled());
    lateView.unmount();
    resolveLate([]);
    await Promise.resolve();
    lateSpy.mockRestore();
  });

  it('renders null when features.redPackets kill-switch is false', () => {
    const snapshotMock = jest.mocked(FeatureAvailability.useBridgeConfigSnapshot);
    snapshotMock.mockReturnValue({
      network: 'testnet',
      status: 'ready',
      config: { features: { redPackets: false } } as never,
      derived: null,
      lastFetch: null
    });
    const toArraySpy = jest.spyOn(Repo.claimPackets, 'toArray');
    try {
      const { container } = render(<RedPacketsHomeStrip />);
      expect(container).toBeEmptyDOMElement();
      expect(screen.queryByTestId('red-packets-home-strip')).not.toBeInTheDocument();
      expect(toArraySpy).not.toHaveBeenCalled();
    } finally {
      toArraySpy.mockRestore();
      snapshotMock.mockImplementation(
        jest.requireActual<typeof FeatureAvailability>('lib/remote-config/use-feature-availability')
          .useBridgeConfigSnapshot
      );
    }
  });

  it('marks pending during cached Home until bridge config and Dexie count query settle independently', async () => {
    const cachedHome = document.createElement('main');
    cachedHome.dataset.sidebarCachedHome = '';
    document.body.appendChild(cachedHome);
    const snapshotMock = jest.mocked(FeatureAvailability.useBridgeConfigSnapshot);
    let resolveCount!: (rows: never[]) => void;
    const toArraySpy = jest.spyOn(Repo.claimPackets, 'toArray').mockImplementation(
      () =>
        new Promise(resolve => {
          resolveCount = resolve as (rows: never[]) => void;
        }) as unknown as ReturnType<typeof Repo.claimPackets.toArray>
    );
    let unmount: (() => void) | undefined;
    try {
      // Cold-start loading omits config -> !configReady holds pending without querying claimPackets.
      snapshotMock.mockReturnValue({
        network: 'testnet',
        status: 'loading',
        hydrated: false,
        config: null as never,
        derived: null,
        lastFetch: null
      });
      const view = render(<RedPacketsHomeStrip />);
      unmount = view.unmount;
      expect(view.container.querySelector('[data-sidebar-home-card-pending="red-packets"]')).not.toBeNull();
      expect(toArraySpy).not.toHaveBeenCalled();

      // Bridge ready with redPackets enabled, while Dexie count query is still pending.
      snapshotMock.mockReturnValue({
        network: 'testnet',
        status: 'ready',
        hydrated: true,
        config: { features: { redPackets: true } } as never,
        derived: null,
        lastFetch: null
      });
      view.rerender(<RedPacketsHomeStrip />);
      await waitFor(() => expect(toArraySpy).toHaveBeenCalledTimes(1));
      expect(view.container.querySelector('[data-sidebar-home-card-pending="red-packets"]')).not.toBeNull();

      // Settled Dexie count clears pending.
      resolveCount([]);
      await waitFor(() => {
        expect(view.container.querySelector('[data-sidebar-home-card-pending="red-packets"]')).toBeNull();
      });
      expect(screen.getByTestId('red-packets-home-strip')).toBeInTheDocument();

      // Reloading bridge config after countLoaded is already true still marks pending via !configReady.
      snapshotMock.mockReturnValue({
        network: 'testnet',
        status: 'loading',
        hydrated: false,
        config: { features: { redPackets: true } } as never,
        derived: null,
        lastFetch: null
      });
      view.rerender(<RedPacketsHomeStrip />);
      expect(view.container.querySelector('[data-sidebar-home-card-pending="red-packets"]')).not.toBeNull();

      // Bridge settled with redPackets disabled clears pending even when countLoaded resets to false.
      snapshotMock.mockReturnValue({
        network: 'testnet',
        status: 'ready',
        hydrated: true,
        config: { features: { redPackets: false } } as never,
        derived: null,
        lastFetch: null
      });
      view.rerender(<RedPacketsHomeStrip />);
      expect(view.container.querySelector('[data-sidebar-home-card-pending="red-packets"]')).toBeNull();
      expect(screen.queryByTestId('red-packets-home-strip')).toBeNull();
    } finally {
      unmount?.();
      cachedHome.remove();
      toArraySpy.mockRestore();
      snapshotMock.mockImplementation(
        jest.requireActual<typeof FeatureAvailability>('lib/remote-config/use-feature-availability')
          .useBridgeConfigSnapshot
      );
    }
  });
});
