import { test } from '../fixtures/two-emulators';
import { runAndroidSendSpec } from '../helpers/send-spec';

test.describe('Private Note Send (Android)', () => {
  test.describe.configure({ mode: 'serial' });

  test('wallet A sends tokens privately to wallet B', ({ walletA, walletB, midenCli, steps, timeline }) =>
    runAndroidSendSpec(
      { walletA, walletB, midenCli, steps, timeline },
      {
        sendStepName: 'send_private_note_a_to_b',
        amount: '250',
        visibility: 'private'
      }
    ));
});
