import browser from 'webextension-polyfill';

import { MidenPageMessageType, MidenPageMessage } from 'lib/adapter/types';
import { IntercomClient } from 'lib/intercom/client';
import { serializeErrorForPage } from 'lib/intercom/helpers';
import { MidenMessageType, MidenResponse } from 'lib/miden/types';
import { isShieldPagePayload, isShieldPageRpcPayload } from 'lib/shield/bridge-types';

enum BeaconMessageTarget {
  Page = 'toPage',
  Extension = 'toExtension'
}

type BeaconMessage =
  | {
      target: BeaconMessageTarget;
      payload: any;
    }
  | {
      target: BeaconMessageTarget;
      encryptedPayload: any;
    };
type BeaconPageMessage = BeaconMessage | { message: BeaconMessage; sender: { id: string } };

async function testIntercomConnection() {
  try {
    await getIntercom().request({
      type: 'PING',
      payload: 'PING'
    });
  } catch (err: any) {
    console.debug('Intercom connection corrupted', err);
    throw err;
  }
}

let shieldEnabled = false;
let shieldActivated = false;

let script = document.createElement('script');
script.src = browser.runtime.getURL('addToWindow.js');
(document.head || document.documentElement).appendChild(script);

function keepSWAlive() {
  setTimeout(async function () {
    try {
      await browser.runtime.sendMessage('wakeup');
      await testIntercomConnection();
    } catch (e) {
      console.debug('Intercom connection corrupted', e);
    }
    keepSWAlive();
  }, 10_000);
}

const manifest = browser.runtime.getManifest();
if (manifest.manifest_version === 3) {
  keepSWAlive();
}

window.addEventListener(
  'message',
  evt => {
    if (evt.source !== window) return;

    const isMidenRequest = evt.data?.type === MidenPageMessageType.Request;

    if (isMidenRequest) {
      midenRequest(evt);
    } else {
      return;
    }
  },
  false
);

function midenRequest(evt: MessageEvent) {
  const { payload, reqId } = evt.data;

  const isRawShield =
    typeof payload === 'object' && payload !== null && '__shield' in payload && payload.__shield === true;
  const isShieldRequest = isShieldPagePayload(payload) || isRawShield;
  if (isShieldRequest) {
    if (!shieldEnabled) return;
    if (!isShieldPageRpcPayload(payload)) {
      send(
        {
          type: MidenPageMessageType.ErrorResponse,
          payload: serializeErrorForPage(new Error('Unsupported Shield page payload')),
          reqId
        },
        evt.origin
      );
      return;
    }
  }

  getIntercom()
    .request({
      type: MidenMessageType.PageRequest,
      origin: evt.origin,
      payload
    })
    .then((res: MidenResponse) => {
      if (res?.type === MidenMessageType.PageResponse) {
        send(
          {
            type: MidenPageMessageType.Response,
            payload: res.payload,
            reqId
          },
          evt.origin
        );
      } else if (isShieldRequest) {
        send(
          {
            type: MidenPageMessageType.ErrorResponse,
            payload: serializeErrorForPage(new Error('Unexpected Shield background response')),
            reqId
          },
          evt.origin
        );
      }
    })
    .catch(err => {
      send(
        {
          type: MidenPageMessageType.ErrorResponse,
          payload: serializeErrorForPage(err),
          reqId
        },
        evt.origin
      );
    });
}

function send(msg: MidenPageMessage | BeaconPageMessage, targetOrigin: string) {
  if (!targetOrigin || targetOrigin === '*' || targetOrigin === 'null') return;
  window.postMessage(msg, targetOrigin);
}

let intercom: IntercomClient | null;
function getIntercom() {
  if (!intercom) {
    intercom = new IntercomClient();
  }
  return intercom;
}

function readTopFrameTabMetadata() {
  let favicon: string | undefined;
  try {
    const iconEl = document.querySelector?.('link[rel~="icon"]') as HTMLLinkElement | null;
    if (iconEl?.href) favicon = iconEl.href;
  } catch {
    // Ignore DOM query issues before document_start hydration
  }
  return {
    __shield: true as const,
    kind: 'tab-active' as const,
    title: typeof document !== 'undefined' ? document.title || undefined : undefined,
    favicon,
    visibilityState: typeof document !== 'undefined' ? document.visibilityState : undefined
  };
}

function isTopFrame(): boolean {
  try {
    return typeof window !== 'undefined' && window === window.top;
  } catch {
    return false;
  }
}

function notifyShieldTabActive() {
  try {
    if (!isTopFrame()) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const origin = window.location?.origin;
    if (!origin || origin === 'null') return;
    void getIntercom()
      .request({
        type: MidenMessageType.PageRequest,
        origin,
        payload: readTopFrameTabMetadata()
      })
      .catch(() => {});
  } catch {
    // Ignore during SW wakeup
  }
}

function enableBurnerShield() {
  if (shieldActivated || !isTopFrame()) return;
  shieldActivated = true;
  shieldEnabled = true;

  const shieldScript = document.createElement('script');
  shieldScript.src = browser.runtime.getURL('addShieldToWindow.js');
  (document.head || document.documentElement).appendChild(shieldScript);

  notifyShieldTabActive();

  try {
    if (isTopFrame()) {
      if (typeof document !== 'undefined') {
        document.addEventListener?.('DOMContentLoaded', notifyShieldTabActive, { once: true });
        document.addEventListener?.('visibilitychange', () => {
          if (document.visibilityState === 'visible') notifyShieldTabActive();
        });
      }
      window.addEventListener?.('pageshow', notifyShieldTabActive);
      window.addEventListener?.('popstate', notifyShieldTabActive);
      window.addEventListener?.('focus', notifyShieldTabActive);
    }
  } catch {
    // Non-fatal in non-browser unit harnesses
  }

  try {
    browser.runtime?.onMessage?.addListener?.((message: unknown) => {
      if (!isTopFrame()) return;
      if (!message || typeof message !== 'object') return;
      const msg = message as Record<string, unknown>;
      if (msg.__shieldEvent === true && typeof msg.event === 'string' && Array.isArray(msg.args)) {
        const origin = window.location?.origin ?? '';
        if (origin && origin !== 'null') {
          window.postMessage({ type: 'MIDEN_SHIELD_EVENT', event: msg.event, args: msg.args }, origin);
        }
      }
    });
  } catch {
    // Ignore when runtime.onMessage is mocked out in isolated unit tests
  }
}

async function probeBurnerShieldEnabled() {
  if (!isTopFrame()) return;
  try {
    const res: MidenResponse | undefined = await getIntercom().request({
      type: MidenMessageType.ShieldEnabledRequest
    });
    if (res?.type === MidenMessageType.ShieldEnabledResponse && res.enabled === true) {
      enableBurnerShield();
    }
  } catch {
    // Fail closed when config is loading, unavailable, or background errors.
  }
}

void probeBurnerShieldEnabled();
