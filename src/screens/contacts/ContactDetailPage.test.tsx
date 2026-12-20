import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';

import { ContactDetailPage, sendToContactPath } from './ContactDetailPage';

jest.mock('lib/telemetry/user-visible-error', () => ({
  ...jest.requireActual('lib/telemetry/user-visible-error'),
  reportUserVisibleError: jest.fn()
}));

const updateContactMock = jest.fn();
const removeContactMock = jest.fn();
const confirmMock = jest.fn();
const navigateMock = jest.fn();
const backMock = jest.fn();
// Capture the page's mobile back handler so a test can fire the hardware/gesture back.
let capturedMobileBack: (() => boolean) | undefined;
let capturedMobileBackDeps: unknown[] | undefined;
jest.mock('lib/mobile/useMobileBackHandler', () => ({
  // Registration happens inside `useEffect(..., [...deps, onScreen])` with `handler` deliberately
  // excluded, so the live handler is the one from the render that last CHANGED a dep. Capturing
  // every render would hand tests the freshest closure and make a missing dep untestable.
  useMobileBackHandler: (cb: () => boolean, deps: unknown[] = []) => {
    const changed =
      !capturedMobileBackDeps ||
      deps.length !== capturedMobileBackDeps.length ||
      deps.some((d, i) => !Object.is(d, capturedMobileBackDeps![i]));
    if (changed) {
      capturedMobileBackDeps = deps;
      capturedMobileBack = cb;
    }
  }
}));
const contactsMock = jest.fn();
jest.mock('lib/miden/front', () => ({
  useContacts: () => ({ updateContact: updateContactMock, removeContact: removeContactMock })
}));
jest.mock('lib/miden/front/use-filtered-contacts.hook', () => ({
  useFilteredContacts: () => ({ allContacts: contactsMock() })
}));
jest.mock('lib/ui/dialog', () => ({ useConfirm: () => confirmMock }));
jest.mock('lib/woozie', () => ({
  navigate: (...args: unknown[]) => navigateMock(...args),
  HistoryAction: { Push: 'pushstate', Replace: 'replacestate' },
  Redirect: ({ to }: { to: string }) => <div data-testid="redirect">{to}</div>
}));
// The app's own locale id form, which `Intl` rejects as-is.
jest.mock('lib/i18n/core', () => ({ getCurrentLocale: () => 'en_US' }));
jest.mock('app/hooks/useBackWithFallback', () => ({ useBackWithFallback: () => backMock }));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('components/ui/SubPageLayout', () => ({
  SubPageLayout: ({ title, headerActions, onBack, backDisabled, onSubmit, children, footer, ...rest }: any) => (
    <div data-testid={rest['data-testid']} data-body-class={rest.bodyClassName}>
      <button
        type="button"
        disabled={backDisabled}
        onClick={backDisabled ? undefined : onBack}
        data-testid="page-back"
      />
      <h1>{title}</h1>
      {headerActions}
      <form onSubmit={onSubmit}>{children}</form>
      {footer}
    </div>
  )
}));
jest.mock('components/ui/Button', () => ({
  ButtonVariant: { Primary: 'primary' },
  // `type="button"` like the real Button: the edit view's body is a <form>, so a bare stub would
  // submit it on every click.
  Button: ({ title, variant: _variant, isLoading: _isLoading, ...rest }: any) => (
    <button type="button" {...rest}>
      {title}
    </button>
  )
}));
jest.mock('components/contacts/ContactAvatar', () => ({
  ContactAvatar: ({ name, network }: any) => <span data-testid="avatar" data-name={name} data-network={network} />
}));
jest.mock('components/NetworkChip', () => ({
  NetworkLogo: () => null,
  NetworkChip: ({ label, ...rest }: any) => <span data-testid={rest['data-testid']}>{label}</span>
}));
let mockNetworkName = 'testnet';
let mockBridgeNetworks = [{ id: 'sepolia', name: 'Sepolia', chainId: 11155111 }];
jest.mock('screens/send-flow/bridge-networks', () => ({
  get BRIDGE_NETWORKS() {
    return mockBridgeNetworks;
  },
  defaultBridgeNetwork: () =>
    mockNetworkName === 'mainnet'
      ? { id: 'ethereum', name: 'Ethereum', chainId: 1 }
      : { id: 'sepolia', name: 'Sepolia', chainId: 11155111 }
}));
jest.mock('lib/miden-chain/effective-endpoints', () => ({ getEffectiveNetworkName: () => mockNetworkName }));
const clipboardWriteMock = jest.fn().mockResolvedValue(undefined);
jest.mock('@capacitor/clipboard', () => ({
  Clipboard: { write: (...args: unknown[]) => clipboardWriteMock(...args) }
}));
jest.mock('utils/miden', () => ({
  detectAddressChain: (a: string) => (a.startsWith('0x') ? 'ethereum' : 'miden')
}));

