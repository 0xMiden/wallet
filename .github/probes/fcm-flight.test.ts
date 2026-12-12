/** @jest-environment node */
import { expect, jest, test } from '@jest/globals';

import { sendFcmPush, type FcmTransport } from '../src/push/fcm';
import type { Env } from '../src/types';

test('overlapping Android sends within one dispatch use one federated credential refresh', async () => {
  const firebaseToken = 'firebase-token-fixture';
  let release: () => void = () => {};
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const sts = jest.fn<typeof fetch>(async () => {
    await barrier;
    return Response.json({ access_token: 'federated-fixture' });
  });
  const env: Env = {
    DB: {} as Env['DB'],
    FCM_PROJECT_ID: 'fixture-fcm-batch',
    FCM_STS: { fetch: sts },
    FCM_WIF_AUDIENCE: '//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/pool/providers/cold',
    FCM_WIF_TRUST_CHAIN: '["fixture"]',
    FCM_WIF_SERVICE_ACCOUNT: 'fixture@example.invalid'
  };
  const transport = jest.fn<FcmTransport>(async url =>
    url.includes('generateAccessToken')
      ? Response.json({ accessToken: firebaseToken, expireTime: new Date(Date.now() + 3_600_000).toISOString() })
      : Response.json({ name: 'message-fixture' })
  );
  const msg = {
    fcmToken: 'device-a',
    eventId: 'event-fixture',
    alertId: 'alert-fixture',
    title: 'Bread',
    body: 'Open Bread to view your test alert.',
    severity: 'normal',
    route: '/alerts',
    primaryRoute: '/alerts',
    category: 'wallet',
    channelId: 'wallet',
    e2eeEnvelope: 'sealed-fixture'
  };
  const flight = {};
  const results = [
    Reflect.apply(sendFcmPush, null, [env, msg, transport, undefined, flight]),
    Reflect.apply(sendFcmPush, null, [env, { ...msg, fcmToken: 'device-b' }, transport, undefined, flight])
  ];
  release();
  await expect(Promise.all(results)).resolves.toEqual([
    { delivered: true, status: 200, deadToken: false },
    { delivered: true, status: 200, deadToken: false }
  ]);
  expect(sts).toHaveBeenCalledTimes(1);
  expect(transport.mock.calls.filter(([url]) => url.includes('generateAccessToken'))).toHaveLength(1);
  expect(transport.mock.calls.filter(([url]) => url.includes('messages:send'))).toHaveLength(2);
});
