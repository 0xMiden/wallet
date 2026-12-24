/**
 * @jest-environment node
 */
import { CollateralType, EpochIntentSDK } from '@epoch-protocol/epoch-intents-sdk';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { createWalletClient, getAddress, http } from 'viem';
import { sepolia } from 'viem/chains';

import { makeEpochClient } from '../src/epoch-client';
import { parseEpochOrder } from '../src/epoch-order';

const BASE = 'https://epoch.test';
const SPONSOR = `0x${'a1'.repeat(20)}`;
const USDC = '0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69';
const ZERO = `0x${'0'.repeat(40)}`;
const NOTE_ID = `0x${'be'.repeat(32)}`;
const NONCE_HEX = `${SPONSOR}1dcd64ff8000000000000000`;
const NONCE = String(BigInt(NONCE_HEX));
const HASH = `0x${'e7'.repeat(32)}`;
const NOW = 1_798_000_000_000;

const ORDER = parseEpochOrder({
  sponsor: SPONSOR,
  witnessType:
    'address tokenIn,uint256 tokenInAmount,address tokenOut,uint256 minTokenOut,uint256 destinationChainId,' +
    'bytes4 taskType,bytes32 protocolHashIdentifier,address recipient,uint256 midenReclaimHeight,' +
    'string midenSourceAccount,string midenFaucetId,string midenNoteType,string midenNoteId',
  mandate: {
    tokenIn: ZERO,
    tokenInAmount: '2000000',
    tokenOut: USDC,
    minTokenOut: '1900000000000000000',
    destinationChainId: '11155111',
    taskType: '0xb492b7f5',
    protocolHashIdentifier: `0x${'0'.repeat(64)}`,
    recipient: SPONSOR,
    midenReclaimHeight: '1234567',
    midenSourceAccount: '0x68a6cd20cb9efa91799dd052c73aa0',
    midenFaucetId: '0x4cbdcaffe75f0a317482224dae6436',
    midenNoteType: 'P2IDE',
    midenNoteId: ''
  }
});

// The answers of the testnet service on 2026-12-24, without the fields that nothing reads.
const HEALTH = {
  status: 'healthy',
  allocatorAddresses: { '999999999': '0xC7a2E29b7ef4543a3e7c50057d83beDfCdE2fb0C' },
  arbiterAddresses: { '999999999': '0xff065285a18c4608901004788540bb83a2e29ad8' },
  compactAddresses: { '999999999': '0x00000000000000171ede64904551eedf3c6c9788' },
  midenVirtualChainId: 999999999,
  midenTestnetVirtualChainId: 999999999,
  midenMainnetVirtualChainId: 999999999,
  compactLockResetPeriod: 4,
  compactLockScope: 0,
  compactExpirySeconds: 660,
  compactExpiryBufferSeconds: 600,
  midenRecallBufferBlocks: 1000
};
const RECIPIENT = { midenP2IDRecipientAccountId: '0xc8f8016eff9bbf516610db9b34751c', midenMinReclaimBlocks: 1000 };
const quoteOf = (amount: string) => ({
  path: [
    [
      [
        [{ name: 'Mainnet', chain: { chainId: 11155111 } }],
        [{ name: 'FillerSwapAndBridge', protocol: { type: ['swapandbridge'] } }],
        [
          { name: '0x4cbdcaffe75f0a317482224dae6436', token: { decimals: 6, amount: '2000000' } },
          { name: USDC, token: { decimals: 18, amount } }
        ],
        [{ name: 'calldata' }]
      ]
    ]
  ],
  success: true,
  resourceLockRequired: true,
  transactions: []
});
const NO_QUOTE = {
  success: false,
  error: "A quote isn't available for this intent",
  code: 'NO_QUOTE_AVAILABLE',
  status: 502
};
const ROW = { status: 'pending', transactionHash: null, chainId: 11155111, midenNoteId: NOTE_ID };
const OTHER_ROW = { ...ROW, midenNoteId: `0x${'cd'.repeat(32)}` };

type Reply = object | string | (() => Promise<Response>);

const PATHS = {
  health: '/health',
  recipient: '/miden-recipient',
  nonce: `/suggested-nonce/999999999/${SPONSOR}`,
  quote: '/checkIfDepositNeeded',
  submit: '/compact',
  status: `/intentStatus/${SPONSOR}/${NONCE}`
};

