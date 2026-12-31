import { rootDiagnosticStore } from './closed-root-diagnostics';

export const SPENT_ELSEWHERE_ACTORS = ['self_canonical_history', 'external_or_unlisted', 'read_failed'] as const;
export type SpentElsewhereActor = (typeof SPENT_ELSEWHERE_ACTORS)[number];
export const validateSpentElsewhereActor = (value: unknown): SpentElsewhereActor | undefined =>
  SPENT_ELSEWHERE_ACTORS.find(member => member === value);
const store = rootDiagnosticStore(validateSpentElsewhereActor);
export const annotateSpentElsewhereActor = store.annotate;
export const snapshotSpentElsewhereActor = store.snapshot;
