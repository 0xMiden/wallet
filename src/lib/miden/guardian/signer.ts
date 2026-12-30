import { RequestAuthPayload, SignatureScheme, Signer } from '@openzeppelin/guardian-client';

import { AuthDigest } from './digest';
export type SignWordFunction = (
  publicKey: string,
  wordHex: string,
  transactionId?: string,
  rotationProposal?: true,
  beforeSign?: () => void
) => Promise<string>;

/** A hex word in the form the multisig client compares commitments in: `0x`, lower case, 64 digits. */
export function normalizeProposalHexWord(hex: string): string {
  const digits = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  return `0x${digits.toLowerCase().padStart(64, '0')}`;
}

export function walletSignerScheme(publicKey: string): SignatureScheme {
  return /^(?:0x)?[0-9a-f]{1794}$/i.test(publicKey) ? 'falcon' : 'ecdsa';
}

export class WalletSigner implements Signer {
  readonly commitment: string;
  readonly publicKey: string;
  readonly scheme: SignatureScheme;
  private signWordFn: (wordHex: string, beforeSign?: () => void) => Promise<string>;
  private approval?: { id: string; beforeSign: () => void };

  constructor(
    publicKey: string,
    commitment: string,
    signWordFn: SignWordFunction,
    scheme = walletSignerScheme(publicKey)
  ) {
    this.publicKey = publicKey;
    this.commitment = commitment;
    this.scheme = scheme;
    // Vault.signWord looks up the stored hot ciphertext by hotPublicKey (the
    // 33-byte compressed pubkey hex), NOT by commitment — see
    // accAuthSecretKeyStrgKey(keys.hotPublicKey) in vault.ts persistGuardianKeys.
    // The legacy Falcon path keyed storage by commitment, which was equivalent
    // for that scheme but broke once Phase 2 standardized on hotPublicKey.
    const pubKeyNoPrefix = publicKey.startsWith('0x') ? publicKey.slice(2) : publicKey;
    this.signWordFn = (wordHex, beforeSign) =>
      beforeSign
        ? signWordFn(pubKeyNoPrefix, wordHex, undefined, undefined, beforeSign)
        : signWordFn(pubKeyNoPrefix, wordHex);
  }

  /** The SDK awaits its own proposal reads before invoking signCommitment. Scope the veto to this live hold. */
  async withApprovalGuard<T>(id: string, beforeSign: () => void, run: () => Promise<T>): Promise<T> {
    if (this.approval) throw new Error('Already signing a proposal');
    this.approval = { id, beforeSign };
    try {
      return await run();
    } finally {
      this.approval = undefined;
    }
  }

  async signAccountIdWithTimestamp(accountId: string, timestamp: number): Promise<string> {
    const digest = AuthDigest.fromAccountIdWithTimestamp(accountId, timestamp);
    return this.signWordFn(digest.toHex());
  }

  async signRequest(accountId: string, timestamp: number, requestPayload: RequestAuthPayload): Promise<string> {
    const digest = AuthDigest.fromRequest(accountId, timestamp, requestPayload);
    return this.signWordFn(digest.toHex());
  }

  async signCommitment(commitmentHex: string): Promise<string> {
    const paddedHex =
      commitmentHex.startsWith('0x') || commitmentHex.startsWith('0X')
        ? `0x${commitmentHex.slice(2)}`
        : `0x${commitmentHex}`;
    const approval = this.approval;
    if (!approval) return this.signWordFn(paddedHex);
    if (normalizeProposalHexWord(approval.id) !== normalizeProposalHexWord(paddedHex))
      throw new Error('Bridge proposal commitment changed');
    approval.beforeSign();
    const signature = await this.signWordFn(paddedHex, approval.beforeSign);
    // Do not hand a stale signature to the SDK for request authentication.
    approval.beforeSign();
    return signature;
  }
}
