/** @jest-environment node */
/**
 * A date the wallet shows is written in the app language.
 *
 * `toLocaleString`, `toLocaleDateString` and `toLocaleTimeString` called with no locale, `undefined`
 * or `[]` use the device's language. Once another language is picked in Settings the rest of the
 * screen is in that language, and such a date ("Dec 5" in a German sentence) is not. This AST guard
 * finds every such call on a `new Date(...)` in production code; pass `appIntlLocale()` (or another
 * app-language tag) instead. A date held in a variable first is out of scope for this single-file scan.
 */

import fs from 'fs';
import path from 'path';
import ts from 'typescript';

const SRC = path.resolve(__dirname, '../..');
const PRODUCTION = /\.tsx?$/;
const EXCLUDED = /(\.(test|spec)\.tsx?$|\.d\.ts$|(^|\/)__(tests|mocks)__\/)/;
const DATE_FORMATTERS = new Set(['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']);

const sourceFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return PRODUCTION.test(entry.name) && !EXCLUDED.test(full) ? [full] : [];
  });

const unwrap = (expression: ts.Expression): ts.Expression => {
  let current = expression;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current)) {
    current = current.expression;
  }
  return current;
};

const isNewDate = (expression: ts.Expression): boolean => {
  const value = unwrap(expression);
  return ts.isNewExpression(value) && ts.isIdentifier(value.expression) && value.expression.text === 'Date';
};

/** No locale argument, or one that means "the device's": `undefined` or an empty list. */
const isDeviceLocale = (args: ts.NodeArray<ts.Expression>): boolean => {
  const [first] = args;
  if (!first) return true;
  const locale = unwrap(first);
  return (
    (ts.isIdentifier(locale) && locale.text === 'undefined') ||
    (ts.isArrayLiteralExpression(locale) && locale.elements.length === 0)
  );
};

const deviceLocaleDates = (file: string, text = fs.readFileSync(file, 'utf8')): string[] => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      DATE_FORMATTERS.has(node.expression.name.text) &&
      isNewDate(node.expression.expression) &&
      isDeviceLocale(node.arguments)
    ) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart());
      found.push(`${path.relative(SRC, file)}:${line + 1}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
};

describe('dates in the app language', () => {
  it('formats no date in the device language', () => {
    expect(sourceFiles(SRC).flatMap(file => deviceLocaleDates(file))).toEqual([]);
  });

  it('finds a date formatted in the device language', () => {
    const probe = path.join(SRC, 'lib/i18n/probe.ts');
    const text = [
      'export const a = new Date(0).toLocaleString();',
      'export const b = new Date(0).toLocaleDateString(undefined, { month: "short" });',
      'export const c = new Date(0).toLocaleTimeString([], { hour: "2-digit" });',
      'export const d = new Date(0).toLocaleDateString("de");',
      'export const e = (1000).toLocaleString();'
    ].join('\n');

    expect(deviceLocaleDates(probe, text)).toEqual([
      'lib/i18n/probe.ts:1',
      'lib/i18n/probe.ts:2',
      'lib/i18n/probe.ts:3'
    ]);
  });
});