// Local-time midnights: the page formats `addedAt` in the runner's timezone, so a UTC midnight
// reads as the day before anywhere west of UTC.
const PAUL = { name: 'Paul G', address: '0xpaul', network: 'sepolia', addedAt: new Date(2026, 8, 18).getTime() };
const ALICE = { name: 'Alice', address: 'mtst1alice' };
// A `0x` contact saved before the network field existed, so it carries no `network`.
const NINA = { name: 'Nina', address: '0xnina', addedAt: new Date(2026, 8, 19).getTime() };

beforeEach(() => {
  jest.clearAllMocks();
  mockNetworkName = 'testnet';
  mockBridgeNetworks = [{ id: 'sepolia', name: 'Sepolia', chainId: 11155111 }];
  // Both must reset, or the previous test's deps make the first render of this one skip its capture.
  capturedMobileBack = undefined;
  capturedMobileBackDeps = undefined;
  updateContactMock.mockResolvedValue(undefined);
  removeContactMock.mockResolvedValue(undefined);
  contactsMock.mockReturnValue([PAUL, ALICE, NINA, { name: 'Main', address: 'mtst1mine', accountInWallet: true }]);
});

it('shows the full address, network and date, and sends to the contact', () => {
  render(<ContactDetailPage address="0xpaul" />);

  expect(screen.getByRole('heading')).toHaveTextContent('Paul G');
  expect(screen.getByTestId('contact-address')).toHaveTextContent('0xpaul');
  expect(screen.getByTestId('contact-network')).toHaveTextContent('Sepolia');
  expect(screen.getByTestId('avatar')).toHaveAttribute('data-network', 'ethereum');
  expect(screen.getByText('Sep 18, 2026')).toBeInTheDocument();

  fireEvent.click(screen.getByTestId('contact-send'));
  expect(navigateMock).toHaveBeenCalledWith('/send?to=0xpaul&network=sepolia');

  // Was `w-full max-w-none rounded-full text-base font-semibold`.
  expect(screen.getByTestId('contact-send').className).not.toMatch(/rounded-full|text-base|font-semibold/);
});

it('copies the address through the shared CopyButton, which rolls to Copied', async () => {
  render(<ContactDetailPage address="0xpaul" />);

  // The row used to pass DetailRow a `{ label, onClick }` action backed by its own copied state and
  // its own 1500ms constant. Asserting CopyButton's own node is what distinguishes the two: a test
  // that only counted Clipboard.write calls passed either way.
  const copy = screen.getByTestId('contact-copy-address');
  expect(screen.getByTestId('contact-address')).toContainElement(copy);

  await act(async () => {
    fireEvent.click(copy);
  });

  expect(clipboardWriteMock).toHaveBeenCalledWith({ string: '0xpaul' });
  expect(copy.querySelector('[aria-live="polite"]')).not.toBeNull();
  expect(copy.querySelector('[data-copy-label] [data-present="true"]')).toHaveTextContent('copied');
});

it('shows Miden for a Miden contact and sends without a network', () => {
  render(<ContactDetailPage address="mtst1alice" />);

  expect(screen.getByTestId('contact-network')).toHaveTextContent('miden');
  expect(sendToContactPath(ALICE)).toBe('/send?to=mtst1alice');
});

it('keeps Save disabled on a 0x contact stored without a network until something is edited', () => {
  render(<ContactDetailPage address="0xnina" />);
  fireEvent.click(screen.getByTestId('contact-edit'));

  // `contactNetwork` resolves Nina's missing network to the default, so the network state and the
  // raw stored value differ by construction. Comparing against the raw value made this Save live
  // with nothing edited, and saving wrote a network the user never chose.
  expect(screen.getByTestId('contact-save')).toBeDisabled();

  fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'Nina S' } });
  expect(screen.getByTestId('contact-save')).toBeEnabled();
});

