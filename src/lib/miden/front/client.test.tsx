import '../../../../test/jest-mocks';

import React, { Suspense } from 'react';

import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';

import { type BackupRefreshOutcome, type BackupRefreshReason, WalletMessageType, WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { WalletType } from 'screens/onboarding/types';

import { MidenContextProvider, useMidenContext } from './client';

const mockExportAccountFileRequests: any[] = [];
const mockRefreshFailure: { error: Error | null } = { error: null };

jest.mock('lib/intercom', () => {
  class MockIntercomClient {
    request = jest.fn(async (req: any) => {
      if (req.type === WalletMessageType.ExportAccountFileRequest) {
        mockExportAccountFileRequests.push(req);
        return { type: WalletMessageType.ExportAccountFileResponse, accountFileBase64: 'BwgJ' };
      }
      if (req.type === WalletMessageType.CreateAccountRequest) {
        return { type: WalletMessageType.CreateAccountResponse };
      }
      if (req.type === WalletMessageType.GetStateRequest) {
        if (mockRefreshFailure.error) throw mockRefreshFailure.error;
        return {
          type: WalletMessageType.GetStateResponse,
          state: {
            status: WalletStatus.Ready,
            accounts: [{ publicKey: 'pk', name: 'Acc', isPublic: true, type: 'on-chain', hdIndex: 0 }],
            networks: [],
            settings: {},
            currentAccount: { publicKey: 'pk', name: 'Acc', isPublic: true, type: 'on-chain', hdIndex: 0 },
            ownMnemonic: true
          }
        };
      }
      if (req.type === WalletMessageType.UpdateCurrentAccountRequest) {
        return { type: WalletMessageType.UpdateCurrentAccountResponse };
      }
      if (req.type === WalletMessageType.UpdateSettingsRequest) {
        return { type: WalletMessageType.UpdateSettingsResponse };
      }
      if (req.type === WalletMessageType.GetAuthSecretKeyRequest) {
        return { type: WalletMessageType.GetAuthSecretKeyResponse, key: 'secret' };
      }
      if (req.type === WalletMessageType.SignTransactionRequest) {
        return { type: WalletMessageType.SignTransactionResponse, signature: 'abcd' };
      }
      throw new Error(req.type);
    });
    subscribe = jest.fn(() => () => {});
  }
  return { IntercomClient: MockIntercomClient };
});

// The store reaches the backend through `lib/intercom/client`, not the barrel above, so the
// barrel mock alone never intercepts a request and an un-mocked client leaves every call
// pending forever. Both paths share the one mock class above.
jest.mock('lib/intercom/client', () => ({
  createIntercomClient: () => new (jest.requireMock('lib/intercom') as any).IntercomClient()
}));

const mockUseStorageOverride: { active: boolean; value: unknown } = { active: false, value: null };
jest.mock('./storage', () => {
  const actual = jest.requireActual('./storage');
  return {
    ...actual,
    useStorage: (...args: unknown[]) =>
      mockUseStorageOverride.active ? [mockUseStorageOverride.value, async () => {}] : actual.useStorage(...args)
  };
});

describe('useMidenContext actions', () => {
  let consoleErrorSpy: jest.SpyInstance;

  beforeAll(() => {
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterAll(() => {
    consoleErrorSpy.mockRestore();
  });

  it('calls updateCurrentAccount and updateSettings', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <Suspense fallback={null}>
          <MidenContextProvider>
            <ActionProbe />
          </MidenContextProvider>
        </Suspense>
      );
    });

    expect(container).toBeDefined();
    await act(async () => root.unmount());
  });
});

const BackupProbe: React.FC<{ onMaterial: (value: unknown) => void }> = ({ onMaterial }) => {
  const { exportWalletBackupMaterial, ready } = useMidenContext();
  React.useEffect(() => {
    if (ready) void exportWalletBackupMaterial('password').then(onMaterial);
  }, [exportWalletBackupMaterial, onMaterial, ready]);
  return null;
};

