import { stepDisplayLabels } from './command-ai-plan';
import en from '../../../public/_locales/en/en.json';

const strings = en as Record<string, string>;
const t = (key: string, params?: Record<string, string>) =>
  (strings[key] ?? key).replace(/\$(\w+)\$/g, (_, name: string) => params?.[name] ?? `$${name}$`);
const label = (draft: Parameters<typeof stepDisplayLabels>[0]) => stepDisplayLabels(draft, t);

describe('plan step names (#2439)', () => {
  it('names each step by its action and assets, never by "Previous output"', () => {
    const plan = [
      label({ action: 'bridge', amount: '1', assetQuery: 'eth', toChain: 'miden', provider: 'epoch' }),
      label({ action: 'swap', amountFromPrevious: true, assetQuery: 'eth', toAssetQuery: 'usdcx' }),
      label({ action: 'earn', earnOp: 'deposit', amountFromPrevious: true, assetQuery: 'usdcx' })
    ];
    expect(plan.map(step => step.summary)).toEqual(['Bridge 1 ETH to Miden', 'Swap ETH → USDCX', 'Put USDCX in Earn']);
    expect(plan[0]!.detail).toBe('Epoch');
  });

  it('keeps known amounts and names the other actions', () => {
    expect(label({ action: 'swap', amount: '2', assetQuery: 'eth', toAssetQuery: 'usdcx' }).summary).toBe(
      'Swap 2 ETH → USDCX'
    );
    expect(label({ action: 'earn', earnOp: 'withdraw', amount: '5', assetQuery: 'usdcx' }).summary).toBe(
      'Withdraw 5 USDCX from Earn'
    );
    expect(label({ action: 'bridge', amount: '5', assetQuery: 'usdc', toChain: 'base-sepolia' }).summary).toBe(
      'Bridge 5 USDC to Base Sepolia'
    );
    expect(
      label({ action: 'bridge', amountIsMax: true, assetQuery: 'eth', fromChain: 'ethereum-mainnet' }).summary
    ).toBe('Bridge Max ETH to Miden');
    expect(label({ action: 'send', amount: '3', assetQuery: 'miden', recipientLabel: 'Alice' })).toMatchObject({
      summary: 'Send 3 MIDEN',
      detail: 'Alice'
    });
    expect(label({ action: 'receive', assetQuery: 'usdcx' }).summary).toBe('Receive USDCX');
  });

  it('does not name Miden as the destination of a bridge out of Miden', () => {
    for (const fromChain of ['miden', 'miden-testnet', 'Miden']) {
      expect(label({ action: 'bridge', amount: '5', assetQuery: 'eth', fromChain }).summary).toBe('Bridge 5 ETH');
    }
  });

  it('names the send recipient by label, else by a shortened address', () => {
    expect(
      label({ action: 'send', amount: '3', assetQuery: 'miden', recipient: 'mtst1ap2t7nsjausqsgr57c58s2nqqg9f8m62' })
        .detail
    ).toBe('mtst1ap\u20268m62');
    expect(label({ action: 'send', amount: '3', assetQuery: 'miden', recipient: 'short-addr' }).detail).toBe(
      'short-addr'
    );
  });
});
