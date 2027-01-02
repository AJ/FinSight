import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import contracts from '../../../vitest.config.contracts';
import browser from '../../../playwright.config';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function vitestIntegrationFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return vitestIntegrationFiles(file);
    if (!/\.spec\.tsx?$/.test(file)) return [];
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    return source.statements.some(statement => ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text === 'vitest')
      ? [path.relative(root, file).replaceAll('\\', '/')] : [];
  });
}

describe('test runner ownership', () => {
  it('keeps every Vitest integration contract in its runner and out of Playwright', () => {
    const files = vitestIntegrationFiles(path.join(root, 'tests/integration'));
    expect(files).toContain('tests/integration/parserNeutralizationBoundary.spec.ts');
    // These paths are explicit: adding another Vitest integration file without
    // assigning a runner must fail this guard, rather than silently skipping it.
    expect([...(contracts.test?.include ?? [])].sort()).toEqual(files.sort());
    const ignores = Array.isArray(browser.testIgnore) ? browser.testIgnore : [browser.testIgnore];
    for (const file of files) expect(ignores).toContain(`**/${path.basename(file)}`);
  });
});
