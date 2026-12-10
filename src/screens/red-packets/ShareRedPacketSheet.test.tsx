/* eslint-disable import/first */
import React from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockDetectAvailable = jest.fn();
const mockShareRedPacket = jest.fn();
jest.mock('lib/miden/claim-links/share', () => ({
  detectAvailableShareChannels: () => mockDetectAvailable(),
  shareRedPacket: (...args: unknown[]) => mockShareRedPacket(...args)
}));

jest.mock('components/QRCode', () => ({
  QRCode: ({ address, payload }: { address: string; payload?: string }) => (
    <div data-testid="mock-qr" data-address={address} data-payload={payload} />
  )
}));

jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ open, children }: { open?: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DrawerContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, vars?: Record<string, unknown>) => `${key}:${JSON.stringify(vars ?? {})}` })
}));

jest.mock('app/icons/v2', () => ({
  Icon: ({ name }: { name: string }) => <span data-icon={name} />,
  IconName: { Share: 'share', Send: 'send', Globe: 'globe', Lock: 'lock', Copy: 'copy', QrScan: 'qr-scan' }
}));

import { ShareRedPacketSheet } from './ShareRedPacketSheet';

describe('ShareRedPacketSheet', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDetectAvailable.mockResolvedValue({
      imessage: true,
      telegram: true,
      whatsapp: true,
      signal: true,
      system: true,
      copy: true,
      qr: true,
      installedApps: { imessage: true, telegram: true }
    });
    mockShareRedPacket.mockResolvedValue({ shared: true, method: 'copy' });
  });

  it('renders Level-1 messengers (iMessage on iOS, Telegram, WhatsApp, Signal, Copy, QR, System) and never Discord', async () => {
    render(
      <ShareRedPacketSheet
        open
        onOpenChange={jest.fn()}
        shareUrls={['https://bread.miden.xyz/claim#v=1&p=one', 'https://bread.miden.xyz/claim#v=1&p=two']}
        mode="individual"
        amountDisplay="10"
        symbol="USDCx"
        memo="Gift"
        slotCount={2}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId('share-channel-imessage')).toBeInTheDocument();
    });

    expect(screen.getByTestId('share-channel-telegram')).toBeInTheDocument();
    expect(screen.getByTestId('share-channel-whatsapp')).toBeInTheDocument();
    expect(screen.getByTestId('share-channel-signal')).toBeInTheDocument();
    expect(screen.getByTestId('share-channel-copy')).toBeInTheDocument();
    expect(screen.getByTestId('share-channel-qr')).toBeInTheDocument();
    expect(screen.getByTestId('share-channel-system')).toBeInTheDocument();
    expect(screen.queryByTestId('share-channel-discord')).not.toBeInTheDocument();

    // Switch to slot 1 and toggle QR
    fireEvent.click(screen.getByTestId('share-slot-1'));
    fireEvent.click(screen.getByTestId('share-channel-qr'));
    const qr = screen.getByTestId('mock-qr');
    expect(qr).toHaveAttribute('data-address', 'https://bread.miden.xyz/claim#v=1&p=two');
    expect(qr).toHaveAttribute('data-payload', 'plain');

    // Trigger Telegram share
    mockShareRedPacket.mockResolvedValueOnce({ shared: true, method: 'telegram' });
    fireEvent.click(screen.getByTestId('share-channel-telegram'));
    await waitFor(() => {
      expect(mockShareRedPacket).toHaveBeenCalledWith(
        'telegram',
        expect.objectContaining({ url: 'https://bread.miden.xyz/claim#v=1&p=two' })
      );
      expect(screen.getByTestId('share-feedback')).toHaveTextContent('redPacketsShareOpened');
    });

    // Copy & failure feedback
    mockShareRedPacket.mockResolvedValueOnce({ shared: true, method: 'copy' });
    fireEvent.click(screen.getByTestId('share-channel-copy'));
    await waitFor(() => expect(screen.getByTestId('share-feedback')).toHaveTextContent('redPacketsLinkCopied'));

    mockShareRedPacket.mockResolvedValueOnce({ shared: false, method: 'signal' });
    fireEvent.click(screen.getByTestId('share-channel-signal'));
    await waitFor(() => expect(screen.getByTestId('share-feedback')).toHaveTextContent('redPacketsShareFailed'));
  });

  it('covers group fallback headline, empty shareUrls disable, open=false, and detect rejection', async () => {
    mockDetectAvailable.mockRejectedValueOnce(new Error('detect fail'));
    const { rerender } = render(
      <ShareRedPacketSheet open={false} onOpenChange={jest.fn()} shareUrls={[]} mode="group" />
    );
    expect(mockDetectAvailable).not.toHaveBeenCalled();

    rerender(<ShareRedPacketSheet open onOpenChange={jest.fn()} shareUrls={[]} mode="group" />);
    await waitFor(() => expect(mockDetectAvailable).toHaveBeenCalledTimes(1));
    expect(screen.getByText('redPacketsSealedGiftFallback:{}')).toBeInTheDocument();
    expect(screen.getByTestId('share-channel-copy')).toBeDisabled();
  });

  it('keeps the share sheet silent and usable after a native cancellation', async () => {
    mockShareRedPacket.mockResolvedValueOnce({ shared: false, method: 'imessage', cancelled: true });
    const fixtureUrl = 'https://example.invalid/packet';
    render(<ShareRedPacketSheet open onOpenChange={jest.fn()} shareUrls={[fixtureUrl]} mode="group" />);

    const button = await screen.findByTestId('share-channel-imessage');
    fireEvent.click(button);

    await waitFor(() => expect(button).toBeEnabled());
    expect(mockShareRedPacket).toHaveBeenCalledWith('imessage', expect.objectContaining({ url: fixtureUrl }));
    expect(screen.queryByTestId('share-feedback')).not.toBeInTheDocument();
  });

  it('sanitizes phishing URLs out of memo in both preview and shared payload', async () => {
    render(
      <ShareRedPacketSheet
        open
        onOpenChange={jest.fn()}
        shareUrls={['https://bread.miden.xyz/claim#v=1&p=one']}
        mode="group"
        amountDisplay="5"
        symbol="USDCx"
        memo="Lucky gift https://evil.example now"
        slotCount={1}
      />
    );

    expect(screen.getByText('"Lucky gift now"')).toBeInTheDocument();
    mockShareRedPacket.mockResolvedValueOnce({ shared: true, method: 'telegram' });
    fireEvent.click(screen.getByTestId('share-channel-telegram'));
    await waitFor(() =>
      expect(mockShareRedPacket).toHaveBeenCalledWith('telegram', expect.objectContaining({ memo: 'Lucky gift now' }))
    );
  });
});
