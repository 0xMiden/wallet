import React from 'react';

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { useMidenContext, useAccount } from 'lib/miden/front';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { useRetryableSWR } from 'lib/swr';
import { useConfirm } from 'lib/ui/dialog';

import DAppSettings from './DAppSettings';

// `__mocks__/utils/string.ts` sits adjacent to node_modules and `utils/string` is a bare specifier,
// so the identity mock applies without an opt-in. The row's whole change is the shortening, so this
// suite needs the real helper or the assertion below cannot see it.
jest.unmock('utils/string');

// The wallet-adapter package ships as ESM and is not transformed by jest, so we
// provide just the `PrivateDataPermission` enum the component reads. Values
// mirror the real enum (`UPON_REQUEST` / `AUTO`) so the equality check behaves
// identically to production.
jest.mock('@miden-sdk/miden-wallet-adapter-base', () => ({
  PrivateDataPermission: { UponRequest: 'UPON_REQUEST', Auto: 'AUTO' }
}));

// `t` is never `init()`-ed in the unit env; echo the key back (interpolation
// args are ignored) so rendered copy is assertable by key.
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

// The canonical CopyButton does its own clipboard write internally (covered by its own test
// suite); stub it to a marker that surfaces the `text` it would copy.
jest.mock('components/ui/CopyButton', () => ({
  __esModule: true,
  CopyButton: (props: { text: string; className?: string }) => (
    <button data-testid="copy-btn" data-copy-text={props.text} className={props.className}>
      copy
    </button>
  )
}));

jest.mock('components/Button', () => ({
  Button: ({
    title,
    onClick,
    variant,
    size,
    'data-testid': testId
  }: {
    title: string;
    onClick?: () => void;
    variant?: string;
    size?: string;
    'data-testid'?: string;
  }) => (
    <button type="button" onClick={onClick} data-variant={variant} data-size={size} data-testid={testId}>
      {title}
    </button>
  ),
  ButtonVariant: { Primary: 'primary', Secondary: 'secondary', Destructive: 'destructive' }
}));

jest.mock('app/icons/v2', () => ({
  Icon: ({ name, className }: { name: string; className?: string }) => (
    <span data-testid="icon" data-name={name} className={className} />
  ),
  IconName: { Apps: 'apps' }
}));

// The build's network unless a case puts the wallet on another.
let mockWalletNetwork: MIDEN_NETWORK_NAME | undefined;
jest.mock('lib/miden-chain/effective-endpoints', () => {
  const actual = jest.requireActual<typeof import('lib/miden-chain/effective-endpoints')>(
    'lib/miden-chain/effective-endpoints'
  );
  return { ...actual, getEffectiveNetworkName: () => mockWalletNetwork ?? actual.getEffectiveNetworkName() };
});

// `lib/miden/front` is a barrel over the SDK; mock only the two members used.
jest.mock('lib/miden/front', () => ({
  useMidenContext: jest.fn(),
  useAccount: jest.fn()
}));

jest.mock('lib/swr', () => ({
  useRetryableSWR: jest.fn()
}));

jest.mock('lib/ui/dialog', () => ({
  useConfirm: jest.fn()
}));

const UPON_REQUEST = 'UPON_REQUEST';
const AUTO = 'AUTO';

const mockUseMidenContext = useMidenContext as jest.Mock;
const mockUseAccount = useAccount as jest.Mock;
const mockUseRetryableSWR = useRetryableSWR as jest.Mock;
const mockUseConfirm = useConfirm as jest.Mock;

const getAllDAppSessions = jest.fn();
const removeDAppSession = jest.fn();
const mutate = jest.fn();
const confirm = jest.fn();

type Session = {
  network: string;
  accountId: string;
  privateDataPermission: string;
};

const ACCOUNT_ID = 'mtst1account_ABCD';

