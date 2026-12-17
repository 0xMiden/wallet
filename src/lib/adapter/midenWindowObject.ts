import { NoteFilterTypes } from '@miden-sdk/miden-sdk/lazy';
import {
  AllowedPrivateData,
  WalletError,
  EventEmitter,
  InputNoteDetails,
  MidenConsumeTransaction,
  MidenSendTransaction,
  MidenTransaction,
  PrivateDataPermission,
  SignKind,
  WalletAdapterNetwork
} from '@miden-sdk/miden-wallet-adapter-base';
import { MidenWallet, MidenWalletEvents } from '@miden-sdk/miden-wallet-adapter-miden';

import {
  importPrivateNote,
  isAvailable,
  onPermissionChange,
  requestAssets,
  requestConsumableNotes,
  requestConsume,
  requestDisconnect,
  requestGuardianAuth,
  requestGuardianInfo,
  requestLoginKey,
  requestMultisigProposalApproval,
  requestPermission,
  requestPrivateNotes,
  requestSend,
  requestTransaction,
  signBytes,
  signLoginBytes,
  waitForTransaction
} from 'lib/adapter/client';
import {
  DAppConsumableNote,
  GuardianAuthOperation,
  GuardianAuthOperationInput,
  MidenDAppCurrentPermission,
  MidenDAppPermission,
  MultisigProposalApprovalRequestInput
} from 'lib/adapter/types';
import { TransactionOutput } from 'lib/miden/db/types';
import { b64ToU8, bytesToHex, u8ToB64 } from 'lib/shared/helpers';
import { AuthScheme, GuardianInfo } from 'lib/shared/types';

export class MidenWindowObject extends EventEmitter<MidenWalletEvents> implements MidenWallet {
  address?: string | undefined;
  publicKey?: Uint8Array | undefined;
  permission?: (NonNullable<MidenDAppPermission> & { publicKey?: Uint8Array }) | undefined;
  appName?: string | undefined;
  network?: WalletAdapterNetwork | undefined;
  private clearAccountChangeInterval?: () => void | undefined;
  private disconnects = 0;

  async isAvailable(): Promise<boolean> {
    return await isAvailable();
  }

  async requestSend(transaction: MidenSendTransaction): Promise<{ transactionId?: string | undefined }> {
    const res = await requestSend(this.address!, transaction);
    return { transactionId: res };
  }

  async requestConsume(transaction: MidenConsumeTransaction): Promise<{ transactionId?: string }> {
    const res = await requestConsume(this.address!, transaction);
    return { transactionId: res };
  }

  async requestTransaction(transaction: MidenTransaction): Promise<{ transactionId?: string | undefined }> {
    const res = await requestTransaction(this.address!, transaction);
    return { transactionId: res };
  }

  async requestPrivateNotes(
    notefilterType: NoteFilterTypes,
    noteIds?: string[]
  ): Promise<{ privateNotes: InputNoteDetails[] }> {
    const res = await requestPrivateNotes(this.address!, notefilterType, noteIds);
    return { privateNotes: res };
  }

  async waitForTransaction(txId: string): Promise<TransactionOutput> {
    const res = await waitForTransaction(txId);
    return res;
  }

  async signBytes(data: Uint8Array, kind: SignKind): Promise<{ signature: Uint8Array; signedCommitment?: Uint8Array }> {
    const publicKeyAsHex = bytesToHex(this.publicKey!);
    const messageAsB64 = u8ToB64(data);

    const res = await signBytes(this.address!, publicKeyAsHex, messageAsB64, kind);
    const signature = b64ToU8(res.signature);
    // An older wallet sends no commitment; the key is omitted rather than set to undefined.
    return res.signedCommitment === undefined
      ? { signature }
      : { signature, signedCommitment: b64ToU8(res.signedCommitment) };
  }

  async requestLoginKey(): Promise<{ loginKey: Uint8Array }> {
    const loginKeyAsB64 = await requestLoginKey(this.address!);
    const loginKeyAsU8Array = b64ToU8(loginKeyAsB64);
    return { loginKey: loginKeyAsU8Array };
  }

  async signLoginBytes(data: Uint8Array, kind: 'word'): Promise<{ signature: Uint8Array }> {
    const messageAsB64 = u8ToB64(data);

    const signatureAsB64 = await signLoginBytes(this.address!, messageAsB64, kind);
    const signatureAsU8Array = b64ToU8(signatureAsB64);
    return { signature: signatureAsU8Array };
  }

