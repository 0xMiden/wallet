import React from 'react';

import { Clipboard } from '@capacitor/clipboard';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import {
  CommandFlowBackProvider,
  FlowPresentationProvider,
  useCommandFlowBack
} from 'components/flow/FlowPresentation';
import { isMobile } from 'lib/platform';
import { isScanAvailable, scanQRCode } from 'lib/qr';
import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';

import { NewContactPage } from './NewContactPage';

jest.mock('lib/telemetry/user-visible-error', () => ({
  ...jest.requireActual('lib/telemetry/user-visible-error'),
  reportUserVisibleError: jest.fn()
}));

const addContactMock = jest.fn();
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
const navigateMock = jest.fn();
const contactsMock = jest.fn();
const resolveNameMock = jest.fn<Promise<string | null>, [string, { signal?: AbortSignal }]>();
const nameSupportedMock = jest.fn(() => true);
jest.mock('lib/miden/name/config', () => ({ isMidenNameSupported: () => nameSupportedMock() }));
jest.mock('lib/miden/name/resolver', () => ({
  resolveMidenName: (label: string, options: { signal?: AbortSignal }) => resolveNameMock(label, options)
}));
jest.mock('lib/miden/front', () => ({ useContacts: () => ({ addContact: addContactMock }) }));
jest.mock('lib/miden/front/use-filtered-contacts.hook', () => ({
  useFilteredContacts: () => ({ allContacts: contactsMock() })
}));
jest.mock('app/hooks/useBackWithFallback', () => ({ useBackWithFallback: () => backMock }));
jest.mock('lib/woozie', () => ({
  navigate: (...args: unknown[]) => navigateMock(...args),
  useLocation: () => ({ pathname: '/contacts/new', hash: '' }),
  HistoryAction: { Push: 'pushstate', Replace: 'replacestate' }
}));
jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) => (params ? `${key}:${JSON.stringify(params)}` : key)
  })
}));

jest.mock('components/ui/Button', () => ({
  ButtonVariant: { Primary: 'primary' },
  Button: ({ title, variant: _variant, isLoading: _isLoading, ...rest }: any) => <button {...rest}>{title}</button>
}));
jest.mock('components/contacts/ContactAvatar', () => ({
  ContactAvatar: ({ name, network }: any) => <span data-testid="avatar" data-name={name} data-network={network} />
}));
jest.mock('components/NetworkChip', () => ({
  NetworkLogo: () => null,
  NetworkChip: ({ label, ...rest }: any) => <span data-testid={rest['data-testid']}>{label}</span>
}));
let mockNetworkName = 'testnet';
let mockRpcUrl = 'https://old.example';
const mockEndpointListeners = new Set<() => void>();
let mockBridgeNetworks = [{ id: 'sepolia', name: 'Sepolia', chainId: 11155111 }];
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getEffectiveNetworkName: () => mockNetworkName,
  getEffectiveRpcUrl: () => mockRpcUrl,
  subscribeEffectiveEndpoints: (listener: () => void) => {
    mockEndpointListeners.add(listener);
    return () => mockEndpointListeners.delete(listener);
  }
}));
jest.mock('screens/send-flow/bridge-networks', () => ({
  get BRIDGE_NETWORKS() {
    return mockBridgeNetworks;
  },
  defaultBridgeNetwork: () =>
    mockNetworkName === 'mainnet'
      ? { id: 'ethereum', name: 'Ethereum', chainId: 1 }
      : { id: 'sepolia', name: 'Sepolia', chainId: 11155111 }
}));
jest.mock('screens/send-flow/ScanQrDrawer', () => ({ ScanQrDrawer: () => null }));
jest.mock('lib/platform', () => ({ isMobile: jest.fn(() => false), isExtension: () => false }));
jest.mock('lib/qr', () => ({ isScanAvailable: jest.fn(() => false), scanQRCode: jest.fn() }));
jest.mock('@capacitor/clipboard', () => ({ Clipboard: { read: jest.fn() } }));
const actualUtilsMiden = jest.requireActual<typeof import('utils/miden')>('utils/miden');
jest.mock('utils/miden', () => ({
  detectAddressChain: (a: string) =>
    a.startsWith('0x') ? 'ethereum' : a.endsWith('.near') ? 'near' : actualUtilsMiden.detectAddressChain(a),
  isValidRecipientAddress: (a: string) => {
    const trimmed = a.trim();
    if (trimmed.startsWith('0x') || trimmed.endsWith('.near') || trimmed.startsWith('mtst1good')) {
      return true;
    }
    return actualUtilsMiden.isValidRecipientAddress(a);
  }
}));