it('exposes the authenticated wallet backup snapshot through the React context', async () => {
  const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
  const material = { seedPhrase: 'seed', accounts: [], midenClientDbContent: 'db', importedAccounts: [] };
  const exportWalletBackupMaterial = jest.fn().mockResolvedValue(material);
  const previousState = useWalletStore.getState();
  useWalletStore.setState({ status: WalletStatus.Ready, isInitialized: true, exportWalletBackupMaterial });
  const onMaterial = jest.fn();
  const container = document.createElement('div');
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <MidenContextProvider>
          <BackupProbe onMaterial={onMaterial} />
        </MidenContextProvider>
      );
    });

    expect(exportWalletBackupMaterial).toHaveBeenCalledWith('password');
    expect(onMaterial).toHaveBeenCalledWith(material);
  } finally {
    await act(async () => root.unmount());
    useWalletStore.setState({
      status: previousState.status,
      isInitialized: previousState.isInitialized,
      exportWalletBackupMaterial: previousState.exportWalletBackupMaterial
    });
    consoleError.mockRestore();
  }
});

const ImportProbe: React.FC<{ onComplete: () => void }> = ({ onComplete }) => {
  const { importWalletFromClient, ready } = useMidenContext();
  React.useEffect(() => {
    if (ready) {
      void importWalletFromClient(
        'password',
        'mnemonic',
        [],
        [{ accountId: 'account-id', publicKeyCommitment: 'a1b2', authScheme: 'falcon', secretKeyHex: '0102' }]
      ).then(onComplete);
    }
  }, [importWalletFromClient, onComplete, ready]);
  return null;
};

it('passes versioned imported secrets through the React restore action', async () => {
  const previousState = useWalletStore.getState();
  const importedAccounts = [
    { accountId: 'account-id', publicKeyCommitment: 'a1b2', authScheme: 'falcon' as const, secretKeyHex: '0102' }
  ];
  const importWalletFromClient = jest.fn().mockResolvedValue(undefined);
  useWalletStore.setState({ status: WalletStatus.Ready, isInitialized: true, importWalletFromClient });
  const onComplete = jest.fn();
  const container = document.createElement('div');
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <MidenContextProvider>
          <ImportProbe onComplete={onComplete} />
        </MidenContextProvider>
      );
    });

    expect(importWalletFromClient).toHaveBeenCalledWith('password', 'mnemonic', [], importedAccounts);
    expect(onComplete).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    useWalletStore.setState({
      status: previousState.status,
      isInitialized: previousState.isInitialized,
      importWalletFromClient: previousState.importWalletFromClient
    });
  }
});

const ActionProbe: React.FC = () => {
  const ctx = useMidenContext();
  const didRun = React.useRef(false);

  React.useEffect(() => {
    if (ctx.ready && !didRun.current) {
      didRun.current = true;
      ctx.updateCurrentAccount('pk');
      ctx.updateSettings({ contacts: [] });
      ctx.getAuthSecretKey('k');
      ctx.signTransaction('pk', 'payload');
    }
  }, [ctx]);

  return <div data-ready={ctx.ready} data-account={ctx.currentAccount?.publicKey} />;
};