it('renames a contact from edit mode', async () => {
  render(<ContactDetailPage address="0xpaul" />);
  fireEvent.click(screen.getByTestId('contact-edit'));
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('editContact');
  expect(screen.getByTestId('contact-save')).toBeDisabled();
  // Was `w-full max-w-none rounded-full text-base font-semibold`.
  expect(screen.getByTestId('contact-save').className).not.toMatch(/rounded-full|text-base|font-semibold/);

  fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: ' Paul Graham ' } });
  await act(async () => {
    fireEvent.click(screen.getByTestId('contact-save'));
  });

  expect(updateContactMock).toHaveBeenCalledWith('0xpaul', { name: 'Paul Graham', network: 'sepolia' });
  expect(screen.getByRole('heading')).toHaveTextContent('Paul G');
});

it('sets both the detail and the edit view wholly in Nunito, the name labelled with the 16px title', () => {
  render(<ContactDetailPage address="0xpaul" />);
  expect(screen.getByTestId('contact-detail')).toHaveAttribute('data-body-class', 'face-heading');

  fireEvent.click(screen.getByTestId('contact-edit'));
  expect(screen.getByTestId('contact-detail')).toHaveAttribute('data-body-class', 'face-heading');
  expect(screen.getByText('name')).toHaveClass('text-row-title', 'text-muted');
});

it('leaves edit mode on back without saving', () => {
  render(<ContactDetailPage address="0xpaul" />);
  fireEvent.click(screen.getByTestId('contact-edit'));
  fireEvent.click(screen.getByTestId('page-back'));

  expect(screen.getByTestId('contact-send')).toBeInTheDocument();
  expect(backMock).not.toHaveBeenCalled();
  expect(updateContactMock).not.toHaveBeenCalled();
});

it('survives the optimistic store dropping the contact mid-write and still reports the failure', async () => {
  // `updateSettings` applies its optimistic `set()` synchronously, so the contact leaves the store
  // the moment `removeContact` is CALLED, not when it resolves. The page must not read that
  // absence as "unknown id" and redirect, or the rejection below is reported to a page that is
  // already gone. The static-list mock the other tests use cannot see this.
  let reject: (e: Error) => void = () => undefined;
  removeContactMock.mockImplementationOnce(() => {
    // The optimistic `set()` lands synchronously inside the call, before the round trip resolves.
    contactsMock.mockReturnValue([ALICE, NINA, { name: 'Main', address: 'mtst1mine', accountInWallet: true }]);
    return new Promise<void>((_, rej) => {
      reject = (e: Error) => {
        // `updateSettings` rolls the optimistic update back in its catch before rethrowing.
        contactsMock.mockReturnValue([
          PAUL,
          ALICE,
          NINA,
          { name: 'Main', address: 'mtst1mine', accountInWallet: true }
        ]);
        rej(e);
      };
    });
  });
  const { rerender } = render(<ContactDetailPage address="0xpaul" />);
  fireEvent.click(screen.getByTestId('contact-edit'));

  confirmMock.mockResolvedValueOnce(true);
  await act(async () => {
    fireEvent.click(screen.getByTestId('contact-delete'));
  });

  // The store subscription re-renders the page while the write is still in flight.
  await act(async () => {
    rerender(<ContactDetailPage address="0xpaul" />);
  });
  expect(screen.queryByTestId('redirect')).toBeNull();

  await act(async () => {
    reject(new Error('contact store unavailable'));
  });
  expect(backMock).not.toHaveBeenCalled();
  expect(screen.getByRole('alert')).toHaveTextContent('contact store unavailable');
});

it('keeps the user on the page and shows the error when the delete write fails', async () => {
  removeContactMock.mockRejectedValueOnce(new Error('contact store unavailable'));
  render(<ContactDetailPage address="0xpaul" />);
  fireEvent.click(screen.getByTestId('contact-edit'));

  confirmMock.mockResolvedValueOnce(true);
  await act(async () => {
    fireEvent.click(screen.getByTestId('contact-delete'));
  });

  // The delete used to navigate away before the write was even attempted, so a rejection left the
  // user on a list still showing the contact with nothing said.
  expect(backMock).not.toHaveBeenCalled();
  expect(screen.getByRole('alert')).toHaveTextContent('contact store unavailable');
});