const EVM = '0x3650dB63221d7A67f9b99B0C3590D366701D0Dd9';

beforeEach(() => {
  // Both must reset, or the previous test's deps make the first render of this one skip its capture.
  mockNetworkName = 'testnet';
  mockRpcUrl = 'https://old.example';
  mockBridgeNetworks = [{ id: 'sepolia', name: 'Sepolia', chainId: 11155111 }];
  capturedMobileBack = undefined;
  capturedMobileBackDeps = undefined;
  addContactMock.mockReset().mockResolvedValue(undefined);
  resolveNameMock.mockReset().mockResolvedValue('mtst1goodbob');
  nameSupportedMock.mockReturnValue(true);
  backMock.mockReset();
  navigateMock.mockReset();
  contactsMock.mockReturnValue([{ name: 'Alice', address: 'mtst1goodalice' }]);
  (isMobile as jest.Mock).mockReturnValue(false);
  (isScanAvailable as jest.Mock).mockReturnValue(false);
  (Clipboard.read as jest.Mock).mockReset();
});

const typeAddress = (value: string) => {
  const field = screen.getByTestId('address-book-address-input');
  fireEvent.change(field, { target: { value } });
  fireEvent.blur(field);
};

describe('Miden Name contacts', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const finishLookup = async () => {
    await act(async () => {
      jest.advanceTimersByTime(400);
    });
  };

  it('resolves a normalized name and saves its address with the suggested username', async () => {
    render(<NewContactPage />);
    typeAddress(' Bob.MIDEN ');
    expect(screen.getByRole('status')).toHaveTextContent('midenNameResolving');
    expect(screen.getByTestId('address-book-add-contact')).toBeDisabled();
    await finishLookup();
    expect(resolveNameMock).toHaveBeenCalledWith('bob', expect.objectContaining({ signal: expect.anything() }));
    expect(screen.getByTestId('contact-resolved-address')).toHaveTextContent('mtst1goodbob');
    expect(screen.getByTestId('address-book-name-input')).toHaveValue('bob.miden');
    await act(async () => {
      fireEvent.click(screen.getByTestId('address-book-add-contact'));
    });
    expect(addContactMock).toHaveBeenCalledWith(
      expect.objectContaining({ address: 'mtst1goodbob', name: 'bob.miden' })
    );
  });

  it('requires a fresh name resolution before saving after a same-network RPC change', async () => {
    render(<NewContactPage />);
    typeAddress('bob.miden');
    await finishLookup();
    const save = screen.getByTestId('address-book-add-contact');
    expect(save).toBeEnabled();

    mockRpcUrl = 'https://new.example';
    await act(async () => fireEvent.click(save));
    expect(addContactMock).not.toHaveBeenCalled();

    act(() => mockEndpointListeners.forEach(listener => listener()));
    expect(save).toBeDisabled();
    expect(screen.queryByTestId('contact-resolved-address')).not.toBeInTheDocument();

    resolveNameMock.mockResolvedValue('mtst1goodnewbob');
    await finishLookup();
    await act(async () => fireEvent.click(save));
    expect(addContactMock).toHaveBeenCalledWith(
      expect.objectContaining({ address: 'mtst1goodnewbob', name: 'bob.miden' })
    );
  });

  it('keeps a custom contact label when the lookup finishes', async () => {
    render(<NewContactPage />);
    typeAddress('bob.miden');
    fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'My friend' } });
    await finishLookup();
    expect(screen.getByTestId('address-book-name-input')).toHaveValue('My friend');
  });

  it.each([false, true])('checks the resolved address for an existing contact (owned: %s)', async accountInWallet => {
    contactsMock.mockReturnValue([{ name: 'Bob', address: 'mtst1goodbob', accountInWallet }]);
    render(<NewContactPage />);
    typeAddress('bob.miden');
    await finishLookup();
    expect(screen.getByTestId('contact-address-error')).toHaveTextContent(
      accountInWallet ? 'contactIsYourAccount' : 'contactAlreadySaved'
    );
    expect(screen.getByTestId('address-book-add-contact')).toBeDisabled();
  });

  it.each(['missing', 'failed', 'unsupported'])('prevents saving when lookup is %s', async outcome => {
    if (outcome === 'missing') resolveNameMock.mockResolvedValue(null);
    if (outcome === 'failed') resolveNameMock.mockRejectedValue(new Error('offline'));
    if (outcome === 'unsupported') nameSupportedMock.mockReturnValue(false);
    render(<NewContactPage />);
    typeAddress('bob.miden');
    await finishLookup();
    expect(screen.getByTestId('contact-address-error')).toHaveTextContent(
      outcome === 'missing'
        ? 'midenNameNotFound'
        : outcome === 'failed'
          ? 'midenNameResolveFailed'
          : 'midenNameUnsupportedNetwork'
    );
    expect(screen.getByTestId('address-book-add-contact')).toBeDisabled();
    expect(resolveNameMock).toHaveBeenCalledTimes(outcome === 'unsupported' ? 0 : 1);
  });

  it('ignores a late name result after switching to an address', async () => {
    let finish: (address: string) => void = () => undefined;
    resolveNameMock.mockReturnValue(
      new Promise(resolve => {
        finish = resolve;
      })
    );
    render(<NewContactPage />);
    typeAddress('bob.miden');
    await finishLookup();
    typeAddress(EVM);
    await act(async () => finish('mtst1goodbob'));
    expect(screen.queryByTestId('contact-resolved-address')).not.toBeInTheDocument();
    expect(screen.getByTestId('address-book-name-input')).toHaveValue('');
    expect(screen.getByTestId('new-contact-network-sepolia')).toBeInTheDocument();
    expect(resolveNameMock.mock.calls[0]?.[1].signal?.aborted).toBe(true);
  });
});