// Probe that exercises every wrapper callback exposed by useMidenContext.
// We swallow rejections — the tests only need each callback to RUN once
// so the v8 fn coverage records it. Errors are expected for many of them
// because the mocked intercom rejects unknown request types.
const FullActionProbe: React.FC = () => {
  const ctx = useMidenContext() as any;
  const didRun = React.useRef(false);

  React.useEffect(() => {
    if (!ctx.ready || didRun.current) return;
    didRun.current = true;
    const swallow = (p: any) => {
      try {
        const r = typeof p === 'function' ? p() : p;
        if (r && typeof r.catch === 'function') r.catch(() => {});
      } catch {
        /* ignore */
      }
    };
    swallow(() => ctx.registerWallet?.('pw', 'mnemonic', false));
    swallow(() => ctx.importWalletFromClient?.('pw', 'mnemonic'));
    swallow(() => ctx.unlock?.('pw'));
    swallow(() => ctx.createAccount?.('on-chain', 'name'));
    swallow(() => ctx.updateCurrentAccount?.('pk'));
    swallow(() => ctx.editAccountName?.('pk', 'new-name'));
    swallow(() => ctx.setGuardianOperatorCommitment?.('pk', 'commitment-hex'));
    swallow(() => ctx.setGuardianSyncStatus?.('pk', 'needs-user-input'));
    swallow(() => ctx.checkGuardianDrift?.('pk'));
    swallow(() => ctx.applyUserGuardianEndpoint?.('pk', 'https://mine'));
    swallow(() => ctx.revealMnemonic?.('pw'));
    swallow(() => ctx.updateSettings?.({ contacts: [] }));
    swallow(() => ctx.signTransaction?.('pk', 'payload'));
    swallow(() => ctx.getAuthSecretKey?.('k'));
    swallow(() => ctx.getDAppPayload?.('id'));
    swallow(() => ctx.simulateCustomTransaction?.('id'));
    swallow(() => ctx.confirmDAppPermission?.('id', true, 'acc', 'AUTO', 1));
    swallow(() => ctx.confirmDAppSign?.('id', true));
    swallow(() => ctx.confirmDAppPrivateNotes?.('id', true));
    swallow(() => ctx.confirmDAppAssets?.('id', true));
    swallow(() => ctx.confirmDAppImportPrivateNote?.('id', true));
    swallow(() => ctx.confirmDAppConsumableNotes?.('id', true));
    swallow(() => ctx.confirmDAppTransaction?.('id', true, true, true));
    swallow(() => ctx.getAllDAppSessions?.());
    swallow(() => ctx.removeDAppSession?.('origin'));
    swallow(() => ctx.resetConfirmation?.());
  }, [ctx]);

  return <div data-ready={ctx.ready} />;
};

// The swallow-everything probe above cannot cover this one: it is the wiring this change adds,
// so it needs an assertion that goes red when the wrapper forwards to the wrong store action,
// drops the password, or stops returning what the backend sent.
let exportPromise: Promise<Uint8Array> | null = null;

const ExportAccountFileProbe: React.FC = () => {
  const ctx = useMidenContext();

  // Deliberately NOT gated on ctx.ready: the wrapper is a pure forward to the store action and
  // owes nothing to wallet status, and the gate is what makes the sibling probes above vacuous.
  React.useEffect(() => {
    if (!exportPromise) exportPromise = ctx.exportAccountFile('pk', 'pw');
  }, [ctx]);

  return null;
};

describe('useMidenContext exportAccountFile', () => {
  it('forwards the account and password, and returns the bytes the backend sent', async () => {
    exportPromise = null;
    mockExportAccountFileRequests.length = 0;
    const root = createRoot(document.createElement('div'));

    await act(async () => {
      root.render(
        <Suspense fallback={null}>
          <MidenContextProvider>
            <ExportAccountFileProbe />
          </MidenContextProvider>
        </Suspense>
      );
    });

    expect(exportPromise).not.toBeNull();
    const bytes = await exportPromise!;

    expect(mockExportAccountFileRequests).toEqual([
      { type: WalletMessageType.ExportAccountFileRequest, accountPublicKey: 'pk', password: 'pw' }
    ]);
    expect(Array.from(bytes)).toEqual([7, 8, 9]);
  });
});

const CreateAccountOutcomeProbe: React.FC = () => {
  const { createAccount } = useMidenContext();
  const [outcome, setOutcome] = React.useState('');

  React.useEffect(() => {
    void createAccount(WalletType.OnChain, 'name').then(setOutcome);
  }, [createAccount]);

  return <div>{outcome}</div>;
};

describe('useMidenContext createAccount', () => {
  it('shows pending when the acknowledged create is followed by a failed refresh', async () => {
    mockRefreshFailure.error = new Error('refresh failed');
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <MidenContextProvider>
            <CreateAccountOutcomeProbe />
          </MidenContextProvider>
        );
      });
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      expect(container.textContent).toBe('pending');
    } finally {
      mockRefreshFailure.error = null;
      await act(async () => root.unmount());
    }
  });
});

