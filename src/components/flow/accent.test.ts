import type { ITransactionType } from 'lib/miden/db/types';

import { ACCENT_CLASSES, accentForTransactionType, FlowAccent } from './accent';

// Every transaction type, so a type added to ITransactionType without a mapping here fails `yarn ts`.
const EXPECTED: Record<ITransactionType, FlowAccent> = {
  send: 'send',
  'bridged-send': 'send',
  consume: 'receive',
  'bridged-receive': 'receive',
  'earn-deposit': 'earn',
  'earn-withdraw': 'earn',
  swap: 'swap',
  execute: 'brand',
  'switch-guardian': 'brand',
  'replace-hot-key': 'brand',
  'switch-signature-scheme': 'brand',
  'update-procedure-threshold': 'brand',
  'register-name': 'brand'
};

describe('accentForTransactionType', () => {
  it.each(Object.entries(EXPECTED) as Array<[ITransactionType, FlowAccent]>)('colours a %s in %s', (type, accent) => {
    expect(accentForTransactionType(type)).toBe(accent);
  });

  it('colours an unknown type in the brand', () => {
    expect(accentForTransactionType(undefined)).toBe('brand');
  });
});

describe('ACCENT_CLASSES.perps', () => {
  it('exposes the perps flow utility classes', () => {
    expect(ACCENT_CLASSES.perps).toEqual({
      text: 'text-accent-perps',
      ink: 'text-accent-perps-ink',
      bg: 'bg-accent-perps',
      on: 'text-accent-perps-on',
      onFill: 'fill-accent-perps-on',
      border: 'border-accent-perps',
      tint: 'bg-accent-perps-tint',
      stroke: 'stroke-accent-perps',
      rule: 'before:bg-accent-perps/25',
      cta: 'text-accent-perps-on bg-accent-perps hover:bg-accent-perps/90 disabled:bg-accent-perps/40'
    });
  });
});