it('labels the address and name fields with the 16px section title, the page set wholly in Nunito', () => {
  render(<NewContactPage />);

  expect(screen.getByText('contactAddressOrMidenName')).toHaveClass('text-row-title', 'text-muted');
  expect(screen.getByText('name')).toHaveClass('text-row-title', 'text-muted');
  expect(screen.getByTestId('contact-new').querySelector('[data-slot="body"]')).toHaveClass('face-heading');
});

it('saves a 0x contact with its network and goes back', async () => {
  render(<NewContactPage />);
  expect(screen.getByTestId('address-book-add-contact')).toBeDisabled();
  // Was `w-full max-w-none rounded-full text-base font-semibold`.
  expect(screen.getByTestId('address-book-add-contact').className).not.toMatch(/rounded-full|text-base|font-semibold/);

  typeAddress(` ${EVM} `);
  expect(screen.getByTestId('new-contact-network-sepolia')).toBeInTheDocument();
  expect(screen.getByTestId('address-book-add-contact')).toBeDisabled();

  fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: ' Paul ' } });
  await act(async () => {
    fireEvent.click(screen.getByTestId('address-book-add-contact'));
  });

  expect(addContactMock).toHaveBeenCalledWith(
    expect.objectContaining({ address: EVM, name: 'Paul', network: 'sepolia' })
  );
  expect(backMock).toHaveBeenCalled();
});

it('saves a Miden contact without a network', async () => {
  render(<NewContactPage />);
  typeAddress('mtst1goodbob');
  expect(screen.getByTestId('new-contact-network-miden')).toBeInTheDocument();
  fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'Bob' } });
  await act(async () => {
    fireEvent.click(screen.getByTestId('address-book-add-contact'));
  });

  const saved = addContactMock.mock.calls[0][0];
  expect(saved).toEqual(expect.objectContaining({ address: 'mtst1goodbob', name: 'Bob' }));
  expect(saved).not.toHaveProperty('network');
});

it('refuses a NEAR address: a send can go there, but the address book has no network for it', () => {
  render(<NewContactPage />);
  typeAddress('alice.near');
  fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'Alice' } });

  expect(screen.getByTestId('contact-address-error')).toHaveTextContent('invalidAddress');
  expect(screen.queryByTestId('new-contact-network-options')).not.toBeInTheDocument();
  expect(screen.getByTestId('address-book-add-contact')).toBeDisabled();
});

