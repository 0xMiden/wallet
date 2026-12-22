/**
 * Every password field with a show toggle turns keyboard text assist off.
 *
 * The toggle flips `type` between 'password' and 'text'. Browsers turn capitalization,
 * autocorrect and spellcheck off on a type=password input, but once the password is shown the
 * field is a plain text input, where iOS and Android keyboards capitalize the first letter,
 * autocorrect words and learn what is typed. A password typed while shown can then be saved or
 * submitted with a capital first letter the user did not type, and offered back later as a
 * keyboard suggestion. `PASSWORD_TEXT_ASSIST` turns all three off, and this test checks that each
 * toggled field spreads it.
 */

import fs from 'fs';
import path from 'path';

const SRC = path.resolve(__dirname, '../..');

/** A `type={visible ? 'text' : 'password'}` prop, the toggle every password field here uses. */
const TOGGLED_TYPE = /type=\{\s*[A-Za-z.]+\s*\?\s*'text'\s*:\s*'password'\s*\}/g;

const sourceFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.tsx$/.test(entry.name) && !/\.test\.tsx$/.test(entry.name) ? [full] : [];
  });

/** The JSX opening tag around `index`: from the last `<TextField` before it to the first `/>` or `>` after it. */
function openingTag(contents: string, index: number): string {
  const start = contents.lastIndexOf('<TextField', index);
  if (start === -1) return '';
  let depth = 0;
  for (let i = start; i < contents.length; i++) {
    const char = contents[i];
    if (char === '{') depth++;
    else if (char === '}') depth--;
    else if (char === '>' && depth === 0) return contents.slice(start, i + 1);
  }
  return contents.slice(start);
}

describe('password fields with a show toggle', () => {
  const toggled: { file: string; tag: string }[] = [];
  for (const file of sourceFiles(SRC)) {
    const contents = fs.readFileSync(file, 'utf8');
    for (const match of contents.matchAll(TOGGLED_TYPE)) {
      toggled.push({ file: path.relative(SRC, file), tag: openingTag(contents, match.index ?? 0) });
    }
  }

  // Guards the guard: a regex that stops matching would make the next test pass on nothing.
  it('finds the toggled password fields', () => {
    expect(toggled.length).toBeGreaterThanOrEqual(7);
    expect(toggled.every(({ tag }) => tag.startsWith('<TextField'))).toBe(true);
  });

  it('spread PASSWORD_TEXT_ASSIST', () => {
    const missing = toggled.filter(({ tag }) => !/\{\.\.\.PASSWORD_TEXT_ASSIST\}/.test(tag)).map(({ file }) => file);
    expect(missing).toEqual([]);
  });
});