it('disables the delete button while the write is in flight', async () => {
  let release: () => void = () => undefined;
  removeContactMock.mockReturnValueOnce(
    new Promise<void>(resolve => {
      release = resolve;
    })
  );
  render(<ContactDetailPage address="0xpaul" />);
  fireEvent.click(screen.getByTestId('contact-edit'));

  confirmMock.mockResolvedValueOnce(true);
  await act(async () => {
    fireEvent.click(screen.getByTestId('contact-delete'));
  });

  // Awaiting the write before navigating means the button outlives the tap, so it has to be held
  // shut: a second tap would otherwise re-open the confirm and fire a redundant write.
  expect(screen.getByTestId('contact-delete')).toBeDisabled();
  fireEvent.click(screen.getByTestId('contact-delete'));
  expect(removeContactMock).toHaveBeenCalledTimes(1);

  await act(async () => {
    release();
  });
});

it('will not save while a delete is in flight, so the delete cannot be undone by a stale list', async () => {
  let release: () => void = () => undefined;
  removeContactMock.mockReturnValueOnce(
    new Promise<void>(resolve => {
      release = resolve;
    })
  );
  render(<ContactDetailPage address="0xpaul" />);
  fireEvent.click(screen.getByTestId('contact-edit'));
  fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'Paul Graham' } });

  confirmMock.mockResolvedValueOnce(true);
  await act(async () => {
    fireEvent.click(screen.getByTestId('contact-delete'));
  });

  // Both writers replace the WHOLE contact list from their own render-time snapshot, so a save
  // landing during a delete would write the pre-delete list back and resurrect the contact.
  expect(screen.getByTestId('contact-save')).toBeDisabled();
  fireEvent.click(screen.getByTestId('contact-save'));
  expect(updateContactMock).not.toHaveBeenCalled();

  await act(async () => {
    release();
  });
});

it('will not leave edit mode while a write is in flight, so the error still has somewhere to show', async () => {
  let reject: (e: Error) => void = () => undefined;
  removeContactMock.mockReturnValueOnce(
    new Promise<void>((_, rej) => {
      reject = rej;
    })
  );
  render(<ContactDetailPage address="0xpaul" />);
  fireEvent.click(screen.getByTestId('contact-edit'));

  confirmMock.mockResolvedValueOnce(true);
  await act(async () => {
    fireEvent.click(screen.getByTestId('contact-delete'));
  });

  // The role="alert" node lives only in the editing branch, so leaving edit mode mid-write would
  // destroy the only thing that can report the failure below.
  expect(screen.getByTestId('page-back')).toBeDisabled();
  fireEvent.click(screen.getByTestId('page-back'));
  expect(screen.getByTestId('contact-save')).toBeInTheDocument();

  await act(async () => {
    reject(new Error('contact store unavailable'));
  });
  expect(screen.getByTestId('page-back')).toBeEnabled();
  expect(screen.getByRole('alert')).toHaveTextContent('contact store unavailable');
});

it('does not navigate when the page is gone by the time the delete resolves', async () => {
  let resolve: () => void = () => undefined;
  removeContactMock.mockReturnValueOnce(
    new Promise<void>(res => {
      resolve = res;
    })
  );
  const { unmount } = render(<ContactDetailPage address="0xpaul" />);
  fireEvent.click(screen.getByTestId('contact-edit'));

  confirmMock.mockResolvedValueOnce(true);
  await act(async () => {
    fireEvent.click(screen.getByTestId('contact-delete'));
  });

  unmount();
  await act(async () => {
    resolve();
  });

  // `back()` reads live location at call time, so navigating from a page the user already left
  // would traverse from wherever they are now. Liveness is what makes a relative pop safe.
  expect(backMock).not.toHaveBeenCalled();
});

it('consumes the mobile hardware back while a delete is in flight', async () => {
  let reject: (e: Error) => void = () => undefined;
  removeContactMock.mockReturnValueOnce(
    new Promise<void>((_, rej) => {
      reject = rej;
    })
  );
  render(<ContactDetailPage address="0xpaul" />);
  fireEvent.click(screen.getByTestId('contact-edit'));
  confirmMock.mockResolvedValueOnce(true);
  await act(async () => {
    fireEvent.click(screen.getByTestId('contact-delete'));
  });

  // The gated header back is not the only exit: hardware back and the swipe gesture fall through
  // to the global bridge, which pops unconditionally and would unmount the error surface.
  expect(capturedMobileBack!()).toBe(true);

  await act(async () => {
    reject(new Error('contact store unavailable'));
  });
  expect(screen.getByRole('alert')).toHaveTextContent('contact store unavailable');

  // Still in edit mode, so the gesture is consumed and closes the editor rather than falling
  // through. It previously returned false here, which let the global bridge pop the whole page and
  // discard whatever had been typed - the header chevron in this exact state only closes the
  // editor, and the two have to agree.
  await act(async () => {
    expect(capturedMobileBack!()).toBe(true);
  });
  expect(screen.queryByTestId('contact-save')).not.toBeInTheDocument();
  expect(screen.getByTestId('contact-send')).toBeInTheDocument();
  expect(backMock).not.toHaveBeenCalled();

  // Out of edit mode with nothing left to show, it falls through to the default pop.
  expect(capturedMobileBack!()).toBe(false);
});

