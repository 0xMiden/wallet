/** @jest-environment node */
import { generateKeyPairSync } from 'node:crypto';

import { expect, jest, test } from '@jest/globals';

import { sendFcmPush, type FcmCredentialFlight, type FcmTransport } from '../src/push/fcm';
import type { Env } from '../src/types';

const audience = '//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/relays/providers/cloudflare';
const account = 'sender@wallet-push.iam.gserviceaccount.com';
const trustChain = '["Y2VydGlmaWNhdGU="]';
const message = {
  fcmToken: 'fixture-token',
  eventId: 'fixture-event',
  alertId: 'fixture-alert',
  title: 'Wallet Alert',
  body: 'Open Bread Wallet to review.',
  severity: 'normal' as const,
  route: '/alerts',
  primaryRoute: '/alerts',
  category: 'wallet',
  channelId: 'wallet',
  e2eeEnvelope: 'fixture-envelope'
};

function makeEnv() {
  return {
    DB: {} as Env['DB'],
    FCM_PROJECT_ID: 'wallet-push',
    FCM_STS: { fetch: jest.fn<typeof fetch>() },
    FCM_WIF_AUDIENCE: audience,
    FCM_WIF_TRUST_CHAIN: trustChain,
    FCM_WIF_SERVICE_ACCOUNT: account
  };
}

function makeLegacyEnv(clientEmail: string) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    DB: {} as Env['DB'],
    FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({
      client_email: clientEmail,
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      project_id: 'wallet-push'
    })
  };
}

test('exchanges the relay certificate for a cached Firebase-scoped token', async () => {
  const env = makeEnv();
  env.FCM_STS.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'federated-token' })));
  const transport = jest.fn<FcmTransport>(async url => {
    const body = url.startsWith('https://iamcredentials.googleapis.com/')
      ? { accessToken: 'firebase-token', expireTime: new Date(Date.now() + 3_600_000).toISOString() }
      : {};
    return new Response(JSON.stringify(body));
  });

  await expect(sendFcmPush(env, message, transport)).resolves.toEqual({
    delivered: true,
    status: 200,
    deadToken: false
  });
  await expect(sendFcmPush(env, message, transport)).resolves.toMatchObject({ delivered: true });

  expect(env.FCM_STS.fetch).toHaveBeenCalledTimes(1);
  const [stsUrl, stsInit] = env.FCM_STS.fetch.mock.calls[0]!;
  expect(stsUrl).toBe('https://sts.mtls.googleapis.com/v1/token');
  expect(stsInit?.redirect).toBe('manual');
  expect(JSON.parse(String(stsInit?.body))).toEqual({
    audience,
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    subject_token_type: 'urn:ietf:params:oauth:token-type:mtls',
    subject_token: trustChain
  });
  expect(transport).toHaveBeenCalledTimes(3);
  const [iamUrl, iamInit] = transport.mock.calls[0]!;
  expect(iamUrl).toBe(
    `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(account)}:generateAccessToken`
  );
  expect(iamInit.headers).toMatchObject({ authorization: 'Bearer federated-token' });
  expect(iamInit.redirect).toBe('manual');
  expect(JSON.parse(String(iamInit.body))).toEqual({ scope: ['https://www.googleapis.com/auth/firebase.messaging'] });
  for (const [url, init] of transport.mock.calls.slice(1)) {
    expect(url).toBe('https://fcm.googleapis.com/v1/projects/wallet-push/messages:send');
    expect(init.headers).toMatchObject({ authorization: 'Bearer firebase-token' });
    expect(JSON.parse(String(init.body)).message.token).toBe(message.fcmToken);
  }
});

test('never falls back to a service-account key when workload identity is incomplete', async () => {
  const { FCM_WIF_AUDIENCE: _audience, ...partialEnv } = makeEnv();
  const env = {
    ...partialEnv,
    FCM_SERVICE_ACCOUNT_JSON: 'should never be parsed'
  };
  const transport = jest.fn<FcmTransport>();
  await expect(sendFcmPush(env, message, transport)).resolves.toMatchObject({ delivered: false });
  expect(env.FCM_STS.fetch).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});

test.each([
  { mode: 'one dispatch', shareFlight: true, refreshes: 1 },
  { mode: 'separate dispatches', shareFlight: false, refreshes: 2 }
])('federated credential refresh across $mode stays scoped to its dispatch', async ({ shareFlight, refreshes }) => {
  const env = { ...makeEnv(), FCM_WIF_AUDIENCE: `${audience}-batch-${refreshes}` };
  let release: () => void = () => {};
  const barrier = new Promise<void>(resolve => {
    release = resolve;
  });
  env.FCM_STS.fetch.mockImplementation(async () => {
    await barrier;
    return Response.json({ access_token: 'federated-token' });
  });
  const transport = jest.fn<FcmTransport>(async url =>
    url.includes('generateAccessToken')
      ? Response.json({ accessToken: 'firebase-token', expireTime: new Date(Date.now() + 3_600_000).toISOString() })
      : Response.json({ name: 'message-fixture' })
  );
  const flight: FcmCredentialFlight = {};
  const results = [
    sendFcmPush(env, message, transport, undefined, flight),
    sendFcmPush(env, { ...message, fcmToken: 'second-device' }, transport, undefined, shareFlight ? flight : {})
  ];
  release();
  await expect(Promise.all(results)).resolves.toEqual([
    { delivered: true, status: 200, deadToken: false },
    { delivered: true, status: 200, deadToken: false }
  ]);
  expect(env.FCM_STS.fetch).toHaveBeenCalledTimes(refreshes);
  expect(transport.mock.calls.filter(([url]) => url.includes('generateAccessToken'))).toHaveLength(refreshes);
  expect(transport.mock.calls.filter(([url]) => url.includes('messages:send'))).toHaveLength(2);
});

