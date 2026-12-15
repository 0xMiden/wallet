import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MotionConfig } from 'framer-motion';

import { FlowPresentationProvider } from 'components/flow/FlowPresentation';
import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';
import { Drawer, DrawerContent, DrawerTitle } from 'lib/ui/drawer';

import type { BridgeNetwork } from './bridge-networks';
import type { NetworkOption } from './NetworkField';
import { SelectRecipient, SelectRecipientProps } from './SelectRecipient';

jest.mock('lib/telemetry/user-visible-error', () => ({ reportUserVisibleError: jest.fn() }));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

const ETH_ADDRESS = '0x71C7656EC7ab88b098defB751B7401B5f6d8976F';
const MIDEN_ADDRESS = 'mtst1recipient';
const SOLANA_ADDRESS = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const mockBridgeNetworks: BridgeNetwork[] = [{ id: 'sepolia', name: 'Sepolia', chainId: 11155111 }];
jest.mock('./bridge-networks', () => ({
  get BRIDGE_NETWORKS() {
    return mockBridgeNetworks;
  }
}));

// `components/Button` pulls in framer-motion, Capacitor haptics and the icon
// barrel transitively. We stub it with a plain <button> that still renders
// `iconLeft` (so the internal AddressBookIcon SVG is exercised) and forwards
// onClick/disabled/className/data-testid, keeping the test focused on
// SelectRecipient's own branches.
jest.mock('components/Button', () => {
  const ReactMock = require('react');
  return {
    __esModule: true,
    ButtonVariant: { Primary: 'primary', Secondary: 'secondary', Ghost: 'ghost' },
    Button: ({ variant: _variant, accent, title, iconLeft, children, ...rest }: any) =>
      ReactMock.createElement('button', { type: 'button', 'data-accent': accent, ...rest }, iconLeft, children ?? title)
  };
});

function baseRecipientProps(overrides: Partial<SelectRecipientProps> = {}): SelectRecipientProps {
  return {
    address: '',
    isValidAddress: false,
    chain: 'miden',
    onAddressChange: jest.fn(),
    onAddressBook: jest.fn(),
    onSelectNetwork: jest.fn(),
    onConfirm: jest.fn(),
    ...overrides
  };
}

function renderRecipient(overrides: Partial<SelectRecipientProps> = {}) {
  const props = baseRecipientProps(overrides);

  render(<SelectRecipient {...props} />);
  return props;
}

