import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
const require = createRequire(import.meta.url);

// Undo only the reviewed additions so the original schema remains protected.
// Keep the original payroll/whole-schema hashes and their approval chain intact.
function withoutApprovedInventorySchema(content) {
  const approval = JSON.parse(readFileSync(new URL('./fixtures/wilcare-nonpayroll-schema-20261127.json', import.meta.url), 'utf8'));
  assert.equal(approval.targetBaselineCommit, 'b1d2a04615a58b3e0ff6fe80285d0a22621b3ee5');
  assert.equal(approval.sourceCommit, '6d6b28c');
  assert.deepEqual(Object.keys(approval.addedFieldLines), ['Product', 'Supplier', 'GoodsReceiptLine', 'WarehouseLot', 'InventoryMovement']);
  assert.deepEqual(Object.keys(approval.replacedFieldLines), ['Product']);
  assert.deepEqual(Object.keys(approval.addedModels), ['ProductAverageCost']);
  const hierarchy = JSON.parse(readFileSync(new URL('./fixtures/product-category-schema-20261203.json', import.meta.url), 'utf8'));
  const fieldsByModel = {
    ...approval.addedFieldLines,
    Product: [...approval.addedFieldLines.Product, ...hierarchy.addedFieldLines],
    ShipmentLine: [
      '  currency String?',
      '  exchangeRate Decimal? @db.Decimal(18, 6)',
      '  foreignUnitCost Decimal? @db.Decimal(18, 6)',
      '  foreignAmount Decimal? @db.Decimal(18, 6)',
      '  phpAmount Decimal? @db.Decimal(18, 2)',
    ],
    FinancePayment: [
      '  currency String @default("PHP")',
      '  exchangeRate Decimal @default(1) @db.Decimal(18, 6)',
      '  foreignAmount Decimal? @db.Decimal(18, 2)',
    ],
    FinanceAllocation: ['  foreignAmount Decimal? @db.Decimal(18, 2)'],
  };
  let schema = content;
  for (const [model, fields] of Object.entries(fieldsByModel)) {
    const models = [...schema.matchAll(new RegExp(`^model ${model} \\{[\\s\\S]*?^\\}`, 'gm'))];
    assert.equal(models.length, 1, `The approved ${model} model must occur once`);
    const original = models[0][0];
    let block = original;
    for (const field of fields) {
      assert.equal(block.split('\n').filter(line => line === field).length, 1, `${model}: exact added field occurs once inside its model: ${field}`);
      block = block.replace(`\n${field}\n`, '\n');
    }
    for (const replacement of approval.replacedFieldLines[model] ?? []) {
      assert.equal(block.split('\n').filter(line => line === replacement.after).length, 1, `${model}: nullable purchase price occurs once`);
      assert.equal(block.split('\n').filter(line => line === replacement.before).length, 0);
      block = block.replace(`\n${replacement.after}\n`, `\n${replacement.before}\n`);
    }
    // The movement index added this one blank line before the original closing brace.
    if (model === 'InventoryMovement') {
      assert.ok(block.endsWith('\n\n}'));
      block = block.slice(0, -3) + '\n}';
    }
    schema = schema.replace(original, block);
  }
  for (const [model, lines] of Object.entries({
    ...approval.addedModels,
    ProductCategory: hierarchy.addedModel,
    RetiredSalesDocumentNumber: [
      'model RetiredSalesDocumentNumber {',
      '  family String',
      '  number String',
      '  @@id([family, number])',
      '}',
    ],
  })) {
    const models = [...schema.matchAll(new RegExp(`^model ${model} \\{[\\s\\S]*?^\\}`, 'gm'))];
    assert.equal(models.length, 1, `The added ${model} model must occur once`);
    assert.equal(models[0][0], lines.join('\n'), `${model}: the entire added model is fixed to the reviewed definition`);
    schema = schema.replace(models[0][0], '');
  }
  return schema;
}

test('workspace shell provides accessible navigation, company context and a skip target', () => {
  const source = readFileSync(new URL('../src/components/ErpShell.tsx', import.meta.url), 'utf8');
  const exports = {};
  runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, { exports, require: id => id === './ClearTransactionsDialog' ? { default: () => null } : require(id) });
  const props = { company: 'Company A', title: 'Books', username: 'demo', navigation: React.createElement('nav', null, 'Authorized modules'), onWorkspace() {}, onChangeCompany() {}, onLogout() {} };
  const html = renderToStaticMarkup(React.createElement(exports.default, props, React.createElement('p', null, 'Saved records')));
  assert.match(html, /href="#erp-main"/);
  assert.match(html, /id="erp-main"/);
  assert.match(html, /aria-label="Workspace navigation"/);
  assert.match(html, /aria-label="Collapse navigation" aria-expanded="true"/);
  assert.match(html, /aria-label="Open navigation" aria-controls="erp-navigation" aria-expanded="false"/);
  for (const text of ['Company A', 'Authorized modules', 'Saved records', 'Switch company', 'Sign out']) assert.ok(html.includes(text));
  assert.doesNotMatch(html, /Clear transactions/);
  const admin = renderToStaticMarkup(React.createElement(exports.default, { ...props, transactionReset: { companyId: 'company-a', apiBaseUrl: '' } }));
  assert.match(admin, /Switch company<\/button><button[^>]*aria-label="Clear transactions for Company A"/);
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /isCurrentUserSuperAdmin = currentUser\?\.role === 'Super Admin'/);
  assert.match(app, /resetCompanyId = isCurrentUserSuperAdmin \? companies\.find\(company => company\.name === selectedCompany\)\?\.id : null/);
});