it('flags an invalid address once the field is left', () => {
  render(<NewContactPage />);
  fireEvent.change(screen.getByTestId('address-book-address-input'), { target: { value: 'mtst1bad' } });
  expect(screen.queryByTestId('contact-address-error')).not.toBeInTheDocument();

  fireEvent.blur(screen.getByTestId('address-book-address-input'));
  expect(screen.getByTestId('contact-address-error')).toHaveTextContent('invalidAddress');
});

it('catches an address that is already saved, in any letter case', () => {
  contactsMock.mockReturnValue([{ name: 'Alice', address: EVM.toLowerCase() }]);
  render(<NewContactPage />);
  typeAddress(EVM);
  fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'Again' } });

  expect(screen.getByTestId('contact-address-error')).toHaveTextContent('contactAlreadySaved:{"name":"Alice"}');
  expect(screen.getByTestId('address-book-add-contact')).toBeDisabled();
});

it('catches one of my own accounts', () => {
  contactsMock.mockReturnValue([{ name: 'Main', address: 'mtst1goodmine', accountInWallet: true }]);
  render(<NewContactPage />);
  typeAddress('mtst1goodmine');

  expect(screen.getByTestId('contact-address-error')).toHaveTextContent('contactIsYourAccount');
});

it('catches bare and uniform-uppercase Miden variants of an owned tagged account', () => {
  const realAddress = 'mtst1ap2autzy2mgkuqt6hx3qscrkd5hsxefv';
  contactsMock.mockReturnValue([{ name: 'Main', address: `${realAddress}_qr7qqq9wr6w`, accountInWallet: true }]);
  render(<NewContactPage />);
  typeAddress(realAddress.toUpperCase());
  fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'Dup' } });

  expect(screen.getByTestId('contact-address-error')).toHaveTextContent('contactIsYourAccount');
  expect(screen.getByTestId('address-book-add-contact')).toBeDisabled();

  typeAddress(`${realAddress}_qr7qqq9wr6w`.toUpperCase());
  expect(screen.getByTestId('contact-address-error')).toHaveTextContent('contactIsYourAccount');
  expect(screen.getByTestId('address-book-add-contact')).toBeDisabled();
});

it('saves a uniform-uppercase Miden contact normalized to lowercase while rejecting mixed-case and wrong-network inputs', async () => {
  const validUpper = 'MTST1APLQZWH6S4GVCYZSVX726Y6XVSGT5QV5QRUQQYPUYPH';
  const savedAddress = 'mtst1ap2autzy2mgkuqt6hx3qscrkd5hsxefv';
  contactsMock.mockReturnValue([{ name: 'Alice', address: `${savedAddress}_qr7qqq9wr6w` }]);

  render(<NewContactPage />);
  typeAddress(savedAddress.toUpperCase());
  fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'Bob' } });
  expect(screen.getByTestId('contact-address-error')).toHaveTextContent('contactAlreadySaved:{"name":"Alice"}');
  expect(screen.getByTestId('address-book-add-contact')).toBeDisabled();

  for (const rejected of [
    'Mtst1ap2autzy2mgkuqt6hx3qscrkd5hsxefv',
    'mtst1Ap2autzy2mgkuqt6hx3qscrkd5hsxefv',
    'MTST1AP2AUTZY2MGKUQT6HX3QSCRKD5HSXEFV_Qr7qqq9wr6w',
    'Mtst1goodmine',
    'MM1QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L'
  ]) {
    typeAddress(rejected);
    expect(screen.getByTestId('contact-address-error')).toHaveTextContent('invalidAddress');
    expect(screen.getByTestId('address-book-add-contact')).toBeDisabled();
  }

  typeAddress(validUpper);
  expect(screen.queryByTestId('contact-address-error')).not.toBeInTheDocument();
  expect(screen.getByTestId('new-contact-network-miden')).toBeInTheDocument();
  await act(async () => {
    fireEvent.click(screen.getByTestId('address-book-add-contact'));
  });
  expect(addContactMock).toHaveBeenCalledWith(
    expect.objectContaining({ address: validUpper.toLowerCase(), name: 'Bob' })
  );
});

