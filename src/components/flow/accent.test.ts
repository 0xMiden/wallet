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

describe('ACCENT_CLASSES.packet', () => {
  it('exposes the packet flow utility classes', () => {
    expect(ACCENT_CLASSES.packet).toEqual({
      text: 'text-accent-packet',
      ink: 'text-accent-packet-ink',
      bg: 'bg-accent-packet',
      on: 'text-accent-packet-on',
      onFill: 'fill-accent-packet-on',
      border: 'border-accent-packet',
      tint: 'bg-accent-packet-tint',
      stroke: 'stroke-accent-packet',
      rule: 'before:bg-accent-packet/25',
      cta: 'text-accent-packet-on bg-accent-packet hover:bg-accent-packet/90 disabled:bg-accent-packet/40'
    });
  });
});

describe('ACCENT_CLASSES.borrow', () => {
  it('exposes the borrow flow utility classes', () => {
    expect(ACCENT_CLASSES.borrow).toEqual({
      text: 'text-accent-borrow',
      ink: 'text-accent-borrow-ink',
      bg: 'bg-accent-borrow',
      on: 'text-accent-borrow-on',
      onFill: 'fill-accent-borrow-on',
      border: 'border-accent-borrow',
      tint: 'bg-accent-borrow-tint',
      stroke: 'stroke-accent-borrow',
      rule: 'before:bg-accent-borrow/25',
      cta: 'text-accent-borrow-on bg-accent-borrow hover:bg-accent-borrow/90 disabled:bg-accent-borrow/40'
    });
  });
});
