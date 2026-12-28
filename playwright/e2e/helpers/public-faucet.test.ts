/**
 * @jest-environment node
 */
import { createHash, randomBytes } from 'crypto';

import { isInfrastructureFailure } from './dapp-cells';
import {
  mintFromPublicFaucet,
  optionalPublicFaucetGrant,
  PublicFaucetError,
  publicFaucetAccountId,
  solvePow
} from './public-faucet';

const NOTE_ID = '0x' + '01'.repeat(32);

function hashBelowTarget(challengeHex: string, nonce: number, target: bigint): boolean {
  const nonceBytes = Buffer.alloc(8);
  nonceBytes.writeBigUInt64BE(BigInt(nonce));
  const digest = createHash('sha256')
    .update(Buffer.concat([Buffer.from(challengeHex, 'hex'), nonceBytes]))
    .digest();
  return digest.readBigUInt64BE(0) < target;
}

describe('solvePow', () => {
  it('returns a nonce whose hash is below the target', async () => {
    const challenge = randomBytes(32).toString('hex');
    const target = 1n << 52n; // about 4,096 expected hashes

    const nonce = await solvePow(challenge, target);

    expect(hashBelowTarget(challenge, nonce, target)).toBe(true);
  });

  it('accepts a 0x-prefixed challenge', async () => {
    const challenge = randomBytes(32).toString('hex');
    const target = 1n << 60n;

    const nonce = await solvePow(`0x${challenge}`, target);

    expect(hashBelowTarget(challenge, nonce, target)).toBe(true);
  });

  it('gives up on an unsatisfiable target once its deadline passes', async () => {
    await expect(solvePow(randomBytes(32).toString('hex'), 0n, 50)).rejects.toThrow(
      'Public faucet PoW unsolved within 50ms (target=0)'
    );
  });

  it('lets a due timer run before it gives up, however slow its first slice is', async () => {
    let timerRan = false;
    setTimeout(() => {
      timerRan = true;
    }, 0);

    // A deadline of 0 has passed by the end of the first slice, so only the yield between slices can let the
    // timer run before the rejection.
    await expect(solvePow(randomBytes(32).toString('hex'), 0n, 0)).rejects.toThrow('unsolved');
    expect(timerRan).toBe(true);
  });
});

