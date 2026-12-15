import { recoverTypedDataAddress, zeroAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  computeHyperliquidActionHash,
  HYPERLIQUID_L1_DOMAIN,
  HYPERLIQUID_L1_TYPES,
  hyperliquidUserDomain,
  HYPERLIQUID_USER_TYPES,
  hashPerpsL1Action,
  hashPerpsUserAction,
  recoverPerpsUserActionAddress,
  signPerpsUserActionTypedData,
  signatureToHyperliquidWire
} from './hyperliquid-digest';

const TEST_AGENT_KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const TEST_BURNER_KEY: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

describe('hyperliquid-digest', () => {
  it('computes deterministic MessagePack actionHash with optional vaultAddress and expiresAfter', () => {
    const action = {
      type: 'order',
      orders: [{ a: 0, b: true, p: '100000', s: '0.01', r: false, t: { limit: { tif: 'Gtc' } } }],
      grouping: 'na'
    };
    const hBase = computeHyperliquidActionHash(action, 1700000000000);
    const hVault = computeHyperliquidActionHash(action, 1700000000000, '0x1111111111111111111111111111111111111111');
    const hExpires = computeHyperliquidActionHash(action, 1700000000000, undefined, 1700000060000);

    expect(hBase).toMatch(/^0x[0-9a-f]{64}$/);
    expect(hVault).not.toBe(hBase);
    expect(hExpires).not.toBe(hBase);
    expect(hExpires).not.toBe(hVault);
    expect(computeHyperliquidActionHash(action, 1700000000000)).toBe(hBase);
  });

  it('recovers the agent signer from signed L1 Agent EIP-712 payload on Mainnet and Testnet', async () => {
    const agent = privateKeyToAccount(TEST_AGENT_KEY);
    const action = { type: 'cancel', cancels: [{ a: 0, o: 99 }] };
    const nonce = 1700000000123;
    const { typedData } = hashPerpsL1Action('mainnet', action, nonce, undefined, 1700000060000);
    const rawSig = await agent.signTypedData(typedData);

    const recovered = await recoverTypedDataAddress({
      domain: HYPERLIQUID_L1_DOMAIN,
      types: HYPERLIQUID_L1_TYPES,
      primaryType: 'Agent',
      message: typedData.message,
      signature: rawSig
    });
    expect(recovered.toLowerCase()).toBe(agent.address.toLowerCase());
    expect(typedData.message.source).toBe('a');

    const { typedData: testnetTyped } = hashPerpsL1Action('testnet', action, nonce);
    expect(testnetTyped.message.source).toBe('b');
    expect(signatureToHyperliquidWire(rawSig)).toMatchObject({
      r: expect.stringMatching(/^0x[0-9a-f]{64}$/),
      s: expect.stringMatching(/^0x[0-9a-f]{64}$/),
      v: expect.any(Number)
    });
  });

  it('recovers the burner signer across all 5 User-Signed EIP-712 actions', async () => {
    const burner = privateKeyToAccount(TEST_BURNER_KEY);
    const agentAddr: Address = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
    const cases: Array<Parameters<typeof hashPerpsUserAction>[1]> = [
      {
        type: 'approveAgent',
        hyperliquidChain: 'Mainnet',
        signatureChainId: '0x66eee',
        agentAddress: agentAddr,
        agentName: 'Bread',
        nonce: 100
      },
      {
        type: 'usdClassTransfer',
        hyperliquidChain: 'Mainnet',
        signatureChainId: '0x66eee',
        amount: '50',
        toPerp: true,
        nonce: 101
      },
      {
        type: 'withdraw3',
        hyperliquidChain: 'Mainnet',
        signatureChainId: '0x66eee',
        destination: burner.address,
        amount: '25',
        time: 102
      },
      {
        type: 'spotSend',
        hyperliquidChain: 'Mainnet',
        signatureChainId: '0x66eee',
        destination: agentAddr,
        token: 'USDC:0x6d1e7cde53ba9467b783cb7c530ce054',
        amount: '15',
        time: 103
      },
      {
        type: 'approveBuilderFee',
        hyperliquidChain: 'Mainnet',
        signatureChainId: '0x66eee',
        maxFeeRate: '0.01%',
        builder: agentAddr,
        nonce: 104
      }
    ];

    for (const action of cases) {
      const built = hashPerpsUserAction('mainnet', action);
      const sig = await signPerpsUserActionTypedData(burner, 'mainnet', action);
      const recovered = await recoverPerpsUserActionAddress('mainnet', action, sig);
      expect(recovered.toLowerCase()).toBe(burner.address.toLowerCase());
      expect(built.digest).toMatch(/^0x[0-9a-f]{64}$/);
    }
    expect(hyperliquidUserDomain('0x66eee').verifyingContract).toBe(zeroAddress);
    expect(hyperliquidUserDomain('0x66eee', 'mainnet').chainId).toBe(421614);
    expect(hyperliquidUserDomain('0x66eee', 'testnet').chainId).toBe(421614);
    expect(hyperliquidUserDomain('0xa4b1', 'mainnet').chainId).toBe(42161);
    expect(Object.keys(HYPERLIQUID_USER_TYPES)).toHaveLength(5);

    const mainnetA4b1: Parameters<typeof hashPerpsUserAction>[1] = {
      type: 'usdClassTransfer',
      hyperliquidChain: 'Mainnet',
      signatureChainId: '0xa4b1',
      amount: '50',
      toPerp: true,
      nonce: 105
    };
    expect(hashPerpsUserAction('mainnet', mainnetA4b1).typedData.domain.chainId).toBe(42161);
    const sigMainnetA4b1 = await signPerpsUserActionTypedData(burner, 'mainnet', mainnetA4b1);
    expect((await recoverPerpsUserActionAddress('mainnet', mainnetA4b1, sigMainnetA4b1)).toLowerCase()).toBe(
      burner.address.toLowerCase()
    );

    const testnetExplicit: Parameters<typeof hashPerpsUserAction>[1] = {
      type: 'withdraw3',
      hyperliquidChain: 'Testnet',
      signatureChainId: '0x66eee',
      destination: burner.address,
      amount: '25',
      time: 106
    };
    const testnetBuilt = hashPerpsUserAction('testnet', testnetExplicit);
    expect(testnetBuilt.typedData.domain.chainId).toBe(421614);
    expect(testnetBuilt.typedData.message.hyperliquidChain).toBe('Testnet');
    const sigTestnet = await signPerpsUserActionTypedData(burner, 'testnet', testnetExplicit);
    expect((await recoverPerpsUserActionAddress('testnet', testnetExplicit, sigTestnet)).toLowerCase()).toBe(
      burner.address.toLowerCase()
    );

    const defaultedTestnet: Parameters<typeof hashPerpsUserAction>[1] = {
      type: 'usdClassTransfer',
      amount: '10',
      toPerp: false,
      nonce: 107
    };
    const defaultedBuilt = hashPerpsUserAction('testnet', defaultedTestnet);
    expect(defaultedBuilt.typedData.domain.chainId).toBe(421614);
    expect(defaultedBuilt.typedData.message.hyperliquidChain).toBe('Testnet');
    const sigDefaulted = await signPerpsUserActionTypedData(burner, 'testnet', defaultedTestnet);
    expect((await recoverPerpsUserActionAddress('testnet', defaultedTestnet, sigDefaulted)).toLowerCase()).toBe(
      burner.address.toLowerCase()
    );
  });

  it('rejects cross-network hyperliquidChain overrides and malformed signatureChainId in user action digests', async () => {
    const burner = privateKeyToAccount(TEST_BURNER_KEY);
    const agentAddr: Address = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
    const crossNetworkAction = {
      type: 'withdraw3' as const,
      hyperliquidChain: 'Mainnet' as const,
      signatureChainId: '0x66eee' as const,
      destination: agentAddr,
      amount: '25',
      time: 102
    };
    expect(() => hashPerpsUserAction('testnet', crossNetworkAction)).toThrow();
    await expect(signPerpsUserActionTypedData(burner, 'testnet', crossNetworkAction)).rejects.toThrow();
    await expect(recoverPerpsUserActionAddress('testnet', crossNetworkAction, '0x1234')).rejects.toThrow();

    expect(() =>
      hashPerpsUserAction('mainnet', {
        type: 'withdraw3',
        hyperliquidChain: 'Testnet',
        signatureChainId: '0x66eee',
        destination: agentAddr,
        amount: '25',
        time: 102
      })
    ).toThrow();
    expect(() =>
      hashPerpsUserAction('testnet', {
        type: 'withdraw3',
        hyperliquidChain: 'Testnet',
        signatureChainId: '0xa4b1',
        destination: agentAddr,
        amount: '25',
        time: 102
      })
    ).toThrow();
    expect(() => hyperliquidUserDomain('0xa4b1', 'testnet')).toThrow();
    for (const badChainId of ['66eee', '0x066eee', '0x66EEE', '0x66eee_evil', null, 421614]) {
      expect(() => hyperliquidUserDomain(badChainId as Hex)).toThrow();
      expect(() =>
        hashPerpsUserAction('mainnet', {
          type: 'withdraw3',
          hyperliquidChain: 'Mainnet',
          signatureChainId: badChainId as Hex,
          destination: agentAddr,
          amount: '25',
          time: 102
        })
      ).toThrow();
    }
  });
});