// Two rendered cards (matching accountId) plus one skipped origin (no session
// whose accountId matches the active account).
const DATA: Record<string, Session[]> = {
  'https://app.example.com': [
    { network: 'testnet', accountId: ACCOUNT_ID, privateDataPermission: UPON_REQUEST },
    // A second, non-matching session in the same origin proves `find` selects
    // the account-matching one rather than the first.
    { network: 'localnet', accountId: 'someone_else_QQQ', privateDataPermission: AUTO }
  ],
  // Not a valid URL → the `new URL(...)` ctor throws → hostname falls back to
  // the raw origin. Uses the `Auto` permission branch.
  'invalid url string': [{ network: 'localnet', accountId: ACCOUNT_ID, privateDataPermission: AUTO }],
  // No session matches the active account → this origin is skipped entirely.
  'https://skipme.io': [{ network: 'testnet', accountId: 'nobody_ZZZ', privateDataPermission: AUTO }]
};

const setData = (data: Record<string, Session[]>) => {
  mockUseRetryableSWR.mockReturnValue({ data, mutate });
};

beforeEach(() => {
  jest.clearAllMocks();
  mockWalletNetwork = MIDEN_NETWORK_NAME.TESTNET;
  removeDAppSession.mockResolvedValue(undefined);
  confirm.mockResolvedValue(true);
  getAllDAppSessions.mockResolvedValue(DATA);
  mockUseMidenContext.mockReturnValue({ getAllDAppSessions, removeDAppSession });
  mockUseAccount.mockReturnValue({ publicKey: ACCOUNT_ID });
  mockUseConfirm.mockReturnValue(confirm);
  setData(DATA);
});

