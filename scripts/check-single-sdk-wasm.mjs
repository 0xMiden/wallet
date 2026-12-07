#!/usr/bin/env node
/**
 * Fails a build whose output ships the SDK wasm more than once, or ships any wasm no emitted
 * script or page names. Every copy of miden_client_web*.wasm is about 21 MB, and a second
 * Vite pass or a post-build copy step adds one silently: the 1.18.3 mobile packages carried
 * four identical copies, of which the app loads one.
 *
 *   node scripts/check-single-sdk-wasm.mjs <distDir>
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SDK_WASM = /^miden_client_web.*\.wasm$/;

function filesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name));
}

/** Every problem with the wasm files under `distDir`; empty when there is none. */
export function sdkWasmProblems(distDir) {
  const files = filesUnder(distDir);
  const wasm = files.filter(file => file.endsWith('.wasm'));
  const text = files
    .filter(file => /\.(m?js|html)$/.test(file))
    .map(file => readFileSync(file, 'utf8'))
    .join('\n');
  const rel = file => path.relative(distDir, file);
  const problems = [];
  const sdk = wasm.filter(file => SDK_WASM.test(path.basename(file)));
  if (sdk.length > 1) problems.push(`${sdk.length} copies of the SDK wasm: ${sdk.map(rel).join(', ')}`);
  for (const file of wasm) {
    if (!text.includes(path.basename(file))) problems.push(`no script or page references ${rel(file)}`);
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const distDir = process.argv[2];
  if (!distDir) {
    console.error('usage: check-single-sdk-wasm.mjs <distDir>');
    process.exit(2);
  }
  const problems = sdkWasmProblems(path.resolve(distDir));
  for (const problem of problems) console.error(`check-single-sdk-wasm: ${problem}`);
  if (problems.length) process.exit(1);
  console.log(`check-single-sdk-wasm: ${distDir} ships at most one SDK wasm, and every wasm is referenced`);
}