  async importPrivateNote(note: Uint8Array): Promise<{ noteId: string }> {
    const noteAsB64 = u8ToB64(note);

    const noteId = await importPrivateNote(this.address!, noteAsB64);
    return { noteId };
  }

  async requestAssets(): Promise<{ assets: any[] }> {
    const res = await requestAssets(this.address!);
    return { assets: res };
  }

  async requestGuardianInfo(): Promise<{ guardianInfo: GuardianInfo }> {
    const res = await requestGuardianInfo(this.address!);
    return { guardianInfo: res };
  }

  async requestGuardianAuth(operation: GuardianAuthOperationInput): Promise<{
    signature: Uint8Array;
    scheme: AuthScheme;
    publicKey?: Uint8Array;
    signedCommitment: Uint8Array;
  }> {
    if (!this.address || !this.publicKey) {
      throw new WalletError('Wallet is not connected');
    }
    if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
      throw new WalletError('Guardian auth operation is invalid');
    }
    if (operation.version !== undefined && operation.version !== 1) {
      throw new WalletError('Unsupported Guardian auth request version');
    }
    let wireOperation: GuardianAuthOperation;
    if (operation.kind === 'accountRequest') {
      let requestPayloadB64: string | undefined;
      if (operation.requestPayload !== undefined) {
        if (typeof operation.requestPayload === 'string') {
          requestPayloadB64 = operation.requestPayload;
        } else if (operation.requestPayload instanceof Uint8Array || ArrayBuffer.isView(operation.requestPayload)) {
          const view = operation.requestPayload;
          requestPayloadB64 = u8ToB64(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
        } else {
          throw new WalletError('requestPayload must be a Uint8Array or Base64 string');
        }
      }
      wireOperation = {
        ...(operation.version !== undefined ? { version: operation.version } : {}),
        ...(operation.guardianEndpoint !== undefined ? { guardianEndpoint: operation.guardianEndpoint } : {}),
        signerCommitment: operation.signerCommitment,
        ...(operation.digest !== undefined ? { digest: operation.digest } : {}),
        kind: 'accountRequest',
        accountId: operation.accountId,
        timestamp: operation.timestamp,
        ...(requestPayloadB64 !== undefined ? { requestPayload: requestPayloadB64 } : {})
      };
    } else {
      wireOperation = operation;
    }
    const res = await requestGuardianAuth(this.address, bytesToHex(this.publicKey), wireOperation);
    return {
      signature: b64ToU8(res.signature),
      scheme: res.scheme,
      ...(res.publicKey !== undefined ? { publicKey: b64ToU8(res.publicKey) } : {}),
      signedCommitment: b64ToU8(res.signedCommitment)
    };
  }

  async requestMultisigProposalApproval(request: MultisigProposalApprovalRequestInput): Promise<{
    signature: Uint8Array;
    scheme: AuthScheme;
    publicKey?: Uint8Array;
    signedCommitment: Uint8Array;
  }> {
    if (!this.address || !this.publicKey) {
      throw new WalletError('Wallet is not connected');
    }
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      throw new WalletError('Proposal approval request is invalid');
    }
    if (request.version !== undefined && request.version !== 1) {
      throw new WalletError('Unsupported proposal approval request version');
    }
    let txSummaryB64: string;
    if (typeof request.txSummary === 'string') {
      txSummaryB64 = request.txSummary;
    } else if (request.txSummary instanceof Uint8Array || ArrayBuffer.isView(request.txSummary)) {
      const view = request.txSummary;
      txSummaryB64 = u8ToB64(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
    } else {
      throw new WalletError('txSummary must be a Uint8Array or Base64 string');
    }
    const res = await requestMultisigProposalApproval(this.address, bytesToHex(this.publicKey), txSummaryB64, {
      ...(request.commitment !== undefined ? { commitment: request.commitment } : {}),
      ...(request.multisigAccountId !== undefined ? { multisigAccountId: request.multisigAccountId } : {}),
      ...(request.guardianEndpoint !== undefined ? { guardianEndpoint: request.guardianEndpoint } : {}),
      ...(request.signerCommitment !== undefined ? { signerCommitment: request.signerCommitment } : {})
    });
    return {
      signature: b64ToU8(res.signature),
      scheme: res.scheme,
      ...(res.publicKey !== undefined ? { publicKey: b64ToU8(res.publicKey) } : {}),
      signedCommitment: b64ToU8(res.signedCommitment)
    };
  }

