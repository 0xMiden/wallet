import type { AccountId, Note } from '@miden-sdk/miden-sdk/lazy';

type Sdk = typeof import('@miden-sdk/miden-sdk/lazy');

/**
 * The napi addon of the SDK for a Jest suite in the node environment. It is the same Rust as the browser build. A
 * missing addon fails the suite by name, it never skips.
 */
export function nodeSdk() {
  // `-gnu` on Linux; the darwin builds carry no suffix.
  const name = `@miden-sdk/node-${process.platform}-${process.arch}${process.platform === 'linux' ? '-gnu' : ''}`;
  const addon = jest.requireActual<Sdk>(name);
  // The napi binding takes plain arrays where the browser binding takes a FeltArray, a NoteArray or a Uint8Array.
  function FeltArray(items: readonly object[]) {
    return [...items];
  }
  function NoteArray(items: readonly object[]) {
    return [...items];
  }
  class NodeNote extends addon.Note {
    static override createXReserveBurnNote(
      sender: AccountId,
      faucet: AccountId,
      amount: bigint,
      domain: number,
      recipient: Uint8Array
    ): Note {
      const args = [sender, faucet, amount, domain, Array.from(recipient)];
      return Reflect.apply(addon.Note.createXReserveBurnNote, addon.Note, args);
    }
  }
  return { ...addon, FeltArray, NoteArray, Note: NodeNote };
}
