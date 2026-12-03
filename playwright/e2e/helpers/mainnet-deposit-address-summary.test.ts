/** @jest-environment node */
import { depositAddressNightMarkdown } from './mainnet-deposit-address-summary';

describe('depositAddressNightMarkdown', () => {
  it('writes the relay, the legs, the fee-limit analysis and the skipped routes', () => {
    const markdown = depositAddressNightMarkdown({
      outcome: 'passed',
      relay: { revision: 'abc123', mode: 'deduct', chains: [1, 8453] },
      allowanceUsdMicros: '1500000',
      spentUsdMicros: '61234',
      skipped: [{ route: 'usdcx', reason: '5042: the relay does not serve the chain' }],
      legs: [
        {
          route: 'epoch',
          chainId: 8453,
          symbol: 'USDC',
          amountText: '2',
          kind: 'forward',
          outcome: 'arrived',
          relayTxHash: `0x${'b'.repeat(64)}`,
          feeBaseUnits: '12345',
          bridgedBaseUnits: '1987655',
          residueBaseUnits: '0',
          lossUsdMicros: '61234'
        },
        {
          route: 'agglayer',
          chainId: 1,
          symbol: 'ETH',
          amountText: '0.0005',
          kind: 'forward',
          outcome: 'relay-fee-refused',
          feeCap: {
            gas: '300000',
            gasPriceWei: '1300000000',
            refusalGasPriceWei: '900171032',
            feeUsdMicros: '722085',
            capMicros: '500000',
            verdict: 'refused'
          },
          problems: ['a | b\nc']
        }
      ]
    });
    expect(markdown).toContain('### Mainnet deposit address');
    expect(markdown).toContain('Outcome: passed');
    expect(markdown).toContain('Relay: revision abc123, deduct mode, chains 1, 8453');
    expect(markdown).toContain('Loss allowance: $1.500000; charged: $0.061234');
    expect(markdown).toContain(
      `| epoch | 8453 | 2 USDC | forward | arrived | 12345 | 1987655 | 0 | $0.061234 | 0x${'b'.repeat(64)} |`
    );
    expect(markdown).toContain(
      'Fee limit (agglayer on 1): quote gas 300000 at 1.300 gwei → $0.722085 against $0.500000 (refused); ' +
        'the limit refuses this gas above 0.900 gwei.'
    );
    // A problem text cannot break the table or the list.
    expect(markdown).toContain('- agglayer: a   b c');
    expect(markdown).toContain('- Skipped usdcx: 5042: the relay does not serve the chain');
  });

  it('says that the night is running before it has an outcome', () => {
    expect(depositAddressNightMarkdown({ legs: [] })).toContain('Outcome: running');
  });
});
