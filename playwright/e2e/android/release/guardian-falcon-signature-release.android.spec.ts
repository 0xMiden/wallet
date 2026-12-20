import { test } from '../fixtures/two-emulators';
import { runFalconSignatureRelease } from '../../helpers/falcon-signature-mobile';

test('Android switches Wallet keys to Falcon, proves a spend and recovers the account', async ({
  walletA,
  walletB,
  envConfig,
  midenCli
}) => {
  test.setTimeout(1_500_000);
  await runFalconSignatureRelease({ walletA, walletB, envConfig, midenCli });
});
