// Compiles the contracts of the private bridge-out.
import fs from 'node:fs';

const AUTH_NAMESPACE = 'bread::passthrough::auth';
const EMIT_NAMESPACE = 'bread::passthrough::emit';
const STEPS_NAMESPACE = 'bread::passthrough::steps';

// A fixed seed gives the same account ID for the same code.
const ACCOUNT_SEED = new Uint8Array(32).fill(42);

const sourceUrl = name => new URL(`./${name}.masm`, import.meta.url);
const read = name => fs.readFileSync(sourceUrl(name), 'utf8');

/** The library that a script needs to call the emit component. */
export const emitLibrary = () => ({ namespace: EMIT_NAMESPACE, code: read('emit'), linking: 'dynamic' });

/** The library that the linker puts in the Epoch scripts. */
export const stepsLibrary = () => ({ namespace: STEPS_NAMESPACE, code: read('steps'), linking: 'static' });

/** @param {{ client: object }} args @returns {Promise<object>} the compiled NoteScript */
export const compileNoteScript = ({ client }) =>
  client.compile.noteScript({ code: read('note'), libraries: [emitLibrary()] });

/** @param {{ client: object }} args @returns {Promise<object>} the NoteScript of the Epoch bridge-out note */
export const compileEpochScript = ({ client }) =>
  client.compile.noteScript({ code: read('epoch'), libraries: [emitLibrary(), stepsLibrary()] });

/** @param {{ client: object }} args @returns {Promise<object>} the NoteScript of the refund note */
export const compileRefundScript = ({ client }) =>
  client.compile.noteScript({ code: read('refund'), libraries: [stepsLibrary()] });

/** The four scripts that the account accepts. The keys are the start of the constant names in auth.masm. */
async function compileScripts({ client, sdk }) {
  return {
    NOTE: await compileNoteScript({ client }),
    EPOCH: await compileEpochScript({ client }),
    REFUND: await compileRefundScript({ client }),
    P2IDE: sdk.NoteScript.p2ide()
  };
}

/** Builds the passthrough account from the source of its auth component. */
export async function buildPassthrough({ client, sdk, authSource = read('auth'), seed = ACCOUNT_SEED }) {
  const auth = await client.compile.component({ code: authSource, namespace: AUTH_NAMESPACE });
  const emit = await client.compile.component({ code: read('emit'), namespace: EMIT_NAMESPACE });
  return new sdk.AccountBuilder(seed)
    .storageMode(sdk.AccountStorageMode.public())
    .withAuthComponent(auth)
    .withComponent(emit)
    .withBasicWalletComponent()
    .build().account;
}

/**
 * Compiles the note scripts and builds the passthrough account.
 * It fails if a script root in auth.masm is not the root of the compiled script.
 *
 * @param {{ client: object, sdk: object }} args
 * @returns {Promise<{ script: object, epochScript: object, refundScript: object, p2ideScript: object,
 *   passthrough: object }>} four NoteScripts and an Account
 */
export async function buildContracts({ client, sdk }) {
  const scripts = await compileScripts({ client, sdk });
  const lines = read('auth').split('\n');
  for (const [name, script] of Object.entries(scripts)) {
    const line = rootLine(name, script.root());
    if (!lines.includes(line)) throw new Error(`A script root in auth.masm is wrong. The correct line is:\n${line}`);
  }
  return {
    script: scripts.NOTE,
    epochScript: scripts.EPOCH,
    refundScript: scripts.REFUND,
    p2ideScript: scripts.P2IDE,
    passthrough: await buildPassthrough({ client, sdk })
  };
}

const rootLine = (name, root) =>
  `const ${name}_SCRIPT_ROOT = [${root
    .toFelts()
    .map(felt => felt.asInt())
    .join(', ')}]`;

/** The source of the auth component with the given script roots in place of the ones in auth.masm. */
export const authSourceWith = scripts =>
  Object.entries(scripts).reduce(
    (source, [name, script]) =>
      source.replace(new RegExp(`^const ${name}_SCRIPT_ROOT = .*$`, 'm'), rootLine(name, script.root())),
    read('auth')
  );

/** Puts the roots of the scripts in auth.masm. Do this after a change of a note script, emit.masm or the SDK. */
export async function updateScriptRoots({ client, sdk }) {
  fs.writeFileSync(sourceUrl('auth'), authSourceWith(await compileScripts({ client, sdk })));
}