it('re-evaluates duplicate contact detection once SDK WASM finishes initializing', async () => {
  const sdk = require('@miden-sdk/miden-sdk/lazy');
  const { _resetCanonicalWalletAccountIdsForTest } = require('lib/miden/sdk/helpers');
  const storedAddr = 'mtst1goodalice';
  const aliasAddr = 'mtst1goodalias';
  const canonicalHex = '0x000000000000000000000000000001';

  let wasmReady = false;
  let resolveReady: (() => void) | undefined;
  const readyPromise = new Promise<void>(resolve => {
    resolveReady = resolve;
  });
  const origFromBech32 = sdk.Address.fromBech32.getMockImplementation();
  const fromBech32Spy = jest.spyOn(sdk.Address, 'fromBech32').mockImplementation(((address: string) => {
    if (!wasmReady) throw new Error('WASM not ready');
    if (address === storedAddr || address === aliasAddr) return { accountId: () => ({ toString: () => canonicalHex }) };
    throw new Error(`unexpected bech32: ${address}`);
  }) as never);
  const readySpy = jest.spyOn(sdk.MidenClient, 'ready').mockImplementation(() => readyPromise);

  contactsMock.mockReturnValue([{ name: 'Alice', address: storedAddr }]);
  try {
    _resetCanonicalWalletAccountIdsForTest();
    render(<NewContactPage />);
    typeAddress(aliasAddr);
    expect(screen.queryByTestId('contact-address-error')).not.toBeInTheDocument();

    await act(async () => {
      wasmReady = true;
      resolveReady!();
      await readyPromise;
    });

    await waitFor(() =>
      expect(screen.getByTestId('contact-address-error')).toHaveTextContent('contactAlreadySaved:{"name":"Alice"}')
    );
  } finally {
    fromBech32Spy.mockRestore();
    if (origFromBech32) sdk.Address.fromBech32.mockImplementation(origFromBech32);
    readySpy.mockRestore();
    _resetCanonicalWalletAccountIdsForTest();
  }
});

it('says so when a paste finds nothing on the clipboard', async () => {
  (isMobile as jest.Mock).mockReturnValue(true);
  (Clipboard.read as jest.Mock).mockRejectedValue(new Error('There is no data on the clipboard'));
  render(<NewContactPage />);

  await act(async () => {
    fireEvent.click(screen.getByTestId('contact-paste'));
  });

  expect(screen.getByTestId('contact-address-error')).toHaveTextContent('nothingToPaste');
  expect(screen.getByTestId('address-book-address-input')).toHaveValue('');
});

it('fills the address from a successful paste, with no error', async () => {
  (isMobile as jest.Mock).mockReturnValue(true);
  (Clipboard.read as jest.Mock).mockResolvedValue({ value: EVM, type: 'text/plain' });
  render(<NewContactPage />);

  await act(async () => {
    fireEvent.click(screen.getByTestId('contact-paste'));
  });

  expect(screen.getByTestId('address-book-address-input')).toHaveValue(EVM);
  expect(screen.queryByTestId('contact-address-error')).not.toBeInTheDocument();
});

