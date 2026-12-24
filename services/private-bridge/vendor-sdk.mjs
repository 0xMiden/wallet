// Makes vendor/sdk.mjs from the installed Miden web SDK. Workers cannot load a .wasm file from a URL, and the SDK keeps
// one WebAssembly instance in module variables. The output is a function that makes a new copy of the SDK for each
// call. Thus a damaged or large instance can be dropped with all its objects.
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const target = path.join(here, 'vendor');
const output = path.join(here, `vendor.${process.pid}`);
const work = path.join(output, 'src');
const sdk = path.dirname(createRequire(import.meta.url).resolve('@miden-sdk/miden-sdk/package.json'));
const dist = path.join(sdk, 'dist/st');
const { version } = JSON.parse(fs.readFileSync(path.join(sdk, 'package.json'), 'utf8'));

const glueNames = fs.readdirSync(dist).filter(name => /^Cargo-[\w-]+\.js$/.test(name));
const [glueName] = glueNames;
if (glueNames.length !== 1 || glueName === undefined) {
  throw new Error(`Expected one Cargo-*.js file in the SDK, found ${glueNames.length}.`);
}

// `wrangler dev` runs this script for each start. Do nothing if the inputs are the same.
const inputs = [
  fileURLToPath(import.meta.url),
  ...['index.js', 'wasm.js', glueName].map(name => path.join(dist, name))
];
const stamp = createHash('sha256')
  .update(Buffer.concat(inputs.map(file => fs.readFileSync(file))))
  .digest('hex');
const stampOf = directory => path.join(directory, 'stamp.txt');
if (fs.existsSync(stampOf(target)) && fs.readFileSync(stampOf(target), 'utf8') === stamp) {
  console.log(`vendor/sdk.mjs is up to date with @miden-sdk/miden-sdk ${version}.`);
  process.exit(0);
}

/** Replace the only occurrence of a text. Fail if the SDK changed. */
function replaceOnce(source, from, to) {
  const count = source.split(from).length - 1;
  if (count !== 1) throw new Error(`SDK ${version}: expected one "${from}", found ${count}. Update vendor-sdk.mjs.`);
  return source.replace(from, () => to);
}

fs.mkdirSync(work, { recursive: true });
for (const name of ['index.js', 'wasm.js']) fs.copyFileSync(path.join(dist, name), path.join(work, name));

let glue = fs.readFileSync(path.join(dist, glueName), 'utf8');
glue = replaceOnce(
  glue,
  'const module$1 = new URL("assets/miden_client_web.wasm", import.meta.url);',
  'const module$1 = __host.wasm;\nexport const wasmMemoryBytes = () => (wasm === undefined ? 0 : wasm.memory.buffer.byteLength);'
);
// All requests go through the fetch of the host, which adds the time limits.
glue = replaceOnce(glue, 'const ret = arg0.fetch(arg1, arg2);', 'const ret = fetch(arg1, arg2);');
fs.writeFileSync(path.join(work, glueName), glue);
fs.writeFileSync(
  path.join(work, 'entry.js'),
  `export * from './index.js';\nexport { wasmMemoryBytes } from './${glueName}';\n`
);

await build({
  entryPoints: [path.join(work, 'entry.js')],
  outfile: path.join(output, 'sdk.mjs'),
  bundle: true,
  format: 'iife',
  globalName: 'sdk',
  target: 'es2022',
  minifySyntax: true,
  minifyWhitespace: true,
  legalComments: 'none',
  logLevel: 'error',
  // The parameters hide the globals of the same name. The SDK logs IDs, so the host gives a silent console.
  // BroadcastChannel and addEventListener would keep a dropped copy in memory.
  banner: {
    js: 'export function createSdk(__host) { const { fetch, console } = __host; const BroadcastChannel = undefined, addEventListener = undefined;'
  },
  footer: { js: 'return sdk; }' }
});
fs.copyFileSync(path.join(dist, 'assets/miden_client_web.wasm'), path.join(output, 'miden_client_web.wasm'));
fs.rmSync(work, { recursive: true });
fs.writeFileSync(
  path.join(output, 'sdk.d.mts'),
  `type Sdk = typeof import('@miden-sdk/miden-sdk/lazy');
export interface SdkHost {
  readonly wasm: WebAssembly.Module;
  readonly fetch: typeof fetch;
  readonly console: Record<'debug' | 'error' | 'info' | 'log' | 'trace' | 'warn', () => void>;
}
export type VendoredSdk = Sdk & { readonly wasmMemoryBytes: () => number };
export function createSdk(host: SdkHost): VendoredSdk;
`
);
fs.writeFileSync(stampOf(output), stamp);
// The rename keeps a complete directory for a Worker that runs now.
fs.rmSync(target, { recursive: true, force: true });
fs.renameSync(output, target);
console.log(`Made vendor/sdk.mjs from @miden-sdk/miden-sdk ${version}.`);