test('a failed federated exchange can be retried within the same dispatch', async () => {
  const env = { ...makeEnv(), FCM_WIF_AUDIENCE: `${audience}-retry` };
  env.FCM_STS.fetch
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ access_token: 'federated-token' }));
  const transport = jest.fn<FcmTransport>(async () =>
    Response.json({ accessToken: 'firebase-token', expireTime: new Date(Date.now() + 3_600_000).toISOString() })
  );
  const flight: FcmCredentialFlight = {};
  await expect(sendFcmPush(env, message, transport, undefined, flight)).rejects.toThrow('exchange failed: 503');
  expect(env.FCM_STS.fetch).toHaveBeenCalledTimes(2);
  await expect(sendFcmPush(env, message, transport, undefined, flight)).resolves.toMatchObject({ delivered: true });
  expect(env.FCM_STS.fetch).toHaveBeenCalledTimes(3);
});

test('legacy credential refresh is shared by concurrent devices in one dispatch', async () => {
  const env = makeLegacyEnv('legacy-sender@example.test');
  const oauthUrl = 'https://oauth2.googleapis.com/token';
  const transport = jest.fn<FcmTransport>(async url =>
    url === oauthUrl ? Response.json({ access_token: 'legacy-token' }) : Response.json({ name: 'message-fixture' })
  );
  const flight: FcmCredentialFlight = {};

  const results = await Promise.all([
    sendFcmPush(env, message, transport, undefined, flight),
    sendFcmPush(env, { ...message, fcmToken: 'second-device' }, transport, undefined, flight)
  ]);

  expect(transport.mock.calls.filter(([url]) => url === oauthUrl)).toHaveLength(1);
  expect(results).toEqual([
    { delivered: true, status: 200, deadToken: false },
    { delivered: true, status: 200, deadToken: false }
  ]);
  expect(transport.mock.calls.filter(([url]) => url.includes('messages:send'))).toHaveLength(2);
});

test.each([
  { mode: 'federated', failure: 'unavailable' },
  { mode: 'legacy', failure: 'unavailable' },
  { mode: 'federated', failure: 'timeout' }
])('retries one transient credential refresh for $mode ($failure)', async ({ mode, failure }) => {
  const env =
    mode === 'federated'
      ? { ...makeEnv(), FCM_WIF_AUDIENCE: `${audience}-transient-${failure}` }
      : makeLegacyEnv('legacy-retry@example.test');
  const exchange = jest.fn<FcmTransport>();
  if (failure === 'timeout') {
    exchange.mockRejectedValueOnce(new DOMException('Credential request timed out', 'TimeoutError'));
  } else {
    exchange.mockResolvedValueOnce(new Response(null, { status: 503 }));
  }
  exchange.mockResolvedValueOnce(Response.json({ access_token: 'refresh-token' }));
  if ('FCM_STS' in env && env.FCM_STS) {
    env.FCM_STS.fetch.mockImplementation((url, init) => exchange(String(url), init ?? {}));
  }
  const transport = jest.fn<FcmTransport>(async (url, init) => {
    if (url === 'https://oauth2.googleapis.com/token') return exchange(url, init);
    if (url.includes('generateAccessToken')) {
      return Response.json({
        accessToken: 'firebase-token',
        expireTime: new Date(Date.now() + 3_600_000).toISOString()
      });
    }
    return Response.json({ name: 'message-fixture' });
  });
  const flight: FcmCredentialFlight = {};

  await expect(
    Promise.all([
      sendFcmPush(env, message, transport, undefined, flight),
      sendFcmPush(env, { ...message, fcmToken: 'second-device' }, transport, undefined, flight)
    ])
  ).resolves.toEqual([
    { delivered: true, status: 200, deadToken: false },
    { delivered: true, status: 200, deadToken: false }
  ]);

  expect(exchange).toHaveBeenCalledTimes(2);
  expect(transport.mock.calls.filter(([url]) => url.includes('messages:send'))).toHaveLength(2);
});

test('does not retry a rejected federated credential', async () => {
  const env = { ...makeEnv(), FCM_WIF_AUDIENCE: `${audience}-invalid` };
  env.FCM_STS.fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
  const transport = jest.fn<FcmTransport>();

  await expect(sendFcmPush(env, message, transport, undefined, {})).rejects.toThrow('exchange failed: 401');

  expect(env.FCM_STS.fetch).toHaveBeenCalledTimes(1);
  expect(transport).not.toHaveBeenCalled();
});