/** An Epoch service. A reply is a JSON value with status 200, a text, or a function that gives the response. */
function service(changes: Partial<Record<keyof typeof PATHS, Reply>> = {}) {
  const replies: Record<keyof typeof PATHS, Reply> = {
    health: HEALTH,
    recipient: RECIPIENT,
    nonce: { nonce: NONCE_HEX },
    quote: quoteOf('1983021170599999999'),
    submit: { hash: HASH, nonce: NONCE_HEX },
    status: [],
    ...changes
  };
  const byPath = new Map<string, Reply>([
    [PATHS.health, replies.health],
    [PATHS.recipient, replies.recipient],
    [PATHS.nonce, replies.nonce],
    [PATHS.quote, replies.quote],
    [PATHS.submit, replies.submit],
    [PATHS.status, replies.status]
  ]);
  const calls: string[] = [];
  const bodies: string[] = [];
  const inits: RequestInit[] = [];
  const fetcher = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const path = String(input).slice(BASE.length);
    calls.push(path);
    inits.push(init);
    if (typeof init.body === 'string') bodies.push(init.body);
    const reply = byPath.get(path.replace(getAddress(SPONSOR), SPONSOR));
    switch (typeof reply) {
      case 'function':
        return reply();
      case 'string':
        return new Response(reply);
      default:
        return Response.json(reply ?? null);
    }
  };
  return { client: makeEpochClient(`${BASE}/`, fetcher), fetcher, calls, bodies, inits };
}

const answer =
  (status: number, value: object = {}) =>
  async (): Promise<Response> =>
    Response.json(value, { status });
const broken = async (): Promise<Response> => {
  throw new Error('network');
};
const redirect = async (): Promise<Response> => new Response('[]', { status: 302, headers: { Location: BASE } });
/** The replies that no call can use. */
const UNUSABLE: [string, Reply][] = [
  ['a network error', broken],
  ['status 500', answer(500, { error: 'x' })],
  ['status 503', answer(503, { error: 'x' })],
  ['status 429', answer(429, { error: 'x' })],
  ['status 404', answer(404, { message: 'API route not found', error: 'Not Found', statusCode: 404 })],
  ['a redirect', redirect],
  ['text that is no JSON', '<html>'],
  ['an empty body', ''],
  ['null', 'null'],
  ['a body that is too large', `[${' '.repeat(70_000)}]`]
];

afterEach(() => {
  jest.restoreAllMocks();
});

describe('the parity with the Epoch SDK', () => {
  it('sends the same quote and the same order', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
    const ours = service();
    await ours.client.quote(ORDER);
    await ours.client.submit(ORDER, NOTE_ID, NONCE);

    const theirs = service();
    // The lock status that the SDK reads on chain: disabled.
    const chain = async () => Response.json({ jsonrpc: '2.0', id: 1, result: `0x${'0'.repeat(128)}` });
    jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) =>
        new URL(String(input)).origin === BASE ? theirs.fetcher(String(input), init) : chain()
      );
    // The SDK waits 12 seconds for the note.
    const wait = globalThis.setTimeout;
    jest.spyOn(globalThis, 'setTimeout').mockImplementation((run, ms) => wait(run, ms === 12_000 ? 0 : ms));
    jest.spyOn(console, 'log').mockReturnValue(undefined);
    const sponsorAddress = getAddress(SPONSOR);
    const walletClient = createWalletClient({
      account: sponsorAddress,
      chain: { ...sepolia, id: 999999999 },
      transport: http('http://chain.test')
    });
    const sdk = new EpochIntentSDK({ apiBaseUrl: BASE, walletClient });
    const intent = {
      isNative: false,
      sponsorAddress,
      taskTypeString: ORDER.witnessType,
      intentData: { ...ORDER.mandate, tokenOut: getAddress(USDC), recipient: sponsorAddress }
    };
    const quoteResult = await sdk.getIntentQuote(intent);
    await sdk.solveIntent({
      ...intent,
      quoteResult,
      collateralType: CollateralType.Miden,
      createMidenP2IDENote: async () => ({ success: true, noteId: NOTE_ID })
    });
    expect(theirs.bodies).toHaveLength(2);
    expect(ours.bodies).toEqual(theirs.bodies);
  });

  it.each([
    [`0x${'0'.repeat(3)}1${'2'.repeat(36)}`, '0'],
    [`0x${'0'.repeat(4)}1${'2'.repeat(35)}`, '1'],
    [`0x${'0'.repeat(17)}1${'2'.repeat(22)}`, 'e'],
    [`0x${'0'.repeat(18)}${'2'.repeat(22)}`, 'f'],
    [`0x${'0'.repeat(20)}${'2'.repeat(20)}`, 'f']
  ])('gives the allocator %s the flag %s', async (allocator, flag) => {
    const { client, bodies } = service({
      health: { ...HEALTH, compactLockScope: 1, allocatorAddresses: { '999999999': allocator } }
    });
    await client.submit(ORDER, NOTE_ID, NONCE);
    expect(JSON.parse(bodies[0] ?? '')).toMatchObject({
      compact: { lockTag: `0xc${flag}${allocator.slice(-22)}` }
    });
  });
});

