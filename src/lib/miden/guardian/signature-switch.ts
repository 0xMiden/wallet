import type { Account } from '@miden-sdk/miden-sdk/lazy';
import { GuardianHttpClient } from '@openzeppelin/guardian-client';
import { AccountInspector } from '@openzeppelin/miden-multisig-client';

import { formatAmountDisplay } from 'lib/i18n/amount-display';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { getNetworkGuardians } from 'lib/miden-chain/guardian-registry';
import { getNativeAssetMetadata, getNativeAssetId, getVerificationBaseFee } from 'lib/miden-chain/native-asset';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { sameCommitment } from 'lib/secure-hot-key/commitment';
import { sameGuardianEndpoint } from 'lib/settings/helpers';
import type { GuardianSignatureSchemeStatus, GuardianSignatureSwitchTerms, WalletAccount } from 'lib/shared/types';
import { WalletType } from 'screens/onboarding/types';

import { assertGuardianKeyCommitment, findOwnSignerCommitment } from './account';
import { guardianCosigners } from './configure';
import { withTimeout } from './discover';
import { isGuardianKeyCommitment } from './key-commitment';
import { withGuardianProbe } from './native-http';
import { isGuardianSyncBlocked } from './sync-guard';
import { midenClientProxy } from '../back/miden-client-proxy';
import { FEE_RESERVE_MULTIPLE } from '../fees/spendable';
import { getBech32AddressFromAccountId, sameWalletAccountId } from '../sdk/helpers';
import { assertWasmHoldCurrent, withWasmClientLock } from '../sdk/miden-client';
import { readWasmHandle, rethrowTrapOrKill } from '../sdk/sdk-error-code';

export function inspectSignaturePolicy(account: Account) {
  const config = AccountInspector.fromAccount(account);
  if (!isGuardianKeyCommitment(config.guardianCommitment)) throw new Error('Cannot read the Guardian ACK commitment');
  return {
    commitment: readWasmHandle(account.to_commitment(), value => value.toHex()),
    guardianCommitment: config.guardianCommitment,
    signers: guardianCosigners(config),
    threshold: config.threshold
  };
}

export function isQualifiedFalconGuardian(endpoint: string, commitment: string): boolean {
  const network = getEffectiveNetworkName();
  return getNetworkGuardians(network).some(guardian => {
    if (!sameGuardianEndpoint(guardian.endpoint, endpoint)) return false;
    if (process.env.MIDEN_E2E_TEST === 'true' && network !== MIDEN_NETWORK_NAME.MAINNET) {
      if (network === MIDEN_NETWORK_NAME.LOCALNET) return true;
      const fixture = process.env.MIDEN_E2E_FALCON_GUARDIAN_URL;
      if (fixture && sameGuardianEndpoint(fixture, endpoint)) return true;
    }
    return (
      guardian.falconWalletKeyAckCommitment !== undefined &&
      sameCommitment(guardian.falconWalletKeyAckCommitment, commitment)
    );
  });
}

type Quote = { status: GuardianSignatureSchemeStatus; terms?: GuardianSignatureSwitchTerms };
type Reason = NonNullable<GuardianSignatureSchemeStatus['eligibility']['reason']>;

function unavailable(reason: Reason, scheme: GuardianSignatureSchemeStatus['scheme'] = null): Quote {
  return { status: { scheme, pending: false, eligibility: { canSwitch: false, reason } } };
}

