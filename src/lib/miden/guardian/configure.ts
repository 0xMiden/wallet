import type { AuthConfig, GuardianHttpClient } from '@openzeppelin/guardian-client';
import type { DetectedMultisigConfig, SignerSpec } from '@openzeppelin/miden-multisig-client';

/**
 * What one `/configure` registers: the account, the state the Guardian stores for it, and the cosigner commitments it
 * admits. Read under the WASM hold that produced the state, so registering it needs no client call.
 */
export interface GuardianRegistration {
  accountIdHex: string;
  stateBase64: string;
  signers: readonly SignerSpec[];
}

/**
 * The signer facts `guardianCosigners` reads from `AccountInspector.fromAccount`: each signer's commitment and scheme, and
 * the guardian's scheme (`null` when unread).
 */
export type CosignerRead = Pick<
  DetectedMultisigConfig,
  'numSigners' | 'signerCommitments' | 'signers' | 'guardianScheme'
>;

/**
 * Register an account on `guardian`, which must already carry the signer that authenticates the request. The wallet's
 * guardian acknowledges with ECDSA. The per-signer policy also admits Falcon Wallet approvers.
 *
 * Never touches the WASM client. multisig-client's `registerOnGuardian` reads the client store first from 0.19 on, and
 * every caller registers outside the hold (#1207).
 *
 * A refusal reaches the caller as the client's own error, so its retry loop still reads the status, the code and
 * `Retry-After`.
 */
export async function configureGuardianAccount(
  guardian: GuardianHttpClient,
  registration: GuardianRegistration
): Promise<void> {
  const { signers } = registration;
  const auth: AuthConfig = signers.every(signer => signer.scheme === 'ecdsa')
    ? { MidenEcdsa: { cosigner_commitments: signers.map(signer => signer.commitment) } }
    : { Miden: { cosigners: [...signers], guardian_scheme: 'ecdsa' } };
  const response = await guardian.configure({
    accountId: registration.accountIdHex,
    auth,
    initialState: { data: registration.stateBase64, accountId: registration.accountIdHex }
  });
  // `!== true`: the client copies `success` straight off the response body, so `"false"` is a truthy string. The
  // server's message is logged, never thrown: a switch's error is persisted on the row and shown as wallet copy.
  if (response.success !== true) {
    console.warn('The guardian rejected the account registration:', response.message);
    throw new Error('The guardian rejected the account registration');
  }
}

const sameHex = (a: string, b: string | undefined): boolean => b !== undefined && a.toLowerCase() === b.toLowerCase();

/**
 * The cosigner commitments to register for an account, from an `AccountInspector.fromAccount` read of it. That read
 * skips what it cannot parse, and the result becomes the Guardian's authorization policy for the account, so it is
 * refused unless it has a supported scheme for every declared signer, in storage order. The Guardian uses ECDSA.
 */
export function guardianCosigners(detected: CosignerRead): SignerSpec[] {
  const { numSigners, signerCommitments, signers } = detected;
  if (!(numSigners > 0) || signerCommitments.length !== numSigners) {
    throw new Error(
      `Refusing to register an incomplete signer set: storage declares ${numSigners} signers, ` +
        `read ${signerCommitments.length}`
    );
  }
  if (
    signers.length !== numSigners ||
    signers.some((signer, index) => !sameHex(signer.commitment, signerCommitments[index]))
  ) {
    throw new Error(
      `Refusing to register: read a scheme for ${signers.length} of ${numSigners} signers, or for other signers`
    );
  }
  if (signers.some(signer => signer.scheme !== 'ecdsa' && signer.scheme !== 'falcon')) {
    throw new Error('Refusing to register an unsupported signer scheme');
  }
  if (detected.guardianScheme !== 'ecdsa') {
    throw new Error(`Refusing to register: the guardian scheme reads ${detected.guardianScheme ?? 'nothing'}`);
  }
  return signers.map((signer, index) => ({ commitment: signerCommitments[index]!, scheme: signer.scheme }));
}
