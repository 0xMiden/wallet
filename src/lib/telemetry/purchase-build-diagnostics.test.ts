import {
  PURCHASE_BUILD_REASONS,
  annotatePurchaseBuild,
  snapshotPurchaseBuild,
  validatePurchaseBuildDiagnostics
} from './purchase-build-diagnostics';

describe('purchase-build diagnostics', () => {
  it.each(PURCHASE_BUILD_REASONS)('accepts closed reason %s and rejects extra or malformed fields', reason => {
    expect(validatePurchaseBuildDiagnostics({ purchaseBuildReason: reason })).toEqual({
      purchaseBuildReason: reason
    });
    expect(validatePurchaseBuildDiagnostics({ purchaseBuildReason: reason, extra: '0xdeadbeef' })).toBeUndefined();
    const error = new Error('purchase failed');
    annotatePurchaseBuild(error, { purchaseBuildReason: reason });
    expect(snapshotPurchaseBuild(error)).toEqual({ purchaseBuildReason: reason });
    const target = new Error('report');
    annotatePurchaseBuild(target, snapshotPurchaseBuild(error));
    expect(snapshotPurchaseBuild(target)).toEqual({ purchaseBuildReason: reason });
  });

  it('rejects unlisted values, non-objects, throwing getters, and cause inheritance', () => {
    expect(validatePurchaseBuildDiagnostics({ purchaseBuildReason: 'note_id 0xabcdef amount 42000' })).toBeUndefined();
    expect(validatePurchaseBuildDiagnostics({ purchaseBuildReason: { toString: () => 'own_sale' } })).toBeUndefined();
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
    annotatePurchaseBuild(inner, snapshotPurchaseBuild(outer));
    expect(snapshotPurchaseBuild(inner)).toBeUndefined();
  });
});
