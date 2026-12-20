import { closedDiagnosticPair, rootDiagnosticStore } from './closed-root-diagnostics';

export const PURCHASE_BUILD_REASONS = [
  'own_sale',
  'note_read_timeout',
  'note_read_busy',
  'note_read_failed',
  'hold_evicted_note_read',
  'sale_note_spent',
  'sale_note_absent',
  'seller_mismatch',
  'payment_refused',
  'fee_builder_failed',
  'hold_evicted_fee_builder',
  'request_build_failed',
  'offscreen_empty_bytes',
  'offscreen_call_failed'
] as const;
export type PurchaseBuildReason = (typeof PURCHASE_BUILD_REASONS)[number];

export interface PurchaseBuildDiagnostics {
  purchaseBuildReason: PurchaseBuildReason;
}

export const validatePurchaseBuildDiagnostics = (value: unknown): PurchaseBuildDiagnostics | undefined =>
  closedDiagnosticPair(value, { purchaseBuildReason: PURCHASE_BUILD_REASONS });

export const isPurchaseBuildReason = (value: unknown): value is PurchaseBuildReason =>
  PURCHASE_BUILD_REASONS.find(reason => reason === value) !== undefined;

const store = rootDiagnosticStore(validatePurchaseBuildDiagnostics);
export const annotatePurchaseBuild = store.annotate;
export const snapshotPurchaseBuild = store.snapshot;

export function transferPurchaseBuildDiagnostics(source: unknown, target: unknown): void {
  store.annotate(target, store.snapshot(source));
}