describe('SelectRecipient', () => {
  it.each<Partial<SelectRecipientProps> & { isValidAddress: boolean }>([
    { address: '', isValidAddress: false, chain: 'miden' },
    { address: MIDEN_ADDRESS, isValidAddress: true, chain: 'miden' },
    { address: ETH_ADDRESS, isValidAddress: true, chain: 'ethereum', network: 'sepolia' }
  ])('labels the recipient step Continue for $chain ($isValidAddress)', overrides => {
    const props = renderRecipient(overrides);
    const button = screen.getByRole('button', { name: 'continue' });

    expect(button).toBe(screen.getByTestId('send-recipient-confirm'));
    expect(screen.queryByRole('button', { name: 'confirm' })).not.toBeInTheDocument();
    expect(button.hasAttribute('disabled')).toBe(!overrides.isValidAddress);
    fireEvent.click(button);
    expect(props.onConfirm).toHaveBeenCalledTimes(overrides.isValidAddress ? 1 : 0);
  });

  it('titles the step as the tab, with the entry below it over pills that wrap rather than scroll', () => {
    renderRecipient({ onScan: jest.fn() });
    const title = screen.getByRole('heading', { level: 1 });
    expect(title).toHaveClass('text-title-tab');
    expect(screen.getByTestId('send-recipient-input')).toHaveClass('text-hero-name');

    // The row used to be a sideways scroller bleeding past the page margin, and the bleed let the
    // column be dragged out from under its own title. Scan QR code goes to a second line instead.
    const pills = screen.getByTestId('send-address-book').parentElement;
    expect(pills).toHaveClass('flex-wrap');
    expect(pills?.className).not.toMatch(/overflow-x-|-mx-/);
  });

  // Focus returns in a microtask after the panel closes; the panel's exit animates, as it does in
  // the app. A case per dropdown, so cleanup clears the floating portals between mounts.
  describe('command dropdown anchors', () => {
    const anchors: Record<string, HTMLElement | null> = {};
    // One drawer per case: two modal focus managers mounted together fight over the return in jsdom.
    const Harness: React.FC<{ paste: boolean; target: 'book' | 'scan' }> = ({ paste, target }) => {
      const addressBookAnchorRef = React.useRef<HTMLElement>(null);
      const scanAnchorRef = React.useRef<HTMLElement>(null);
      React.useEffect(() => {
        anchors.book = addressBookAnchorRef.current;
        anchors.scan = scanAnchorRef.current;
      });
      const [open, setOpen] = React.useState(false);
      const anchorRef = target === 'book' ? addressBookAnchorRef : scanAnchorRef;
      return (
        <MotionConfig reducedMotion="never">
          <FlowPresentationProvider value="command">
            <SelectRecipient
              {...baseRecipientProps({
                onPaste: paste ? jest.fn() : undefined,
                onScan: () => setOpen(true),
                onAddressBook: () => setOpen(true),
                addressBookAnchorRef,
                scanAnchorRef
              })}
            />
            <Drawer open={open} onOpenChange={next => !next && setOpen(false)} anchorRef={anchorRef}>
              <DrawerContent>
                <DrawerTitle>{target}</DrawerTitle>
                <button>inside</button>
              </DrawerContent>
            </Drawer>
          </FlowPresentationProvider>
        </MotionConfig>
      );
    };

    it.each([
      ['with Paste mounted, the scan dropdown', true, 'scanQrTitle', 'scan'],
      ['with Paste mounted, the address-book dropdown', true, 'addressBook', 'book'],
      ['with no Paste, the scan dropdown', false, 'scanQrTitle', 'scan']
    ] as const)('returns Escape focus to its own pill: %s', async (_label, paste, name, target) => {
      render(<Harness paste={paste} target={target} />);
      const pill = screen.getByRole('button', { name });
      expect(anchors[target]).toBe(pill);
      pill.focus();
      fireEvent.click(pill);
      const dlg = await screen.findByRole('dialog', { name: target });
      await waitFor(() => expect(screen.getByRole('button', { name: 'inside' })).toHaveFocus());
      fireEvent.keyDown(dlg, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog', { name: target })).toBeNull());
      await waitFor(() => expect(pill).toHaveFocus());
    });
  });

  it('hands the add-contact dropdown the add-to-contacts pill', () => {
    const addContactAnchorRef = React.createRef<HTMLElement>();
    renderRecipient({
      address: MIDEN_ADDRESS,
      isValidAddress: true,
      canAddContact: true,
      onAddContact: jest.fn(),
      addContactAnchorRef
    });
    expect(addContactAnchorRef.current).toBe(screen.getByRole('button', { name: 'addToContactsPrompt' }));
  });

  it('keeps the prompt while the recipient field is focused, with a blinking caret before it while empty', () => {
    renderRecipient({ onScan: jest.fn() });
    const field = screen.getByTestId('send-recipient-input');
    expect(field).not.toHaveClass('focus:placeholder:text-transparent');
    expect(field).toHaveAttribute('placeholder');
    // Idle and empty: a decorative caret sits before the prompt.
    expect(document.querySelector('span[aria-hidden="true"].bg-accent-send')).toBeInTheDocument();
    // Focused and still empty, it stays: iOS draws no caret over a placeholder.
    fireEvent.focus(field);
    expect(document.querySelector('span[aria-hidden="true"].bg-accent-send')).toBeInTheDocument();
  });

  it('uses the chain-aware address placeholder and leaves unknown recipients plain', () => {
    renderRecipient({ address: ETH_ADDRESS, isValidAddress: true, chain: 'ethereum', onScan: jest.fn() });

    // Localised, like every other string on the page: the placeholder and the scan label used to
    // be English literals held in a `const`, which `lint:i18n` cannot see (it only reads JSX).
    expect(screen.getByTestId('send-recipient-input')).toHaveAttribute('placeholder', 'sendRecipientPlaceholder');
    expect(screen.queryByTestId('send-recipient-avatar')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'scanQrTitle' })).not.toBeInTheDocument();
  });

  it('shows Scan QR code with extracted icons and compact action pills while the address field is empty', () => {
    renderRecipient({ onScan: jest.fn() });

    expect(screen.getByRole('button', { name: 'scanQrTitle' })).toBeInTheDocument();
    expect(screen.getByTestId('send-address-book-icon')).toBeInTheDocument();
    expect(screen.getByTestId('send-scan')).toBeInTheDocument();
    // Both pills are the app's shared Pill, so they are the same height, padding and type
    // scale as every other chip (the network chip beside them included).
    expect(screen.getByText('addressBook').closest('button')).toHaveClass('h-8', 'px-3', 'rounded-full', 'text-pill');
    // Scan is the same pill with only its QR icon, named for assistive tech by its label.
    expect(screen.getByRole('button', { name: 'scanQrTitle' })).toHaveClass(
      'h-8',
      'aspect-square',
      'px-0',
      'rounded-full'
    );
  });

  it('shows the saved contact identity when a recipient name is provided', () => {
    renderRecipient({
      address: ETH_ADDRESS,
      isValidAddress: true,
      chain: 'ethereum',
      recipientName: 'Charlie'
    });

    expect(screen.getByText('Charlie')).toBeInTheDocument();
    expect(screen.getByTestId('send-recipient-avatar')).toHaveTextContent('C');
    expect(screen.getByTestId('send-recipient-input')).toHaveClass('text-body-sm');
    expect(screen.getByTestId('send-recipient-input')).toHaveValue(ETH_ADDRESS);
  });

  it('keeps a typed Miden Name primary and shows its resolved destination below it', () => {
    renderRecipient({
      address: 'alice.miden',
      recipientName: 'alice.miden',
      resolvedAddress: MIDEN_ADDRESS,
      isValidAddress: true
    });
    expect(screen.getByTestId('send-recipient-input')).toHaveValue('alice.miden');
    expect(screen.getByTestId('send-recipient-input')).toHaveClass('text-hero-name');
    expect(screen.queryByTestId('send-recipient-name')).not.toBeInTheDocument();
    expect(screen.getByTestId('send-resolved-address')).toHaveTextContent(MIDEN_ADDRESS);
  });

  it('shows the only bridge network as a fact rather than a lone selectable chip', () => {
    renderRecipient({ address: ETH_ADDRESS, isValidAddress: true, chain: 'ethereum', network: 'sepolia' });

    const chip = screen.getByTestId('send-network-sepolia');
    expect(chip.tagName).not.toBe('BUTTON');
    expect(chip).toHaveTextContent('Sepolia');
  });

  it('offers bridge networks in a picker once there is more than one', () => {
    mockBridgeNetworks.push({ id: 'base', name: 'Base', chainId: 8453 });
    try {
      const props = renderRecipient({ address: ETH_ADDRESS, isValidAddress: true, chain: 'ethereum' });

      expect(screen.getByTestId('send-recipient-confirm')).toBeDisabled();
      fireEvent.click(screen.getByTestId('send-network-picker'));
      expect(screen.getByTestId('send-network-sepolia')).toHaveAttribute('aria-pressed', 'false');
      fireEvent.click(screen.getByTestId('send-network-base'));
      expect(props.onSelectNetwork).toHaveBeenCalledWith('base');
    } finally {
      mockBridgeNetworks.pop();
    }
  });

  it.each(['', '0x1234'])('defaults to Miden before the recipient address is valid (%j)', address => {
    const networks: NetworkOption[] = [...mockBridgeNetworks, { id: 'solana', name: 'Solana', kind: 'solana' }];
    const props = renderRecipient({ address, isValidAddress: false, chain: address ? 'ethereum' : 'miden', networks });

    const picker = screen.getByRole('button', { name: 'miden' });
    fireEvent.click(picker);
    expect(screen.getByTestId('send-network-miden')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('send-network-sepolia')).toHaveTextContent('Sepolia');
    expect(screen.queryByTestId('send-network-solana')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('send-network-solana'));

    expect(props.onSelectNetwork).toHaveBeenCalledWith('solana');
    expect(screen.getByTestId('send-recipient-confirm')).toBeDisabled();
  });

  it('offers Miden after a cross-chain network has been selected', () => {
    const props = renderRecipient({ network: 'sepolia' });

    fireEvent.click(screen.getByRole('button', { name: 'Sepolia' }));
    expect(screen.getByTestId('send-network-sepolia')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByTestId('send-network-miden'));

    expect(props.onSelectNetwork).toHaveBeenCalledWith('miden');
  });

  it('offers only EVM networks for a valid EVM recipient', () => {
    const networks: NetworkOption[] = [...mockBridgeNetworks, { id: 'solana', name: 'Solana', kind: 'solana' }];
    renderRecipient({ address: ETH_ADDRESS, isValidAddress: true, chain: 'ethereum', networks });

    fireEvent.click(screen.getByTestId('send-network-picker'));
    expect(screen.getByTestId('send-network-sepolia')).toBeInTheDocument();
    expect(screen.queryByTestId('send-network-miden')).not.toBeInTheDocument();
    expect(screen.queryByTestId('send-network-solana')).not.toBeInTheDocument();
    expect(screen.getByTestId('send-recipient-confirm')).toBeDisabled();
  });

  it('enables EVM confirmation once the network is set', () => {
    renderRecipient({ address: ETH_ADDRESS, isValidAddress: true, chain: 'ethereum', network: 'sepolia' });

    expect(screen.getByTestId('send-recipient-confirm')).toBeEnabled();
  });

  it('gives Confirm the send flow colour', () => {
    renderRecipient();

    expect(screen.getByTestId('send-recipient-confirm')).toHaveAttribute('data-accent', 'send');
  });

  it('shows a Solana recipient its one NEAR Intents network and enables Continue once it is selected', () => {
    const networks: NetworkOption[] = [...mockBridgeNetworks, { id: 'solana', name: 'Solana', kind: 'solana' }];
    renderRecipient({ address: SOLANA_ADDRESS, isValidAddress: true, chain: 'solana', networks, network: 'solana' });

    expect(screen.getByTestId('send-network-solana')).toHaveTextContent('Solana');
    expect(screen.queryByTestId('send-network-picker')).not.toBeInTheDocument();
    expect(screen.queryByTestId('send-network-sepolia')).not.toBeInTheDocument();
    expect(screen.getByTestId('send-recipient-confirm')).toBeEnabled();
  });

  it('keeps Continue disabled for a Solana recipient while no Solana network is selected', () => {
    renderRecipient({ address: SOLANA_ADDRESS, isValidAddress: true, chain: 'solana', network: 'sepolia' });

    expect(screen.getByTestId('send-recipient-confirm')).toBeDisabled();
  });

  it('shows the unsupported-network message for a recipient the wallet cannot send to', () => {
    renderRecipient({ address: SOLANA_ADDRESS, isValidAddress: false, error: 'recipientNetworkUnsupported' });

    expect(screen.getByText('recipientNetworkUnsupported')).toBeInTheDocument();
    expect(screen.getByTestId('send-network-options')).toBeInTheDocument();
    expect(screen.getByTestId('send-recipient-confirm')).toBeDisabled();
  });

  it('shows Miden as the network for a valid Miden recipient', () => {
    renderRecipient({ address: MIDEN_ADDRESS, isValidAddress: true, chain: 'miden' });

    expect(screen.getByTestId('send-network-options')).toBeInTheDocument();
    expect(screen.getByTestId('send-network-miden')).toHaveTextContent('miden');
    expect(screen.getByTestId('send-recipient-confirm')).toBeEnabled();
  });
});