  async requestConsumableNotes(): Promise<{ consumableNotes: DAppConsumableNote[] }> {
    const res = await requestConsumableNotes(this.address!);
    return { consumableNotes: res };
  }

  async connect(
    privateDataPermission: PrivateDataPermission,
    network: WalletAdapterNetwork,
    allowedPrivateData?: AllowedPrivateData
  ): Promise<void> {
    const disconnectsBefore = this.disconnects;
    const perm = await requestPermission(
      { name: window.location.hostname },
      false,
      privateDataPermission,
      network,
      allowedPrivateData
    );
    // A disconnect() since this call began ends it, even one still waiting for its own answer (#1227).
    if (this.disconnects !== disconnectsBefore) throw new WalletError('The wallet was disconnected while connecting');
    this.permission = perm;
    this.address = perm.address;
    this.network = network;
    this.publicKey = perm.publicKey;
    // The adapter can call connect() again without a disconnect(), which stops only the latest poll. The poll
    // starts from this permission, so a first check that finds no grant clears the account (#1227).
    this.clearAccountChangeInterval?.();
    this.clearAccountChangeInterval = onPermissionChange(current => this.applyPermission(current), perm);
  }

  // The poll stops before the request: after accountChange(null) that account holds no session for
  // this origin and the request is refused, and a poll still running would repopulate the fields.
  async disconnect(): Promise<void> {
    this.clearAccountChangeInterval?.();
    this.disconnects++;
    try {
      await requestDisconnect();
    } finally {
      // No connect sets the fields while this request waits: one begun before it is refused by the count, and the
      // background answers one begun after it later. So this stop is defensive, for a request that ever settles late.
      this.clearAccountChangeInterval?.();
      this.address = undefined;
      this.publicKey = undefined;
      this.permission = undefined;
    }
  }

  // An account switch arrives here (#174). A permission for the account already held changes
  // nothing: the poll records a key that cannot be decoded and the fields do not, so a switch back
  // to the held account reaches here. The fields follow a new account before listeners hear of it,
  // and null (no grant from that account) clears them. The permission carries the decoded key, the
  // shape connect gives. A malformed key throws before anything changes; onPermissionChange has
  // recorded it and does not retry it, as the same key would fail again.
  private applyPermission(perm: MidenDAppCurrentPermission) {
    if (perm?.address === this.address) return;
    if (perm === null) {
      this.address = undefined;
      this.publicKey = undefined;
      this.permission = undefined;
      this.emitAccountChange(null);
      return;
    }
    const publicKey = perm.publicKey ? b64ToU8(perm.publicKey) : undefined;
    const permission = { ...perm, publicKey };
    this.permission = permission;
    this.address = perm.address;
    this.publicKey = publicKey;
    this.emitAccountChange(permission);
  }

  // eventemitter3's emit stops at a listener that throws and rethrows into the poll, so each listener
  // runs on its own, as in the injected providers. A once-listener is removed before its call, as
  // eventemitter3 does, so one that throws is removed too. listeners() drops a registered context, so
  // each runs with this object as `this`, eventemitter3's default.
  private emitAccountChange(permission: NonNullable<MidenWindowObject['permission']> | null) {
    for (const listener of this.listeners('accountChange')) {
      this.removeListener('accountChange', listener, undefined, true);
      try {
        listener.call(this, permission);
      } catch (e) {
        console.error('[MidenWallet] Error in accountChange listener:', e);
      }
    }
  }

  /**
   * Not supported by this wallet.
   *
   * `createAccount` has been on the published `MidenWallet` interface since
   * adapter 0.13.2, but no Miden wallet provider implements it, and there is
   * no `CREATE_ACCOUNT_REQUEST` in `MidenDAppMessageType`. The extension and
   * the mobile injection script reject it with this message; the Tauri
   * provider lacks the method, so a dApp there still gets
   * `TypeError: wallet.createAccount is not a function`.
   *
   * Rejecting with a named error is not a fix — it is a clearer failure. The
   * fix is either to add the wire round-trip across all three providers, or to
   * drop the method from the adapter interface.
   */
  async createAccount(): Promise<{ accountId: string }> {
    throw new WalletError(
      'createAccount is not supported by the Miden wallet. No provider implements it and there is no wire message for it.'
    );
  }
}
