import {
  PURCHASE_BUILD_REASONS,
  annotatePurchaseBuild,
  isPurchaseBuildReason,
  snapshotPurchaseBuild,
  transferPurchaseBuildDiagnostics,
  validatePurchaseBuildDiagnostics
} from './purchase-build-diagnostics';

describe('purchase-build diagnostics', () => {
  it.each(PURCHASE_BUILD_REASONS)('accepts closed reason %s and rejects extra or malformed fields', reason => {
    expect(isPurchaseBuildReason(reason)).toBe(true);
    expect(validatePurchaseBuildDiagnostics({ purchaseBuildReason: reason })).toEqual({
      purchaseBuildReason: reason
    });
    expect(validatePurchaseBuildDiagnostics({ purchaseBuildReason: reason, extra: '0xdeadbeef' })).toBeUndefined();
    const error = new Error('purchase failed');
    annotatePurchaseBuild(error, { purchaseBuildReason: reason });
    expect(snapshotPurchaseBuild(error)).toEqual({ purchaseBuildReason: reason });
    const target = new Error('report');
    transferPurchaseBuildDiagnostics(error, target);
    expect(snapshotPurchaseBuild(target)).toEqual({ purchaseBuildReason: reason });
  });

  it('rejects unlisted values, non-objects, throwing getters, and cause inheritance', () => {
    expect(isPurchaseBuildReason('note_id 0xabcdef amount 42000')).toBe(false);
    expect(isPurchaseBuildReason({ toString: () => 'own_sale' })).toBe(false);
    expect(validatePurchaseBuildDiagnostics(null)).toBeUndefined();
    expect(validatePurchaseBuildDiagnostics({ purchaseBuildReason: 'other' })).toBeUndefined();
    const hostile = {};
    Object.defineProperty(hostile, 'purchaseBuildReason', {
      get: () => {
        throw new Error('getter');
      }
    });
    expect(validatePurchaseBuildDiagnostics(hostile)).toBeUndefined();
    const inner = new Error('inner');
    annotatePurchaseBuild(inner, { purchaseBuildReason: 'sale_note_spent' });
    const outer = new Error('outer', { cause: inner });
    expect(snapshotPurchaseBuild(outer)).toBeUndefined();
    transferPurchaseBuildDiagnostics(outer, inner);
    expect(snapshotPurchaseBuild(inner)).toBeUndefined();
  });
});
