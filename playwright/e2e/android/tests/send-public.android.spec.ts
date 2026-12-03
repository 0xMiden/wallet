import { test } from '../fixtures/two-emulators';
import { runAndroidSendSpec } from '../helpers/send-spec';

test.describe('Public Note Send (Android)', () => {
  test.describe.configure({ mode: 'serial' });

  test('wallet A sends tokens publicly to wallet B', ({ walletA, walletB, midenCli, steps, timeline }) =>
    runAndroidSendSpec(
      { walletA, walletB, midenCli, steps, timeline },
      {
        sendStepName: 'send_public_note_a_to_b',
        amount: '500',
        visibility: 'public'
      }
    ));
});
