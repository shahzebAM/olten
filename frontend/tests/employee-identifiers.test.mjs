import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const { outputText } = ts.transpileModule(readFileSync(new URL('../src/lib/employeeIdentifiers.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { emptyEmployeeIdentifiers, getEmployeeIdentifierChanges, readMaskedEmployeeIdentifiers } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);

test('employee responses retain only approved masks or a hidden-value indicator', () => {
  assert.deepEqual(readMaskedEmployeeIdentifiers({
    bankAccount: '012345678901',
    tin: '•••• 4567',
    sssNumber: '•••• 1234567890',
    philhealth: '••••',
    pagIbig: null,
  }), {
    bankAccount: '••••',
    tin: '•••• 4567',
    sssNumber: '••••',
    philhealth: '••••',
    pagIbig: null,
  });
});

test('a blank identifier draft sends no replacements and typed numbers replace only their fields', () => {
  assert.deepEqual(getEmployeeIdentifierChanges(emptyEmployeeIdentifiers), {});
  assert.deepEqual(getEmployeeIdentifierChanges({
    ...emptyEmployeeIdentifiers,
    bankAccount: ' 0012345678 ',
    tin: '•••• 4567',
    sssNumber: ' ',
    philhealth: '1234-5678-9012',
    pagIbig: '0001-2345-6789',
  }), {
    bankAccount: '0012345678',
    philhealth: '1234-5678-9012',
    pagIbig: '0001-2345-6789',
  });
});
