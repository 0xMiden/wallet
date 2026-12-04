/**
 * @jest-environment node
 */
import { midenTestnetAccountUrl, reportLine, sepoliaAddressUrl, sepoliaTxUrl } from './deposit-address-report';

jest.mock('@playwright/test', () => ({ test: { info: () => ({ annotations: [] }) } }));

const HASH = `0x${'ab'.repeat(32)}`;
const ADDRESS = '0x1111111111111111111111111111111111111111';

describe('deposit-address run report links', () => {
  it('links a Sepolia transaction and a Sepolia address to Etherscan', () => {
    expect(sepoliaTxUrl(HASH)).toBe(`https://sepolia.etherscan.io/tx/${HASH}`);
    expect(sepoliaAddressUrl(ADDRESS)).toBe(`https://sepolia.etherscan.io/address/${ADDRESS}`);
  });

  it('links a Miden testnet account to the explorer that the wallet names', () => {
    expect(midenTestnetAccountUrl('mtst1account')).toBe('https://testnet.midenscan.com/account/mtst1account');
  });

  it('writes a line with the link, and without one when there is none', () => {
    expect(reportLine('Relay transaction', HASH, sepoliaTxUrl(HASH))).toBe(
      `Relay transaction: ${HASH}  https://sepolia.etherscan.io/tx/${HASH}`
    );
    expect(reportLine('Relay fee', '0.0003 ETH')).toBe('Relay fee: 0.0003 ETH');
  });
});
