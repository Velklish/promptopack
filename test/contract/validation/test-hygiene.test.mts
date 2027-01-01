import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

const suites = globSync('test/**/*.test.*');

test('test files belong to a layer and a domain', () => {
  const layer = '(?:unit|contract|integration|e2e)';
  const pattern = new RegExp(`^test/(?:${layer}/[^/]+|modules/${layer})/[^/]+\\.test\\.mts$`);
  assert.deepEqual(
    suites.filter((file) => !pattern.test(file.split(path.sep).join('/'))),
    [],
  );
});

test('scripts and tests use native TypeScript modules', () => {
  assert.deepEqual(globSync(['test/**/*.mjs', 'scripts/**/*.mjs']), []);
});

test('test titles describe behavior without task IDs and bodies fit in 60 lines', () => {
  const violations: string[] = [];
  for (const file of suites) {
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const line = (offset: number) => source.getLineAndCharacterOfPosition(offset).line + 1;
    function inspect(node: ts.Node) {
      if (
        ts.isCallExpression(node) &&
        /^(?:t\.)?test(?:\.(?:only|skip|todo))?$/.test(node.expression.getText())
      ) {
        const title = node.arguments[0].getText();
        const location = file + ':' + line(node.getStart());
        if (/(?:PP|BL)-\d+|\.001/.test(title)) violations.push(`${location} task ID in ${title}`);
        const callback = node.arguments.at(-1);
        if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
          const lines = line(callback.body.end) - line(callback.body.getStart()) + 1;
          if (lines > 60) violations.push(`${location} ${lines} lines in ${title}`);
        }
      }
      ts.forEachChild(node, inspect);
    }
    inspect(source);
  }
  assert.deepEqual(violations, []);
});
