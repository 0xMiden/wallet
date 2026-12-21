import { midenAccountHexToXReserveRecipient, midenAccountRefToXReserveRecipient } from './recipient';

jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: () =>
    jest
      .requireActual<typeof import('lib/remote-config/testing/fixture')>('lib/remote-config/testing/fixture')
      .testBridgeSnapshot()
}));

// Vectors from the USDCx bridging guide (2026-09-22), computed with the faucet's
// `EthEmbeddedAccountId::to_bytes32`. The third one is the example shared with
// Circle in the SDK examples.
describe('midenAccountHexToXReserveRecipient', () => {
  it.each([
    ['0xb64e1827414584510723cad8e145a4', '0x00000000000000000000000000000000b64e1827414584510723cad8e145a400'],
    ['0x179f749ee2329e317d96fe3ed5aaf9', '0x00000000000000000000000000000000179f749ee2329e317d96fe3ed5aaf900'],
    ['0x8110548cc41852010140bd1325ff08', '0x000000000000000000000000000000008110548cc41852010140bd1325ff0800']
  ])('encodes %s', (hexId, expected) => {
    expect(midenAccountHexToXReserveRecipient(hexId)).toBe(expected);
  });

  it('lowercases an uppercase id', () => {
    expect(midenAccountHexToXReserveRecipient('0xB64E1827414584510723CAD8E145A4')).toBe(
      '0x00000000000000000000000000000000b64e1827414584510723cad8e145a400'
    );
  });

  it.each([
    ['a bech32 id', 'mtst1azmyuxp8g9zcg5g8y09d3c295s3n6fl4'],
    ['29 hex chars', '0xb64e1827414584510723cad8e145a'],
    ['31 hex chars', '0xb64e1827414584510723cad8e145a40'],
    ['non-hex', '0xb64e1827414584510723cad8e145zz'],
    ['no 0x prefix', 'b64e1827414584510723cad8e145a4'],
    ['empty', '']
  ])('rejects %s', (_label, input) => {
    expect(() => midenAccountHexToXReserveRecipient(input)).toThrow('Invalid Miden account id');
  });
});

describe('midenAccountRefToXReserveRecipient', () => {
  const EXPECTED_RECIPIENT = '0x000000000000000000000000000000008da911727d5b53916f2c221c00c09100';

  it.each([
    ['raw 0x hex id', '0x8da911727d5b53916f2c221c00c091'],
    ['uppercase 0X hex id with tag', '0X8DA911727D5B53916F2C221C00C091_qr7qqq9wr6w'],
    ['mainnet bare bech32m', 'mm1azx6jytj04d48yt09s3pcqxqjy2e9g5p'],
    ['mainnet composite bech32m', 'mm1azx6jytj04d48yt09s3pcqxqjy2e9g5p_qr7qqq9wr6w'],
    ['testnet bare bech32m', 'mtst1azx6jytj04d48yt09s3pcqxqjyal7kas'],
    ['testnet composite bech32m', 'mtst1azx6jytj04d48yt09s3pcqxqjyal7kas_qruqqypuyph'],
    ['devnet composite bech32m', 'mdev1azx6jytj04d48yt09s3pcqxqjy94dxyu_qr7qqq9wr6w'],
    ['localnet composite bech32m', 'mlcl1azx6jytj04d48yt09s3pcqxqjyutuhgl_qr7qqq9wr6w'],
    ['all-uppercase bech32m', 'MM1AZX6JYTJ04D48YT09S3PCQXQJY2E9G5P_qr7qqq9wr6w']
  ])('resolves %s in pure TypeScript without WASM', (_label, ref) => {
    expect(midenAccountRefToXReserveRecipient(ref)).toBe(EXPECTED_RECIPIENT);
  });

  it.each([
    ['legacy bech32 constant', 'mm1azx6jytj04d48yt09s3pcqxqjyl94y3r'],
    ['corrupted checksum', 'mm1azx6jytj04d48yt09s3pcqxqjy2e9g5q'],
    ['mixed case bech32m', 'Mm1azx6jytj04d48yt09s3pcqxqjy2e9g5p'],
    ['wrong address type tag', 'mm1axx6jytj04d48yt09s3pcqxqjyd5s48z'],
    ['truncated payload', 'mm1azx6jytj04d48yt09s3pcqxqkmgjv4'],
    ['non-zero padding bits', 'mm1azx6jytj04d48yt09s3pcqxqj9h03afn'],
    ['extra zero-padding 5-bit group', 'mm1azx6jytj04d48yt09s3pcqxqjyq690edg'],
    [
      'over-90-char bech32m',
      'mmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmm1azx6jytj04d48yt09s3pcqxqjyw6vxdv'
    ],
    ['space in HRP', 'm m1azx6jytj04d48yt09s3pcqxqjyc7h7ec'],
    ['DEL control char in HRP', 'm\x7fm1azx6jytj04d48yt09s3pcqxqjy75xrnj'],
    ['empty HRP', '1azx6jytj04d48yt09s3pcqxqjy2e9g5p'],
    ['invalid data character', 'mm1bzx6jytj04d48yt09s3pcqxqjy2e9g5p'],
    ['unparseable string', 'not-an-account'],
    ['empty string', '']
  ])('rejects %s', (_label, ref) => {
    expect(() => midenAccountRefToXReserveRecipient(ref)).toThrow('Invalid Miden account id');
  });
});
