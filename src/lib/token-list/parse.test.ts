import { parseTokenList } from './parse';

// A visible transform would show if the parser normalized: the hook does, under the network active at render.
jest.mock('lib/miden/swap/tokens', () => ({ normalizedFaucetId: (id: string) => `norm:${id}` }));

const token = (overrides: Record<string, unknown> = {}) => ({
  network: 'testnet',
  faucetId: 'mtst1aaa',
  symbol: 'AAA',
  name: 'Token A',
  decimals: 8,
  ...overrides
});
const list = (tokens: unknown[], overrides: Record<string, unknown> = {}) => ({
  name: 'Miden Testnet Verified Tokens',
  timestamp: '2026-09-28T00:00:00.000Z',
  version: { major: 1, minor: 0, patch: 0 },
  tokens,
  ...overrides
});

it('returns the faucet ids of the requested network as the list spells them', () => {
  const doc = list([
    token(),
    token({ faucetId: 'mtst1bbb', symbol: 'BBB' }),
    token({ network: 'devnet', faucetId: 'mdev1ccc' })
  ]);
  expect(parseTokenList(doc, 'testnet')?.ids).toEqual(new Set(['mtst1aaa', 'mtst1bbb']));
});

it('reads only the network and faucet id, so a token without the fields nothing reads still counts', () => {
  const bare = { network: 'testnet', faucetId: 'mtst1bbb' };
  expect(parseTokenList(list([token(), bare]), 'testnet')?.ids).toEqual(new Set(['mtst1aaa', 'mtst1bbb']));
});

it('returns an empty set, not null, when no token is for the requested network', () => {
  expect(parseTokenList(list([token({ network: 'devnet' })]), 'testnet')?.ids).toEqual(new Set());
});

it.each([
  ['not an object', 'x'],
  ['null', null],
  ['tokens not an array', list([token()], { tokens: {} })]
])('rejects a document with %s', (_label, doc) => {
  expect(parseTokenList(doc, 'testnet')).toBeNull();
});

it.each([
  ['no faucetId', token({ faucetId: undefined })],
  ['an empty faucetId', token({ faucetId: '' })],
  ['no network', token({ network: undefined })]
])('rejects the whole document when one token has %s', (_label, bad) => {
  // A partial list would mark the dropped token's holders Unverified.
  expect(parseTokenList(list([token(), bad]), 'testnet')).toBeNull();
});

const logo = (faucetId: string, ext = 'png') =>
  `https://raw.githubusercontent.com/0xMiden/token-list/main/logos/${faucetId}/logo.${ext}`;

it('keeps the logo of each listed token on the requested network', () => {
  const doc = list([
    token({ logoURI: logo('mtst1aaa') }),
    token({ faucetId: 'mtst1bbb', logoURI: logo('mtst1bbb') }),
    token({ network: 'devnet', faucetId: 'mdev1ccc', logoURI: logo('mdev1ccc') })
  ]);
  expect(parseTokenList(doc, 'testnet')?.logos).toEqual(
    new Map([
      ['mtst1aaa', logo('mtst1aaa')],
      ['mtst1bbb', logo('mtst1bbb')]
    ])
  );
});

it.each([
  ['another host', 'https://example.com/0xMiden/token-list/main/logos/mtst1aaa/logo.png'],
  ['another token', logo('mtst1bbb')],
  ['another path', 'https://raw.githubusercontent.com/0xMiden/token-list/main/logos/mtst1aaa/x.png'],
  ['an encoded segment', 'https://raw.githubusercontent.com/0xMiden/token-list/main/logos/mtst1aaa%2F/logo.png'],
  ['another extension', logo('mtst1aaa', 'gif')],
  ['its own svg', logo('mtst1aaa', 'svg')],
  ['plain http', logo('mtst1aaa').replace('https:', 'http:')],
  ['a non-string', 42]
])('drops a logoURI on %s and keeps the token verified', (_case, logoURI) => {
  const doc = list([token({ logoURI }), token({ faucetId: 'mtst1bbb', logoURI: logo('mtst1bbb') })]);
  const parsed = parseTokenList(doc, 'testnet');
  expect(parsed?.logos).toEqual(new Map([['mtst1bbb', logo('mtst1bbb')]]));
  expect(parsed?.ids).toEqual(new Set(['mtst1aaa', 'mtst1bbb']));
});

it('yields no logos from a document one bad token rejects', () => {
  // The listed logo comes first, so a walk that collected it before meeting the bad token must still drop it.
  const doc = list([token({ faucetId: 'mtst1bbb', logoURI: logo('mtst1bbb') }), token({ network: undefined })]);
  expect(parseTokenList(doc, 'testnet')).toBeNull();
});

it('uses the full listed symbol and an explicit price asset override', () => {
  const doc = list([
    token({ symbol: 'IETH' }),
    token({ faucetId: 'mtst1bbb', symbol: 'IBTC', binanceAsset: 'BTC' }),
    token({ network: 'devnet', faucetId: 'mdev1ccc', symbol: 'ETH' })
  ]);
  expect(parseTokenList(doc, 'testnet')?.priceAssets).toEqual(
    new Map([
      ['mtst1aaa', 'IETH'],
      ['mtst1bbb', 'BTC']
    ])
  );
});