it('deletes only after confirming, then goes back', async () => {
  render(<ContactDetailPage address="0xpaul" />);
  fireEvent.click(screen.getByTestId('contact-edit'));

  confirmMock.mockResolvedValueOnce(false);
  await act(async () => {
    fireEvent.click(screen.getByTestId('contact-delete'));
  });
  expect(removeContactMock).not.toHaveBeenCalled();
  expect(confirmMock).toHaveBeenCalledWith({
    title: 'deleteContact',
    children: 'deleteContactConfirm',
    confirmLabel: 'delete',
    destructive: true
  });

  confirmMock.mockResolvedValueOnce(true);
  await act(async () => {
    fireEvent.click(screen.getByTestId('contact-delete'));
  });
  expect(removeContactMock).toHaveBeenCalledWith('0xpaul');
  // Pops our own entry rather than replacing it with the address-book URL, which would leave that
  // URL duplicated in two adjacent history entries and make the next Back appear to do nothing.
  expect(backMock).toHaveBeenCalledTimes(1);
});

it('redirects to the address book for an unknown address or one of my accounts', async () => {
  const { unmount } = render(<ContactDetailPage address="0xnobody" />);
  expect(await screen.findByTestId('redirect')).toHaveTextContent('/settings/address-book');
  unmount();

  render(<ContactDetailPage address="mtst1mine" />);
  expect(await screen.findByTestId('redirect')).toBeInTheDocument();
});

it('keeps the failed rename on screen when the row leaves the store mid-write', async () => {
  // The sixth exit. The five back-handler gates cannot help here: this is a render-time <Redirect>,
  // not a navigation. The row can vanish under a rename for reasons this page never initiated -
  // most concretely the render-phase self-heal in useFilteredContacts, which drops any contact
  // whose address matches a wallet account. Gating that redirect on the delete flag alone left the
  // rename's rejection with nowhere to land.
  let reject: (e: Error) => void = () => undefined;
  updateContactMock.mockReturnValueOnce(
    new Promise<void>((_, rej) => {
      reject = rej;
    })
  );
  render(<ContactDetailPage address="0xpaul" />);
  fireEvent.click(screen.getByTestId('contact-edit'));
  fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'Paulina' } });
  await act(async () => {
    fireEvent.click(screen.getByTestId('contact-save'));
  });

  // The row goes while the write is still in flight, by a cause outside this page.
  contactsMock.mockReturnValue([ALICE, NINA]);

  await act(async () => {
    reject(new Error('contact store unavailable'));
  });

  // Lowering the guard at settle would redirect here and unmount the only node that can report it.
  expect(screen.getByRole('alert')).toHaveTextContent('contact store unavailable');
  expect(navigateMock).not.toHaveBeenCalled();
});

it('does not redirect when the write itself drops the row synchronously', async () => {
  // The ordering half of the same guard. `updateSettings` applies its optimistic `set()` before its
  // first await, so the row can be gone in the SAME tick the write starts. Raising the retain flag
  // from an effect keyed on `busy` would land one render later - by then the page has already read
  // the row as an unknown id and redirected. The raise has to be enqueued before the write call.
  let reject: (e: Error) => void = () => undefined;
  updateContactMock.mockImplementationOnce(() => {
    contactsMock.mockReturnValue([ALICE, NINA]); // the optimistic removal, synchronous
    return new Promise<void>((_, rej) => {
      reject = rej;
    });
  });
  const { rerender } = render(<ContactDetailPage address="0xpaul" />);
  fireEvent.click(screen.getByTestId('contact-edit'));
  fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'Paulina' } });
  await act(async () => {
    fireEvent.click(screen.getByTestId('contact-save'));
  });

  // `saving` lives in ContactView, so the write alone re-renders the CHILD. In the app the page
  // itself re-renders too, because useFilteredContacts subscribes to the store that just changed;
  // this suite mocks that hook to a plain jest.fn with no subscription, so the re-render has to be
  // forced here or the page never re-reads the list and the defect cannot appear.
  await act(async () => {
    rerender(<ContactDetailPage address="0xpaul" />);
  });

  // Mid-write, row already absent: the page must still be here.
  expect(screen.queryByTestId('redirect')).not.toBeInTheDocument();
  expect(screen.getByTestId('address-book-name-input')).toBeInTheDocument();

  await act(async () => {
    reject(new Error('contact store unavailable'));
  });
  expect(screen.getByRole('alert')).toHaveTextContent('contact store unavailable');
});