describe('SelectRecipient — recent recipients', () => {
  const RECENTS = [
    { address: 'mtst1recent_alice', name: 'Alice', chain: 'miden' as const, sendCount: 4 },
    { address: ETH_ADDRESS, chain: 'ethereum' as const, networkName: 'Sepolia', sendCount: 1 },
    { address: '0x1111111111111111111111111111111111111111', chain: 'ethereum' as const, sendCount: 0 }
  ];

  it('marks the first row as the last address sent to and counts the sends of each row', () => {
    renderRecipient({ recents: RECENTS });

    const rows = screen.getAllByTestId('send-recent-recipient');
    expect(screen.getAllByTestId('send-recent-last-sent')).toHaveLength(1);
    expect(rows[0]).toContainElement(screen.getByTestId('send-recent-last-sent'));
    expect(rows[0]).toHaveAttribute(
      'aria-label',
      'Alice, recentRecipientLastSent, mtst1recent_alice, recentRecipientSendCountPlural'
    );
    // The test `t` returns the key, so the plural label is its key; a row with no counted send has no badge.
    const countBadges = screen.getAllByTestId('send-recent-send-count');
    expect(countBadges.map(el => el.textContent)).toEqual([
      'recentRecipientSendCountPlural',
      'recentRecipientSendCountOne'
    ]);
    // The count pill sits inside a bg-fill card, so it uses bg-page rather than blending into bg-fill.
    expect(countBadges[0]).toHaveClass('bg-page', 'border-hairline', 'text-muted');
    expect(rows[2]!.querySelector('[data-testid="send-recent-send-count"]')).toBeNull();
  });

  it('never marks a failed-only row with sendCount 0 as Last sent', () => {
    renderRecipient({
      recents: [
        { address: '0x1111111111111111111111111111111111111111', chain: 'ethereum', sendCount: 0 },
        { address: 'mtst1recent_alice', name: 'Alice', chain: 'miden', sendCount: 2 }
      ]
    });

    const rows = screen.getAllByTestId('send-recent-recipient');
    expect(screen.getAllByTestId('send-recent-last-sent')).toHaveLength(1);
    expect(rows[0]!.querySelector('[data-testid="send-recent-last-sent"]')).toBeNull();
    expect(rows[1]).toContainElement(screen.getByTestId('send-recent-last-sent'));
  });

  it('omits Last sent when every recent row has sendCount 0', () => {
    renderRecipient({
      recents: [{ address: '0x1111111111111111111111111111111111111111', chain: 'ethereum', sendCount: 0 }]
    });

    expect(screen.queryByTestId('send-recent-last-sent')).not.toBeInTheDocument();
  });

  it('lists recents with names, a network badge per row and a network fallback, and fills on tap', () => {
    const onSelectRecent = jest.fn();
    renderRecipient({ recents: RECENTS, onSelectRecent });

    expect(screen.getByText('recent')).toBeInTheDocument();
    expect(screen.getAllByTestId('send-recent-recipient')).toHaveLength(3);

    // A saved contact shows its name; an unknown address falls back to the truncated form.
    expect(screen.getByText('Alice')).toBeInTheDocument();
    // The network rides the avatar as a badge, so the row never spends its second line on it.
    expect(screen.getAllByTestId('contact-avatar').map(el => el.dataset.network)).toEqual([
      'miden',
      'ethereum',
      'ethereum'
    ]);
    // Only a named recipient shows the address on the second line; the others already show it
    // above, so that line names their network instead (falling back to Ethereum).
    expect(screen.getByText('Sepolia')).toBeInTheDocument();
    expect(screen.getByText('ethereum')).toBeInTheDocument();

    fireEvent.click(screen.getAllByTestId('send-recent-recipient')[0]!);
    expect(onSelectRecent).toHaveBeenCalledWith(RECENTS[0]);
  });

  it('names the chain of a Solana, Bitcoin or NEAR recent, with no network badge', () => {
    renderRecipient({
      recents: [
        { address: SOLANA_ADDRESS, chain: 'solana', networkName: 'Solana (config)', sendCount: 1 },
        { address: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq', chain: 'bitcoin', sendCount: 1 },
        { address: 'alice.near', chain: 'near', sendCount: 1 }
      ]
    });

    expect(screen.getByText('Solana (config)')).toBeInTheDocument();
    expect(screen.getByText('networkBitcoin')).toBeInTheDocument();
    expect(screen.getByText('networkNear')).toBeInTheDocument();
    expect(screen.getAllByTestId('contact-avatar').map(el => el.dataset.network)).toEqual([
      undefined,
      undefined,
      undefined
    ]);
  });

  it('hides the recents section once an address is entered', () => {
    renderRecipient({ recents: RECENTS, address: MIDEN_ADDRESS });

    expect(screen.queryByTestId('send-recent-recipients')).not.toBeInTheDocument();
  });

  it('renders nothing when there are no recent sends', () => {
    renderRecipient({ recents: [] });

    expect(screen.queryByTestId('send-recent-recipients')).not.toBeInTheDocument();
  });
});

describe('SelectRecipient — add to contacts', () => {
  it('offers to save an unknown valid recipient and opens the add-contact sheet', () => {
    const onAddContact = jest.fn();
    const props = renderRecipient({
      address: MIDEN_ADDRESS,
      isValidAddress: true,
      canAddContact: true,
      onAddContact
    });

    expect(screen.getByText('addToContactsPrompt')).toBeInTheDocument();
    expect(screen.queryByText('addressBook')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('send-address-book'));
    expect(onAddContact).toHaveBeenCalledTimes(1);
    expect(props.onAddressBook).not.toHaveBeenCalled();
  });

  it('keeps the address book pill for a known contact', () => {
    const props = renderRecipient({
      address: MIDEN_ADDRESS,
      isValidAddress: true,
      recipientName: 'Alice',
      onAddContact: jest.fn()
    });

    expect(screen.getByText('addressBook')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('send-address-book'));
    expect(props.onAddressBook).toHaveBeenCalledTimes(1);
  });

  it('falls back to the address book when no add-contact handler is wired', () => {
    const props = renderRecipient({ address: MIDEN_ADDRESS, isValidAddress: true, canAddContact: true });

    expect(screen.getByText('addressBook')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('send-address-book'));
    expect(props.onAddressBook).toHaveBeenCalledTimes(1);
  });
});

describe('SelectRecipient — mobile keyboard (regression)', () => {
  it('labels the return key Done on the address field', () => {
    renderRecipient();
    expect(screen.getByTestId('send-recipient-input').getAttribute('enterkeyhint')).toBe('done');
  });

  it('Enter dismisses the keyboard instead of inserting a newline', () => {
    renderRecipient({ address: MIDEN_ADDRESS });
    const textarea = screen.getByTestId('send-recipient-input') as HTMLTextAreaElement;
    textarea.focus();
    expect(document.activeElement).toBe(textarea);

    // fireEvent returns false when the handler called preventDefault (no newline).
    const notPrevented = fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(notPrevented).toBe(false);
    expect(document.activeElement).not.toBe(textarea);
  });

  it('keeps the confirm footer at a fixed height that only the keyboard shrinks', () => {
    renderRecipient();
    const footer = screen.getByTestId('send-recipient-confirm').parentElement;
    // data-navbar-cushion: the CSS collapses the cushion when the tab bar hides, which is the
    // only way the CTA is guaranteed to stay clear of a bar that draws over it.
    expect(footer?.getAttribute('data-navbar-cushion')).toBe('true');
    expect(footer?.className).toContain('var(--keyboard-height,0px)');
  });
});

describe('SelectRecipient — paste', () => {
  it('shows Paste while the address field is empty and calls onPaste', () => {
    const props = renderRecipient({ onPaste: jest.fn() });

    fireEvent.click(screen.getByTestId('send-paste'));

    expect(screen.getByText('paste')).toBeInTheDocument();
    expect(props.onPaste).toHaveBeenCalledTimes(1);
  });

  it('hides Paste once an address is entered', () => {
    renderRecipient({ address: MIDEN_ADDRESS, isValidAddress: true, onPaste: jest.fn() });

    expect(screen.queryByTestId('send-paste')).not.toBeInTheDocument();
  });

  it('hides Paste when no paste handler is provided', () => {
    renderRecipient();

    expect(screen.queryByTestId('send-paste')).not.toBeInTheDocument();
  });
});

describe('SelectRecipient: clear (#503)', () => {
  const clearButton = () => screen.queryByRole('button', { name: 'clear' });

  it('offers no clear action while the address field is empty', () => {
    renderRecipient();
    expect(clearButton()).toBeNull();
  });

  it('clears an entered address through the change handler typing uses, keeping focus', () => {
    const seen: string[] = [];
    renderRecipient({
      address: MIDEN_ADDRESS,
      onAddressChange: event => {
        seen.push(event.target.value);
      }
    });

    fireEvent.click(screen.getByRole('button', { name: 'clear' }));

    expect(seen).toEqual(['']);
    expect(screen.getByTestId('send-recipient-input')).toHaveFocus();
  });

  it('empties the field and drops the button once its owner takes the empty address', () => {
    const Owner = () => {
      const [address, setAddress] = React.useState(MIDEN_ADDRESS);
      return (
        <SelectRecipient
          {...baseRecipientProps()}
          address={address}
          onAddressChange={event => setAddress(event.target.value)}
        />
      );
    };
    render(<Owner />);

    fireEvent.click(screen.getByRole('button', { name: 'clear' }));

    expect(screen.getByTestId('send-recipient-input')).toHaveValue('');
    expect(clearButton()).toBeNull();
  });

  it('offers to clear an address of only spaces, which the pills already treat as empty', () => {
    const seen: string[] = [];
    renderRecipient({
      address: '   ',
      onPaste: jest.fn(),
      onAddressChange: event => {
        seen.push(event.target.value);
      }
    });
    expect(screen.getByTestId('send-paste')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'clear' }));

    expect(seen).toEqual(['']);
  });

  it('sits at the end of the address line, the field shrinking for it', () => {
    renderRecipient({ address: MIDEN_ADDRESS });
    const field = screen.getByTestId('send-recipient-input');
    const clear = screen.getByRole('button', { name: 'clear' });
    expect(clear.parentElement).toBe(field.parentElement);
    expect(field).toHaveClass('min-w-0', 'flex-1');
    expect(field).not.toHaveClass('w-full');
    expect(clear).toHaveClass('-my-2');
    expect(clear).not.toHaveClass('-mr-3');
  });
});