it('each call has a time limit, follows no redirect, and sends no other header', async () => {
  const { client, inits } = service();
  await client.settings();
  await client.quote(ORDER);
  expect(inits).toHaveLength(4);
  for (const init of inits) {
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.redirect).toBe('manual');
  }
  expect(inits.at(-1)?.headers).toEqual({ 'Content-Type': 'application/json' });
});

it('stops a call at the time limit, also during the body', async () => {
  jest.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort());
  const fetcher: typeof fetch = async (_input, init) =>
    new Response(new ReadableStream({ start: controller => controller.error(init?.signal?.reason) }));
  const client = makeEpochClient(BASE, fetcher);
  await expect(client.settings()).resolves.toBeNull();
  await expect(client.look(ORDER, NOTE_ID, NONCE)).resolves.toBe('unavailable');
});

describe('settings', () => {
  it('gives the allocator and the smallest reclaim time', async () => {
    await expect(service().client.settings()).resolves.toEqual({
      allocatorId: '0xc8f8016eff9bbf516610db9b34751c',
      minReclaimBlocks: 1000
    });
  });

  it.each<[string, Reply]>([
    ...UNUSABLE,
    ['a different ID form', { ...RECIPIENT, midenP2IDRecipientAccountId: 'mtst1abc' }],
    ['no reclaim time', { midenP2IDRecipientAccountId: RECIPIENT.midenP2IDRecipientAccountId }],
    ['a negative reclaim time', { ...RECIPIENT, midenMinReclaimBlocks: -1 }]
  ])('gives null for %s', async (_name, recipient) => {
    await expect(service({ recipient }).client.settings()).resolves.toBeNull();
  });
});

describe('nonce', () => {
  it('gives the nonce as a decimal string', async () => {
    await expect(service().client.nonce(ORDER)).resolves.toBe(NONCE);
  });

  it.each<[string, Reply]>([
    ...UNUSABLE,
    ['a nonce of a different sponsor', { nonce: `0x${'22'.repeat(32)}` }],
    ['a short nonce', { nonce: SPONSOR }],
    ['a number', { nonce: 5 }]
  ])('gives null for %s', async (_name, nonce) => {
    await expect(service({ nonce }).client.nonce(ORDER)).resolves.toBeNull();
  });
});

describe('quote', () => {
  it.each<[string, Reply, string]>([
    ['an output above the minimum', quoteOf('1983021170599999999'), 'good'],
    ['an output equal to the minimum', quoteOf('1900000000000000000'), 'good'],
    ['an output below the minimum', quoteOf('1899999999999999999'), 'low'],
    ['an output field', { ...quoteOf('1'), tokenOut: '1900000000000000000' }, 'good'],
    ['no quote', NO_QUOTE, 'low'],
    ['an unknown faucet', { success: false, error: 'Miden faucet ID 0x could not be resolved' }, 'unavailable'],
    ['transactions for the user', { ...quoteOf('1983021170599999999'), resourceLockRequired: false }, 'unavailable'],
    ['no path', { ...quoteOf('1'), path: [] }, 'unavailable'],
    ['a path with a different shape', { ...quoteOf('1'), path: [[[null]]] }, 'unavailable'],
    ['an amount that is no number', quoteOf('1e30'), 'unavailable'],
    ...UNUSABLE.map(([name, reply]): [string, Reply, string] => [name, reply, 'unavailable'])
  ])('%s', async (_name, quote, expected) => {
    await expect(service({ quote }).client.quote(ORDER)).resolves.toBe(expected);
  });

  it.each<[string, Partial<typeof HEALTH> | null]>([
    ['is not healthy', { status: 'degraded' }],
    ['has a different Miden chain ID', { midenVirtualChainId: 1 }],
    ['has a bad scope', { compactLockScope: 2 }],
    ['has a bad reset period', { compactLockResetPeriod: 8 }],
    ['has no expiry', { compactExpirySeconds: 0 }],
    ['has a bad expiry buffer', { compactExpiryBufferSeconds: 0.5 }],
    ['has a bad arbiter', { arbiterAddresses: { '999999999': '0x1' } }],
    ['gives no answer', null]
  ])('sends no order when the service %s', async (_name, changes) => {
    const health = changes === null ? broken : { ...HEALTH, ...changes };
    const { client, bodies } = service({ health });
    await expect(client.quote(ORDER)).resolves.toBe('unavailable');
    await expect(client.submit(ORDER, NOTE_ID, NONCE)).resolves.toBe('unknown');
    expect(bodies).toEqual([]);
  });

  it('sends no order without a nonce', async () => {
    const { client, bodies } = service({ nonce: broken });
    await expect(client.quote(ORDER)).resolves.toBe('unavailable');
    expect(bodies).toEqual([]);
  });
});