it('releases the row after a successful save, so a later removal still redirects', async () => {
  // The F-026 trap, one level up: a parent-held flag raised on start and never lowered is what made
  // the add-contact sheet permanently undismissable in round 5. Delete is safe to latch because
  // success unmounts the page; save success keeps it mounted, so the flag has to come back down or
  // this page renders a deleted contact forever.
  const { rerender } = render(<ContactDetailPage address="0xpaul" />);
  fireEvent.click(screen.getByTestId('contact-edit'));
  fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'Paulina' } });
  await act(async () => {
    fireEvent.click(screen.getByTestId('contact-save'));
  });
  expect(updateContactMock).toHaveBeenCalled();

  contactsMock.mockReturnValue([ALICE, NINA]);
  await act(async () => {
    rerender(<ContactDetailPage address="0xpaul" />);
  });

  expect(screen.getByTestId('redirect')).toHaveTextContent('/settings/address-book');
});

it('releases the row when the user leaves edit mode after a failed save', async () => {
  // Leaving the editor acknowledges the error, so the reason for holding the row is gone. Closing
  // the editor without releasing it would strand the page on a contact that no longer exists.
  updateContactMock.mockRejectedValueOnce(new Error('contact store unavailable'));
  const { rerender } = render(<ContactDetailPage address="0xpaul" />);
  fireEvent.click(screen.getByTestId('contact-edit'));
  fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'Paulina' } });
  await act(async () => {
    fireEvent.click(screen.getByTestId('contact-save'));
  });
  expect(screen.getByRole('alert')).toHaveTextContent('contact store unavailable');

  fireEvent.click(screen.getByTestId('page-back'));
  contactsMock.mockReturnValue([ALICE, NINA]);
  await act(async () => {
    rerender(<ContactDetailPage address="0xpaul" />);
  });

  expect(screen.getByTestId('redirect')).toHaveTextContent('/settings/address-book');
});

describe('user-visible error reporting', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it.each([
    ['save', 'raw_contact_save_failed', true],
    ['save', 'raw_contact_save_failed', false],
    ['delete', 'raw_contact_delete_failed', true],
    ['delete', 'raw_contact_delete_failed', false]
  ])('reports a rejected %s with closed identity %s (Error object: %s)', async (operation, id, errorObject) => {
    const text = 'private contact 0xsecret amount 123 https://private.invalid';
    const failure = errorObject ? new Error(text) : text;
    (operation === 'save' ? updateContactMock : removeContactMock).mockRejectedValueOnce(failure);
    confirmMock.mockResolvedValue(true);
    render(<ContactDetailPage address="0xpaul" />);
    fireEvent.click(screen.getByTestId('contact-edit'));
    if (operation === 'save') {
      fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'Private replacement' } });
    }
    await act(async () => {
      fireEvent.click(screen.getByTestId(`contact-${operation}`));
    });
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(backMock).not.toHaveBeenCalled();
    act(() => jest.advanceTimersByTime(999));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    act(() => jest.advanceTimersByTime(1));
    expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([[id, 'inline']]);
    act(() => jest.advanceTimersByTime(1000));
    expect(reportUserVisibleError).toHaveBeenCalledTimes(1);
  });

  it('cancels reporting when a failed edit is acknowledged before dwell', async () => {
    updateContactMock.mockRejectedValueOnce(new Error('private failure'));
    render(<ContactDetailPage address="0xpaul" />);
    fireEvent.click(screen.getByTestId('contact-edit'));
    fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'Changed' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('contact-save'));
    });
    expect(screen.getByText('private failure')).toBeInTheDocument();
    act(() => jest.advanceTimersByTime(999));
    fireEvent.click(screen.getByTestId('page-back'));
    expect(screen.queryByText('private failure')).not.toBeInTheDocument();
    act(() => jest.advanceTimersByTime(2000));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });

  it('does not report a cancelled delete or the persisted contact details', async () => {
    confirmMock.mockResolvedValue(false);
    render(<ContactDetailPage address="0xpaul" />);
    fireEvent.click(screen.getByTestId('contact-edit'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('contact-delete'));
    });
    act(() => jest.advanceTimersByTime(2000));
    expect(removeContactMock).not.toHaveBeenCalled();
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });
});