describe('SelectRecipient — address field growth', () => {
  // The field measures with height:auto, which cannot be interpolated, so the height it is drawn
  // at has to go back before the new one or the CSS transition is cancelled. Restoring the last
  // inline target instead snapped the field for a keystroke that landed mid-grow.
  it('writes back the height it is drawn at before the new height', () => {
    const { rerender } = render(<SelectRecipient {...baseRecipientProps()} address="mtst1a" />);
    const field = screen.getByTestId('send-recipient-input') as HTMLTextAreaElement;

    // One wrapped line is already applied, and the field is mid-transition at 90px.
    field.style.height = '120px';
    jest.spyOn(window, 'getComputedStyle').mockReturnValue({ height: '90px' } as CSSStyleDeclaration);
    const writes: string[] = [];
    Object.defineProperty(field.style, 'height', {
      configurable: true,
      get: () => writes[writes.length - 1] ?? '120px',
      set: (value: string) => writes.push(value)
    });
    Object.defineProperty(field, 'scrollHeight', { value: 150, configurable: true });

    rerender(<SelectRecipient {...baseRecipientProps()} address="mtst1abcdefghijklmnop" />);

    expect(writes).toEqual(['auto', '90px', '150px']);
  });
});

describe('SelectRecipient user-visible errors', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    jest.spyOn(window, 'scrollTo').mockImplementation(() => {});
    jest.useFakeTimers({ doNotFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
    jest.mocked(reportUserVisibleError).mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const settleMotion = async () => {
    await act(async () => {
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });
  };

  it('forwards only the current invalid recipient stage after the existing dwell', async () => {
    const view = render(
      <MotionConfig skipAnimations>
        <SelectRecipient
          {...baseRecipientProps()}
          error="invalidMidenAccountId"
          {...{
            errorDiagnostics: {
              kind: 'recipient_validation' as const,
              recipientValidationStage: 'prefix_rejected' as const
            }
          }}
        />
      </MotionConfig>
    );
    await settleMotion();
    await act(async () => jest.advanceTimersByTimeAsync(999));
    view.rerender(
      <MotionConfig skipAnimations>
        <SelectRecipient
          {...baseRecipientProps()}
          error="invalidMidenAccountId"
          {...{
            errorDiagnostics: {
              kind: 'recipient_validation' as const,
              recipientValidationStage: 'decoder_throw' as const
            }
          }}
        />
      </MotionConfig>
    );
    await act(async () => jest.advanceTimersByTimeAsync(1));
    expect(reportUserVisibleError).toHaveBeenCalledWith('invalidMidenAccountId', 'inline', {
      kind: 'recipient_validation',
      recipientValidationStage: 'decoder_throw'
    });
  });

  it.each(['invalidEthereumAddress', 'cannotSendToSelf', 'midenAddressWrongNetwork', 'invalidMidenAccountId'])(
    'reports the visible %s recipient refusal without the address',
    async error => {
      const Owner = () => {
        const [address, setAddress] = React.useState('');
        return (
          <SelectRecipient
            {...baseRecipientProps()}
            address={address}
            error={address ? error : undefined}
            onAddressChange={event => setAddress(event.target.value)}
          />
        );
      };
      render(
        <MotionConfig skipAnimations>
          <Owner />
        </MotionConfig>
      );
      fireEvent.change(screen.getByTestId('send-recipient-input'), { target: { value: MIDEN_ADDRESS } });
      await settleMotion();
      expect(screen.getByText(error)).toBeVisible();
      expect(screen.getByTestId('send-recipient-confirm')).toBeDisabled();

      await act(async () => jest.advanceTimersByTimeAsync(999));
      expect(screen.getByText(error)).toBeVisible();
      expect(reportUserVisibleError).not.toHaveBeenCalled();
      await act(async () => jest.advanceTimersByTimeAsync(1));
      expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([[error, 'inline']]);
      await act(async () => jest.advanceTimersByTimeAsync(1000));
      expect(reportUserVisibleError).toHaveBeenCalledTimes(1);
    }
  );

  it('reports the camera denial passed back after pressing Scan QR code', async () => {
    const Owner = () => {
      const [error, setError] = React.useState<string>();
      return (
        <SelectRecipient {...baseRecipientProps()} error={error} onScan={() => setError('cameraPermissionDenied')} />
      );
    };
    render(
      <MotionConfig skipAnimations>
        <Owner />
      </MotionConfig>
    );
    fireEvent.click(screen.getByTestId('send-scan'));
    await settleMotion();
    expect(screen.getByText('cameraPermissionDenied')).toBeVisible();

    await act(async () => jest.advanceTimersByTimeAsync(999));
    expect(screen.getByText('cameraPermissionDenied')).toBeVisible();
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    await act(async () => jest.advanceTimersByTimeAsync(1));
    expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([['cameraPermissionDenied', 'inline']]);
    await act(async () => jest.advanceTimersByTimeAsync(1000));
    expect(reportUserVisibleError).toHaveBeenCalledTimes(1);
  });

  it('cancels reporting when correcting the recipient removes the error before 1000 ms', async () => {
    const Owner = () => {
      const [address, setAddress] = React.useState('');
      return (
        <SelectRecipient
          {...baseRecipientProps()}
          address={address}
          error={address ? 'invalidMidenAccountId' : undefined}
          onAddressChange={event => setAddress(event.target.value)}
        />
      );
    };
    render(
      <MotionConfig skipAnimations>
        <Owner />
      </MotionConfig>
    );
    fireEvent.change(screen.getByTestId('send-recipient-input'), { target: { value: 'mtst1bad' } });
    await settleMotion();
    expect(screen.getByText('invalidMidenAccountId')).toBeVisible();
    await act(async () => jest.advanceTimersByTimeAsync(999));
    fireEvent.click(screen.getByRole('button', { name: 'clear' }));
    await settleMotion();
    await act(async () => jest.advanceTimersByTimeAsync(1000));

    expect(screen.queryByText('invalidMidenAccountId')).not.toBeInTheDocument();
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });
});

// The idle caret blinks on the compositor: one animation for as long as the caret is shown.
describe('SelectRecipient idle caret', () => {
  const originalAnimate = HTMLElement.prototype.animate;
  const cancel = jest.fn();
  const animate = jest.fn(() => ({ cancel }) as unknown as Animation);

  beforeEach(() => {
    animate.mockClear();
    cancel.mockClear();
    HTMLElement.prototype.animate = animate;
  });
  afterEach(() => {
    HTMLElement.prototype.animate = originalAnimate;
  });

  it('starts one blink however often the empty field re-renders, and stops it once an address is typed', () => {
    const props = baseRecipientProps();
    const { rerender } = render(<SelectRecipient {...props} />);
    rerender(<SelectRecipient {...props} />);
    rerender(<SelectRecipient {...props} />);
    rerender(<SelectRecipient {...props} />);

    expect(animate).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();

    rerender(<SelectRecipient {...props} address="m" />);
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
