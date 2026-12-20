/** @jest-environment node */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

it('launches the fake SDK diagnostic through a plain Node entry point', () => {
  const harness = readFileSync(join(__dirname, 'stale-foreign-load.test.ts'), 'utf8');
  const startsDriver = /\bspawnSync\(\s*process\.execPath,\s*\[\s*driver\s*\]\s*,/.test(harness);

  expect(startsDriver).toBe(true);
});
