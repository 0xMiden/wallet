/** @jest-environment node */
/**
 * Every password field with a show toggle turns keyboard text assist off.
 *
 * The toggle flips `type` between 'password' and 'text'. Browsers turn capitalization,
 * autocorrect and spellcheck off on a type="password" input, but once the password is shown the
 * field is a plain text input, where iOS and Android keyboards capitalize the first letter,
 * autocorrect words and learn what is typed. A password typed while shown can then be saved or
 * submitted with a capital first letter the user did not type, and offered back later as a
 * keyboard suggestion. This AST guard inspects every JSX element whose effective `type` can
 * evaluate to both 'text' and 'password' and requires explicit `autoCapitalize="none"`,
 * `autoCorrect="off"`, and `spellCheck={false}` (or `secret` on `TextField`), with no later
 * spread or override clearing them. Cross-file hook/prop indirection (such as the legacy unused
 * `src/app/atoms/FormField.tsx` via `usePasswordToggle`) is out of scope for this single-file
 * AST scan.
 */

import fs from 'fs';
import path from 'path';
import ts from 'typescript';

const SRC = path.resolve(__dirname, '../..');
const PRODUCTION_TSX = /\.tsx$/;
const EXCLUDED_TSX = /(\.(test|spec)\.tsx$|(^|\/)__(tests|mocks)__\/)/;

const unwrap = (expression: ts.Expression): ts.Expression => {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
};

const staticString = (expression: ts.Expression): string | undefined => {
  const value = unwrap(expression);
  return ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value) ? value.text : undefined;
};

const staticStringAttr = (attr: ts.JsxAttribute): string | undefined => {
  if (!attr.initializer) return undefined;
  if (ts.isStringLiteral(attr.initializer)) return attr.initializer.text;
  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    return staticString(attr.initializer.expression);
  }
  return undefined;
};

const staticBooleanAttr = (attr: ts.JsxAttribute): boolean | undefined => {
  if (!attr.initializer) return true;
  if (!ts.isJsxExpression(attr.initializer) || !attr.initializer.expression) return undefined;
  const value = unwrap(attr.initializer.expression);
  if (value.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (value.kind === ts.SyntaxKind.FalseKeyword) return false;
  return undefined;
};

const bindingContains = (name: ts.BindingName, target: string): boolean => {
  if (ts.isIdentifier(name)) return name.text === target;
  return name.elements.some(element => ts.isBindingElement(element) && bindingContains(element.name, target));
};

const findInStatements = (
  statements: readonly ts.Statement[],
  target: string
): { found: true; initializer: ts.Expression | undefined } | { found: false } => {
  for (const statement of statements) {
    if (ts.isVariableStatement(statement)) {
      const isConst = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0;
      for (const declaration of statement.declarationList.declarations) {
        if (!bindingContains(declaration.name, target)) continue;
        if (isConst && ts.isIdentifier(declaration.name)) {
          return { found: true, initializer: declaration.initializer };
        }
        return { found: true, initializer: undefined };
      }
    } else if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      statement.name?.text === target
    ) {
      return { found: true, initializer: undefined };
    }
  }
  return { found: false };
};

const findConstInitializer = (name: string, fromNode: ts.Node): ts.Expression | undefined => {
  for (let current: ts.Node | undefined = fromNode.parent; current; current = current.parent) {
    if (ts.isBlock(current) || ts.isSourceFile(current)) {
      const result = findInStatements(current.statements, name);
      if (result.found) return result.initializer;
    } else if (ts.isCaseBlock(current)) {
      for (const clause of current.clauses) {
        const result = findInStatements(clause.statements, name);
        if (result.found) return result.initializer;
      }
    } else if (
      (ts.isForStatement(current) || ts.isForOfStatement(current) || ts.isForInStatement(current)) &&
      current.initializer &&
      ts.isVariableDeclarationList(current.initializer)
    ) {
      for (const declaration of current.initializer.declarations) {
        if (bindingContains(declaration.name, name)) return undefined;
      }
    } else if (ts.isFunctionLike(current)) {
      if (current.parameters.some(param => bindingContains(param.name, name))) return undefined;
      if (ts.isFunctionExpression(current) && current.name?.text === name) return undefined;
    } else if (ts.isCatchClause(current) && current.variableDeclaration) {
      if (bindingContains(current.variableDeclaration.name, name)) return undefined;
    }
  }
  return undefined;
};