it('edits a Mainnet contact with production choices and preserves a stored test contact on rename', async () => {
  mockNetworkName = 'mainnet';
  mockBridgeNetworks = [
    { id: 'sepolia', name: 'Sepolia', chainId: 11155111 },
    { id: 'arc-testnet', name: 'Arc Testnet', chainId: 5042002 },
    { id: 'ethereum', name: 'Ethereum', chainId: 1 },
    { id: 'base', name: 'Base', chainId: 8453 }
  ];
  const mainnetContact = { name: 'Mainnet', address: '0xmainnet', network: 'ethereum' };
  contactsMock.mockReturnValue([mainnetContact, PAUL]);
  const { unmount } = render(<ContactDetailPage address="0xmainnet" />);
  fireEvent.click(screen.getByTestId('contact-edit'));
  fireEvent.click(screen.getByTestId('contact-network-picker'));
  expect(screen.getByTestId('contact-network-ethereum')).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByTestId('contact-network-base')).toBeInTheDocument();
  expect(screen.queryByTestId('contact-network-sepolia')).not.toBeInTheDocument();
  expect(screen.queryByTestId('contact-network-arc-testnet')).not.toBeInTheDocument();
  unmount();

  render(<ContactDetailPage address="0xpaul" />);
  fireEvent.click(screen.getByTestId('contact-edit'));
  expect(screen.getByTestId('contact-save')).toBeDisabled();
  expect(screen.getByTestId('contact-network-picker')).toHaveTextContent('Sepolia');
  fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'Renamed' } });
  await act(async () => fireEvent.click(screen.getByTestId('contact-save')));
  expect(updateContactMock).toHaveBeenCalledWith('0xpaul', { name: 'Renamed', network: 'sepolia' });
});

it('guards same-tick save, double-tap, back, and post-confirm delete with synchronous busyRef', async () => {
  let rejectSave!: (err: Error) => void;
  updateContactMock.mockImplementation(
    () =>
      new Promise<void>((_, reject) => {
        rejectSave = reject;
      })
  );

  render(<ContactDetailPage address="0xpaul" />);
  fireEvent.click(screen.getByTestId('contact-edit'));
  fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'Paulina' } });

  // Same-tick race before React commits busy=true: double save, page-back click, and mobile back all see busyRef.current.
  act(() => {
    fireEvent.click(screen.getByTestId('contact-save'));
    fireEvent.click(screen.getByTestId('contact-save'));
    fireEvent.click(screen.getByTestId('page-back'));
    expect(capturedMobileBack!()).toBe(true);
  });
  expect(updateContactMock).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId('contact-save')).toBeInTheDocument();

  await act(async () => {
    rejectSave(new Error('save failed'));
  });
  expect(screen.getByRole('alert')).toHaveTextContent('save failed');

  // While delete confirmation dialog is unresolved, concurrent save or second confirm cannot start.
  let resolveConfirm!: (accepted: boolean) => void;
  confirmMock.mockImplementation(
    () =>
      new Promise<boolean>(resolve => {
        resolveConfirm = resolve;
      })
  );
  updateContactMock.mockClear();

  act(() => {
    fireEvent.click(screen.getByTestId('contact-delete'));
    fireEvent.click(screen.getByTestId('contact-delete'));
    fireEvent.click(screen.getByTestId('contact-save'));
    fireEvent.click(screen.getByTestId('page-back'));
    expect(capturedMobileBack!()).toBe(true);
  });
  expect(confirmMock).toHaveBeenCalledTimes(1);
  expect(updateContactMock).not.toHaveBeenCalled();
  expect(screen.getByTestId('contact-save')).toBeInTheDocument();

  await act(async () => {
    resolveConfirm(false);
  });
  expect(removeContactMock).not.toHaveBeenCalled();

  // Cancelling confirm clears busyRef so retrying confirm + delete succeeds.
  let resolveSecondConfirm!: (accepted: boolean) => void;
  let rejectDelete!: (err: Error) => void;
  confirmMock.mockImplementationOnce(
    () =>
      new Promise<boolean>(resolve => {
        resolveSecondConfirm = resolve;
      })
  );
  removeContactMock.mockImplementationOnce(
    () =>
      new Promise<void>((_, reject) => {
        rejectDelete = reject;
      })
  );
  fireEvent.click(screen.getByTestId('contact-delete'));
  await act(async () => {
    resolveSecondConfirm(true);
  });
  await act(async () => {
    rejectDelete(new Error('delete failed'));
  });
  expect(screen.getByRole('alert')).toHaveTextContent('delete failed');
  act(() => {
    fireEvent.click(screen.getByTestId('contact-save'));
  });
  expect(updateContactMock).toHaveBeenCalledTimes(1);
});