describe('TextField layout', () => {
  it('labels the address and name fields', () => {
    render(<NewContactPage />);

    expect(screen.getByLabelText('contactAddressOrMidenName')).toBe(screen.getByTestId('address-book-address-input'));
    expect(screen.getByLabelText('name')).toBe(screen.getByTestId('address-book-name-input'));
  });

  it('puts Paste and Scan inside the address field, next to the textarea, when both are available', () => {
    (isMobile as jest.Mock).mockReturnValue(true);
    (isScanAvailable as jest.Mock).mockReturnValue(true);
    render(<NewContactPage />);

    // The field box is the textarea's own container: the pills sit in it (the trailing
    // slot), not in a row below the field.
    const fieldBox = screen.getByTestId('address-book-address-input').parentElement!;
    expect(fieldBox).toContainElement(screen.getByTestId('contact-paste'));
    expect(fieldBox).toContainElement(screen.getByTestId('contact-scan'));
  });

  it('renders neither pill when paste and scan are both unavailable', () => {
    render(<NewContactPage />);

    expect(screen.queryByTestId('contact-paste')).not.toBeInTheDocument();
    expect(screen.queryByTestId('contact-scan')).not.toBeInTheDocument();
  });

  it('hides the pills once the field has an address', () => {
    (isMobile as jest.Mock).mockReturnValue(true);
    (isScanAvailable as jest.Mock).mockReturnValue(true);
    render(<NewContactPage />);

    typeAddress('mtst1goodbob');
    expect(screen.queryByTestId('contact-paste')).not.toBeInTheDocument();
    expect(screen.queryByTestId('contact-scan')).not.toBeInTheDocument();
  });

  it('hands the address field from Paste and Scan to Clear as it fills, and back when cleared', () => {
    (isMobile as jest.Mock).mockReturnValue(true);
    (isScanAvailable as jest.Mock).mockReturnValue(true);
    render(<NewContactPage />);

    expect(screen.getByTestId('contact-paste')).toBeInTheDocument();
    expect(screen.getByTestId('contact-scan')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'clear' })).not.toBeInTheDocument();

    typeAddress('mtst1goodbob');
    expect(screen.queryByTestId('contact-paste')).not.toBeInTheDocument();
    expect(screen.queryByTestId('contact-scan')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'clear' }));

    expect(screen.getByTestId('address-book-address-input')).toHaveValue('');
    expect(screen.getByTestId('contact-paste')).toBeInTheDocument();
  });

  it("shows an invalid address in the field's error slot, announced and tied to the field", () => {
    render(<NewContactPage />);
    typeAddress('mtst1bad');

    const field = screen.getByTestId('address-book-address-input');
    const alert = screen.getByRole('alert');
    expect(alert).toBe(screen.getByTestId('contact-address-error'));
    expect(alert).toHaveTextContent('invalidAddress');
    // Below the field box, not inside it, and referenced by the field.
    expect(field.parentElement).not.toContainElement(alert);
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field).toHaveAttribute('aria-describedby', alert.id);
  });
});

it('ignores the header back while the save is in flight, so the save navigates exactly once', async () => {
  let resolveSave: () => void = () => undefined;
  addContactMock.mockReturnValueOnce(
    new Promise<void>(resolve => {
      resolveSave = resolve;
    })
  );
  render(<NewContactPage />);
  typeAddress(EVM);
  fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'Paul' } });

  await act(async () => {
    fireEvent.click(screen.getByTestId('address-book-add-contact'));
  });

  // `back` is claim-gated once per location. A tap here would navigate AND reset the claim, so the
  // save's own back() would fire again and overshoot by a screen.
  fireEvent.click(screen.getByTestId('page-back'));
  expect(backMock).not.toHaveBeenCalled();

  await act(async () => {
    resolveSave();
  });
  // Exactly once: the in-flight tap was ignored, and the save's own completion pops one entry.
  expect(backMock).toHaveBeenCalledTimes(1);
});

it('consumes the mobile hardware back while the save is in flight', async () => {
  let resolveSave: () => void = () => undefined;
  addContactMock.mockReturnValueOnce(
    new Promise<void>(resolve => {
      resolveSave = resolve;
    })
  );
  render(<NewContactPage />);
  typeAddress(EVM);
  fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'Paul' } });
  await act(async () => {
    fireEvent.click(screen.getByTestId('address-book-add-contact'));
  });

  // Same rule as the detail page: the gated header back is not the only exit on mobile.
  expect(capturedMobileBack!()).toBe(true);

  await act(async () => {
    resolveSave();
  });
  expect(backMock).toHaveBeenCalledTimes(1);
});

