import { MidenPageMessageType } from 'lib/adapter/types';

// Inline lightweight constants so `vite.contentScripts.config.ts` IIFE bundle pulls zero heavy deps.
const SHIELD_PROVIDER_INFO = Object.freeze({
  uuid: '4c4f6b29-5f8d-490b-98c6-16f61f84d692',
  name: 'Bread (Burner Shield)',
  rdns: 'io.miden.bread.shield',
  // Minimal inline crisp SVG mark for EIP-6963 provider pickers (e.g. RainbowKit / Privy / Wagmi)
  icon:
    'data:image/svg+xml;utf8,' +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#312E81"/><path d="M16 5L25 9v6c0 5.6-3.8 10.6-9 12-5.2-1.4-9-6.4-9-12V9l9-4z" fill="#818CF8"/><circle cx="16" cy="15" r="3" fill="#EEF2FF"/></svg>'
    )
});

const SHIELD_EVENT_MESSAGE_TYPE = 'MIDEN_SHIELD_EVENT';
// Strictly exceeds worst-case backend confirmation (2 * CONFIRM_TIMEOUT_MS for
// fee-change re-confirm) plus metadata/simulation/quote, opQueue wait, and submit.
const SHIELD_REQUEST_TIMEOUT_MS = 15 * 60_000;

export interface ShieldWindowProviderObject {
  readonly isBreadShield: true;
  request(args: { method: string; params?: unknown }): Promise<unknown>;
  on(event: string, listener: (...args: unknown[]) => void): this;
  removeListener(event: string, listener: (...args: unknown[]) => void): this;
  off(event: string, listener: (...args: unknown[]) => void): this;
}

class ShieldWindowRpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown
  ) {
    super(message);
    this.name = 'ShieldWindowRpcError';
  }
}

function nextReqId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `sh_${crypto.randomUUID()}`;
    }
  } catch {
    // Fallback below
  }
  return `sh_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function parseRpcError(payload: unknown): Error {
  if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    const msg = typeof rec.message === 'string' ? rec.message : 'Burner Shield request failed';
    const code = typeof rec.code === 'number' ? rec.code : 4900;
    return new ShieldWindowRpcError(code, msg, rec.data);
  }
  return new ShieldWindowRpcError(4900, String(payload ?? 'Burner Shield request failed'));
}

export function createShieldWindowProvider(targetOriginResolver?: () => string): ShieldWindowProviderObject {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const pending = new Map<
    string,
    { resolve: (v: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  const emit = (event: string, ...args: unknown[]) => {
    const set = listeners.get(event);
    if (!set) return;
    for (const cb of set) {
      try {
        cb(...args);
      } catch {
        // Ignore third-party listener failures
      }
    }
  };

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('message', evt => {
      if (evt.source !== window || !evt.data || typeof evt.data !== 'object') return;
      const data = evt.data as Record<string, unknown>;
      if (data.type === SHIELD_EVENT_MESSAGE_TYPE && typeof data.event === 'string' && Array.isArray(data.args)) {
        emit(data.event, ...data.args);
        return;
      }
      if (
        (data.type === MidenPageMessageType.Response || data.type === MidenPageMessageType.ErrorResponse) &&
        typeof data.reqId === 'string'
      ) {
        const entry = pending.get(data.reqId);
        if (!entry) return;
        clearTimeout(entry.timer);
        pending.delete(data.reqId);
        if (data.type === MidenPageMessageType.ErrorResponse) {
          entry.reject(parseRpcError(data.payload));
        } else {
          const payload = data.payload as
            | { error?: { code?: number; message?: string; data?: unknown }; result?: unknown }
            | undefined;
          if (payload && typeof payload === 'object' && payload.error) {
            entry.reject(parseRpcError(payload.error));
          } else if (payload && typeof payload === 'object' && 'result' in payload) {
            entry.resolve(payload.result);
          } else {
            entry.resolve(payload);
          }
        }
      }
    });
  }

  const provider: ShieldWindowProviderObject = {
    isBreadShield: true,
    request(args) {
      if (!args || typeof args.method !== 'string' || !args.method) {
        return Promise.reject(new ShieldWindowRpcError(-32602, 'EIP-1193 request requires method string'));
      }
      const reqId = nextReqId();
      const targetOrigin =
        targetOriginResolver?.() ??
        (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
          ? window.location.origin
          : '');
      if (!targetOrigin || targetOrigin === 'null') {
        return Promise.reject(new ShieldWindowRpcError(4100, 'Burner Shield is unavailable on opaque origins'));
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const entry = pending.get(reqId);
          if (!entry) return;
          pending.delete(reqId);
          entry.reject(new ShieldWindowRpcError(4900, 'Burner Shield request timed out'));
        }, SHIELD_REQUEST_TIMEOUT_MS);
        pending.set(reqId, { resolve, reject, timer });
        try {
          window.postMessage(
            {
              type: MidenPageMessageType.Request,
              payload: { __shield: true, kind: 'rpc', method: args.method, params: args.params },
              reqId
            },
            targetOrigin
          );
        } catch (err) {
          clearTimeout(timer);
          pending.delete(reqId);
          reject(err);
        }
      });
    },
    on(event, listener) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
      return provider;
    },
    removeListener(event, listener) {
      listeners.get(event)?.delete(listener);
      return provider;
    },
    off(event, listener) {
      listeners.get(event)?.delete(listener);
      return provider;
    }
  };

  return provider;
}

export function announceShieldEip6963Provider(provider: ShieldWindowProviderObject): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  const detail = Object.freeze({ info: SHIELD_PROVIDER_INFO, provider });
  window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail }));
}

export function installShieldWindowProvider(options?: {
  setWindowEthereumIfOptedIn?: boolean;
}): ShieldWindowProviderObject {
  const provider = createShieldWindowProvider();
  announceShieldEip6963Provider(provider);
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('eip6963:requestProvider', () => announceShieldEip6963Provider(provider));
  }
  try {
    const win = window as unknown as Record<string, unknown>;
    const optedIn =
      options?.setWindowEthereumIfOptedIn ??
      Boolean(
        typeof document !== 'undefined' &&
        document.documentElement?.getAttribute?.('data-bread-shield-default') === 'true'
      );
    if (optedIn && !('ethereum' in win)) {
      Object.defineProperty(win, 'ethereum', { value: provider, writable: true, configurable: true });
    }
  } catch {
    // Non-fatal if site froze window.ethereum
  }
  return provider;
}
