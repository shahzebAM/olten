import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

// Keep handlers, requests, numbering, permissions and financial expressions
// stable while permitting screen-only classes and control labels. The OS
// baseline includes the approved VAT display and the product picker above the compact grid.
const baseline = {
  CreateOSModule: {
    code: '92849474f1c8ce7bd9b042ddba0f3e4628f3b352729833a3ba7083f2ccd343a8',
    documentMarker: '{/* FINALIZED PRINT MODAL */}',
    documents: 'db549a2097fc23cf2097106d47140cd72b5e4835e0c3b2dd35b6da5514dbe2ba',
  },
  PurchaseOrdersModule: {
    // VAT and the add-row control are docked below the scrollable items.
    code: '46298972c837c171abe5e5e5b999aad6a15b3a1b4de8fdcb4752ca7375e6e551',
    documentMarker: '{/* RECEIVE PO MODAL */}',
    documents: 'd869f3a02223f4818088da9fa7fcac17c7ea9549e70493f33534fe2123b1c08c',
  },
};
const hash = text => createHash('sha256').update(text).digest('hex');

for (const [name, expected] of Object.entries(baseline)) {
  const source = readFileSync(new URL(`../src/modules/${name}.tsx`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const tree = ts.createSourceFile(`${name}.tsx`, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

  test(`${name} responsive editor preserves business code and data-bound content`, () => {
    const transformed = ts.transform(tree, [context => {
      const visit = node => {
        if (ts.isImportDeclaration(node) && !node.importClause && node.moduleSpecifier.text === './order-entry-workspace.css') return undefined;
        if (ts.isJsxText(node) && !node.text.trim()) return undefined;
        if (ts.isJsxElement(node) && node.openingElement.tagName.getText(tree) === 'span'
          && node.openingElement.attributes.properties.some(attribute => ts.isJsxAttribute(attribute)
            && attribute.name.getText(tree) === 'className' && ts.isStringLiteral(attribute.initializer)
            && attribute.initializer.text === 'order-entry-label')) return undefined;
        if (ts.isJsxAttribute(node) && ['className', 'aria-label', 'aria-pressed', 'role', 'tabIndex'].includes(node.name.getText(tree))) return undefined;
        if (ts.isJsxAttribute(node) && ['id', 'htmlFor'].includes(node.name.getText(tree))
          && ts.isStringLiteral(node.initializer) && node.initializer.text === 'purchase-order-supplier') return undefined;
        return ts.visitEachChild(node, visit, context);
      };
      return node => ts.visitNode(node, visit);
    }]);
    try {
      const printed = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed }).printFile(transformed.transformed[0]).replace(/[ \t]+$/gm, '');
      assert.equal(hash(printed), expected.code);
    } finally { transformed.dispose(); }
  });

  test(`${name} document previews, print markup and document actions remain unchanged`, () => {
    const start = source.indexOf(expected.documentMarker);
    assert.notEqual(start, -1);
    assert.equal(hash(source.slice(start)), expected.documents);
  });
}
