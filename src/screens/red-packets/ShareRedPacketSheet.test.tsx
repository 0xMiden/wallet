/* eslint-disable import/first */
import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockDetectAvailable = jest.fn();
const mockShareRedPacket = jest.fn();
const mockReportUserVisibleError = jest.fn();
jest.mock('lib/miden/claim-links/share', () => ({
  detectAvailableShareChannels: () => mockDetectAvailable(),
  shareRedPacket: (...args: unknown[]) => mockShareRedPacket(...args)
}));
jest.mock('lib/telemetry/user-visible-error', () => ({
  ...jest.requireActual('lib/telemetry/user-visible-error'),
  reportUserVisibleError: (...args: unknown[]) => mockReportUserVisibleError(...args)
}));

jest.mock('components/QRCode', () => ({
  QRCode: ({ address, payload, sensitive }: { address: string; payload?: string; sensitive?: boolean }) => (
    <div data-testid="mock-qr" data-address={address} data-payload={payload} data-sensitive={sensitive} />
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
  Icon: ({ name, fill }: { name: string; fill?: string }) => <span data-icon={name} data-fill={fill} />,
  IconName: { Share: 'share', Send: 'send', Globe: 'globe', Lock: 'lock', Copy: 'copy', QrScan: 'qr-scan' }
}));

import { ShareRedPacketSheet } from './ShareRedPacketSheet';

describe('ShareRedPacketSheet', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDetectAvailable.mockReturnValue({
      imessage: true,
      telegram: true,
      whatsapp: true,
      signal: true,
      system: true,
      copy: true,
      qr: true
    });
    mockShareRedPacket.mockReset().mockResolvedValue({ shared: true, method: 'copy' });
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
    expect(screen.getByTestId('share-channel-qr').querySelector('[data-icon="qr-scan"]')).toHaveAttribute(
      'data-fill',
      'currentColor'
    );
    expect(screen.getByTestId('share-channel-copy').querySelector('[data-icon="copy"]')).toHaveAttribute(
      'data-fill',
      'none'
    );
    expect(screen.getByTestId('share-channel-system')).toBeInTheDocument();
    expect(screen.queryByTestId('share-channel-discord')).not.toBeInTheDocument();

    // Switch to slot 1 and toggle QR
    const recipientPicker = screen.getByRole('combobox', { name: /redPacketsSelectGiftLink/ });
    fireEvent.change(recipientPicker, { target: { value: '1' } });
    expect(recipientPicker).toHaveValue('1');
    const qrToggle = screen.getByTestId('share-channel-qr');
    fireEvent.click(qrToggle);
    expect(qrToggle).toHaveAttribute('aria-expanded', 'true');
    const qr = screen.getByTestId('mock-qr');
    expect(qr).toHaveAttribute('data-address', 'https://bread.miden.xyz/claim#v=1&p=two');
    expect(qr).toHaveAttribute('data-payload', 'plain');
    expect(qr).toHaveAttribute('data-sensitive', 'true');

    // Trigger Telegram share
    mockShareRedPacket.mockResolvedValueOnce({ shared: true, method: 'system-fallback' });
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
    await waitFor(() => expect(screen.getByTestId('share-feedback')).toHaveAttribute('role', 'alert'));
    expect(screen.getByTestId('share-feedback')).toHaveTextContent('redPacketsShareFailed');
  });

  it.each([
    [true, false, 'imessage-card'],
    [false, true, 'system'],
    [false, false, 'copy']
  ])('puts the available platform action first for Messages=%s and system sharing=%s', (imessage, system, primary) => {
    mockDetectAvailable.mockReturnValue({
      imessage,
      telegram: true,
      whatsapp: true,
      signal: true,
      system,
      copy: true,
      qr: true
    });
    render(
      <ShareRedPacketSheet
        open
        onOpenChange={jest.fn()}
        shareUrls={['https://example.invalid/claim#synthetic']}
        mode="group"
      />
    );

    const firstShareAction = screen
      .getAllByRole('button')
      .find(button => button.dataset.testid?.startsWith('share-channel-'));
    expect(firstShareAction).toBe(screen.getByTestId(`share-channel-${primary}`));
    expect(
      screen.queryAllByRole('button', { name: /redPacketsStageIMessageCard|redPacketsSendIMessageLink/ })
    ).toHaveLength(imessage ? 2 : 0);
  });

  it.each(['imessage', 'telegram', 'whatsapp', 'signal'])('announces a successful direct %s share', async channel => {
    mockShareRedPacket.mockResolvedValueOnce({ shared: true, method: channel });
    render(
      <ShareRedPacketSheet
        open
        onOpenChange={jest.fn()}
        shareUrls={['https://example.test/claim#synthetic']}
        mode="group"
      />
    );

    fireEvent.click(screen.getByTestId(`share-channel-${channel}`));

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('redPacketsMessengerOpened'));
  });

  it('leaves the share sheet idle when the iMessage composer is cancelled', async () => {
    let finishShare!: (result: { shared: boolean; method: string; cancelled: boolean }) => void;
    mockShareRedPacket.mockReturnValueOnce(
      new Promise(resolve => {
        finishShare = resolve;
      })
    );
    render(
      <ShareRedPacketSheet
        open
        onOpenChange={jest.fn()}
        shareUrls={['https://example.test/claim#synthetic']}
        mode="group"
      />
    );

    const imessage = screen.getByRole('button', { name: /redPacketsSendIMessageLink/ });
    fireEvent.click(imessage);
    expect(imessage).toBeDisabled();
    finishShare({ shared: false, method: 'imessage', cancelled: true });
    await waitFor(() => expect(imessage).toBeEnabled());
    expect(mockShareRedPacket).toHaveBeenCalledWith(
      'imessage',
      expect.objectContaining({ url: 'https://example.test/claim#synthetic' })
    );
    expect(screen.queryByTestId('share-feedback')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('covers group fallback headline, empty shareUrls disable, and open=false', () => {
    const { rerender } = render(
      <ShareRedPacketSheet open={false} onOpenChange={jest.fn()} shareUrls={[]} mode="group" />
    );
    expect(mockDetectAvailable).not.toHaveBeenCalled();

    rerender(<ShareRedPacketSheet open onOpenChange={jest.fn()} shareUrls={[]} mode="group" />);
    expect(mockDetectAvailable).toHaveBeenCalledTimes(1);
    expect(screen.getByText('redPacketsSealedGiftFallback:{}')).toBeInTheDocument();
    expect(screen.getByTestId('share-channel-copy')).toBeDisabled();
  });

  it('prepares the selected individual gift with its own amount and announces the draft instructions', async () => {
    const shareUrls = ['https://bread.miden.xyz/claim#v=1&p=one', 'https://bread.miden.xyz/claim#v=1&p=two'];
    const slotDetails = { slotAmounts: [3_000_000n, 7_000_000n] };
    mockShareRedPacket.mockResolvedValueOnce({ method: 'imessage-card', staged: true });
    render(
      <ShareRedPacketSheet
        open
        onOpenChange={jest.fn()}
        shareUrls={shareUrls}
        mode="individual"
        amount={10_000_000n}
        decimals={6}
        symbol="USDCx"
        slotCount={2}
        {...slotDetails}
      />
    );

    fireEvent.change(screen.getByRole('combobox', { name: /redPacketsSelectGiftLink/ }), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: /redPacketsStageIMessageCard/ }));
    await waitFor(() => {
      expect(mockShareRedPacket).toHaveBeenCalledWith(
        'imessage-card',
        expect.objectContaining({ url: shareUrls[1], slotIndex: 1, amountDisplay: '7', symbol: 'USDCx' })
      );
      expect(screen.getByRole('status')).toHaveTextContent('redPacketsIMessageCardReady');
    });
    expect(screen.getByRole('status')).not.toHaveTextContent('redPacketsShareOpened');
    expect(screen.getByText('7 USDCx')).toBeInTheDocument();
    expect(screen.queryByText('10 USDCx')).not.toBeInTheDocument();
  });

  it('reports that card preparation failed while keeping the text link and Copy actions available', async () => {
    mockShareRedPacket.mockResolvedValueOnce({ method: 'imessage-card', staged: false });
    render(
      <ShareRedPacketSheet
        open
        onOpenChange={jest.fn()}
        shareUrls={['https://example.invalid/claim#gift']}
        mode="group"
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /redPacketsStageIMessageCard/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('redPacketsIMessageCardFailed');
    expect(screen.getByRole('button', { name: /redPacketsSendIMessageLink/ })).toBeEnabled();
    expect(screen.getByTestId('share-channel-copy')).toBeEnabled();
  });

  it('filters used links while keeping the available gift numbers, amounts and native indices', async () => {
    const shareUrls = [
      'https://example.invalid/claim#gift-a',
      'https://example.invalid/claim#gift-b',
      'https://example.invalid/claim#gift-c'
    ];
    const availability = { availableSlotIndices: [1, 2] };
    render(
      <ShareRedPacketSheet
        open
        onOpenChange={jest.fn()}
        shareUrls={shareUrls}
        mode="individual"
        slotAmounts={[3_000_000n, 7_000_000n, 9_000_000n]}
        decimals={6}
        symbol="USDCx"
        slotCount={3}
        {...availability}
      />
    );

    const picker = screen.getByRole('combobox', { name: /redPacketsSelectGiftLink/ });
    expect(screen.queryByRole('option', { name: /"index":1/ })).not.toBeInTheDocument();
    expect(picker).toHaveValue('1');
    expect(screen.getByText('7 USDCx')).toBeVisible();
    fireEvent.change(picker, { target: { value: '2' } });
    fireEvent.click(screen.getByTestId('share-channel-imessage'));
    await waitFor(() =>
      expect(mockShareRedPacket).toHaveBeenCalledWith(
        'imessage',
        expect.objectContaining({ url: shareUrls[2], slotIndex: 2, amountDisplay: '9' })
      )
    );
  });

  it('describes a failed copy and clears earlier copy feedback when the gift changes', async () => {
    render(
      <ShareRedPacketSheet
        open
        onOpenChange={jest.fn()}
        shareUrls={['https://example.invalid/claim#gift-a', 'https://example.invalid/claim#gift-b']}
        mode="individual"
      />
    );

    const copy = screen.getByTestId('share-channel-copy');
    fireEvent.click(copy);
    await waitFor(() => expect(screen.getByTestId('share-feedback')).toHaveTextContent('redPacketsLinkCopied'));
    fireEvent.change(screen.getByRole('combobox', { name: /redPacketsSelectGiftLink/ }), { target: { value: '1' } });
    expect(screen.queryByTestId('share-feedback')).not.toBeInTheDocument();

    mockShareRedPacket.mockResolvedValueOnce({ shared: false, method: 'copy' });
    fireEvent.click(copy);
    await waitFor(() => expect(screen.getByTestId('share-feedback')).toHaveAttribute('role', 'alert'));
    expect(screen.getByTestId('share-feedback')).toHaveTextContent('redPacketsCopyFailed');
  });

  it('discards copy feedback from a previous gift after the sheet switches to a new link', async () => {
    let finishCopy!: (result: { shared: boolean; method: string }) => void;
    mockShareRedPacket.mockReturnValueOnce(
      new Promise(resolve => {
        finishCopy = resolve;
      })
    );
    const { rerender } = render(
      <ShareRedPacketSheet
        open
        onOpenChange={jest.fn()}
        shareUrls={['https://example.invalid/claim#gift-a']}
        mode="group"
      />
    );
    fireEvent.click(screen.getByTestId('share-channel-copy'));

    rerender(
      <ShareRedPacketSheet
        open
        onOpenChange={jest.fn()}
        shareUrls={['https://example.invalid/claim#gift-b']}
        mode="group"
      />
    );
    await act(async () => finishCopy({ shared: true, method: 'copy' }));
    expect(screen.getByTestId('share-channel-copy')).toBeEnabled();
    expect(screen.queryByTestId('share-feedback')).not.toBeInTheDocument();
  });

  it('uses the sealed gift preview when an individual gift has no public slot amount', async () => {
    const url = 'https://bread.miden.xyz/claim#v=1&p=gift';
    render(
      <ShareRedPacketSheet
        open
        onOpenChange={jest.fn()}
        shareUrls={[url]}
        mode="individual"
        amount={10_000_000n}
        decimals={6}
        symbol="USDCx"
      />
    );

    expect(screen.getByText('redPacketsSealedGiftFallback:{}')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('share-channel-imessage'));
    await waitFor(() => expect(mockShareRedPacket).toHaveBeenCalledTimes(1));
    expect(mockShareRedPacket.mock.calls[0]?.[1]).toMatchObject({ url });
    expect(mockShareRedPacket.mock.calls[0]?.[1]?.amountDisplay).toBeUndefined();
  });

  it('sanitizes phishing URLs out of memo in both preview and shared payload', async () => {
    const slotDetails = { slotAmounts: [2_000_000n, 3_000_000n] };
    render(
      <ShareRedPacketSheet
        open
        onOpenChange={jest.fn()}
        shareUrls={['https://bread.miden.xyz/claim#v=1&p=one']}
        mode="group"
        amount={5_000_000n}
        decimals={6}
        symbol="USDCx"
        memo="Lucky gift https://evil.example now"
        slotCount={2}
        {...slotDetails}
      />
    );

    expect(screen.getByText('5 USDCx')).toBeInTheDocument();
    expect(screen.getByText('redPacketsGroupSlotsSummary:{"count":2}')).toBeInTheDocument();
    expect(screen.getByText('redPacketsPacketTotal:{}')).toBeInTheDocument();
    expect(screen.getByTestId('red-packet-opening')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByText('"Lucky gift now"')).toBeInTheDocument();
    mockShareRedPacket.mockResolvedValueOnce({ shared: true, method: 'telegram' });
    fireEvent.click(screen.getByTestId('share-channel-telegram'));
    await waitFor(() =>
      expect(mockShareRedPacket).toHaveBeenCalledWith(
        'telegram',
        expect.objectContaining({ amountDisplay: '5', symbol: 'USDCx', memo: 'Lucky gift now' })
      )
    );
  });

  it('reports closed copy failure diagnostics for direct copy, fallback copy, omitted fields, and thrown copy paths', async () => {
    const shareUrl = 'https://bread.miden.xyz/claim#v=1&p=secret';
    const directFail = {
      shared: false,
      method: 'copy',
      copyFailureReason: 'not_allowed',
      documentFocused: 'no'
    };
    const fallbackFail = {
      shared: false,
      method: 'copy-fallback',
      copyFailureReason: 'clipboard_api_unavailable',
      documentFocused: 'yes'
    };

    const { rerender } = render(
      <ShareRedPacketSheet
        open
        onOpenChange={jest.fn()}
        shareUrls={[shareUrl]}
        packId="pack-99"
        mode="group"
        memo="Gift"
        symbol="USDCx"
        amountDisplay="5"
      />
    );

    mockShareRedPacket.mockResolvedValueOnce(directFail);
    fireEvent.click(screen.getByTestId('share-channel-copy'));
    await waitFor(
      () =>
        expect(mockReportUserVisibleError).toHaveBeenCalledWith('redPacketsCopyFailed', 'notice', {
          kind: 'red_packet_copy_failed',
          copyMethod: 'copy',
          copyFailureReason: 'not_allowed',
          documentFocused: 'no'
        }),
      { timeout: 2500 }
    );

    mockReportUserVisibleError.mockClear();
    mockShareRedPacket.mockResolvedValueOnce(fallbackFail);
    fireEvent.click(screen.getByTestId('share-channel-system'));
    await waitFor(
      () =>
        expect(mockReportUserVisibleError).toHaveBeenCalledWith('redPacketsCopyFailed', 'notice', {
          kind: 'red_packet_copy_failed',
          copyMethod: 'copy_fallback',
          copyFailureReason: 'clipboard_api_unavailable',
          documentFocused: 'yes'
        }),
      { timeout: 2500 }
    );

    mockReportUserVisibleError.mockClear();
    mockShareRedPacket.mockResolvedValueOnce({ shared: false, method: 'copy' });
    fireEvent.click(screen.getByTestId('share-channel-copy'));
    await waitFor(
      () =>
        expect(mockReportUserVisibleError).toHaveBeenCalledWith('redPacketsCopyFailed', 'notice', {
          kind: 'red_packet_copy_failed',
          copyMethod: 'copy',
          copyFailureReason: 'unavailable',
          documentFocused: 'unavailable'
        }),
      { timeout: 2500 }
    );

    mockReportUserVisibleError.mockClear();
    mockShareRedPacket.mockRejectedValueOnce(new Error(`${shareUrl} 0xdeadbeef 420.50 pack-99`));
    fireEvent.click(screen.getByTestId('share-channel-copy'));
    await waitFor(
      () =>
        expect(mockReportUserVisibleError).toHaveBeenCalledWith('redPacketsCopyFailed', 'notice', {
          kind: 'red_packet_copy_failed',
          copyMethod: 'copy',
          copyFailureReason: 'unavailable',
          documentFocused: 'unavailable'
        }),
      { timeout: 2500 }
    );
    expect(JSON.stringify(mockReportUserVisibleError.mock.calls)).not.toMatch(/v=1&p=|0xdeadbeef|420\.50|pack-99/);

    mockReportUserVisibleError.mockClear();
    mockShareRedPacket.mockRejectedValueOnce(new Error('system fail'));
    fireEvent.click(screen.getByTestId('share-channel-system'));
    await waitFor(() => expect(mockReportUserVisibleError).toHaveBeenCalledWith('redPacketsShareFailed', 'notice'), {
      timeout: 2500
    });

    rerender(<ShareRedPacketSheet open={false} onOpenChange={jest.fn()} shareUrls={[shareUrl]} mode="group" />);
  }, 10000);
});