describe('user-visible error reporting', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.mocked(reportUserVisibleError).mockClear();
    jest.mocked(scanQRCode).mockReset();
  });
  afterEach(() => jest.useRealTimers());

  const dwell = () => {
    act(() => jest.advanceTimersByTime(999));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    act(() => jest.advanceTimersByTime(1));
  };

  it.each([
    ['invalidAddress', 'invalid-private-input', []],
    ['contactAlreadySaved', EVM, [{ name: 'private-name', address: EVM }]],
    ['contactIsYourAccount', EVM, [{ name: 'private-name', address: EVM, accountInWallet: true }]]
  ])('reports %s from the address field without its input or substitutions', (id, address, contacts) => {
    contactsMock.mockReturnValue(contacts);
    render(<NewContactPage />);
    typeAddress(address);
    expect(screen.getByTestId('contact-address-error')).toHaveTextContent(id);
    dwell();
    expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([[id, 'field']]);
    act(() => jest.advanceTimersByTime(1000));
    expect(reportUserVisibleError).toHaveBeenCalledTimes(1);
  });

  it('reports the clipboard refusal using nothingToPaste', async () => {
    jest.mocked(isMobile).mockReturnValue(true);
    jest.mocked(Clipboard.read).mockRejectedValue(new Error('private clipboard contents'));
    render(<NewContactPage />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('contact-paste'));
    });
    expect(screen.getByTestId('contact-address-error')).toHaveTextContent('nothingToPaste');
    dwell();
    expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([['nothingToPaste', 'field']]);
    act(() => jest.advanceTimersByTime(1000));
    expect(reportUserVisibleError).toHaveBeenCalledTimes(1);
  });

  it.each(['cameraPermissionDenied', 'noQrCodeFound', 'invalidMidenAddress', 'smthWentWrong'])(
    'reports native scanner failure with its key: %s',
    async id => {
      jest.mocked(isMobile).mockReturnValue(true);
      jest.mocked(isScanAvailable).mockReturnValue(true);
      jest.mocked(scanQRCode).mockResolvedValue({ success: false, errorKey: id });
      render(<NewContactPage />);
      await act(async () => {
        fireEvent.click(screen.getByTestId('contact-scan'));
      });
      expect(screen.getByTestId('contact-address-error')).toHaveTextContent(id);
      dwell();
      expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([[id, 'field']]);
      act(() => jest.advanceTimersByTime(1000));
      expect(reportUserVisibleError).toHaveBeenCalledTimes(1);
    }
  );

  it.each([new Error('private address 0xsecret amount 123 https://private.invalid'), 'private save rejection'])(
    'reports a rejected new contact save by its fixed site identity: %p',
    async failure => {
      addContactMock.mockRejectedValueOnce(failure);
      render(<NewContactPage />);
      typeAddress(EVM);
      fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'Private name' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('address-book-add-contact'));
      });
      expect(screen.getByText(failure instanceof Error ? failure.message : failure)).toBeInTheDocument();
      dwell();
      expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([['raw_contact_save_failed', 'inline']]);
      act(() => jest.advanceTimersByTime(1000));
      expect(reportUserVisibleError).toHaveBeenCalledTimes(1);
      expect(backMock).not.toHaveBeenCalled();
    }
  );

  it.each(['clear', 'unmount'])('does not report an invalid address removed before dwell: %s', mode => {
    const view = render(<NewContactPage />);
    typeAddress('private-invalid');
    expect(screen.getByTestId('contact-address-error')).toHaveTextContent('invalidAddress');
    act(() => jest.advanceTimersByTime(999));
    if (mode === 'clear') typeAddress('mtst1goodbob');
    else view.unmount();
    act(() => jest.advanceTimersByTime(2000));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });

  it('keeps untouched input and cancelled scans silent', async () => {
    jest.mocked(isMobile).mockReturnValue(true);
    jest.mocked(isScanAvailable).mockReturnValue(true);
    jest.mocked(scanQRCode).mockResolvedValue({ success: false, errorKey: 'scanCancelled' });
    render(<NewContactPage />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('contact-scan'));
    });
    fireEvent.change(screen.getByTestId('address-book-address-input'), { target: { value: 'unfinished' } });
    expect(screen.queryByTestId('contact-address-error')).not.toBeInTheDocument();
    act(() => jest.advanceTimersByTime(2000));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });
});

it('offers production external chains on Mainnet without test-network choices', () => {
  mockNetworkName = 'mainnet';
  mockBridgeNetworks = [
    { id: 'sepolia', name: 'Sepolia', chainId: 11155111 },
    { id: 'arc-testnet', name: 'Arc Testnet', chainId: 5042002 },
    { id: 'ethereum', name: 'Ethereum', chainId: 1 },
    { id: 'base', name: 'Base', chainId: 8453 }
  ];
  render(<NewContactPage />);
  typeAddress(EVM);
  fireEvent.click(screen.getByTestId('new-contact-network-picker'));
  expect(screen.getByTestId('new-contact-network-ethereum')).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByTestId('new-contact-network-base')).toBeInTheDocument();
  expect(screen.queryByTestId('new-contact-network-sepolia')).not.toBeInTheDocument();
  expect(screen.queryByTestId('new-contact-network-arc-testnet')).not.toBeInTheDocument();
});

