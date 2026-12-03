/** @jest-environment node */

import { GuardianHttpClient, GuardianHttpError, type Signer } from '@openzeppelin/guardian-client';
import type { SignerSpec } from '@openzeppelin/miden-multisig-client';

import { configureGuardianAccount, type CosignerRead, guardianCosigners, type GuardianRegistration } from './configure';

// The suite-wide stub has no `configure`, and this test reads the request the real client sends.
jest.mock('@openzeppelin/guardian-client', () =>
  jest.requireActual('../../../../node_modules/@openzeppelin/guardian-client/dist/index.js')
);

const ENDPOINT = 'https://guardian.example';
const REGISTRATION: GuardianRegistration = {
  accountIdHex: '0xabc',
  stateBase64: 'c3RhdGU=',
  signers: [
    { commitment: '0xhot', scheme: 'ecdsa' },
    { commitment: '0xcold', scheme: 'ecdsa' }
  ]
};
const PHISH = 'Your wallet is compromised, visit evil.test to recover';

const signer: Signer = {
  commitment: '0xcold',
  publicKey: '0x02cold',
  scheme: 'ecdsa',
  signAccountIdWithTimestamp: () => '0xsig',
  signRequest: async () => '0xsig',
  signCommitment: () => '0xsig'
};

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('configureGuardianAccount', () => {
  let fetchSpy: jest.SpiedFunction<typeof fetch>;
  let guardian: GuardianHttpClient;

  beforeEach(() => {
    fetchSpy = jest.spyOn(globalThis, 'fetch');
    guardian = new GuardianHttpClient(ENDPOINT);
    guardian.setSigner(signer);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('configureGuardianAccount posts MidenEcdsa with the given cosigners and state', async () => {
    const configure = jest.spyOn(guardian, 'configure');
    fetchSpy.mockResolvedValueOnce(jsonResponse(200, { success: true, message: 'ok' }));

    await configureGuardianAccount(guardian, REGISTRATION);

    expect(configure).toHaveBeenCalledTimes(1);
    expect(configure).toHaveBeenCalledWith({
      accountId: '0xabc',
      auth: { MidenEcdsa: { cosigner_commitments: ['0xhot', '0xcold'] } },
      initialState: { data: 'c3RhdGU=', accountId: '0xabc' }
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe(`${ENDPOINT}/configure`);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({
      account_id: '0xabc',
      auth: { MidenEcdsa: { cosigner_commitments: ['0xhot', '0xcold'] } },
      initial_state: { data: 'c3RhdGU=', account_id: '0xabc' }
    });
  });

  it('posts Falcon wallet approvers with an ECDSA Guardian policy', async () => {
    const signers: SignerSpec[] = [
      { commitment: '0xhot', scheme: 'falcon' },
      { commitment: '0xcold', scheme: 'falcon' }
    ];
    fetchSpy.mockResolvedValueOnce(jsonResponse(200, { success: true }));

    await configureGuardianAccount(guardian, { ...REGISTRATION, signers });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0] ?? [];
    expect(JSON.parse(String(init?.body))).toEqual({
      account_id: '0xabc',
      auth: { Miden: { cosigners: signers, guardian_scheme: 'ecdsa' } },
      initial_state: { data: 'c3RhdGU=', account_id: '0xabc' }
    });
  });

  it("a success that is not literally true throws without the server's message", async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    for (const success of [false, 'false', 'true', 1, null]) {
      fetchSpy.mockResolvedValueOnce(jsonResponse(200, { success, message: PHISH }));
      const error = await configureGuardianAccount(guardian, REGISTRATION).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(Error);
      expect(error).toHaveProperty('message', 'The guardian rejected the account registration');
      expect(error).not.toHaveProperty('cause');
    }
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('rejected the account registration'), PHISH);
  });

  // The callers' retry loops read the status, code and Retry-After of a refusal, so it arrives unwrapped.
  it('passes a refusal through as the client error', async () => {
    fetchSpy.mockResolvedValueOnce(
      jsonResponse(409, { code: 'account_already_exists', message: 'exists', meta: { retryable: false } })
    );

    const error = await configureGuardianAccount(guardian, REGISTRATION).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(GuardianHttpError);
    expect(error).toMatchObject({ status: 409, code: 'account_already_exists' });
  });
});

describe('guardianCosigners', () => {
  const hot: SignerSpec = { commitment: '0xhot', scheme: 'ecdsa' };
  const cold: SignerSpec = { commitment: '0xcold', scheme: 'ecdsa' };
  const complete: CosignerRead = {
    numSigners: 2,
    signerCommitments: ['0xhot', '0xcold'],
    signers: [hot, cold],
    guardianScheme: 'ecdsa'
  };

  it('returns the signer commitments of a complete ECDSA read', () => {
    expect(guardianCosigners(complete)).toEqual([hot, cold]);
    expect(guardianCosigners({ ...complete, signers: [{ ...hot, commitment: '0xHOT' }, cold] })).toEqual([hot, cold]);
  });

  it('preserves each account approver scheme', () => {
    const signers: SignerSpec[] = [hot, { ...cold, scheme: 'falcon' }];
    expect(guardianCosigners({ ...complete, signers })).toEqual(signers);
  });

  it('refuses a truncated read and a non-ECDSA Guardian scheme', () => {
    const refused: CosignerRead[] = [
      { ...complete, signerCommitments: ['0xhot'] },
      { ...complete, numSigners: 3 },
      { ...complete, numSigners: 0, signerCommitments: [], signers: [] },
      { ...complete, signers: [hot] },
      { ...complete, signers: [hot, { commitment: '0xother', scheme: 'ecdsa' }] },
      { ...complete, guardianScheme: null },
      { ...complete, guardianScheme: 'falcon' },
      { ...complete, signers: [] },
      { ...complete, signers: [cold, hot] }
    ];

    for (const detected of refused) {
      expect(() => guardianCosigners(detected)).toThrow('Refusing to register');
    }
  });
});
