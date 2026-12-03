/**
 * @jest-environment node
 */
import { toFunctionSelector } from 'viem';

import { delegationCodeOf, MOCK_STATEFUL_ERC20_RUNTIME, MOCK_XRESERVE_RUNTIME } from './relay-evm-doubles';

// A function that the runtime dispatches on appears as PUSH4 (0x63) followed by its selector.
const dispatches = (runtime: string, signature: string) =>
  runtime.includes(`63${toFunctionSelector(signature).slice(2)}`);

describe('the relay suite doubles answer what the wallet and the relay call', () => {
  it.each([
    'balanceOf(address)',
    'allowance(address,address)',
    'approve(address,uint256)',
    'transfer(address,uint256)',
    'transferFrom(address,address,uint256)',
    'decimals()',
    'symbol()',
    'getBalance(address)',
    'mint(address,uint256)',
    'setDecimals(uint8)'
  ])('MockStatefulErc20 dispatches %s', signature => {
    expect(dispatches(MOCK_STATEFUL_ERC20_RUNTIME, signature)).toBe(true);
  });

  it.each([
    'isRemoteDomainRegistered(uint32)',
    'depositToRemote(uint256,uint32,bytes32,address,uint256,bytes)',
    'depositCount()',
    'depositedTotal()'
  ])('MockXReserve dispatches %s', signature => {
    expect(dispatches(MOCK_XRESERVE_RUNTIME, signature)).toBe(true);
  });

  it('a delegation code is the EIP-7702 prefix and the delegate in lower case', () => {
    expect(delegationCodeOf('0x000000009B1D0aF20D8C6d0A44e162d11F9b8f00')).toBe(
      '0xef0100000000009b1d0af20d8c6d0a44e162d11f9b8f00'
    );
  });
});