const collectTypeValues = (expression: ts.Expression, values: Set<string>, visited: Set<ts.Expression>): void => {
  const value = unwrap(expression);
  if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) {
    values.add(value.text);
    return;
  }
  if (ts.isConditionalExpression(value)) {
    collectTypeValues(value.whenTrue, values, visited);
    collectTypeValues(value.whenFalse, values, visited);
    return;
  }
  if (ts.isIdentifier(value)) {
    const initializer = findConstInitializer(value.text, value);
    if (!initializer || visited.has(initializer)) return;
    const nextVisited = new Set(visited);
    nextVisited.add(initializer);
    collectTypeValues(initializer, values, nextVisited);
  }
};

const isToggledPasswordType = (attr: ts.JsxAttribute): boolean => {
  if (!attr.initializer || !ts.isJsxExpression(attr.initializer) || !attr.initializer.expression) return false;
  const values = new Set<string>();
  collectTypeValues(attr.initializer.expression, values, new Set());
  return values.has('text') && values.has('password');
};

interface ToggledField {
  file: string;
  line: number;
  tag: string;
  protected: boolean;
}

const scanSource = (file: string, contents: string): ToggledField[] => {
  const source = ts.createSourceFile(file, contents, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: ToggledField[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(source);
      const isTextField = ts.isIdentifier(node.tagName) && node.tagName.text === 'TextField';

      let typeAttr: ts.JsxAttribute | undefined;
      let autoCapitalize: string | undefined;
      let autoCorrect: string | undefined;
      let spellCheck: boolean | undefined;
      let secret: boolean | undefined;

      // Track effective attributes in source order. Spreads cannot prove protection and clear
      // earlier protection props, while keeping a detected toggled `type` flagged unless a later
      // explicit `type` overrides it.
      for (const prop of node.attributes.properties) {
        if (ts.isJsxSpreadAttribute(prop)) {
          autoCapitalize = undefined;
          autoCorrect = undefined;
          spellCheck = undefined;
          secret = undefined;
          continue;
        }
        const name = prop.name.getText(source);
        if (name === 'type') typeAttr = prop;
        else if (name === 'autoCapitalize') autoCapitalize = staticStringAttr(prop);
        else if (name === 'autoCorrect') autoCorrect = staticStringAttr(prop);
        else if (name === 'spellCheck') spellCheck = staticBooleanAttr(prop);
        else if (name === 'secret' && isTextField) secret = staticBooleanAttr(prop);
      }

      if (typeAttr && isToggledPasswordType(typeAttr)) {
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        const explicitOff = autoCapitalize === 'none' && autoCorrect === 'off' && spellCheck === false;
        const secretOff = isTextField && secret === true;
        found.push({ file, line, tag, protected: explicitOff || secretOff });
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(source);
  return found;
};

const productionTsxFiles = (dir: string): string[] =>
  fs
    .readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map(rel => rel.split(path.sep).join('/'))
    .filter(rel => PRODUCTION_TSX.test(rel) && !EXCLUDED_TSX.test(rel))
    .sort();

const scanFixture = (code: string) => scanSource('fixture.tsx', code);

describe('password text-assist guard self-tests', () => {
  it.each([
    [
      'explicit props on TextField',
      `<TextField type={show ? 'text' : 'password'} autoCapitalize="none" autoCorrect="off" spellCheck={false} />`
    ],
    [
      'explicit props on input before type',
      `<input autoCapitalize="none" autoCorrect="off" spellCheck={false} type={show ? 'text' : 'password'} />`
    ],
    ['secret TextField', `<TextField secret type={show ? 'text' : 'password'} />`],
    [
      'explicit props restored after spread',
      `<TextField {...props} type={show ? 'text' : 'password'} autoCapitalize="none" autoCorrect="off" spellCheck={false} />`
    ],
    [
      'string containing > and {} does not break attribute scanning',
      `<TextField placeholder="a > {b}" type={show ? 'text' : 'password'} autoCapitalize="none" autoCorrect="off" spellCheck={false} />`
    ]
  ])('accepts %s', (_label, code) => {
    const result = scanFixture(code);
    expect(result).toHaveLength(1);
    expect(result[0]?.protected).toBe(true);
  });

  it.each([
    [
      'unguarded input after a compliant TextField',
      `<><TextField type={show ? 'text' : 'password'} autoCapitalize="none" autoCorrect="off" spellCheck={false} /><input type={show ? 'text' : 'password'} /></>`,
      ['input']
    ],
    ['secret prop on raw input', `<input secret type={show ? 'text' : 'password'} />`, ['input']],
    ['reversed ternary', `<TextField type={hidden ? 'password' : 'text'} />`, ['TextField']],
    ['negated condition', `<TextField type={!hidden ? 'text' : 'password'} />`, ['TextField']],
    ['double-quoted literals', `<TextField type={show ? "text" : "password"} />`, ['TextField']],
    ['digits and underscores in condition', `<TextField type={show_2 ? 'text' : 'password'} />`, ['TextField']],
    [
      'local const indirection',
      `const inputType = show ? 'text' : 'password'; const view = <input type={inputType} />;`,
      ['input']
    ],
    [
      'shadowed const indirection chain',
      `const a = 'text'; function Outer() { const b = show ? a : 'password'; function Inner() { const a = b; return <input type={a} />; } }`,
      ['input']
    ],
    [
      'wrong autoCapitalize value',
      `<TextField type={show ? 'text' : 'password'} autoCapitalize="sentences" autoCorrect="off" spellCheck={false} />`,
      ['TextField']
    ],
    [
      'wrong autoCorrect value',
      `<TextField type={show ? 'text' : 'password'} autoCapitalize="none" autoCorrect="on" spellCheck={false} />`,
      ['TextField']
    ],
    [
      'wrong spellCheck value',
      `<TextField type={show ? 'text' : 'password'} autoCapitalize="none" autoCorrect="off" spellCheck={true} />`,
      ['TextField']
    ],
    [
      'missing spellCheck prop',
      `<TextField type={show ? 'text' : 'password'} autoCapitalize="none" autoCorrect="off" />`,
      ['TextField']
    ],
    [
      'later spread clears earlier explicit props',
      `<TextField autoCapitalize="none" autoCorrect="off" spellCheck={false} type={show ? 'text' : 'password'} {...props} />`,
      ['TextField']
    ],
    [
      'later explicit prop overrides earlier compliant value',
      `<TextField type={show ? 'text' : 'password'} autoCapitalize="none" autoCorrect="off" spellCheck={false} spellCheck={true} />`,
      ['TextField']
    ],
    [
      'later secret={false} overrides earlier secret',
      `<TextField type={show ? 'text' : 'password'} secret secret={false} />`,
      ['TextField']
    ]
  ])('flags %s', (_label, code, expectedTags) => {
    const unprotected = scanFixture(code)
      .filter(entry => !entry.protected)
      .map(entry => entry.tag);
    expect(unprotected).toEqual(expectedTags);
  });

  it('ignores comments, string literals, and shadowed non-const parameters', () => {
    expect(
      scanFixture(`
        const text = "<input type={show ? 'text' : 'password'} />";
        // <input type={show ? 'text' : 'password'} />
        const inputType = show ? 'text' : 'password';
        function Wrapper(inputType: string) {
          return <input type={inputType} />;
        }
      `)
    ).toEqual([]);
  });
});

describe('password fields with a show toggle', () => {
  const toggled = productionTsxFiles(SRC).flatMap(rel => scanSource(rel, fs.readFileSync(path.join(SRC, rel), 'utf8')));

  // Guards the guard: an AST check that stops matching would make the next test pass on nothing.
  it('finds the toggled password fields', () => {
    expect(toggled.length).toBeGreaterThanOrEqual(7);
  });

  it('turn capitalization, autocorrect and spellcheck off', () => {
    const missing = toggled.filter(entry => !entry.protected).map(entry => `${entry.file}:${entry.line}`);
    expect(missing).toEqual([]);
  });
});
