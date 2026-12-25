/**
 * @jest-environment node
 */
/* eslint-disable import/first -- the jest.mock() factory must be registered before the module under test is imported. */
/**
 * The pinned note script against its MASM source, on the real SDK (the napi addon, the same Rust as the browser build).
 */
jest.mock('@miden-sdk/miden-sdk/lazy', () => jest.requireActual('./testing/node-sdk').nodeSdk());

import type { Library, NoteScript } from '@miden-sdk/miden-sdk/lazy';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { u8ToB64 } from 'lib/shared/helpers';

import { BRIDGE_NOTE_SCRIPT_BASE64, BRIDGE_NOTE_SCRIPT_ROOT, bridgeNoteScript } from './note-script';

const CONTRACTS = join(__dirname, '../../../services/private-bridge/contracts');
const hasSource = existsSync(join(CONTRACTS, 'note.masm'));
const source = (name: string) => readFileSync(join(CONTRACTS, name), 'utf8');

interface CodeBuilder {
  buildLibrary(path: string, code: string): Library;
  linkDynamicLibrary(library: Library): void;
  compileNoteScript(code: string): NoteScript;
}
interface NativeClient {
  createMockClient(storePath: string, keystorePath: string, seed: null, chain: null, transport: null): Promise<void>;
  createCodeBuilder(): Promise<CodeBuilder>;
}
const nativeSdk: { WebClient: new () => NativeClient } = jest.requireMock('@miden-sdk/miden-sdk/lazy');

it('has the pinned root', () => {
  expect(bridgeNoteScript().root().toHex()).toBe(BRIDGE_NOTE_SCRIPT_ROOT);
});

// The service adds the source to the repository. Without it there is nothing to compare.
(hasSource ? describe : describe.skip)('with the MASM source of services/private-bridge', () => {
  it('has the bytes of the compiled source', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'private-bridge-script-'));
    try {
      const client = new nativeSdk.WebClient();
      // The in-process mock chain of the SDK. It uses no network.
      await client.createMockClient(join(directory, 'store.db'), join(directory, 'keystore'), null, null, null);
      const builder = await client.createCodeBuilder();
      builder.linkDynamicLibrary(builder.buildLibrary('bread::passthrough::emit', source('emit.masm')));
      const compiled = builder.compileNoteScript(source('note.masm'));
      expect(compiled.root().toHex()).toBe(BRIDGE_NOTE_SCRIPT_ROOT);
      expect(u8ToB64(compiled.serialize())).toBe(BRIDGE_NOTE_SCRIPT_BASE64);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
