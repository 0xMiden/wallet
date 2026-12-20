import { bridgeRouteValue, bridgeSpeedLabel, buildReceiptRows } from './receipt';

const t = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;

describe('buildReceiptRows', () => {
  it('shows the network fee the transaction paid', () => {
    // The fee leaves the vault on every transaction, so a receipt that omits it
    // understates what the transfer cost.
    const rows = buildReceiptRows(t, { amountText: '5 TKN', feeText: '0.17 MIDEN' });
    const fee = rows.find(row => row.label === 'networkFee');
    expect(fee?.value).toBe('0.17 MIDEN');
    expect(fee?.token).toBeUndefined();

    const feeWithToken = buildReceiptRows(t, {
      amountText: '5 TKN',
      feeText: '0.17 MIDEN',
      feeFaucetId: 'faucet-fee'
    }).find(row => row.label === 'networkFee');
    expect(feeWithToken?.token).toEqual({ faucetId: 'faucet-fee' });
  });

  it('omits the fee row when the transaction paid none', () => {
    // Zero-fee chains create no fee note at all; an empty row would imply the
    // wallet simply failed to read it.
    const rows = buildReceiptRows(t, { amountText: '5 TKN' });
    expect(rows.find(row => row.label === 'networkFee')).toBeUndefined();
  });

  it('places the fee after the amount and before the transaction id', () => {
    const rows = buildReceiptRows(t, {
      amountText: '5 TKN',
      feeText: '0.17 MIDEN',
      txHash: '0xabc'
    });
    const labels = rows.map(row => row.label);
    expect(labels.indexOf('networkFee')).toBeGreaterThan(labels.indexOf('Total Paid'));
    expect(labels.indexOf('networkFee')).toBeLessThan(labels.indexOf('Transaction ID'));
  });
});

describe('bridge route helpers', () => {
  it('labels each bridge provider route and speed cleanly', () => {
    expect(bridgeSpeedLabel(t, 'epoch')).toBe('Fast');
    expect(bridgeRouteValue(t, 'epoch')).toBe('Via Epoch');
    expect(bridgeSpeedLabel(t, 'agglayer')).toBe('Slow');
    expect(bridgeRouteValue(t, 'agglayer')).toBe('Via Agglayer');
    expect(bridgeSpeedLabel(t, 'near-intents')).toBe('Fast');
    expect(bridgeRouteValue(t, 'near-intents')).toBe('Via 1Click');
  });
});
