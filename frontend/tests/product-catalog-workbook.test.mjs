import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { makeCatalogSampleWorkbook, readCatalogWorkbook } from '../src/lib/productCatalogWorkbook.ts';

const bytes = workbook => XLSX.write(workbook, { type: 'array', bookType: 'xlsx' });
const sample = rows => {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Catalog');
  return workbook;
};

test('the downloadable sample round-trips all three category levels with the master workbook headers', () => {
  const workbook = makeCatalogSampleWorkbook();
  assert.deepEqual(XLSX.utils.sheet_to_json(workbook.Sheets['Master File'], { header: 1 })[0], ['SKU / ITEMCODE', 'ITEM DESCRIPTION', 'CATEGORY']);
  const rows = readCatalogWorkbook(bytes(workbook));
  assert.deepEqual(rows.map(row => row.categoryPath), ['Instruments', 'Instruments > Forceps', 'Instruments > Forceps > Locking']);
  assert.ok(rows.every(row => row.currentStock === undefined && row.purchasePrice === undefined));
});

test('maps Item Code and Product Description and preserves formatted numbers and physical row positions', () => {
  const workbook = sample([['Title'], ['Item Code', 'Product Description', 'Category'], [], [12, 'Instrument', ' Parent> Child ']]);
  workbook.Sheets.Catalog.A4.z = '00000';
  const [row] = readCatalogWorkbook(bytes(workbook));
  assert.equal(row.sku, '00012');
  assert.equal(row.name, 'Instrument');
  assert.equal(row.rowNumber, 4);
  assert.equal(row.categoryPath, 'Parent > Child');
});

test('preserves legacy optional values, including explicit zero, and leaves blank fields out of the request', () => {
  const rows = readCatalogWorkbook(bytes(sample([
    ['SKU', 'Product Name', 'Master Stock', 'Cost Price (₱)'],
    ['A', 'Tool A', 0, '₱1,250.50'],
    ['B', 'Tool B', undefined, 0],
  ])));
  assert.equal(rows[0].currentStock, 0);
  assert.equal(rows[0].purchasePrice, 1250.50);
  assert.equal(rows[1].currentStock, undefined);
  assert.equal(rows[1].purchasePrice, 0);
});

test('identifies duplicate codes, malformed category paths, and invalid optional quantities by row', () => {
  const headers = ['Item Code', 'Item Description', 'Category', 'Qty'];
  assert.throws(() => readCatalogWorkbook(bytes(sample([headers, ['a', 'One'], ['A', 'Two']]))), /Row 3.*row 2/);
  for (const category of ['A > > C', 'A > B > C > D']) {
    assert.throws(() => readCatalogWorkbook(bytes(sample([headers, ['a', 'One', category]]))), /Row 2.*one to three/);
  }
  assert.throws(() => readCatalogWorkbook(bytes(sample([headers, ['a', 'One', undefined, 2.5]]))), /Row 2.*whole number/);
});
