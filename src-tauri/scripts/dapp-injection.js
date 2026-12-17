/**
 * dApp Browser Injection Script
 *
 * Runs at document start in the dApp browser window, and takes effect only in the
 * TOP-LEVEL document (see the frame check below). It provides:
 * 1. A toolbar with navigation controls (back, forward, refresh, close)
 * 2. window.midenWallet API for dApps to interact with the wallet
 *
 * Communication with Tauri is a hidden iframe navigated to
 * `https://miden-wallet-request/<base64>`, which the `on_navigation` handler
 * intercepts and cancels; responses arrive by the wallet window calling
 * `window.__midenWalletResponse` through the `dapp_wallet_response` command.
 */
(function() {
  'use strict';

  // SECURITY: per-window bridge token, prepended to this script by
  // `dapp_browser::injection_script_with_token`. Rust drops any wallet request that
  // does not carry it, which is what stops an embedded third-party frame (an ad
  // slot, a chat widget, a compromised CDN script) from navigating itself to
  // `https://miden-wallet-request/…` and having the request attributed to the
  // TOP-LEVEL dApp's origin and approved session — `on_navigation` fires for
  // sub-frame navigations and is handed only a URL, so it cannot tell them apart.
  //
  // This runs FIRST, before the top-frame check below, because initialization
  // scripts execute at document-start ahead of every page script: reading the token
  // into this closure and removing the global here means no script in this document
  // can ever observe it, in ANY frame. That matters because Tauri injects with
  // `for_main_frame_only: true` — WebKit-enforced on macOS/WKWebView and
  // Linux/WebKitGTK — but wry documents that "Windows: scripts are always added to
  // subframes regardless of the `for_main_frame_only` option", so on WebView2 this
  // script DOES run in sub-frames and must deny them the token itself.
  const BRIDGE_TOKEN = globalThis.__MIDEN_BRIDGE_TOKEN__ || '';
  try {
    delete globalThis.__MIDEN_BRIDGE_TOKEN__;
  } catch (e) {
    globalThis.__MIDEN_BRIDGE_TOKEN__ = undefined;
  }

  // Only the top-level document gets a wallet bridge (and a toolbar). A sub-frame
  // that reaches this point on Windows leaves with neither the token nor
  // `window.midenWallet`. `window.top`/`window.self` are read here, at document
  // start, before any page script could redefine them.
  if (window.top !== window.self) return;

  // Prevent multiple injections
  if (window.__midenInjected) return;
  window.__midenInjected = true;

  // Desktop has neither presentation nor auth; a page detects Bread by window.bread and each capability by its presence.
  // Writable and configurable, so a page's own top-level `bread` replaces the marker instead of throwing or being ignored.
  try {
    Object.defineProperty(window, 'bread', { value: Object.freeze({}), writable: true, configurable: true });
  } catch (e) {
    // An earlier non-configurable `bread`, from another injector, is left in place; the wallet bridge still installs.
  }

  // Pending requests waiting for responses
  const pendingRequests = new Map();
  // Random per document: the wallet can answer after a same-origin reload, and the next document's requests must not
  // match an answer meant for the one before it (#1416).
  const requestPrefix =
    'req_' + Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('') + '_';
  let requestId = 0;

  // Store original hash to restore after signaling
  let originalHash = window.location.hash;

  // Debug: expose pendingRequests for troubleshooting
  window.__midenPendingRequests = pendingRequests;

  // The extension's provider errors (lib/adapter/client.ts), so a refusal reads the same on every provider.
  class MidenWalletError {
    constructor() {
      this.name = 'MidenWalletError';
      this.message = 'An unknown error occured. Please try again or report it';
    }
  }
  class NotGrantedMidenWalletError extends MidenWalletError {
    constructor() {
      super();
      this.name = 'NotGrantedMidenWalletError';
      this.message = 'Permission Not Granted';
    }
  }
  class NotFoundMidenWalletError extends MidenWalletError {
    constructor() {
      super();
      this.name = 'NotFoundMidenWalletError';
      this.message = 'Account Not Found. Try connect again';
    }
  }
  class InvalidParamsMidenWalletError extends MidenWalletError {
    constructor() {
      super();
      this.name = 'InvalidParamsMidenWalletError';
      this.message = 'Some of the parameters you provided are invalid';
    }
  }
  function createError(value) {
    const message = Array.isArray(value)
      ? typeof value[0] === 'string'
        ? value[0]
        : String(value[0])
      : typeof value === 'string'
        ? value
        : value && typeof value === 'object' && typeof value.message === 'string'
          ? value.message
          : undefined;
    const has = code => value === code || (typeof message === 'string' && message.includes(code));
    const error = has('NOT_GRANTED')
      ? new NotGrantedMidenWalletError()
      : has('NOT_FOUND')
        ? new NotFoundMidenWalletError()
        : has('INVALID_PARAMS')
          ? new InvalidParamsMidenWalletError()
          : new MidenWalletError();
    if (message) error.message = message;
    return error;
  }

  // Function for Tauri to call to send responses
  window.__midenWalletResponse = function(responseStr) {
    try {
      const response = typeof responseStr === 'string' ? JSON.parse(responseStr) : responseStr;
      const { type, payload, reqId, error } = response;

      const pending = pendingRequests.get(reqId);
      if (!pending) {
        return;
      }

      pendingRequests.delete(reqId);

      if (type === 'MIDEN_PAGE_ERROR_RESPONSE' || error) {
        pending.reject(createError(error || payload || 'Unknown error'));
      } else {
        pending.resolve(payload);
      }
    } catch (e) {
      // Silent fail
    }
  };

  // Send request to wallet by triggering a navigation that Tauri intercepts
  // Uses a hidden iframe to avoid affecting the main page's navigation state
  function sendToWallet(message) {
    // Encode the message as base64 to safely include in URL
    const jsonStr = JSON.stringify(message);
    const encoded = btoa(unescape(encodeURIComponent(jsonStr)));

    // Use a fake HTTPS URL that Tauri will intercept
    // The URL pattern is: https://miden-wallet-request/{base64-encoded-payload}
    const signalUrl = `https://miden-wallet-request/${encoded}`;

    // Use a hidden iframe to trigger navigation without affecting main page state
    // This preserves the pendingRequests map and other JavaScript state
    const iframe = document.createElement('iframe');
    iframe.style.display = 'none';
    iframe.src = signalUrl;
    document.body.appendChild(iframe);

    // Clean up iframe after a short delay
    setTimeout(() => {
      if (iframe.parentNode) {
        iframe.parentNode.removeChild(iframe);
      }
    }, 1000);
  }

  // Send a request to the wallet
  function request(payload) {
    return new Promise((resolve, reject) => {
      const reqId = requestPrefix + ++requestId;
      pendingRequests.set(reqId, { resolve, reject });

      const message = {
        type: 'MIDEN_PAGE_REQUEST',
        payload,
        reqId,
        // Authenticates this as a main-frame bridge request; Rust strips it before
        // the request reaches the wallet window.
        token: BRIDGE_TOKEN
      };

      sendToWallet(message);

      // Timeout after 5 minutes
      setTimeout(() => {
        if (pendingRequests.has(reqId)) {
          pendingRequests.delete(reqId);
          reject(new Error('Request timeout'));
        }
      }, 300000);
    });
  }

  // Follows the wallet's current account after connect (#174), the way the extension's window
  // object does: a 10 s poll of this origin's grant. The next poll starts only once the last one
  // settles, so a slow answer never stacks polls; only disconnect() stops it.
  const PERMISSION_POLL_MS = 10000;
  let stopPermissionWatch = function() {};
  // disconnect() counts itself before its request; a connect() it overlaps then rejects and starts no watch (#1227).
  let disconnects = 0;

  // The wallet's own fields are the only state. Both emitters isolate their listeners, so the only throw a tick
  // sees is a key that cannot be decoded, before any field changes.
  function watchPermission(wallet) {
    stopPermissionWatch();
    let stopped = false;
    let timer;
    const tick = async function() {
      try {
        const res = await request({ type: 'GET_CURRENT_PERMISSION_REQUEST' });
        const hasPermission = res && typeof res === 'object' && 'permission' in res;
        if (!stopped && hasPermission) {
          // An account switch changes the address; rpc is not compared, as connect names the network by id, the poll by URL.
          const account = res.permission === null ? undefined : res.permission.address;
          if (account !== wallet.address) wallet._applyPermission(res.permission);
        }
      } catch (e) {
        // A refused or timed-out poll, or a key that cannot be decoded, leaves the account as it was; the next one asks again.
      }
      if (!stopped) timer = setTimeout(tick, PERMISSION_POLL_MS);
    };
    timer = setTimeout(tick, PERMISSION_POLL_MS);
    stopPermissionWatch = function() {
      stopped = true;
      clearTimeout(timer);
    };
  }

  function injectToolbar() {
    // SECURITY: this toolbar is ordinary DOM inside the dApp's own document, and
    // this script runs in the page's main world — so the page can rewrite, restyle
    // or remove anything here. It therefore carries NAVIGATION ACTIONS ONLY and
    // must never display the address the user is on: a `#miden-url` div used to sit
    // here, and one line of page script (`document.getElementById('miden-url')
    // .textContent = 'app.uniswap.org'`, re-applied from a MutationObserver) made
    // the wallet's own chrome vouch for any hostname the page chose. The real
    // origin is now shown in the OS window title, which Rust sets from
    // `dapp_request_origin` on every page load (see `dapp_browser.rs`) and the page
    // cannot reach. Do not "defend" an injected URL element instead — the page runs
    // in the same realm and wins every such race.
    const toolbar = document.createElement('div');
    toolbar.id = 'miden-dapp-toolbar';
    toolbar.innerHTML = `
      <button id="miden-back" title="Back" aria-label="Go back">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M19 12H5M12 19l-7-7 7-7"/>
        </svg>
      </button>
      <button id="miden-forward" title="Forward" aria-label="Go forward">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M5 12h14M12 5l7 7-7 7"/>
        </svg>
      </button>
      <button id="miden-refresh" title="Refresh" aria-label="Refresh page">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M23 4v6h-6M1 20v-6h6"/>
          <path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/>
        </svg>
      </button>
      <button id="miden-close" title="Close" aria-label="Close browser">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M18 6L6 18M6 6l12 12"/>
        </svg>
      </button>
    `;

    // Add styles
    const style = document.createElement('style');
    style.textContent = `
      #miden-dapp-toolbar {
        position: fixed;
        top: 0;
        left: 0;
        right: 0;
        height: 40px;
        background: linear-gradient(to bottom, #2a2a2a, #1a1a1a);
        border-bottom: 1px solid #3a3a3a;
        display: flex;
        align-items: center;
        padding: 0 8px;
        gap: 4px;
        z-index: 2147483647;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        box-shadow: 0 2px 8px rgba(0,0,0,0.3);
      }
      #miden-dapp-toolbar button {
        background: transparent;
        border: none;
        color: #ccc;
        cursor: pointer;
        padding: 6px;
        border-radius: 4px;
        display: flex;
        align-items: center;
        justify-content: center;
        transition: all 0.15s ease;
      }
      #miden-dapp-toolbar button:hover {
        background: rgba(255,255,255,0.1);
        color: #fff;
      }
      #miden-dapp-toolbar button:active {
        background: rgba(255,255,255,0.15);
        transform: scale(0.95);
      }
      #miden-close {
        margin-left: auto;
      }
      #miden-close:hover {
        color: #ff6b6b !important;
      }
      body {
        margin-top: 40px !important;
        height: calc(100vh - 40px) !important;
        min-height: calc(100vh - 40px) !important;
      }
      html {
        overflow-y: auto !important;
      }
    `;

    document.head.appendChild(style);
    document.body.insertBefore(toolbar, document.body.firstChild);

    // Navigation button handlers - use window.history directly
    document.getElementById('miden-back').addEventListener('click', () => {
      window.history.back();
    });

    document.getElementById('miden-forward').addEventListener('click', () => {
      window.history.forward();
    });

    document.getElementById('miden-refresh').addEventListener('click', () => {
      window.location.reload();
    });

    document.getElementById('miden-close').addEventListener('click', () => {
      // Request close through the wallet API
      request({ type: 'CLOSE_WINDOW' }).catch(() => {});
    });
  }

  function injectWalletAPI() {
    // MidenWallet class that mimics the browser extension API (MidenWindowObject)
    // Must match the interface from @miden-sdk/miden-wallet-adapter-miden
    class MidenWallet {
      constructor() {
        // Public properties matching MidenWindowObject
        this.address = undefined;
        this.publicKey = undefined;
        this.permission = undefined;
        this.network = undefined;
        this.appName = undefined;
        // Internal
        this._listeners = new Map();
      }

      async isAvailable() {
        return true;
      }

      async connect(privateDataPermission, network, allowedPrivateData) {
        const disconnectsBefore = disconnects;
        const res = await request({
          type: 'PERMISSION_REQUEST',
          appMeta: { name: window.location.hostname },
          force: false,
          privateDataPermission,
          network,
          allowedPrivateData,
        });
        if (disconnects !== disconnectsBefore) throw new Error('The wallet was disconnected while connecting');

        // The key is decoded before any field is set, as the mobile connect does, so a key that cannot be decoded
        // leaves the provider, and any watch already running, as it was.
        let publicKey;
        try {
          publicKey = res.publicKey ? base64ToUint8Array(res.publicKey) : undefined;
        } catch (e) {
          throw new Error('Invalid publicKey in wallet response');
        }

        // Set public properties matching MidenWindowObject
        this.address = res.accountId;
        this.network = network;
        this.publicKey = publicKey;
        this.permission = {
          rpc: res.network,
          address: res.accountId,
          privateDataPermission: res.privateDataPermission,
          allowedPrivateData: res.allowedPrivateData,
          publicKey: this.publicKey
        };

        // The watch starts first, so a listener that disconnects from this emission stops it.
        watchPermission(this);

        // Emit accountChange event (what the adapter listens for)
        this._emit('accountChange', this.permission);
      }

      // The connection ends whether the request succeeds, is refused or times out, and its error still reaches the
      // caller. Only the call that clears a connected wallet signals it, so a listener that disconnects on the signal
      // is refused once and stops, and two overlapping calls signal once (#1227).
      async disconnect() {
        stopPermissionWatch();
        disconnects++;
        try {
          return await request({
            type: 'DISCONNECT_REQUEST',
            network: this.network,
          });
        } finally {
          // A connect begun after this call is answered first only if this request was dropped; its timeout
          // then ends that connection too, so the watch stops with the fields.
          stopPermissionWatch();
          const connected = !!this.address;
          this.address = undefined;
          this.publicKey = undefined;
          this.permission = undefined;
          this.network = undefined;
          if (connected) this._emit('accountChange', null);
        }
      }

      // Fields follow the new account before listeners hear of it; null clears them. The permission
      // carries the decoded key, the shape connect gives. A key that cannot be decoded throws before
      // anything changes.
      _applyPermission(perm) {
        if (perm === null) {
          this.address = undefined;
          this.publicKey = undefined;
          this.permission = undefined;
          this._emit('accountChange', null);
          return;
        }
        const publicKey = perm.publicKey ? base64ToUint8Array(perm.publicKey) : undefined;
        const permission = { ...perm, publicKey };
        this.permission = permission;
        this.address = perm.address;
        this.publicKey = publicKey;
        this._emit('accountChange', permission);
      }

      async requestSend(transaction) {
        const res = await request({
          type: 'SEND_TRANSACTION_REQUEST',
          sourcePublicKey: this.address,
          transaction,
        });
        return { transactionId: res.transactionId };
      }

      async requestTransaction(transaction) {
        const res = await request({
          type: 'TRANSACTION_REQUEST',
          sourcePublicKey: this.address,
          transaction,
        });
        return { transactionId: res.transactionId };
      }

      async requestConsume(transaction) {
        const res = await request({
          type: 'CONSUME_REQUEST',
          sourcePublicKey: this.address,
          transaction,
        });
        return { transactionId: res.transactionId };
      }

      async signBytes(data, kind) {
        const res = await request({
          type: 'SIGN_REQUEST',
          sourceAccountId: this.address,
          sourcePublicKey: uint8ArrayToHex(this.publicKey),
          payload: uint8ArrayToBase64(data),
          kind: kind,
        });
        const signature = base64ToUint8Array(res.signature);
        return typeof res.signedCommitment === 'string'
          ? { signature, signedCommitment: base64ToUint8Array(res.signedCommitment) }
          : { signature };
      }

      async requestLoginKey() {
        const res = await request({
          type: 'LOGIN_KEY_REQUEST',
          sourceAccountId: this.address,
        });
        return { loginKey: base64ToUint8Array(res.loginKey) };
      }

      async signLoginBytes(data, kind) {
        const res = await request({
          type: 'LOGIN_SIGN_REQUEST',
          sourceAccountId: this.address,
          payload: uint8ArrayToBase64(data),
          kind,
        });
        return { signature: base64ToUint8Array(res.signature) };
      }

      async requestAssets() {
        const res = await request({
          type: 'ASSETS_REQUEST',
          sourcePublicKey: this.address,
        });
        return { assets: res.assets };
      }

      async requestPrivateNotes(notefilterType, noteIds) {
        const res = await request({
          type: 'PRIVATE_NOTES_REQUEST',
          sourcePublicKey: this.address,
          notefilterType,
          noteIds,
        });
        return { privateNotes: res.privateNotes };
      }

      async requestConsumableNotes() {
        const res = await request({
          type: 'CONSUMABLE_NOTES_REQUEST',
          sourcePublicKey: this.address,
        });
        return { consumableNotes: res.consumableNotes };
      }

      async importPrivateNote(note) {
        const res = await request({
          type: 'IMPORT_PRIVATE_NOTE_REQUEST',
          sourcePublicKey: this.address,
          note: uint8ArrayToBase64(note),
        });
        return { noteId: res.noteId };
      }

      async requestGuardianAuth(operation) {
        if (!this.address || !this.publicKey) {
          throw new Error('Wallet is not connected');
        }
        if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
          throw new Error('Guardian auth operation is invalid');
        }
        if (operation.version !== undefined && operation.version !== 1) {
          throw new Error('Unsupported Guardian auth request version');
        }
        let wireOperation = operation;
        if (operation.kind === 'accountRequest' && operation.requestPayload !== undefined) {
          let requestPayloadB64;
          if (typeof operation.requestPayload === 'string') {
            requestPayloadB64 = operation.requestPayload;
          } else if (operation.requestPayload instanceof Uint8Array || ArrayBuffer.isView(operation.requestPayload)) {
            const view = operation.requestPayload;
            requestPayloadB64 = uint8ArrayToBase64(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
          } else {
            throw new Error('requestPayload must be a Uint8Array or Base64 string');
          }
          wireOperation = Object.assign({}, operation, { requestPayload: requestPayloadB64 });
        }
        const res = await request({
          type: 'GUARDIAN_AUTH_REQUEST',
          version: 1,
          sourceAccountId: this.address,
          sourcePublicKey: uint8ArrayToHex(this.publicKey),
          operation: wireOperation,
        });
        return {
          signature: base64ToUint8Array(res.signature),
          scheme: res.scheme,
          ...(res.publicKey !== undefined ? { publicKey: base64ToUint8Array(res.publicKey) } : {}),
          signedCommitment: base64ToUint8Array(res.signedCommitment),
        };
      }

      async requestMultisigProposalApproval(proposalRequest) {
        if (!this.address || !this.publicKey) {
          throw new Error('Wallet is not connected');
        }
        if (!proposalRequest || typeof proposalRequest !== 'object' || Array.isArray(proposalRequest)) {
          throw new Error('Proposal approval request is invalid');
        }
        if (proposalRequest.version !== undefined && proposalRequest.version !== 1) {
          throw new Error('Unsupported proposal approval request version');
        }
        let txSummaryB64;
        if (typeof proposalRequest.txSummary === 'string') {
          txSummaryB64 = proposalRequest.txSummary;
        } else if (
          proposalRequest.txSummary instanceof Uint8Array ||
          ArrayBuffer.isView(proposalRequest.txSummary)
        ) {
          const view = proposalRequest.txSummary;
          txSummaryB64 = uint8ArrayToBase64(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
        } else {
          throw new Error('txSummary must be a Uint8Array or Base64 string');
        }
        const res = await request({
          type: 'MULTISIG_PROPOSAL_APPROVAL_REQUEST',
          version: 1,
          sourceAccountId: this.address,
          sourcePublicKey: uint8ArrayToHex(this.publicKey),
          txSummary: txSummaryB64,
          ...(proposalRequest.commitment !== undefined ? { commitment: proposalRequest.commitment } : {}),
          ...(proposalRequest.multisigAccountId !== undefined
            ? { multisigAccountId: proposalRequest.multisigAccountId }
            : {}),
          ...(proposalRequest.guardianEndpoint !== undefined
            ? { guardianEndpoint: proposalRequest.guardianEndpoint }
            : {}),
          ...(proposalRequest.signerCommitment !== undefined
            ? { signerCommitment: proposalRequest.signerCommitment }
            : {}),
        });
        return {
          signature: base64ToUint8Array(res.signature),
          scheme: res.scheme,
          ...(res.publicKey !== undefined ? { publicKey: base64ToUint8Array(res.publicKey) } : {}),
          signedCommitment: base64ToUint8Array(res.signedCommitment),
        };
      }

      async waitForTransaction(txId) {
        const res = await request({
          type: 'WAIT_FOR_TRANSACTION_REQUEST',
          txId,
        });
        return res.transactionOutput;
      }

      // Legacy methods for backwards compatibility
      isConnected() {
        return !!this.address;
      }

      getPermission() {
        return this.permission;
      }

      // Event emitter methods
      on(event, callback) {
        if (!this._listeners.has(event)) {
          this._listeners.set(event, new Set());
        }
        this._listeners.get(event).add(callback);
        return () => this.off(event, callback);
      }

      off(event, callback) {
        const listeners = this._listeners.get(event);
        if (listeners) {
          listeners.delete(callback);
        }
      }

      emit(event, data) {
        this._emit(event, data);
      }

      _emit(event, data) {
        const listeners = this._listeners.get(event);
        if (!listeners) return;
        // A snapshot, as in the mobile and extension providers: a listener that re-registers itself
        // is re-appended to the live Set and would be visited again in this emission, without end.
        Array.from(listeners).forEach(cb => {
          try {
            cb(data);
          } catch (e) {
            console.error('[MidenWallet] Error in ' + event + ' listener:', e);
          }
        });
      }
    }

    // Helper functions for base64/Uint8Array conversion
    function base64ToUint8Array(base64) {
      if (!base64) return undefined;
      const binaryString = atob(base64);
      const bytes = new Uint8Array(binaryString.length);
      for (let i = 0; i < binaryString.length; i++) {
        bytes[i] = binaryString.charCodeAt(i);
      }
      return bytes;
    }

    function uint8ArrayToBase64(bytes) {
      if (!bytes) return '';
      let binary = '';
      for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]);
      }
      return btoa(binary);
    }

    function uint8ArrayToHex(bytes) {
      if (!bytes) return '';
      return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
    }

    // Create and expose the wallet instance
    const midenWallet = new MidenWallet();

    try {
      Object.defineProperty(window, 'midenWallet', {
        value: midenWallet,
        writable: false,
        configurable: false,
        enumerable: true,
      });
    } catch (e) {
      // Fallback if defineProperty fails
      window.midenWallet = midenWallet;
    }
  }

  // Initialize when DOM is ready
  function init() {
    if (document.body) {
      injectToolbar();
      injectWalletAPI();
    } else {
      document.addEventListener('DOMContentLoaded', () => {
        injectToolbar();
        injectWalletAPI();
      });
    }
  }

  init();
})();