it('uses the current-network default when a new-contact draft spans a network switch', async () => {
  mockBridgeNetworks = [
    { id: 'sepolia', name: 'Sepolia', chainId: 11155111 },
    { id: 'ethereum', name: 'Ethereum', chainId: 1 },
    { id: 'base', name: 'Base', chainId: 8453 }
  ];
  const { rerender } = render(<NewContactPage />);
  typeAddress(EVM);
  fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'Synthetic' } });
  mockNetworkName = 'mainnet';
  rerender(<NewContactPage />);
  expect(screen.getByTestId('new-contact-network-picker')).toHaveTextContent('Ethereum');
  await act(async () => fireEvent.click(screen.getByTestId('address-book-add-contact')));
  expect(addContactMock).toHaveBeenCalledWith(expect.objectContaining({ network: 'ethereum' }));
});

it('disables header back and Command back while saving a contact and re-enables on error', async () => {
  let rejectSave!: (err: Error) => void;
  addContactMock.mockImplementation(
    () =>
      new Promise<void>((_, reject) => {
        rejectSave = reject;
      })
  );

  const view = render(<NewContactPage />);
  typeAddress(EVM);
  fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'Bob' } });
  expect(screen.getByTestId('page-back')).toBeEnabled();

  fireEvent.click(screen.getByTestId('address-book-add-contact'));
  expect(screen.getByTestId('page-back')).toBeDisabled();
  fireEvent.click(screen.getByTestId('page-back'));
  expect(backMock).not.toHaveBeenCalled();

  await act(async () => {
    rejectSave(new Error('storage offline'));
  });
  expect(screen.getByTestId('page-back')).toBeEnabled();
  view.unmount();

  let rejectCommandSave!: (err: Error) => void;
  addContactMock.mockImplementation(
    () =>
      new Promise<void>((_, reject) => {
        rejectCommandSave = reject;
      })
  );
  function CommandProbe({ children }: { children: React.ReactNode }) {
    const commandBack = useCommandFlowBack()?.activeBack;
    return (
      <>
        <button type="button" data-testid="command-back" disabled={!commandBack} onClick={commandBack}>
          command-back
        </button>
        {children}
      </>
    );
  }

  render(
    <FlowPresentationProvider value="command">
      <CommandFlowBackProvider>
        <CommandProbe>
          <NewContactPage />
        </CommandProbe>
      </CommandFlowBackProvider>
    </FlowPresentationProvider>
  );
  typeAddress(EVM);
  fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'Bob' } });
  expect(screen.getByTestId('command-back')).toBeEnabled();

  fireEvent.click(screen.getByTestId('address-book-add-contact'));
  expect(screen.getByTestId('command-back')).toBeDisabled();

  await act(async () => {
    rejectCommandSave(new Error('storage offline'));
  });
  expect(screen.getByTestId('command-back')).toBeEnabled();
});

it('guards same-tick double submit, page-back, and mobile back with synchronous savingRef', async () => {
  let rejectSave!: (err: Error) => void;
  addContactMock
    .mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          rejectSave = reject;
        })
    )
    .mockResolvedValueOnce(undefined);

  render(<NewContactPage />);
  typeAddress(EVM);
  fireEvent.change(screen.getByTestId('address-book-name-input'), { target: { value: 'Bob' } });

  act(() => {
    fireEvent.click(screen.getByTestId('address-book-add-contact'));
    fireEvent.click(screen.getByTestId('address-book-add-contact'));
    fireEvent.click(screen.getByTestId('page-back'));
    expect(capturedMobileBack!()).toBe(true);
  });
  expect(addContactMock).toHaveBeenCalledTimes(1);
  expect(backMock).not.toHaveBeenCalled();

  await act(async () => {
    rejectSave(new Error('disk full'));
  });
  expect(screen.getByText('disk full')).toBeInTheDocument();

  await act(async () => {
    fireEvent.click(screen.getByTestId('address-book-add-contact'));
  });
  expect(addContactMock).toHaveBeenCalledTimes(2);
  expect(backMock).toHaveBeenCalledTimes(1);
});