describe('DAppSettings', () => {
  it('renders a card only for origins with a session matching the active account', () => {
    render(<DAppSettings />);

    // Matching origins render (valid + invalid-URL); non-matching is skipped.
    expect(screen.getByText('app.example.com')).toBeInTheDocument();
    expect(screen.getAllByText('invalid url string').length).toBeGreaterThan(0);
    expect(screen.queryByText('skipme.io')).not.toBeInTheDocument();

    // One card per matching origin.
    expect(screen.getAllByText('originLabel')).toHaveLength(2);
  });

  it('derives the header hostname from a valid URL and falls back to the raw origin otherwise', () => {
    render(<DAppSettings />);

    // Valid URL → hostname; the full origin still appears as the Origin value.
    expect(screen.getByText('app.example.com')).toBeInTheDocument();
    expect(screen.getByText('https://app.example.com')).toBeInTheDocument();

    // Invalid URL → catch branch → hostname === origin. The raw string appears
    // twice (header hostname + Origin value row).
    expect(screen.getAllByText('invalid url string')).toHaveLength(2);
  });

  it('renders network, account and both permission labels', () => {
    render(<DAppSettings />);

    // The wallet's network on every card, whatever each dApp claimed when it connected.
    expect(screen.getAllByTestId('dapp-session-network').map(row => row.textContent)).toEqual(['testnet', 'testnet']);

    // A literal, not `truncateAddress(ACCOUNT_ID, false, 8)`: recomputing the component's own
    // expression mirrors it, so it could not catch the arguments changing.
    expect(screen.getAllByText('mtst1acc...ount')).toHaveLength(2);
    expect(screen.getAllByTestId('copy-btn')).toHaveLength(2);
    expect(screen.getAllByTestId('copy-btn')[0]).toHaveAttribute('data-copy-text', ACCOUNT_ID);

    // UponRequest → permissionUponRequest; Auto → permissionAutomatic.
    expect(screen.getByText('permissionUponRequest')).toBeInTheDocument();
    expect(screen.getByText('permissionAutomatic')).toBeInTheDocument();
    // The static permission chip renders once per card.
    expect(screen.getAllByText('permissionLabel')).toHaveLength(2);
  });

  it("names the wallet's own network, not the testnet a dApp claimed, on a mainnet wallet", () => {
    mockWalletNetwork = MIDEN_NETWORK_NAME.MAINNET;
    setData({
      'https://app.example.com': [{ network: 'testnet', accountId: ACCOUNT_ID, privateDataPermission: UPON_REQUEST }]
    });
    render(<DAppSettings />);

    expect(screen.getByTestId('dapp-session-network')).toHaveTextContent(/^mainnet$/);
    expect(screen.queryByText('testnet')).not.toBeInTheDocument();
  });

  it('renders each dApp through SubPageLayout as a labelled section over a detail card', () => {
    render(<DAppSettings />);

    const page = screen.getByTestId('dapp-settings');
    const sections = screen.getAllByTestId('dapp-session');
    expect(sections).toHaveLength(2);
    expect(sections[0]!.parentElement).toBe(page.querySelector('[data-slot="body"]'));
    // The hostname is the section label; the rows sit in the shared DetailCard, labels without
    // the legacy trailing colon.
    expect(within(sections[0]!).getByRole('heading', { name: 'app.example.com' })).toHaveClass(
      'text-muted',
      'text-row-title'
    );
    expect(within(sections[0]!).getByText('originLabel').closest('.divide-y')).not.toHaveClass('bg-fill');
    // Permissions are Pills; the explorer link is named for assistive tech.
    expect(within(sections[0]!).getByText('permissionLabel').closest('.rounded-full')).not.toBeNull();
    expect(within(sections[0]!).getByRole('link')).toHaveAccessibleName('viewOnMidenscan');
    // Disconnecting is a compact destructive button, not an unlabelled ✕.
    const disconnect = within(sections[0]!).getByTestId('dapp-disconnect');
    expect(disconnect).toHaveTextContent('disconnect');
    expect(disconnect).toHaveAttribute('data-variant', 'destructive');
    expect(disconnect).toHaveAttribute('data-size', 'sm');
  });

  it('builds the explorer link from the accountId prefix before the underscore', () => {
    render(<DAppSettings />);

    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(2);
    // `mtst1account_ABCD`.split('_')[0] === 'mtst1account' (truthy branch).
    links.forEach(link => expect(link).toHaveAttribute('href', 'https://testnet.midenscan.com/account/mtst1account'));
  });

  it('removes the session and revalidates when the confirm dialog is accepted', async () => {
    render(<DAppSettings />);

    fireEvent.click(within(screen.getAllByTestId('dapp-session')[0]!).getByTestId('dapp-disconnect'));

    await waitFor(() => expect(removeDAppSession).toHaveBeenCalledWith('https://app.example.com'));
    expect(confirm).toHaveBeenCalledWith({
      title: 'actionConfirmation',
      children: 'resetPermissionsConfirmation',
      confirmLabel: 'disconnect',
      destructive: true
    });
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it('does not remove the session when the confirm dialog is dismissed', async () => {
    confirm.mockResolvedValue(false);
    render(<DAppSettings />);

    fireEvent.click(within(screen.getAllByTestId('dapp-session')[0]!).getByTestId('dapp-disconnect'));

    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(removeDAppSession).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
  });

  it('shows the shared empty state when there are no matching sessions', () => {
    setData({});
    const { container } = render(<DAppSettings />);

    expect(container.querySelectorAll('a')).toHaveLength(0);
    expect(screen.queryByText('originLabel')).not.toBeInTheDocument();
    const empty = screen.getByTestId('dapp-settings-empty');
    expect(empty).toHaveClass('bg-fill', 'rounded-2xl');
    expect(within(empty).getByRole('heading', { name: 'noConnectedDApps' })).toBeInTheDocument();
    expect(within(empty).getByText('noConnectedDAppsDescription')).toBeInTheDocument();
  });

  it('falls back to the full accountId for the explorer link when the prefix is empty', () => {
    // publicKey starts with `_` → split('_')[0] === '' (falsy) → `|| accountId`.
    const leadingUnderscoreId = '_leading';
    mockUseAccount.mockReturnValue({ publicKey: leadingUnderscoreId });
    setData({
      'https://x.io': [{ network: 'testnet', accountId: leadingUnderscoreId, privateDataPermission: AUTO }]
    });

    render(<DAppSettings />);

    expect(screen.getByRole('link')).toHaveAttribute(
      'href',
      `https://testnet.midenscan.com/account/${leadingUnderscoreId}`
    );
  });
});