describe('submit', () => {
  const REFUSAL = { success: false, error: 'Miden note recipient does not match' };

  const ACCEPTED = { hash: HASH, nonce: NONCE_HEX };
  const USED = answer(400, { error: 'Nonce has already been used' });

  // The records of Epoch have no order with this nonce.
  it.each<[string, Reply, string]>([
    ['a success', ACCEPTED, 'unknown'],
    ['an empty object', {}, 'unknown'],
    ['a hash and an error', { ...REFUSAL, hash: HASH }, 'unknown'],
    ['an error with status 200', REFUSAL, 'refused'],
    ['an error with status 400', answer(400, { error: 'Compact has expired' }), 'refused'],
    ['an error with status 422', answer(422, { error: 'Validation failed' }), 'refused'],
    ['an error with status 400 in the body', { ...REFUSAL, status: 400 }, 'refused'],
    ['an error with status 502 in the body', NO_QUOTE, 'unknown'],
    ['a used nonce', USED, 'unknown'],
    ['a used nonce in the code', { success: false, error: 'Failed', code: 'ALREADY_PROCESSED' }, 'unknown'],
    ['a note that is not there yet', { ...REFUSAL, code: 'MIDEN_NOTE_NOT_YET_VISIBLE' }, 'unknown'],
    ['a conflict', answer(409, { error: 'Failed' }), 'unknown'],
    ...UNUSABLE.map(([name, reply]): [string, Reply, string] => [name, reply, 'unknown'])
  ])('no record after %s', async (_name, submit, expected) => {
    await expect(service({ submit }).client.submit(ORDER, NOTE_ID, NONCE)).resolves.toBe(expected);
  });

  it.each<[string, Reply]>([
    ['a success', ACCEPTED],
    ['a refusal', REFUSAL],
    ['a used nonce', USED],
    ['status 500', answer(500, { error: 'x' })]
  ])('the records decide after %s', async (_name, submit) => {
    const result = (status: Reply) => service({ submit, status }).client.submit(ORDER, NOTE_ID, NONCE);
    await expect(result([ROW])).resolves.toBe('accepted');
    await expect(result([OTHER_ROW])).resolves.toBe('unknown');
    await expect(result([{ ...ROW, midenNoteId: null }])).resolves.toBe('unknown');
    await expect(result(broken)).resolves.toBe('unknown');
  });

  it('sets the note ID and a new expiry in each call, and keeps the nonce', async () => {
    const { client, bodies } = service();
    const clock = jest.spyOn(Date, 'now');
    for (const now of [NOW, NOW + 60_000]) {
      clock.mockReturnValue(now);
      await client.submit(ORDER, NOTE_ID, NONCE);
    }
    const compact = (now: number) => ({
      nonce: NONCE,
      expires: String(now / 1000 + 1260),
      mandate: { midenNoteId: NOTE_ID }
    });
    expect(bodies.map(body => JSON.parse(body))).toMatchObject([
      { compact: compact(NOW) },
      { compact: compact(NOW + 60_000) }
    ]);
  });
});

describe('look', () => {
  it.each<[string, Reply, string]>([
    ['a row', [ROW], 'present'],
    ['a paid row', [{ ...ROW, status: 'success' }], 'present'],
    ['an empty list', [], 'absent'],
    ['an object', { success: false, error: 'x' }, 'unavailable'],
    ['our note ID in uppercase', [{ ...ROW, midenNoteId: `0x${'BE'.repeat(32)}` }], 'present'],
    ['our row after a different row', [OTHER_ROW, ROW], 'present'],
    ['our row and a row with no note ID', [{}, ROW], 'present'],
    ['a different note ID', [OTHER_ROW], 'taken'],
    ['two different note IDs', [OTHER_ROW, OTHER_ROW], 'taken'],
    ['a different note ID and a row with no note ID', [OTHER_ROW, { status: 'pending' }], 'unavailable'],
    ['a row with no note ID', [{ status: 'pending' }], 'unavailable'],
    ['a short note ID', [{ ...ROW, midenNoteId: '0xbe' }], 'unavailable'],
    ['a null row', [null], 'unavailable'],
    ...UNUSABLE.map(([name, reply]): [string, Reply, string] => [name, reply, 'unavailable'])
  ])('%s', async (_name, status, expected) => {
    await expect(service({ status }).client.look(ORDER, NOTE_ID, NONCE)).resolves.toBe(expected);
  });
});

it('writes nothing to the console', async () => {
  const spies = [
    jest.spyOn(console, 'log'),
    jest.spyOn(console, 'warn'),
    jest.spyOn(console, 'error'),
    jest.spyOn(console, 'info')
  ];
  const { client } = service({ health: broken, recipient: broken, nonce: broken, status: broken });
  await client.settings();
  await client.quote(ORDER);
  await client.nonce(ORDER);
  await client.submit(ORDER, NOTE_ID, NONCE);
  await client.look(ORDER, NOTE_ID, NONCE);
  for (const spy of spies) expect(spy).not.toHaveBeenCalled();
});