it.each(['', 'eth', ' ETH', 'ETH ', 'ETH/USDT', 'A'.repeat(21), 42, null])(
  'drops an invalid price override %p and keeps verification',
  binanceAsset => {
    const parsed = parseTokenList(list([token({ binanceAsset })]), 'testnet');
    expect(parsed?.priceAssets.size).toBe(0);
    expect(parsed?.ids).toEqual(new Set(['mtst1aaa']));
  }
);

it.each(['', 'eth', 'ETH/USDT', 42, null, undefined])('drops invalid symbol %p', symbol => {
  expect(parseTokenList(list([token({ symbol })]), 'testnet')?.priceAssets.size).toBe(0);
});

const coin = (faucetId: string, symbol: string) => token({ faucetId, symbol });
const basket = (constituents: unknown, extra: Record<string, unknown> = {}) =>
  token({ faucetId: 'mtst1bsk', symbol: 'BSK', basket: { constituents }, ...extra });

it('keeps a basket of listed, priced tokens, whatever their order in the list, and every decimals', () => {
  const parsed = parseTokenList(
    list([basket(['mtst1bbb', 'mtst1ccc']), coin('mtst1bbb', 'BBB'), coin('mtst1ccc', 'CCC')]),
    'testnet'
  );
  expect(parsed?.baskets).toEqual(new Map([['mtst1bsk', ['mtst1bbb', 'mtst1ccc']]]));
  expect(parsed?.decimals.get('mtst1bsk')).toBe(token({}).decimals);
});

it.each([
  ['no constituents', []],
  ['a constituent twice', ['mtst1bbb', 'mtst1bbb']],
  ['itself', ['mtst1bsk']],
  ['an unlisted token', ['mtst1zzz']],
  ['a non-string', [42]],
  ['no array', 'mtst1bbb']
])('drops a basket of %s and keeps the token verified and its price asset', (_case, constituents) => {
  const parsed = parseTokenList(list([basket(constituents), coin('mtst1bbb', 'BBB')]), 'testnet');
  expect(parsed?.baskets.size).toBe(0);
  expect(parsed?.priceAssets.get('mtst1bsk')).toBe('BSK');
  expect(parsed?.ids.has('mtst1bsk')).toBe(true);
});

it('keeps a basket of 12 listed, priced constituents and drops one of 13', () => {
  const ids = Array.from({ length: 13 }, (_, i) => `mtst1c${i}`);
  const coins = ids.map((id, i) => coin(id, `C${i}`));
  const twelve = parseTokenList(list([basket(ids.slice(0, 12)), ...coins]), 'testnet');
  const thirteen = parseTokenList(list([basket(ids), ...coins]), 'testnet');
  expect(twelve?.baskets.get('mtst1bsk')).toEqual(ids.slice(0, 12));
  expect(thirteen?.baskets.size).toBe(0);
  expect(thirteen?.priceAssets.get('mtst1bsk')).toBe('BSK');
});

it('drops a basket of a basket', () => {
  const inner = token({ faucetId: 'mtst1inn', symbol: 'INN', basket: { constituents: ['mtst1bbb'] } });
  const parsed = parseTokenList(list([basket(['mtst1inn']), inner, coin('mtst1bbb', 'BBB')]), 'testnet');
  expect(parsed?.baskets).toEqual(new Map([['mtst1inn', ['mtst1bbb']]]));
});

it('drops a basket whose constituent has no price asset or no decimals', () => {
  const noAsset = parseTokenList(list([basket(['mtst1bbb']), coin('mtst1bbb', 'bbb')]), 'testnet');
  const noDecimals = parseTokenList(
    list([basket(['mtst1bbb']), token({ faucetId: 'mtst1bbb', symbol: 'BBB', decimals: 1.5 })]),
    'testnet'
  );
  expect(noAsset?.baskets.size).toBe(0);
  expect(noDecimals?.baskets.size).toBe(0);
});

it('drops a basket that has no price asset itself', () => {
  const parsed = parseTokenList(list([basket(['mtst1bbb'], { symbol: 'bsk' }), coin('mtst1bbb', 'BBB')]), 'testnet');
  expect(parsed?.baskets.size).toBe(0);
  expect(parsed?.declaredBasketIds.has('mtst1bsk')).toBe(true);
});

it('records every non-nullish declared basket id even when dropped from usable baskets', () => {
  const parsed = parseTokenList(
    list([
      basket(['mtst1zzz']),
      token({ faucetId: 'mtst1bad', symbol: 'BAD', basket: 'malformed' }),
      token({ faucetId: 'mtst1nul', symbol: 'NUL', basket: null }),
      token({ faucetId: 'mtst1und', symbol: 'UND', basket: undefined }),
      coin('mtst1bbb', 'BBB')
    ]),
    'testnet'
  );
  expect(parsed?.baskets.size).toBe(0);
  expect(parsed?.declaredBasketIds).toEqual(new Set(['mtst1bsk', 'mtst1bad']));
});

it("keeps each token's symbol as the list writes it", () => {
  const parsed = parseTokenList(
    list([token({ symbol: 'wBTC.e' }), token({ faucetId: 'mtst1bbb', symbol: 'bad symbol' })]),
    'testnet'
  );
  expect(parsed?.symbols).toEqual(new Map([['mtst1aaa', 'wBTC.e']]));
});