test('payroll route remains outside the new shell and its opt-in screen styles', () => {
  const source = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const tree = ts.createSourceFile('App.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let found = false;
  function visit(node) {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(tree) === 'ErpShell') {
      let parent = node.parent;
      while (parent && !ts.isConditionalExpression(parent)) parent = parent.parent;
      assert.ok(parent, 'The shell must have an explicit route boundary');
      assert.match(parent.condition.getText(tree), /activeModule\s*!==\s*'payroll'/);
      assert.equal(parent.whenFalse.getText(tree), 'renderModule()');
      found = true;
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert.ok(found);
  const css = readFileSync(new URL('../src/erp.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /(?:^|\n)\s*(?:body|html|:root|\*)\s*[{,]/);
});

test('direct warehouse and delivery navigation remounts the requested initial view', () => {
  const source = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(source, /FulfillmentModule key=\{\[selectedCompany, activeModule\]\.join\('-'\)\}/);
  assert.match(source, /standalone=\{activeModule === 'ai_docs'\}/);
});

test('approved rest-day calculator and profile changes preserve the other protected baselines', () => {
  const baseline = JSON.parse(readFileSync(new URL('./fixtures/payroll-protected-hashes.json', import.meta.url), 'utf8').replace(/^\uFEFF/, ''));
  const approved = JSON.parse(readFileSync(new URL('./fixtures/payroll-excel-approval.json', import.meta.url), 'utf8'));
  const restDayApproved = JSON.parse(readFileSync(new URL('./fixtures/payroll-rest-day-approval.json', import.meta.url), 'utf8'));
  const workflowApproved = JSON.parse(readFileSync(new URL('./fixtures/payroll-workflow-approval.json', import.meta.url), 'utf8'));
  const sameDayApproved = JSON.parse(readFileSync(new URL('./fixtures/payroll-same-day-breaks-approval.json', import.meta.url), 'utf8'));
  const quickEntryApproved = JSON.parse(readFileSync(new URL('./fixtures/payroll-quick-entry-approval.json', import.meta.url), 'utf8'));
  const removalApproved = JSON.parse(readFileSync(new URL('./fixtures/payroll-session-removal-approval.json', import.meta.url), 'utf8'));
  const fixedSalaryApproved = JSON.parse(readFileSync(new URL('./fixtures/payroll-fixed-salary-approval.json', import.meta.url), 'utf8'));
  assert.equal(fixedSalaryApproved.parentCommit, '85eced3153af3ea56aabd22de0ac8270d4d3d705');
  assert.deepEqual(fixedSalaryApproved.scope, ['selected-fixed-salary-worked-day-deductions']);
  assert.equal(removalApproved.parentCommit, '49e61e49d22f5b74d4edf81eb7a2183118251f97');
  assert.equal(removalApproved.previousApproval, 'payroll-quick-entry-approval.json');
  assert.deepEqual(removalApproved.scope, ['attendance-session-removal']);
  assert.equal(quickEntryApproved.parentCommit, 'c96e6ec5fbde0defdef8c8a93d6238de1ec709f0');
  assert.equal(quickEntryApproved.previousApproval, 'payroll-same-day-breaks-approval.json');
  assert.deepEqual(quickEntryApproved.scope, ['manual-attendance-compact-time-entry']);
  assert.equal(restDayApproved.parentCommit, '9cde900d7d5e062b234bceb9c01df6935ff9aa71');
  assert.equal(restDayApproved.previousApproval, 'payroll-excel-approval.json');
  assert.equal(baseline.length, 7);
  for (const entry of baseline) {
    const content = readFileSync(new URL(`../../${entry.File.replaceAll('\\', '/')}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
    if (entry.ApprovedAllocationModels) {
      assert.deepEqual(entry.ApprovedAllocationModels, ['FinanceDocument', 'FinancePayment', 'FinanceAllocation', 'LedgerAccount', 'LedgerEntry', 'CashAccountSetting', 'CashFlowClassification']);
      // Shared menu settings add only one model and this exact optional Company relation.
      // Removing those additions retains the original 8eb736a protected schema hash.
      assert.deepEqual(entry.ApprovedPresentationModels, ['CompanyNavigation']);
      assert.match(content, /^  navigation CompanyNavigation\?$/m);
      assert.deepEqual(workflowApproved.addedSettingsField, { model: 'Settings', name: 'payrollDefaults', type: 'Json?' });
      assert.match(content, /model Settings \{[^}]*\n  payrollDefaults Json\?\n/);
      assert.equal([...content.matchAll(/^  payrollDefaults Json\?$/gm)].length, 1);
      const protectedSchema = [...entry.ApprovedAllocationModels, ...entry.ApprovedPresentationModels].reduce((text, name) => text.replace(new RegExp(`model ${name} \\{[\\s\\S]*?\\n\\}`, 'g'), ''), withoutApprovedInventorySchema(content)).replace(/^  navigation CompanyNavigation\?\n/m, '').replace(/^  payrollDefaults Json\?\n/m, '').replace(/\n{3,}/g, '\n\n');
      assert.equal(createHash('sha256').update(protectedSchema).digest('hex').toUpperCase(), entry.ProtectedSchemaSHA256, 'All schema models outside approved finance metadata and shared menu settings remain unchanged');
    } else if (entry.File.replaceAll('\\', '/') === 'backend/src/employees/attendance-calculator.ts') {
      assert.equal(approved.previousCalculatorSHA256, entry.SHA256);
      assert.equal(restDayApproved.previousCalculatorSHA256, approved.calculatorSHA256);
      assert.equal(sameDayApproved.previousCalculatorSHA256, restDayApproved.calculatorSHA256);
      assert.deepEqual(sameDayApproved.scope, ['same-day-session-break-accounting', 'payroll-break-explanation']);
      assert.equal(fixedSalaryApproved.previousCalculatorSHA256, sameDayApproved.calculatorSHA256);
      assert.equal(createHash('sha256').update(content).digest('hex').toUpperCase(), fixedSalaryApproved.calculatorSHA256, entry.File);
    } else if (entry.File.replaceAll('\\', '/') === 'frontend/src/modules/PayrollProfileEditor.tsx') {
      assert.equal(restDayApproved.previousProfileEditorSHA256, entry.SHA256);
      assert.equal(workflowApproved.previousProfileEditorSHA256, restDayApproved.profileEditorSHA256);
      assert.equal(fixedSalaryApproved.previousProfileEditorSHA256, workflowApproved.profileEditorSHA256);
      assert.equal(createHash('sha256').update(content).digest('hex').toUpperCase(), fixedSalaryApproved.profileEditorSHA256, entry.File);
    } else if (entry.File.replaceAll('\\', '/') === 'backend/src/employees/payroll-profile.ts') {
      assert.equal(workflowApproved.previousProfileHelpersSHA256, entry.SHA256);
      assert.equal(fixedSalaryApproved.previousProfileHelpersSHA256, workflowApproved.profileHelpersSHA256);
      assert.equal(createHash('sha256').update(content).digest('hex').toUpperCase(), fixedSalaryApproved.profileHelpersSHA256, entry.File);
      const basisResolver = content.slice(content.indexOf('export function resolvePayrollBasis('));
      assert.equal(createHash('sha256').update(basisResolver).digest('hex'), workflowApproved.basisResolverSHA256, 'Existing payroll basis formulas remain unchanged');
    } else if (entry.File.replaceAll('\\', '/') === 'frontend/src/modules/AttendanceEntryGrid.tsx') {
      assert.equal(quickEntryApproved.previousGridSHA256, 'B6516D67B57085337ECC5B108AF613076434FBAE4C61EF79D7EDE988B1144855');
      assert.equal(removalApproved.previousGridSHA256, quickEntryApproved.gridSHA256);
      assert.equal(createHash('sha256').update(content).digest('hex').toUpperCase(), removalApproved.gridSHA256, 'Only approved per-session removal extends the quick-entry grid');
    } else if (entry.File.replaceAll('\\', '/') === 'frontend/src/lib/attendanceEntry.ts') {
      assert.equal(quickEntryApproved.previousEntryHelpersSHA256, entry.SHA256);
      assert.equal(removalApproved.previousEntryHelpersSHA256, quickEntryApproved.entryHelpersSHA256);
      assert.equal(createHash('sha256').update(content).digest('hex').toUpperCase(), removalApproved.entryHelpersSHA256, 'Only approved session removal and draft preservation extend the attendance helpers');
    } else assert.equal(createHash('sha256').update(content).digest('hex').toUpperCase(), entry.SHA256, entry.File);
  }
});

test('the QuickBooks-inspired palette retains readable primary actions and hides the closed mobile menu', () => {
  const css = readFileSync(new URL('../src/erp.css', import.meta.url), 'utf8');
  assert.match(css, /--erp-green:\s*#218409/);
  assert.match(css, /background: #282828/);
  assert.match(css, /\.erp-sidebar \{ width: 244px; visibility: hidden/);
  const luminance = hex => {
    const channels = hex.match(/../g).map(value => parseInt(value, 16) / 255).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  };
  assert.ok((luminance('ffffff') + 0.05) / (luminance('218409') + 0.05) >= 4.5);
});
