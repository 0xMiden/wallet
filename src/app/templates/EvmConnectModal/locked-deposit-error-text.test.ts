import { createInstance } from 'i18next';

import { LockedDepositError, type LockedDepositErrorReason } from 'lib/epoch/bridge-in-recovery';

import { lockedDepositErrorDisplay, lockedDepositErrorText } from './locked-deposit-error-text';

jest.mock('lib/epoch/bridge-in-recovery', () => ({
  LockedDepositError: class extends Error {
    constructor(
      readonly reason: string,
      message: string
    ) {
      super(message);
    }
  }
}));
jest.mock('lib/walletconnect/signing-error', () => ({
  nativeSigningErrorMessage: (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
  nativeSigningErrorId: () => undefined
}));

// The `cimode` language gives each key back as its text.
const i18n = createInstance();
const CONTEXT = { network: 'Base', address: '0x0000…00AA' };
const textOf = (reason: LockedDepositErrorReason, disabling?: boolean) =>
  lockedDepositErrorText(new LockedDepositError(reason, 'raw'), i18n.t, { ...CONTEXT, disabling });

beforeAll(async () => {
  await i18n.init({ lng: 'cimode' });
});

describe('lockedDepositErrorText', () => {
  it.each<[LockedDepositErrorReason, string]>([
    ['relayNotSponsored', 'epochDepositErrorRelayNotSponsored'],
    ['relayLimited', 'epochDepositErrorRelayLimited'],
    ['relayUnavailable', 'epochDepositErrorRelayUnavailable'],
    ['relayPending', 'epochDepositErrorRelayPending'],
    ['relayFailed', 'epochDepositErrorRelayFailed'],
    ['walletDisconnected', 'epochDepositConnectSponsor'],
    ['wrongAccount', 'epochDepositWrongWallet'],
    ['wrongChain', 'epochDepositErrorWrongChain'],
    ['withdrawalNotStarted', 'epochDepositErrorNotStarted'],
    ['withdrawalNotDue', 'epochDepositErrorNotDue'],
    ['depositMissing', 'epochDepositErrorMissing'],
    ['balanceUnreadable', 'recoverFundsCouldNotCheckShort'],
    ['lockMismatch', 'epochDepositErrorLockMismatch'],
    ['notRecoverable', 'epochDepositErrorNotRecoverable']
  ])('gives %s its own sentence', (reason, key) => {
    expect(textOf(reason)).toBe(key);
  });

  // The withdrawal can be turned off on an empty lock, so no sentence may say that the funds are locked.
  it.each<[LockedDepositErrorReason, string]>([
    ['relayNotSponsored', 'epochDepositErrorRelayDisable'],
    ['relayLimited', 'epochDepositErrorRelayDisable'],
    ['relayUnavailable', 'epochDepositErrorRelayDisable'],
    ['relayFailed', 'epochDepositErrorRelayDisable'],
    ['relayPending', 'epochDepositErrorRelayPending'],
    ['wrongChain', 'epochDepositErrorWrongChain']
  ])('says nothing about locked funds when turning the withdrawal off fails with %s', (reason, key) => {
    expect(textOf(reason, true)).toBe(key);
  });

  it('shows the message of any other failure, and reports each one as a failed deposit recovery', () => {
    expect(lockedDepositErrorText(new Error('rpc down'), i18n.t, CONTEXT)).toBe('rpc down');
    expect(lockedDepositErrorDisplay(new LockedDepositError('relayFailed', 'raw'), i18n.t, CONTEXT)).toEqual({
      text: 'epochDepositErrorRelayFailed',
      id: 'raw_bridge_deposit_failed'
    });
  });
});