describe('mintFromPublicFaucet', () => {
  const BASE = 'https://faucet.example';
  const ACCOUNT = 'mtst1example';
  // Any hash is below 2^63 half the time, so each proof-of-work resolves in a few hashes.
  const EASY_TARGET = 2 ** 63;

  let fetchSpy: jest.SpyInstance | undefined;

  afterEach(() => {
    fetchSpy?.mockRestore();
    fetchSpy = undefined;
  });

  /** A response, or one built from the request's signal. */
  type Reply = Response | ((signal: AbortSignal | undefined) => Response);

  function reply(status: number, body: unknown): Response {
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  }

  /** A body read that settles only when the request's signal aborts, as a stalled stream does. */
  function stalledBody(signal: AbortSignal | undefined): Promise<never> {
    return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
  }

  /** Answers with `status`, and a body that never arrives. */
  function stalledReply(status: number): Reply {
    return signal =>
      Object.assign(new Response(null, { status }), {
        json: () => stalledBody(signal),
        text: () => stalledBody(signal)
      });
  }

  /** Answers each request with the next response in order and records every requested URL. */
  function serve(responses: Reply[]): string[] {
    const urls: string[] = [];
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      urls.push(String(input));
      const next = responses.shift();
      if (!next) throw new Error(`unexpected request ${String(input)}`);
      return typeof next === 'function' ? next(init?.signal ?? undefined) : next;
    });
    return urls;
  }

  function track(promise: Promise<unknown>) {
    const state: { outcome: unknown } = { outcome: 'pending' };
    void promise.then(
      value => {
        state.outcome = value;
      },
      (error: unknown) => {
        state.outcome = error;
      }
    );
    return state;
  }

  it.each([
    ['Testnet', 10_000],
    ['Devnet', 100_000_000]
  ])('uses the %s advertised base grant when amount is omitted', async (_network, baseAmount) => {
    const urls = serve([
      reply(200, { base_amount: baseAmount }),
      reply(200, { challenge: 'aa', target: EASY_TARGET }),
      reply(200, { tx_id: '0xtx', note_id: NOTE_ID })
    ]);
    await expect(mintFromPublicFaucet(BASE, ACCOUNT)).resolves.toEqual({ noteId: NOTE_ID });
    expect(urls[0]).toBe(`${BASE}/get_metadata`);
    expect(new URL(urls[1]!).searchParams.get('amount')).toBe(String(baseAmount));
    expect(new URL(urls[2]!).searchParams.get('asset_amount')).toBe(String(baseAmount));
  });

  it.each([
    null,
    {},
    { base_amount: '10000' },
    { base_amount: 0 },
    { base_amount: -1 },
    { base_amount: 1.5 },
    { base_amount: Number.MAX_SAFE_INTEGER + 1 }
  ])('rejects malformed grant metadata %p before asking for a challenge', async metadata => {
    const urls = serve([reply(200, metadata)]);
    await expect(mintFromPublicFaucet(BASE, ACCOUNT)).rejects.toThrow('base_amount must be a positive safe integer');
    expect(urls).toEqual([`${BASE}/get_metadata`]);
  });

  it('sends no is_private_note, which faucet 0.17.0 removed', async () => {
    const urls = serve([reply(200, { challenge: 'aa', target: EASY_TARGET }), reply(200, { note_id: NOTE_ID })]);
    await mintFromPublicFaucet(BASE, ACCOUNT, 1n, 0);
    expect(new URL(urls[1]!).searchParams.has('is_private_note')).toBe(false);
  });

  it('retains one advertised amount across server and rate-limit retries', async () => {
    const urls = serve([
      reply(200, { base_amount: 10_000 }),
      reply(200, { challenge: 'aa', target: EASY_TARGET }),
      reply(503, 'Unavailable'),
      reply(429, 'Account is rate limited for 1 more seconds.'),
      reply(200, { challenge: 'bb', target: EASY_TARGET }),
      reply(200, { tx_id: '0xtx', note_id: NOTE_ID })
    ]);
    const waits: number[] = [];
    await expect(
      mintFromPublicFaucet(BASE, ACCOUNT, undefined, 0, async ms => {
        waits.push(ms);
      })
    ).resolves.toEqual({ noteId: NOTE_ID });
    expect(urls.filter(url => url.endsWith('/get_metadata'))).toHaveLength(1);
    expect(urls.filter(url => url.includes('/pow?')).map(url => new URL(url).searchParams.get('amount'))).toEqual([
      '10000',
      '10000',
      '10000'
    ]);
    expect(
      urls.filter(url => url.includes('/get_tokens?')).map(url => new URL(url).searchParams.get('asset_amount'))
    ).toEqual(['10000', '10000']);
    expect(waits).toEqual([0, 2_000]);
  });

  it('retries a temporary metadata failure before selecting the grant', async () => {
    const urls = serve([
      reply(503, 'Unavailable'),
      reply(200, { base_amount: 10_000 }),
      reply(200, { challenge: 'aa', target: EASY_TARGET }),
      reply(200, { tx_id: '0xtx', note_id: NOTE_ID })
    ]);
    await expect(mintFromPublicFaucet(BASE, ACCOUNT, undefined, 0)).resolves.toEqual({ noteId: NOTE_ID });
    expect(urls.slice(0, 2)).toEqual([`${BASE}/get_metadata`, `${BASE}/get_metadata`]);
    expect(new URL(urls[2]!).searchParams.get('amount')).toBe('10000');
  });

  it('reports a rejected metadata request without requesting tokens', async () => {
    const urls = serve([reply(403, 'Forbidden')]);
    await expect(mintFromPublicFaucet(BASE, ACCOUNT)).rejects.toThrow(
      'Public faucet metadata request failed (403): Forbidden'
    );
    expect(urls).toEqual([`${BASE}/get_metadata`]);
  });

  it('retries a 5xx grant from a fresh challenge', async () => {
    const urls = serve([
      reply(200, { challenge: 'aa', target: EASY_TARGET }),
      reply(500, 'Internal error.'),
      reply(200, { challenge: 'bb', target: EASY_TARGET }),
      reply(200, { tx_id: '0xtx', note_id: NOTE_ID })
    ]);

    await expect(mintFromPublicFaucet(BASE, ACCOUNT, 1n, 0)).resolves.toEqual({ noteId: NOTE_ID });

    expect(urls.filter(url => url.includes('/pow?'))).toHaveLength(2);
    expect(urls[3]).toContain('challenge=bb');
  });

  it('retries an expired challenge 400 from a fresh challenge and succeeds', async () => {
    const urls = serve([
      reply(200, { challenge: 'aa', target: EASY_TARGET }),
      reply(400, 'challenge timestamp expired'),
      reply(200, { challenge: 'bb', target: EASY_TARGET }),
      reply(200, { tx_id: '0xtx', note_id: NOTE_ID })
    ]);

    await expect(mintFromPublicFaucet(BASE, ACCOUNT, 1n, 0)).resolves.toEqual({ noteId: NOTE_ID });

    expect(urls.filter(url => url.includes('/pow?'))).toHaveLength(2);
    expect(urls[3]).toContain('challenge=bb');
  });

  it('gives up after three expired challenge 400 attempts as PublicFaucetError', async () => {
    const urls = serve([
      reply(200, { challenge: 'aa', target: EASY_TARGET }),
      reply(400, 'challenge timestamp expired'),
      reply(200, { challenge: 'bb', target: EASY_TARGET }),
      reply(400, 'challenge timestamp expired'),
      reply(200, { challenge: 'cc', target: EASY_TARGET }),
      reply(400, 'challenge timestamp expired')
    ]);

    const error = await mintFromPublicFaucet(BASE, ACCOUNT, 1n, 0).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PublicFaucetError);
    expect(error).toMatchObject({
      message: 'Public faucet mint failed (400): challenge timestamp expired'
    });
    expect(isInfrastructureFailure(error)).toBe(true);
    expect(urls).toHaveLength(6);
  });

  it('fails fast on attempt 1 for a non-cap, non-expired-challenge 400 from mint', async () => {
    const urls = serve([reply(200, { challenge: 'aa', target: EASY_TARGET }), reply(400, 'Invalid nonce')]);

    await expect(mintFromPublicFaucet(BASE, ACCOUNT, 1n, 0)).rejects.toThrow(
      'Public faucet mint failed (400): Invalid nonce'
    );
    expect(urls).toHaveLength(2);
  });

  it('uses a 25s default PoW solve deadline below the faucet 30s challenge TTL', async () => {
    const nowSpy = jest.spyOn(Date, 'now');
    nowSpy.mockReturnValueOnce(0).mockReturnValueOnce(24_999).mockReturnValueOnce(25_000).mockReturnValue(30_001);
    try {
      await expect(solvePow(randomBytes(32).toString('hex'), 0n)).rejects.toThrow(
        'Public faucet PoW unsolved within 25000ms (target=0)'
      );
      expect(nowSpy).toHaveBeenCalledTimes(3);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('reports expired challenge 400 as unavailable in optionalPublicFaucetGrant without retrying', async () => {
    const urls = serve([
      reply(200, { challenge: 'aa', target: EASY_TARGET }),
      reply(400, 'challenge timestamp expired')
    ]);

    await expect(optionalPublicFaucetGrant(BASE, ACCOUNT, 1n, new AbortController().signal)).resolves.toEqual({
      kind: 'unavailable',
      reason: 'Public faucet mint failed (400): challenge timestamp expired'
    });
    expect(urls).toHaveLength(2);
  });

  it('fails fast on attempt 1 when /pow returns expired challenge 400', async () => {
    const urls = serve([reply(400, 'challenge timestamp expired')]);

    await expect(mintFromPublicFaucet(BASE, ACCOUNT, 1n, 0)).rejects.toThrow(
      'Public faucet PoW request failed (400): challenge timestamp expired'
    );
    expect(urls).toHaveLength(1);
  });

  it('rejects optionalPublicFaucetGrant when /pow returns expired challenge 400', async () => {
    const urls = serve([reply(400, 'challenge timestamp expired')]);

    await expect(optionalPublicFaucetGrant(BASE, ACCOUNT, 1n, new AbortController().signal)).rejects.toThrow(
      'Public faucet PoW request failed (400): challenge timestamp expired'
    );
    expect(urls).toHaveLength(1);
  });

  it('fails fast on attempt 1 when /get_metadata returns expired challenge 400', async () => {
    const urls = serve([reply(400, 'challenge timestamp expired')]);

    await expect(mintFromPublicFaucet(BASE, ACCOUNT, undefined, 0)).rejects.toThrow(
      'Public faucet metadata request failed (400): challenge timestamp expired'
    );
    expect(urls).toHaveLength(1);
  });

  it('fails at once on a 4xx', async () => {
    const urls = serve([reply(404, '404 page not found')]);

    await expect(mintFromPublicFaucet(BASE, ACCOUNT, 1n, 0)).rejects.toThrow(
      'Public faucet PoW request failed (404): 404 page not found'
    );
    expect(urls).toHaveLength(1);
  });

  it('gives up after three 5xx attempts and reports the last failure', async () => {
    const urls = serve([
      reply(200, { challenge: 'aa', target: EASY_TARGET }),
      reply(502, 'Bad Gateway'),
      reply(200, { challenge: 'bb', target: EASY_TARGET }),
      reply(502, 'Bad Gateway'),
      reply(200, { challenge: 'cc', target: EASY_TARGET }),
      reply(502, 'Bad Gateway')
    ]);

    await expect(mintFromPublicFaucet(BASE, ACCOUNT, 1n, 0)).rejects.toThrow(
      'Public faucet mint failed (502): Bad Gateway'
    );
    expect(urls).toHaveLength(6);
  });

  // A target of 0 is unsatisfiable, so with a 50 ms deadline that solve runs out of time.
  it('retries a grant from a fresh challenge when its proof of work runs out of time', async () => {
    const urls = serve([
      reply(200, { challenge: 'aa', target: 0 }),
      reply(200, { challenge: 'bb', target: EASY_TARGET }),
      reply(200, { tx_id: '0xtx', note_id: NOTE_ID })
    ]);
    const waits: number[] = [];

    await expect(
      mintFromPublicFaucet(
        BASE,
        ACCOUNT,
        1n,
        1_000,
        async ms => {
          waits.push(ms);
        },
        50
      )
    ).resolves.toEqual({ noteId: NOTE_ID });

    expect(urls).toHaveLength(3);
    expect(urls[2]).toContain('challenge=bb');
    expect(waits).toEqual([1_000]);
  });

  it('gives up after three proofs of work run out of time and names the cause', async () => {
    const urls = serve(['aa', 'bb', 'cc'].map(challenge => reply(200, { challenge, target: 0 })));
    const waits: number[] = [];

    const error = await mintFromPublicFaucet(
      BASE,
      ACCOUNT,
      1n,
      1_000,
      async ms => {
        waits.push(ms);
      },
      50
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PublicFaucetError);
    expect(error).toMatchObject({
      message: expect.stringContaining('Public faucet PoW unsolved within 50ms (target=0)')
    });
    expect(isInfrastructureFailure(error)).toBe(true);
    expect(urls.filter(url => url.includes('/pow?'))).toHaveLength(3);
    expect(urls).toHaveLength(3);
    expect(waits).toEqual([1_000, 2_000]);
  });

  it('waits out a 429 for as long as the faucet asks, then retries from a fresh challenge', async () => {
    const urls = serve([
      reply(200, { challenge: 'aa', target: EASY_TARGET }),
      reply(429, 'Account is rate limited for 25 more seconds.'),
      reply(200, { challenge: 'bb', target: EASY_TARGET }),
      reply(200, { tx_id: '0xtx', note_id: NOTE_ID })
    ]);
    const waits: number[] = [];

    await expect(
      mintFromPublicFaucet(BASE, ACCOUNT, 1n, 0, async ms => {
        waits.push(ms);
      })
    ).resolves.toEqual({ noteId: NOTE_ID });

    expect(waits).toEqual([26_000]);
    expect(urls[3]).toContain('challenge=bb');
  });

  it('does not count 429s against the 5xx attempts', async () => {
    const limited = () => reply(429, 'Account is rate limited for 1 more seconds.');
    serve([
      reply(200, { challenge: 'aa', target: EASY_TARGET }),
      reply(502, 'Bad Gateway'),
      reply(200, { challenge: 'bb', target: EASY_TARGET }),
      limited(),
      reply(200, { challenge: 'cc', target: EASY_TARGET }),
      limited(),
      reply(200, { challenge: 'dd', target: EASY_TARGET }),
      reply(502, 'Bad Gateway'),
      reply(200, { challenge: 'ee', target: EASY_TARGET }),
      reply(200, { tx_id: '0xtx', note_id: NOTE_ID })
    ]);

    await expect(mintFromPublicFaucet(BASE, ACCOUNT, 1n, 0, async () => {})).resolves.toEqual({ noteId: NOTE_ID });
  });

  it('gives up with the 429 once waiting would exceed its budget', async () => {
    const responses: Response[] = [];
    for (let i = 0; i < 8; i++) {
      responses.push(reply(200, { challenge: `c${i}`, target: EASY_TARGET }));
      responses.push(reply(429, 'Account is rate limited for 59 more seconds.'));
    }
    serve(responses);
    const waits: number[] = [];

    await expect(
      mintFromPublicFaucet(BASE, ACCOUNT, 1n, 0, async ms => {
        waits.push(ms);
      })
    ).rejects.toThrow('Public faucet mint failed (429): Account is rate limited for 59 more seconds.');
    expect(waits).toEqual([60_000, 60_000, 60_000]);
  });

  describe('the amount it asks for, and one more ask at a lower cap the faucet names', () => {
    // Faucet 0.17.1 (testnet) offers token amounts and checks the cap at /pow; 0.17.0 (devnet) does neither.
    const TESTNET_METADATA = { version: '0.17.1', decimals: 6, base_amount: 100_000_000, token_amounts: [1, 10, 100] };
    const DEVNET_METADATA = { version: '0.17.0', decimals: 6, base_amount: 100_000_000 };
    const overCap = (requested: bigint, cap: bigint) =>
      `requested amount ${requested} exceeds the maximum claimable amount of ${cap}`;
    const challenge = (hex: string) => reply(200, { challenge: hex, target: EASY_TARGET });
    const minted = () => reply(200, { note_id: NOTE_ID });
    const asked = (urls: string[], path: '/pow' | '/get_tokens') =>
      urls
        .map(url => new URL(url))
        .filter(url => url.pathname === path)
        .map(url => url.searchParams.get(path === '/pow' ? 'amount' : 'asset_amount'));

    it('asks for the largest token amount the faucet offers, in base units', async () => {
      const urls = serve([reply(200, { ...TESTNET_METADATA, token_amounts: [1, 10] }), challenge('aa'), minted()]);

      await expect(mintFromPublicFaucet(BASE, ACCOUNT)).resolves.toStrictEqual({ noteId: NOTE_ID });

      expect(asked(urls, '/pow')).toEqual(['10000000']);
      expect(asked(urls, '/get_tokens')).toEqual(['10000000']);
    });

    it('asks for an offered token amount when base_amount is malformed', async () => {
      const urls = serve([
        reply(200, { decimals: 6, base_amount: 'x', token_amounts: [5] }),
        challenge('aa'),
        minted()
      ]);

      await mintFromPublicFaucet(BASE, ACCOUNT);

      expect(asked(urls, '/pow')).toEqual(['5000000']);
    });

    it('asks once more at the cap a challenge refusal names, from a fresh challenge (testnet)', async () => {
      const urls = serve([
        reply(200, TESTNET_METADATA),
        reply(400, overCap(100_000_000n, 10_000_000n)),
        challenge('bb'),
        minted()
      ]);

      await expect(mintFromPublicFaucet(BASE, ACCOUNT)).resolves.toStrictEqual({ noteId: NOTE_ID });

      expect(asked(urls, '/pow')).toEqual(['100000000', '10000000']);
      expect(asked(urls, '/get_tokens')).toEqual(['10000000']);
      expect(urls.filter(url => url.endsWith('/get_metadata'))).toHaveLength(1);
    });

    it('asks once more at the cap a mint refusal names, solving a new challenge (devnet)', async () => {
      const urls = serve([
        reply(200, DEVNET_METADATA),
        challenge('aa'),
        reply(400, overCap(100_000_000n, 10_000_000n)),
        challenge('bb'),
        minted()
      ]);

      await expect(mintFromPublicFaucet(BASE, ACCOUNT)).resolves.toStrictEqual({ noteId: NOTE_ID });

      expect(asked(urls, '/pow')).toEqual(['100000000', '10000000']);
      expect(asked(urls, '/get_tokens')).toEqual(['100000000', '10000000']);
      expect(urls[4]).toContain('challenge=bb');
    });

    it('asks at most twice, whatever the second refusal names', async () => {
      const second = overCap(10_000_000n, 1_000_000n);
      const urls = serve([
        reply(200, TESTNET_METADATA),
        reply(400, overCap(100_000_000n, 10_000_000n)),
        reply(400, second)
      ]);

      const error = await mintFromPublicFaucet(BASE, ACCOUNT).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(PublicFaucetError);
      expect(error).toMatchObject({ message: `Public faucet PoW request failed (400): ${second}` });
      expect(asked(urls, '/pow')).toEqual(['100000000', '10000000']);
    });

    it.each([
      ['the cap equals the request', overCap(100_000_000n, 100_000_000n)],
      ['the cap is above the request', overCap(100_000_000n, 1_000_000_000n)],
      ['the cap is zero', overCap(100_000_000n, 0n)],
      ['the refusal names no cap', 'requested amount 100000000 exceeds the maximum claimable amount'],
      ['the refusal is about something else', 'Please enter a valid recipient address']
    ])('asks only once when %s', async (_case, detail) => {
      const urls = serve([reply(200, TESTNET_METADATA), reply(400, detail)]);

      await expect(mintFromPublicFaucet(BASE, ACCOUNT)).rejects.toThrow(
        `Public faucet PoW request failed (400): ${detail}`
      );

      expect(asked(urls, '/pow')).toEqual(['100000000']);
    });

    it('asks only once for an amount the caller chose', async () => {
      const urls = serve([reply(400, overCap(100_000_000n, 10_000_000n))]);

      await expect(mintFromPublicFaucet(BASE, ACCOUNT, 100_000_000n, 0)).rejects.toThrow(
        `Public faucet PoW request failed (400): ${overCap(100_000_000n, 10_000_000n)}`
      );

      expect(urls).toHaveLength(1);
      expect(asked(urls, '/pow')).toEqual(['100000000']);
    });

    it('keeps counting 5xx attempts across the ask at the cap', async () => {
      const urls = serve([
        reply(200, TESTNET_METADATA),
        challenge('aa'),
        reply(502, 'Bad Gateway'),
        reply(400, overCap(100_000_000n, 10_000_000n)),
        challenge('bb'),
        reply(502, 'Bad Gateway'),
        challenge('cc'),
        reply(502, 'Bad Gateway')
      ]);

      await expect(mintFromPublicFaucet(BASE, ACCOUNT, undefined, 0)).rejects.toThrow(
        'Public faucet mint failed (502): Bad Gateway'
      );

      expect(asked(urls, '/get_tokens')).toEqual(['100000000', '10000000', '10000000']);
    });

    it('keeps one 429 budget across the ask at the cap', async () => {
      const limited = () => reply(429, 'Account is rate limited for 59 more seconds.');
      serve([
        reply(200, TESTNET_METADATA),
        challenge('aa'),
        limited(),
        challenge('bb'),
        limited(),
        reply(400, overCap(100_000_000n, 10_000_000n)),
        challenge('cc'),
        limited(),
        challenge('dd'),
        limited()
      ]);
      const waits: number[] = [];

      await expect(
        mintFromPublicFaucet(BASE, ACCOUNT, undefined, 0, async ms => {
          waits.push(ms);
        })
      ).rejects.toThrow('Public faucet mint failed (429): Account is rate limited for 59 more seconds.');

      expect(waits).toEqual([60_000, 60_000, 60_000]);
    });

    it('waits one second over the seconds a rate limit names, even when it names none left', async () => {
      serve([
        reply(200, TESTNET_METADATA),
        challenge('aa'),
        reply(429, 'Account is rate limited for 0 more seconds.'),
        challenge('bb'),
        minted()
      ]);
      const waits: number[] = [];

      await mintFromPublicFaucet(BASE, ACCOUNT, undefined, 0, async ms => {
        waits.push(ms);
      });

      expect(waits).toEqual([1000]);
    });
  });

  describe('names the faucet in every failure, so a dApp journey classifies it as infrastructure', () => {
    const failureOf = (grant: Promise<unknown>): Promise<unknown> =>
      grant.then(
        () => undefined,
        (error: unknown) => error
      );

    it('when the request never reaches the faucet', async () => {
      const cause = new TypeError('fetch failed');
      fetchSpy = jest.spyOn(global, 'fetch').mockRejectedValue(cause);
      const error = await failureOf(mintFromPublicFaucet(BASE, ACCOUNT, 1n, 0));
      expect(error).toBeInstanceOf(PublicFaucetError);
      expect(error).toMatchObject({ message: 'Public faucet grant failed: TypeError: fetch failed', cause });
      expect(isInfrastructureFailure(error)).toBe(true);
    });

    it('when the advertised grant is malformed', async () => {
      serve([reply(200, { base_amount: 0 })]);
      const error = await failureOf(mintFromPublicFaucet(BASE, ACCOUNT));
      expect(error).toBeInstanceOf(PublicFaucetError);
      expect(error).toMatchObject({
        message: 'Public faucet grant failed: Error: Faucet metadata base_amount must be a positive safe integer'
      });
      expect(isInfrastructureFailure(error)).toBe(true);
    });

    it('when every 5xx attempt fails', async () => {
      serve(
        Array.from({ length: 3 }, (_, i) => [
          reply(200, { challenge: `c${i}`, target: EASY_TARGET }),
          reply(502, 'Bad Gateway')
        ]).flat()
      );
      const error = await failureOf(mintFromPublicFaucet(BASE, ACCOUNT, 1n, 0));
      expect(error).toBeInstanceOf(PublicFaucetError);
      expect(error).toMatchObject({ message: 'Public faucet mint failed (502): Bad Gateway' });
      expect(isInfrastructureFailure(error)).toBe(true);
    });
  });

  describe('publicFaucetAccountId', () => {
    it('reads the account the faucet sends its grants from out of its metadata', async () => {
      const urls = serve([reply(200, { id: 'mtst1faucet', base_amount: 100 })]);
      await expect(publicFaucetAccountId(BASE)).resolves.toBe('mtst1faucet');
      expect(urls).toEqual([`${BASE}/get_metadata`]);
    });

    it('asks again after a 5xx', async () => {
      serve([reply(503, 'Unavailable'), reply(200, { id: 'mtst1faucet' })]);
      await expect(publicFaucetAccountId(BASE, 0)).resolves.toBe('mtst1faucet');
    });

    it.each([{ base_amount: 100 }, { id: '' }, { id: 7 }])(
      'names the faucet when its metadata %p names no account, so a journey calls it infrastructure',
      async metadata => {
        serve([reply(200, metadata)]);
        const error = await publicFaucetAccountId(BASE).catch((failure: unknown) => failure);
        expect(error).toBeInstanceOf(PublicFaucetError);
        expect(error).toMatchObject({ message: 'Public faucet metadata names no account id' });
        expect(isInfrastructureFailure(error)).toBe(true);
      }
    );
  });

  describe('with a body that stalls', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('bounds a stalled metadata body before requesting a challenge', async () => {
      const urls = serve([stalledReply(200)]);
      const grant = track(mintFromPublicFaucet(BASE, ACCOUNT));
      await jest.advanceTimersByTimeAsync(14_999);
      expect(grant.outcome).toBe('pending');
      await jest.advanceTimersByTimeAsync(1);
      expect(grant.outcome).toBeInstanceOf(PublicFaucetError);
      expect((grant.outcome as Error).cause).toMatchObject({
        name: 'TimeoutError',
        message: 'Request timed out after 15000 ms'
      });
      expect(urls).toEqual([`${BASE}/get_metadata`]);
    });

    it('ends the request at the 15 s bound, which runs through the body read', async () => {
      serve([stalledReply(200)]);

      const grant = track(mintFromPublicFaucet(BASE, ACCOUNT, 1n, 0));
      await jest.advanceTimersByTimeAsync(14_999);
      expect(grant.outcome).toBe('pending');
      await jest.advanceTimersByTimeAsync(1);

      expect(grant.outcome).toBeInstanceOf(PublicFaucetError);
      expect(grant.outcome).toMatchObject({
        message: 'Public faucet grant failed: TimeoutError: Request timed out after 15000 ms'
      });
      expect((grant.outcome as Error).cause).toMatchObject({
        name: 'TimeoutError',
        message: 'Request timed out after 15000 ms'
      });
      expect(isInfrastructureFailure(grant.outcome)).toBe(true);
    });

    it('still retries a 5xx whose body stalls, from a fresh challenge', async () => {
      const urls = serve([
        reply(200, { challenge: 'aa', target: EASY_TARGET }),
        stalledReply(503),
        reply(200, { challenge: 'bb', target: EASY_TARGET }),
        reply(200, { tx_id: '0xtx', note_id: NOTE_ID })
      ]);

      const grant = track(mintFromPublicFaucet(BASE, ACCOUNT, 1n, 0));
      await jest.advanceTimersByTimeAsync(14_999);
      expect(grant.outcome).toBe('pending');
      expect(urls).toHaveLength(2);
      // The bound ends the body at 15 000 ms; the retry's 0 ms delay runs as a 1 ms timer after it.
      await jest.advanceTimersByTimeAsync(100);

      expect(grant.outcome).toEqual({ noteId: NOTE_ID });
      expect(urls).toHaveLength(4);
      expect(urls[3]).toContain('challenge=bb');
    });
  });
});

describe('public faucet receipt validation', () => {
  const prior = global.fetch;
  afterEach(() => {
    global.fetch = prior;
  });
  it.each([null, {}, { note_id: '' }, { note_id: 'not-a-note' }])(
    'rejects an invalid successful mint response %p',
    async receipt => {
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({ ok: true, json: async () => ({ challenge: '00', target: Number.MAX_SAFE_INTEGER }) })
        .mockResolvedValueOnce({ ok: true, json: async () => receipt });
      await expect(mintFromPublicFaucet('https://faucet.invalid', 'target', 1n)).rejects.toThrow('invalid note ID');
      expect(global.fetch).toHaveBeenCalledTimes(2);
    }
  );
});

it('accepts the released faucet response containing only the queued note ID', async () => {
  const prior = global.fetch;
  try {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ challenge: '00', target: Number.MAX_SAFE_INTEGER }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ note_id: NOTE_ID }) });
    await expect(mintFromPublicFaucet('https://faucet.invalid', 'target', 1n)).resolves.toStrictEqual({
      noteId: NOTE_ID
    });
  } finally {
    global.fetch = prior;
  }
});
