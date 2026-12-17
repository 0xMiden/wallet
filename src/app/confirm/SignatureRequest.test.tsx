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
      render(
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
    } finally {
      clickSpy.mockRestore();
      errSpy.mockRestore();
    }
  });
});