export async function quoteGuardianSignatureSwitch(account: WalletAccount | undefined): Promise<Quote> {
  if (account?.type !== WalletType.Guardian) return unavailable('unsupported-account');
  const { hotPublicKey, coldPublicKey, guardianEndpoint } = account;
  if (!hotPublicKey || !guardianEndpoint || account.requiresHotKeyRotation || isGuardianSyncBlocked(account)) {
    return unavailable('account-not-ready');
  }

  const policy = await withWasmClientLock(
    async hold => {
      const sdkAccount = await midenClientProxy.getAccount(account.publicKey);
      assertWasmHoldCurrent(hold, 'signature scheme: account read');
      if (!sdkAccount) return undefined;
      const policy = inspectSignaturePolicy(sdkAccount);
      const hot = await findOwnSignerCommitment(sdkAccount, hotPublicKey);
      assertWasmHoldCurrent(hold, 'signature scheme: everyday key read');
      const cold = coldPublicKey ? await findOwnSignerCommitment(sdkAccount, coldPublicKey) : undefined;
      assertWasmHoldCurrent(hold, 'signature scheme: recovery key read');
      if (!hot || (coldPublicKey && (!cold || sameCommitment(hot, cold)))) return undefined;

      return {
        ...policy,
        cold,
        balances: sdkAccount
          .vault()
          .fungibleAssets()
          .map(asset => ({
            faucetId: getBech32AddressFromAccountId(asset.faucetId()),
            amount: asset.amount()
          }))
      };
    },
    { label: 'signature-scheme-read' }
  );
  if (!policy) return unavailable('account-not-ready');

  const { readChainAccountCommitment } = await import('./direct-switch');
  const chainCommitment = await readChainAccountCommitment(account.publicKey, 8_000);
  if (!chainCommitment || !sameCommitment(chainCommitment, policy.commitment)) return unavailable('account-not-ready');
  const scheme = policy.signers[0]?.scheme;
  if (!scheme || !policy.signers.every(signer => signer.scheme === scheme)) return unavailable('account-not-ready');
  if (account.hdIndex < 0 || !policy.cold) return unavailable('unsupported-account', scheme);
  if (policy.signers.length !== 2) return unavailable('multiple-devices', scheme);
  if (!isQualifiedFalconGuardian(guardianEndpoint, policy.guardianCommitment)) {
    return unavailable('guardian-unqualified', scheme);
  }

  const quoteInputs = await Promise.all([
    withGuardianProbe(guardianEndpoint, async () => {
      const answer = await withTimeout(
        new GuardianHttpClient(guardianEndpoint).getPubkey('ecdsa'),
        5_000,
        'Guardian signature scheme ACK check'
      );
      return assertGuardianKeyCommitment(answer.commitment, guardianEndpoint);
    }),
    getVerificationBaseFee(),
    getNativeAssetId(),
    getNativeAssetMetadata()
  ]).catch(error => {
    rethrowTrapOrKill(error);
    if (scheme === 'ecdsa') throw error;
    return undefined;
  });
  if (!quoteInputs) {
    return { status: { scheme, pending: false, eligibility: { canSwitch: false }, quoteFailed: true } };
  }
  const [ack, baseFee, faucetId, feeAsset] = quoteInputs;
  if (!sameCommitment(ack, policy.guardianCommitment)) return unavailable('guardian-unqualified', scheme);
  if (baseFee === null || !Number.isSafeInteger(baseFee) || baseFee <= 0)
    return unavailable('account-not-ready', scheme);
  if (!feeAsset || feeAsset.scaleIsUnknown) return unavailable('account-not-ready', scheme);
  const maxFee = BigInt(baseFee) * BigInt(FEE_RESERVE_MULTIPLE);
  const balance = policy.balances.find(asset => sameWalletAccountId(asset.faucetId, faucetId))?.amount ?? 0n;
  if (balance < maxFee) return unavailable('insufficient-fee', scheme);
  const terms: GuardianSignatureSwitchTerms = {
    guardianEndpoint,
    initialCommitment: policy.commitment,
    guardianCommitment: policy.guardianCommitment,
    oldSignerCommitments: [policy.signers[0]!.commitment, policy.signers[1]!.commitment],
    targetScheme: scheme === 'ecdsa' ? 'falcon' : 'ecdsa',
    maxFee: maxFee.toString()
  };
  return {
    status: {
      scheme,
      pending: false,
      eligibility: { canSwitch: true },
      feeMaximum: `${formatAmountDisplay(maxFee, { decimals: feeAsset.decimals, rounding: 'up' })} ${feeAsset.symbol}`,
      reviewToken: JSON.stringify([getEffectiveNetworkName(), account.publicKey, faucetId, terms])
    },
    terms
  };
}
