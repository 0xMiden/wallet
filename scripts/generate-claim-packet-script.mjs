#!/usr/bin/env node
import * as sdk from '@miden-sdk/miden-sdk';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const MASM_PATH = path.join(REPO_ROOT, 'src/lib/miden/claim-links/masm/claim_packet.masm');
const OUTPUT_PATH = path.join(REPO_ROOT, 'public/bread-links/note-scripts.json');
const ROOTS_PATH = path.join(REPO_ROOT, 'src/lib/miden/claim-links/note-script-roots.ts');

async function main() {
  const checkOnly = process.argv.includes('--check');
  const code = fs.readFileSync(MASM_PATH, 'utf8');
  const client = await sdk.MidenClient.createMock();

  try {
    const script = await client.compile.noteScript({ code });
    try {
      const root = script.root().toHex().toLowerCase();
      const bytes = script.serialize();
      if (bytes.length < 4 || Buffer.from(bytes.subarray(0, 4)).toString('ascii') !== 'MAST') {
        throw new Error('Compiled claim_packet script is missing MAST header');
      }

      const payload = {
        claimPacket: {
          root,
          byteLength: bytes.length,
          serializedBase64: Buffer.from(bytes).toString('base64')
        }
      };

      const serializedJson = `${JSON.stringify(payload, null, 2)}\n`;

      if (checkOnly) {
        const existing = JSON.parse(fs.readFileSync(OUTPUT_PATH, 'utf8'));
        const rootsSource = fs.readFileSync(ROOTS_PATH, 'utf8');
        if (existing?.claimPacket?.root?.toLowerCase() !== root) {
          throw new Error(`Asset root mismatch: expected ${root}, got ${existing?.claimPacket?.root}`);
        }
        if (existing?.claimPacket?.byteLength !== bytes.length) {
          throw new Error(`Asset length mismatch: expected ${bytes.length}, got ${existing?.claimPacket?.byteLength}`);
        }
        if (!rootsSource.includes(`'${root}'`)) {
          throw new Error(`note-script-roots.ts is missing pinned root ${root}`);
        }
        if (!rootsSource.includes(`${bytes.length};`)) {
          throw new Error(`note-script-roots.ts is missing pinned byteLength ${bytes.length}`);
        }
        console.log(`Verified claimPacket script root=${root} byteLength=${bytes.length}`);
        return;
      }

      fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
      fs.writeFileSync(OUTPUT_PATH, serializedJson, 'utf8');
      console.log(`Wrote ${path.relative(REPO_ROOT, OUTPUT_PATH)} (root=${root}, byteLength=${bytes.length})`);
    } finally {
      if (typeof script.free === 'function') {
        script.free();
      }
    }
  } finally {
    await client.terminate();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
