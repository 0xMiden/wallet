import type { Note } from '@miden-sdk/miden-sdk/lazy';

// The Node binding uses plain arrays in place of the browser SDK's collection constructors.
function items<T>(values: T[]) {
  return values;
}

export function burnSdk() {
  const sdk = jest.requireActual(
    `@miden-sdk/node-${process.platform}-${process.arch}${process.platform === 'linux' ? '-gnu' : ''}`
  );
  return {
    ...sdk,
    FeltArray: items,
    NoteArray: items,
    Word: class extends sdk.Word {
      constructor(values: BigUint64Array) {
        super(Array.from(values));
      }
    },
    Note: {
      withAttachments: sdk.Note.withAttachments,
      createXReserveBurnNote: (
        ...[sender, faucet, amount, domain, recipient]: Parameters<typeof Note.createXReserveBurnNote>
      ) => sdk.Note.createXReserveBurnNote(sender, faucet, amount, domain, Array.from(recipient))
    }
  };
}