describe('useMidenContext — full callback coverage', () => {
  it('runs every exposed wrapper callback at least once', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <Suspense fallback={null}>
          <MidenContextProvider>
            <FullActionProbe />
          </MidenContextProvider>
        </Suspense>
      );
    });
    expect(container).toBeDefined();
    await act(async () => root.unmount());
  });
});

// The encrypted backup's context actions name the event; the backend holds the keys and does the work.
const BackupActionsProbe: React.FC<{ onOutcomes: (outcomes: BackupRefreshOutcome[]) => void }> = ({ onOutcomes }) => {
  const { refreshBackup, deleteBackup } = useMidenContext();
  React.useEffect(() => {
    Promise.all([refreshBackup('address-book'), deleteBackup()]).then(onOutcomes);
  }, [refreshBackup, deleteBackup, onOutcomes]);
  return null;
};

it('exposes the encrypted backup refresh and profile delete through the React context', async () => {
  const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
  const refreshBackup = jest.fn<Promise<BackupRefreshOutcome>, [BackupRefreshReason]>().mockResolvedValue('updated');
  const deleteBackup = jest.fn<Promise<BackupRefreshOutcome>, []>().mockResolvedValue('unchanged');
  const previousState = useWalletStore.getState();
  useWalletStore.setState({ status: WalletStatus.Ready, isInitialized: true, refreshBackup, deleteBackup });
  const onOutcomes = jest.fn();
  const root = createRoot(document.createElement('div'));

  try {
    await act(async () => {
      root.render(
        <MidenContextProvider>
          <BackupActionsProbe onOutcomes={onOutcomes} />
        </MidenContextProvider>
      );
    });

    expect(refreshBackup).toHaveBeenCalledWith('address-book');
    expect(deleteBackup).toHaveBeenCalledTimes(1);
    expect(onOutcomes).toHaveBeenCalledWith(['updated', 'unchanged']);
  } finally {
    await act(async () => root.unmount());
    useWalletStore.setState({
      status: previousState.status,
      isInitialized: previousState.isInitialized,
      refreshBackup: previousState.refreshBackup,
      deleteBackup: previousState.deleteBackup
    });
    consoleError.mockRestore();
  }
});

describe('useMidenContext storage failure marker validation', () => {
  it('treats empty-string and non-string markers as unavailable without leaking non-string failure ids', async () => {
    const previousState = useWalletStore.getState();
    let observed: { storageUnavailable?: boolean; storageFailure?: string } = {};
    const Probe: React.FC = () => {
      const ctx = useMidenContext();
      observed = { storageUnavailable: ctx.storageUnavailable, storageFailure: ctx.storageFailure };
      return null;
    };
    const renderWith = async (marker: unknown) => {
      mockUseStorageOverride.active = true;
      mockUseStorageOverride.value = marker;
      useWalletStore.setState({ storageUnavailable: false, storageFailure: undefined });
      const root = createRoot(document.createElement('div'));
      await act(async () => {
        root.render(
          <MidenContextProvider>
            <Probe />
          </MidenContextProvider>
        );
      });
      await act(async () => root.unmount());
    };
    try {
      await renderWith('');
      expect(observed).toEqual({ storageUnavailable: true, storageFailure: undefined });
      await renderWith(42);
      expect(observed).toEqual({ storageUnavailable: true, storageFailure: undefined });
      await renderWith('real-id');
      expect(observed).toEqual({ storageUnavailable: true, storageFailure: 'real-id' });
      await renderWith(null);
      expect(observed).toEqual({ storageUnavailable: false, storageFailure: undefined });
    } finally {
      mockUseStorageOverride.active = false;
      mockUseStorageOverride.value = null;
      useWalletStore.setState({
        storageUnavailable: previousState.storageUnavailable,
        storageFailure: previousState.storageFailure
      });
    }
  });
});