it('matches non-wallet contacts canonically while keeping empty-key exact fallback and own-account exclusion', async () => {
  contactsMock.mockReturnValue([
    PAUL,
    ALICE,
    NINA,
    { name: 'TagOnly', address: '_tag1' },
    { name: 'Main', address: 'mtst1mine', accountInWallet: true }
  ]);

  const { rerender } = render(<ContactDetailPage address="MTST1ALICE_qr7qqq9wr6w" />);
  expect(screen.getByRole('heading')).toHaveTextContent('Alice');
  expect(screen.getByTestId('contact-address')).toHaveTextContent('mtst1alice');

  rerender(<ContactDetailPage address="0xPAUL" />);
  expect(screen.getByRole('heading')).toHaveTextContent('Paul G');
  expect(screen.getByTestId('contact-address')).toHaveTextContent('0xpaul');

  rerender(<ContactDetailPage address=" _tag1 " />);
  expect(screen.getByRole('heading')).toHaveTextContent('TagOnly');

  rerender(<ContactDetailPage address="MTST1MINE_qr7qqq9wr6w" />);
  expect(await screen.findByTestId('redirect')).toHaveTextContent('/settings/address-book');

  rerender(<ContactDetailPage address="   " />);
  expect(screen.getByTestId('redirect')).toHaveTextContent('/settings/address-book');
});

it('defers non-empty not-found redirect until SDK WASM is ready so canonical Miden hex aliases resolve', async () => {
  const sdk = require('@miden-sdk/miden-sdk/lazy');
  const { _resetCanonicalWalletAccountIdsForTest } = require('lib/miden/sdk/helpers');
  const b32 = 'mtst1apfjwvs5f8mey5f6a6s5llnhp533fe5p';
  const hex = '0x000000000000000000000000000001';
  let ready = false;
  let resolveReady!: () => void;
  const readyPromise = new Promise<void>(r => {
    resolveReady = r;
  });
  const bech32Spy = jest.spyOn(sdk.Address, 'fromBech32').mockImplementation(((a: string) => {
    if (!ready) throw new Error('WASM not ready');
    if (a === b32) return { accountId: () => ({ toString: () => hex }) };
    throw new Error(`unexpected bech32: ${a}`);
  }) as never);
  const readySpy = jest.spyOn(sdk.MidenClient, 'ready').mockImplementation(() => readyPromise);
  try {
    _resetCanonicalWalletAccountIdsForTest();
    contactsMock.mockReturnValue([{ name: 'Alice HexAlias', address: `${b32}_qr7` }]);

    const { rerender } = render(<ContactDetailPage address="   " />);
    expect(screen.getByTestId('redirect')).toHaveTextContent('/settings/address-book');

    rerender(<ContactDetailPage address="mtst1unknown" />);
    expect(screen.queryByTestId('redirect')).toBeNull();

    rerender(<ContactDetailPage address={hex} />);
    expect(screen.queryByTestId('redirect')).toBeNull();
    expect(screen.queryByRole('heading')).toBeNull();

    await act(async () => {
      ready = true;
      resolveReady();
      await readyPromise;
    });
    expect(screen.getByRole('heading')).toHaveTextContent('Alice HexAlias');
    expect(screen.queryByTestId('redirect')).toBeNull();

    rerender(<ContactDetailPage address="mtst1unknown" />);
    expect(screen.getByTestId('redirect')).toHaveTextContent('/settings/address-book');
  } finally {
    bech32Spy.mockRestore();
    readySpy.mockRestore();
    _resetCanonicalWalletAccountIdsForTest();
  }
});
