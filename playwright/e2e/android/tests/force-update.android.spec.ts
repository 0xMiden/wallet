import { FakeBridgeConfig } from '../../helpers/fake-bridge-config';
import { forceUpdateDocument, verifyMobileForceUpdateFlow } from '../../helpers/force-update-config';
import { test } from '../fixtures/two-emulators';

let bridgeServer: FakeBridgeConfig;

test.beforeAll(async () => {
  bridgeServer = new FakeBridgeConfig();
  bridgeServer.setDocument(forceUpdateDocument(9999, ['99.0.0']));
  await bridgeServer.start();
});

test.afterAll(async () => {
  await bridgeServer?.stop();
});

test('blocks wallet on Android when behind a hard breakpoint, suppresses soft notice, and unblocks when updated', async ({
  walletA,
  steps
}) => {
  await verifyMobileForceUpdateFlow(bridgeServer, walletA, steps, {
    platform: 'android',
    actionLabel: 'Open Google Play'
  });
});
