import { sendFcmPush } from '../src/push/fcm';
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
    FCM_STS: { fetch: jest.fn() },
    FCM_WIF_AUDIENCE: audience,
    FCM_WIF_TRUST_CHAIN: trustChain,
    FCM_WIF_SERVICE_ACCOUNT: account
  };
}

test('exchanges the relay certificate for a cached Firebase-scoped token', async () => {
  const env = makeEnv();
  env.FCM_STS.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ access_token: 'federated-token' }) });
  const transport = jest.fn(async (url: string, _init: RequestInit) => {
    const body = url.startsWith('https://iamcredentials.googleapis.com/')
      ? { accessToken: 'firebase-token', expireTime: new Date(Date.now() + 3_600_000).toISOString() }
      : {};
    return { ok: true, status: 200, json: async () => body } as Response;
  });

  await expect(sendFcmPush(env, message, transport)).resolves.toEqual({ delivered: true, status: 200, deadToken: false });
  await expect(sendFcmPush(env, message, transport)).resolves.toMatchObject({ delivered: true });

  expect(env.FCM_STS.fetch).toHaveBeenCalledTimes(1);
  const [stsUrl, stsInit] = env.FCM_STS.fetch.mock.calls[0];
  expect(stsUrl).toBe('https://sts.mtls.googleapis.com/v1/token');
  expect(JSON.parse(stsInit.body)).toEqual({
    audience,
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    subject_token_type: 'urn:ietf:params:oauth:token-type:mtls',
    subject_token: trustChain
  });
  expect(transport).toHaveBeenCalledTimes(3);
  const [iamUrl, iamInit] = transport.mock.calls[0];
  expect(iamUrl).toBe(`https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(account)}:generateAccessToken`);
  expect(iamInit.headers).toMatchObject({ authorization: 'Bearer federated-token' });
  expect(JSON.parse(String(iamInit.body))).toEqual({ scope: ['https://www.googleapis.com/auth/firebase.messaging'] });
  for (const [url, init] of transport.mock.calls.slice(1)) {
    expect(url).toBe('https://fcm.googleapis.com/v1/projects/wallet-push/messages:send');
    expect(init.headers).toMatchObject({ authorization: 'Bearer firebase-token' });
    expect(JSON.parse(String(init.body)).message.token).toBe(message.fcmToken);
  }
});

test('never falls back to a service-account key when workload identity is incomplete', async () => {
  const env = {
    ...makeEnv(),
    FCM_WIF_AUDIENCE: undefined,
    FCM_SERVICE_ACCOUNT_JSON: 'should never be parsed'
  };
  const transport = jest.fn();
  await expect(sendFcmPush(env, message, transport)).resolves.toMatchObject({ delivered: false });
  expect(env.FCM_STS.fetch).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});
