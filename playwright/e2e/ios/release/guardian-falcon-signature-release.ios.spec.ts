import { test } from '../fixtures/two-simulators';
import { runFalconSignatureRelease } from '../../helpers/falcon-signature-mobile';

test('iOS switches Wallet keys to Falcon, proves a spend and recovers the account', async ({
  walletA,
  walletB,
  envConfig,
  midenCli
}) => {
  await runFalconSignatureRelease({ walletA, walletB, envConfig, midenCli });
});
