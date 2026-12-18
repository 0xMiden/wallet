import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { SignatureRequest } from './SignatureRequest';

const mockWordDeserialize = jest.fn();
const mockSigningInputsDeserialize = jest.fn();

jest.mock('lib/miden/front', () => ({
  useMidenContext: () => ({ dApps: {} }),
  useAccount: () => null
}));

jest.mock('lib/miden/metadata/utils', () => ({
  getAssetSymbol: () => 'TOK',
  hasKnownScale: () => true
}));

jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  Word: { deserialize: (...args: unknown[]) => mockWordDeserialize(...args) },
  SigningInputs: { deserialize: (...args: unknown[]) => mockSigningInputsDeserialize(...args) },
  SigningInputsType: { TransactionSummary: 0, Arbitrary: 1, Blind: 2 }
}));

jest.mock('./TransactionAssetView', () => ({
  ...jest.requireActual('./TransactionAssetView'),
  TransactionAssetView: () => <div data-testid="tx-asset-view" />,
  useResolvedAssets: (assets: Array<{ faucetId: string; amount: bigint }>) =>
    assets.map(a => ({ ...a, symbol: 'TOK', decimals: 6 }))
}));

describe('SignatureRequest', () => {
  const basePayload = {
    origin: 'https://dapp.example',
    networkRpc: 'https://rpc.testnet.miden.io',
    appMeta: { name: 'Example DApp', url: 'https://dapp.example' },
    preview: null,
    sourcePublicKey: 'mtst1account'
  };

  beforeEach(() => {
    mockWordDeserialize.mockReset().mockReturnValue({ toHex: () => `0x${'00'.repeat(32)}` });
    mockSigningInputsDeserialize.mockReset().mockReturnValue({ variantType: 0 });
  });

  it('renders payloadError and FailureNotice alongside request origin', () => {
    render(
      <SignatureRequest
        payload={{
          type: 'sign',
          ...basePayload,
          payload: 'AQID',
          kind: 'word'
        }}
        payloadError="Failed to prepare signature payload"
        error={{ message: 'Execution failed', errorId: 'raw_confirm_approval_failed' }}
      />
    );

    expect(screen.getByTestId('confirm-sign-payload-error')).toHaveTextContent('Failed to prepare signature payload');
    expect(screen.getByTestId('confirm-tx-error')).toBeInTheDocument();
    expect(screen.getByTestId('confirm-request-origin')).toHaveAttribute('title', 'https://dapp.example');
    expect(screen.queryByTestId('confirm-guardian-auth-headline')).not.toBeInTheDocument();
  });

  it('renders word, messageElements, signingInputs (tx, arbitrary, blind, invalid), and fallback noPreview variants', () => {
    const createUrl = jest.fn(() => 'blob:mock-url');
    const revokeUrl = jest.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createUrl });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: revokeUrl });
    const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      // messageElements with non-4 and 4-element felts
      const msgView = render(
        <SignatureRequest
          payload={{
            type: 'sign',
            ...basePayload,
            payload: 'AQID',
            kind: 'word',
            messageElements: ['1', '2', '3']
          }}
        />
      );
      expect(screen.getByText('1, 2, 3')).toBeInTheDocument();
      msgView.unmount();

      const msgFourView = render(
        <SignatureRequest
          payload={{
            type: 'sign',
            ...basePayload,
            payload: 'AQID',
            kind: 'word',
            messageElements: ['10', '20', '30', '40']
          }}
        />
      );
      expect(screen.getByText('10, 20, 30, 40')).toBeInTheDocument();
      msgFourView.unmount();

      // word success + click download + word deserialize failure fallback
      const wordView = render(
        <SignatureRequest
          payload={{
            type: 'sign',
            ...basePayload,
            payload: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
            kind: 'word'
          }}
        />
      );
      for (const btn of screen.queryAllByRole('button')) fireEvent.click(btn);
      wordView.unmount();

      mockWordDeserialize.mockImplementationOnce(() => {
        throw new Error('bad word');
      });
      const badWordView = render(
        <SignatureRequest
          payload={{
            type: 'sign',
            ...basePayload,
            payload: 'AQID',
            kind: 'word'
          }}
        />
      );
      badWordView.unmount();

      // signingInputs: TransactionSummary (missing payload), Arbitrary, Blind, measured without noteFlow, and deserialize error
      for (const variantType of [0, 1, 2]) {
        mockSigningInputsDeserialize.mockReturnValueOnce({
          variantType,
          arbitraryPayload: () => new Uint8Array([1, 2, 3]),
          blindPayload: () => ({ toHex: () => `0x${'22'.repeat(32)}` })
        });
        const v = render(
          <SignatureRequest
            payload={{
              type: 'sign',
              ...basePayload,
              payload: 'AQIDBA==',
              kind: 'signingInputs'
            }}
          />
        );
        const toggle = screen.queryByTestId('advanced-details-toggle');
        if (toggle) fireEvent.click(toggle);
        for (const btn of screen.queryAllByRole('button')) fireEvent.click(btn);
        v.unmount();
      }

      const measuredNoNoteFlow = render(
        <SignatureRequest
          payload={{
            type: 'sign',
            ...basePayload,
            payload: 'AQID',
            kind: 'signingInputs',
            signingEffects: {
              view: {
                account: 'mtst1acc',
                outgoing: [{ faucetId: 'faucet-1', amount: '50' }],
                incoming: [],
                outgoingNfts: [],
                incomingNfts: [],
                unlistedAssets: 0,
                inputNotesConsumed: 0,
                outputNotesCreated: 1,
                storageChanged: false,
                fee: { faucetId: 'faucet-native', amount: '10' }
              }
            }
          }}
        />
      );
      const toggle2 = screen.queryByTestId('advanced-details-toggle');
      if (toggle2) fireEvent.click(toggle2);
      for (const btn of screen.queryAllByRole('button')) fireEvent.click(btn);
      measuredNoNoteFlow.unmount();

      mockSigningInputsDeserialize.mockImplementationOnce(() => {
        throw new Error('bad inputs');
      });
      const badInputsView = render(
        <SignatureRequest
          payload={{
            type: 'sign',
            ...basePayload,
            payload: 'AQID',
            kind: 'signingInputs'
          }}
        />
      );
      badInputsView.unmount();

      // Unknown sign kind fallback
      const unknownView = render(
        <SignatureRequest
          payload={{
            type: 'sign',
            ...basePayload,
            payload: 'AQID',
            kind: 'unknown' as never
          }}
        />
      );
      expect(screen.getByTestId('confirm-request-origin')).toHaveAttribute('title', 'https://dapp.example');
      unknownView.unmount();
    } finally {
      clickSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it('renders guardianAuth variants with and without optional guardianEndpoint and requestPayloadPreview', () => {
    const signer = `0x${'11'.repeat(32)}`;
    const digestHex = `0x${'ab'.repeat(32)}`;

    const v1 = render(
      <SignatureRequest
        payload={{
          type: 'guardianAuth',
          ...basePayload,
          accountId: 'mtst1acct',
          digestHex,
          operation: {
            kind: 'sessionGrant',
            signerCommitment: signer,
            grant: {
              signerCommitment: signer,
              sessionPublicKey: `0x02${'22'.repeat(32)}`,
              issuedAt: 1_700_000_000,
              expiresAt: 1_700_003_600,
              guardianCommitment: `0x${'33'.repeat(32)}`,
              network: 'testnet'
            }
          }
        }}
      />
    );
    expect(screen.getByTestId('confirm-guardian-auth-headline')).toHaveTextContent(
      'guardianAuthSessionGrantDescriptionNoEndpoint'
    );
    expect(screen.queryByTestId('confirm-guardian-auth-endpoint')).not.toBeInTheDocument();
    v1.unmount();

    const v2 = render(
      <SignatureRequest
        payload={{
          type: 'guardianAuth',
          ...basePayload,
          accountId: 'mtst1acct',
          digestHex,
          operation: {
            kind: 'accountRequest',
            guardianEndpoint: 'https://guardian.example',
            signerCommitment: signer,
            accountId: 'mtst1ms',
            timestamp: 1_700_000_000_000,
            requestPayload: btoa('{"a":1}')
          },
          requestPayloadPreview: {
            action: 'guardian.ExecuteDeltaProposal',
            payloadText: '{"a":1}',
            byteLength: 37
          }
        }}
      />
    );
    expect(screen.getByTestId('confirm-guardian-auth-endpoint')).toHaveTextContent('https://guardian.example');
    expect(screen.getByText('guardian.ExecuteDeltaProposal')).toBeInTheDocument();
    expect(screen.getByTestId('confirm-guardian-auth-payload')).toHaveTextContent('{"a":1}');
    v2.unmount();

    render(
      <SignatureRequest
        payload={{
          type: 'multisigProposalApproval',
          ...basePayload,
          accountId: 'mtst1acct',
          multisigAccountId: 'mtst1ms',
          proposalCommitmentHex: `0x${'cd'.repeat(32)}`,
          guardianEndpoint: 'https://guardian.example',
          signingEffects: {
            view: {
              account: 'mtst1ms',
              outgoing: [],
              incoming: [],
              outgoingNfts: [],
              incomingNfts: [],
              unlistedAssets: 0,
              inputNotesConsumed: 0,
              outputNotesCreated: 1,
              storageChanged: false
            }
          }
        }}
      />
    );
    expect(screen.getByTestId('confirm-multisig-endpoint')).toHaveTextContent('https://guardian.example');
    expect(screen.getByTestId('confirm-multisig-account')).toHaveTextContent('mtst1ms');
  });

  it('omits duplicate account row inside nested SummarySignature for MultisigProposalBody', () => {
    render(
      <SignatureRequest
        payload={{
          type: 'multisigProposalApproval',
          ...basePayload,
          accountId: 'mtst1guardian',
          multisigAccountId: 'mtst1multisigaccountid123456789',
          proposalCommitmentHex: `0x${'ef'.repeat(32)}`,
          signingEffects: {
            view: {
              account: 'mtst1multisigaccountid123456789',
              outgoing: [],
              incoming: [],
              outgoingNfts: [],
              incomingNfts: [],
              unlistedAssets: 0,
              inputNotesConsumed: 0,
              outputNotesCreated: 1,
              storageChanged: false
            }
          }
        }}
      />
    );
    expect(screen.getByTestId('confirm-multisig-account')).toHaveTextContent('mtst1multisigaccountid123456789');
    expect(screen.queryByText('account')).not.toBeInTheDocument();
  });

  it('enforces branch-specific DOM assertions across SignBody, downloadBytes, and GuardianAuthBody variants', () => {
    // wordView
    const wordHex = `0x${'12'.repeat(32)}`;
    mockWordDeserialize.mockReturnValueOnce({ toHex: () => wordHex });
    const w = render(<SignatureRequest payload={{ type: 'sign', ...basePayload, payload: 'AQID', kind: 'word' }} />);
    expect(screen.getByTestId('confirm-sign-opaque')).toBeInTheDocument();
    expect(screen.getByTestId('confirm-sign-raw-value')).toHaveTextContent(wordHex);
    expect(screen.getByTestId('opaque-signature-not-a-transaction')).toBeInTheDocument();
    w.unmount();

    // badWordView
    mockWordDeserialize.mockImplementationOnce(() => {
      throw new Error('bad word');
    });
    const bw = render(<SignatureRequest payload={{ type: 'sign', ...basePayload, payload: 'AQID', kind: 'word' }} />);
    expect(screen.getByTestId('confirm-sign-opaque')).toBeInTheDocument();
    expect(screen.getByTestId('confirm-sign-raw-value')).toHaveTextContent('invalidPayload');
    expect(screen.getByTestId('opaque-signature-not-a-transaction')).toBeInTheDocument();
    bw.unmount();

    // SigningInputs 0 (summary without signingEffects), 1 (Arbitrary), 2 (Blind)
    mockSigningInputsDeserialize.mockReturnValueOnce({ variantType: 0 });
    const si0 = render(
      <SignatureRequest payload={{ type: 'sign', ...basePayload, payload: 'AQID', kind: 'signingInputs' }} />
    );
    expect(screen.getByTestId('confirm-sign-opaque')).toBeInTheDocument();
    expect(screen.getByTestId('confirm-sign-raw-value')).toHaveTextContent('noPreview');
    expect(screen.queryByTestId('opaque-signature-not-a-transaction')).not.toBeInTheDocument();
    si0.unmount();

    mockSigningInputsDeserialize.mockReturnValueOnce({ variantType: 1 });
    const si1 = render(
      <SignatureRequest payload={{ type: 'sign', ...basePayload, payload: 'AQID', kind: 'signingInputs' }} />
    );
    expect(screen.getByTestId('confirm-sign-opaque')).toBeInTheDocument();
    expect(screen.getByTestId('confirm-sign-raw-value')).toHaveTextContent('signArbitraryPayload');
    expect(screen.getByTestId('opaque-signature-not-a-transaction')).toBeInTheDocument();
    si1.unmount();

    mockSigningInputsDeserialize.mockReturnValueOnce({ variantType: 2 });
    const si2 = render(
      <SignatureRequest payload={{ type: 'sign', ...basePayload, payload: 'AQID', kind: 'signingInputs' }} />
    );
    expect(screen.getByTestId('confirm-sign-opaque')).toBeInTheDocument();
    expect(screen.getByTestId('confirm-sign-raw-value')).toHaveTextContent('signBlindCommitment');
    expect(screen.getByTestId('opaque-signature-not-a-transaction')).toBeInTheDocument();
    si2.unmount();

    // badInputsView
    mockSigningInputsDeserialize.mockImplementationOnce(() => {
      throw new Error('corrupt');
    });
    const bi = render(
      <SignatureRequest payload={{ type: 'sign', ...basePayload, payload: 'AQID', kind: 'signingInputs' }} />
    );
    expect(screen.getByTestId('confirm-sign-parse-failed')).toBeInTheDocument();
    bi.unmount();

    // unknownView
    mockSigningInputsDeserialize.mockReturnValueOnce({ variantType: 99 });
    const unk = render(
      <SignatureRequest payload={{ type: 'sign', ...basePayload, payload: 'AQID', kind: 'signingInputs' }} />
    );
    expect(screen.getByText('noPreview')).toBeInTheDocument();
    expect(screen.queryByTestId('confirm-sign-opaque')).not.toBeInTheDocument();
    unk.unmount();

    // measuredNoNoteFlow + downloadBytes deferred URL.revokeObjectURL
    const origCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const origRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    const createSpy = jest.fn(() => 'blob:mock-summary');
    const revokeSpy = jest.fn();
    const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createSpy });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: revokeSpy });
    jest.useFakeTimers();
    let mView: ReturnType<typeof render> | undefined;
    try {
      mView = render(
        <SignatureRequest
          payload={{
            type: 'sign',
            ...basePayload,
            payload: 'AQID',
            kind: 'signingInputs',
            signingEffects: {
              view: {
                account: 'mtst1acct',
                outgoing: [],
                incoming: [],
                outgoingNfts: [],
                incomingNfts: [],
                unlistedAssets: 0,
                inputNotesConsumed: 0,
                outputNotesCreated: 1,
                storageChanged: false
              }
            }
          }}
        />
      );
      expect(screen.getByTestId('tx-asset-view')).toBeInTheDocument();
      expect(screen.getByTestId('tx-note-flow-unavailable')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'downloadFullSummary' }));
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(revokeSpy).not.toHaveBeenCalled();
      jest.advanceTimersByTime(0);
      expect(revokeSpy).toHaveBeenCalledWith('blob:mock-summary');
    } finally {
      mView?.unmount();
      jest.useRealTimers();
      clickSpy.mockRestore();
      if (origCreateObjectURL) Object.defineProperty(URL, 'createObjectURL', origCreateObjectURL);
      else delete (URL as unknown as Record<string, unknown>).createObjectURL;
      if (origRevokeObjectURL) Object.defineProperty(URL, 'revokeObjectURL', origRevokeObjectURL);
      else delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
    }

    // GuardianAuthBody: sessionRevokeAll + advanced-details-toggle -> confirm-guardian-auth-digest, lookup, legacy accountRequest
    const signer = `0x${'11'.repeat(32)}`;
    const digestHex = `0x${'ab'.repeat(32)}`;
    const gRevoke = render(
      <SignatureRequest
        payload={{
          type: 'guardianAuth',
          ...basePayload,
          accountId: 'mtst1guardian',
          digestHex,
          operation: {
            kind: 'sessionRevokeAll',
            signerCommitment: signer,
            timestampMs: 1_700_000_000_000
          }
        }}
      />
    );
    expect(screen.getByTestId('confirm-guardian-auth-headline')).toHaveTextContent('guardianAuthRevokeAllTitle');
    expect(screen.queryByTestId('confirm-guardian-auth-digest')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('advanced-details-toggle'));
    expect(screen.getByTestId('confirm-guardian-auth-digest')).toHaveTextContent(digestHex);
    gRevoke.unmount();

    const gLookup = render(
      <SignatureRequest
        payload={{
          type: 'guardianAuth',
          ...basePayload,
          accountId: 'mtst1guardian',
          digestHex,
          operation: {
            kind: 'lookup',
            signerCommitment: signer,
            keyCommitment: signer,
            timestampMs: 1_700_000_000_000
          }
        }}
      />
    );
    expect(screen.getByTestId('confirm-guardian-auth-headline')).toHaveTextContent('guardianAuthLookupTitle');
    gLookup.unmount();

    const gLegacy = render(
      <SignatureRequest
        payload={{
          type: 'guardianAuth',
          ...basePayload,
          accountId: 'mtst1guardian',
          digestHex,
          operation: {
            kind: 'accountRequest',
            signerCommitment: signer,
            accountId: 'mtst1multisigaccount',
            timestamp: 1_700_000_000_000
          }
        }}
      />
    );
    expect(screen.getByTestId('confirm-guardian-auth-target')).toHaveTextContent('mtst1multisigaccount');
    expect(screen.getByText('guardianAuthLegacyFormat')).toBeInTheDocument();
    gLegacy.unmount();
  });
});
