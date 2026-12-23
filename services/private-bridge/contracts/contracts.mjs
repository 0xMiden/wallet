// Compiles the contracts of the private bridge-out.
import fs from 'node:fs';

const AUTH_NAMESPACE = 'bread::passthrough::auth';
const EMIT_NAMESPACE = 'bread::passthrough::emit';

// A fixed seed gives the same account ID for the same code.
const ACCOUNT_SEED = new Uint8Array(32).fill(42);

const sourceUrl = name => new URL(`./${name}.masm`, import.meta.url);
const read = name => fs.readFileSync(sourceUrl(name), 'utf8');

/** The library that a script needs to call the emit component. */
export const emitLibrary = () => ({ namespace: EMIT_NAMESPACE, code: read('emit'), linking: 'dynamic' });

/** @param {{ client: object }} args @returns {Promise<object>} the compiled NoteScript */
export const compileNoteScript = ({ client }) =>
  client.compile.noteScript({ code: read('note'), libraries: [emitLibrary()] });

/**
 * Compiles the note script and builds the passthrough account.
 * It fails if the note script root in auth.masm is not the root of the compiled note script.
 *
 * @param {{ client: object, sdk: object }} args
 * @returns {Promise<{ script: object, passthrough: object }>} a NoteScript and an Account
 */
export async function buildContracts({ client, sdk }) {
  const script = await compileNoteScript({ client });
  const authSource = read('auth');
  assertNoteScriptRoot(authSource, script.root());

  const auth = await client.compile.component({ code: authSource, namespace: AUTH_NAMESPACE });
  const emit = await client.compile.component({ code: read('emit'), namespace: EMIT_NAMESPACE });
  const passthrough = new sdk.AccountBuilder(ACCOUNT_SEED)
    .storageMode(sdk.AccountStorageMode.public())
    .withAuthComponent(auth)
    .withComponent(emit)
    .withBasicWalletComponent()
    .build().account;
  return { script, passthrough };
}

const rootLine = root =>
  `const NOTE_SCRIPT_ROOT = [${root
    .toFelts()
    .map(felt => felt.asInt())
    .join(', ')}]`;

function assertNoteScriptRoot(authSource, root) {
  const line = rootLine(root);
  if (!authSource.split('\n').includes(line)) {
    throw new Error(`The note script root in auth.masm is wrong. The correct line is:\n${line}`);
  }
}

/** Puts the root of the compiled note script in auth.masm. Do this after a change of note.masm or emit.masm. */
export async function updateNoteScriptRoot({ client }) {
  const script = await compileNoteScript({ client });
  const source = read('auth').replace(/^const NOTE_SCRIPT_ROOT = .*$/m, rootLine(script.root()));
  fs.writeFileSync(sourceUrl('auth'), source);
}
