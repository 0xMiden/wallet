/** @jest-environment node */
import { encodeAbiParameters, encodeEventTopics, erc20Abi, type Address, type Hex } from 'viem';

import { extractErc20Received } from '../playwright/e2e/helpers/mainnet-erc20-receipt';

const TOKEN: Address = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const OTHER_TOKEN: Address = '0x0000000000000000000000000000000000000002';
const SENDER: Address = '0x00000000000000000000000000000000000000aa';
const RECIPIENT: Address = '0x00000000000000000000000000000000000000bb';
const OTHER_RECIPIENT: Address = '0x00000000000000000000000000000000000000cc';

function transferLog(address: Address, from: Address, to: Address, value: bigint) {
  return {
    address,
    topics: encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from, to } }) as [Hex, ...Hex[]],
    data: encodeAbiParameters([{ type: 'uint256' }], [value])
  };
}

describe('extractErc20Received', () => {
  it('returns the amount for a single matching Transfer log', () => {
    expect(extractErc20Received([transferLog(TOKEN, SENDER, RECIPIENT, 1_234_567n)], TOKEN, RECIPIENT)).toBe(
      1_234_567n
    );
  });

  it('ignores wrong token, wrong recipient, and self-transfers and fails when none match', () => {
    const noise = [
      transferLog(OTHER_TOKEN, SENDER, RECIPIENT, 10n),
      transferLog(TOKEN, SENDER, OTHER_RECIPIENT, 20n),
      transferLog(TOKEN, RECIPIENT, RECIPIENT, 30n)
    ];
    expect(() => extractErc20Received(noise, TOKEN, RECIPIENT)).toThrow('found 0');
    expect(
      extractErc20Received([...noise, transferLog(TOKEN, SENDER, RECIPIENT, 999n)], TOKEN, RECIPIENT)
    ).toBe(999n);
  });

  it('fails when multiple matching Transfer logs are present', () => {
    expect(() =>
      extractErc20Received(
        [transferLog(TOKEN, SENDER, RECIPIENT, 1n), transferLog(TOKEN, SENDER, RECIPIENT, 2n)],
        TOKEN,
        RECIPIENT
      )
    ).toThrow('found 2');
  });
});
