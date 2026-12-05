import assert from 'node:assert/strict';
import test from 'node:test';
import { registerSidebarHomeCache, SIDEBAR_HOME_PORT, SIDEBAR_HOME_REFRESH } from '../../src/lib/extension/sidebar-home-cache.ts';

const origin = 'chrome-extension://fixture-wallet/';
const url = origin + 'sidepanel.html';
const original = { accountId: 'fixture-account', networkName: 'testnet', visual: { tag: 'main', attributes: {}, children: ['1.00 USD'] } };
const refreshed = { ...original, visual: { ...original.visual, children: ['2.00 USD'] } };

function fixture() {
  let scope = { accountId: original.accountId, session: {}, network: 'testnet', networkName: 'testnet' };
  let connect;
  let invalidate;
  globalThis.chrome = {
    runtime: {
      id: 'fixture-wallet',
      getURL: path => origin + path,
      onConnect: { addListener: handler => { connect = handler; } }
    }
  };
  registerSidebarHomeCache(() => scope, change => { invalidate = change; }, async () => true);
  return {
    async port(name) {
      const messages = [];
      let deliver;
      await connect({
        name,
        sender: { id: chrome.runtime.id, url },
        postMessage: value => messages.push(value),
        onDisconnect: { addListener() {} },
        onMessage: { addListener: listener => { deliver = listener; } }
      });
      return { messages, publish: deliver };
    },
    walletUpdated() { invalidate(false); },
    newSession() {
      scope = { ...scope, session: {} };
      invalidate(false);
    }
  };
}

test('the open Home republishes its updated balance after a same-scope wallet change', async () => {
  const cache = fixture();
  const publisher = await cache.port(SIDEBAR_HOME_PORT);
  publisher.publish(original);
  const visible = await cache.port('sidebar-home-read');
  assert.deepEqual(visible.messages, [original]);

  cache.walletUpdated();
  assert.equal(visible.messages.at(-1), null);
  assert.deepEqual(publisher.messages, [SIDEBAR_HOME_REFRESH]);
  const beforeRefresh = await cache.port('sidebar-home-read');
  assert.deepEqual(beforeRefresh.messages, [null]);
  publisher.publish(refreshed);

  const reopened = await cache.port('sidebar-home-read');
  assert.deepEqual(reopened.messages, [refreshed]);
});

test('a publisher from the old unlock session cannot republish after the new session starts', async () => {
  const cache = fixture();
  const publisher = await cache.port(SIDEBAR_HOME_PORT);
  publisher.publish(original);
  cache.newSession();
  publisher.publish(refreshed);
  const reopened = await cache.port('sidebar-home-read');
  assert.deepEqual(reopened.messages, [null]);
});
