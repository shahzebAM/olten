import * as XLSX from 'xlsx';

export type CatalogWorkbookRow = {
  rowNumber: number;
  sku: string;
  name: string;
  categoryPath?: string;
  currentStock?: number;
  purchasePrice?: number;
};

const headers = ['SKU / ITEMCODE', 'ITEM DESCRIPTION', 'CATEGORY'];

function productColumns(row: string[]) {
  const keys = row.map(value => value.toLowerCase().replace(/[^a-z0-9]/g, ''));
  const column = (...aliases: string[]) => aliases.map(alias => keys.indexOf(alias)).find(index => index >= 0) ?? -1;
  return {
    sku: column('skuitemcode', 'itemcodesku', 'sku', 'itemcode'),
    name: column('productname', 'itemdescription', 'productdescription', 'name'),
    category: column('category', 'productcategory', 'categorypath'),
    stock: column('masterstock', 'qty', 'quantity'),
    cost: column('costprice', 'cost'),
  };
}

function numberCell(sheet: XLSX.WorkSheet, row: number, column: number, display: string, label: string) {
  if (!display) return undefined;
  const cell = sheet[XLSX.utils.encode_cell({ r: row, c: column })];
  const numeric = display.trim().replace(/^(?:₱|PHP)\s*/i, '');
  const textNumber = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(numeric);
  const value = typeof cell?.v === 'number' ? cell.v : textNumber ? Number(numeric.replaceAll(',', '')) : NaN;
  if (!Number.isFinite(value) || value < 0) throw new Error(`${label} must be a non-negative number.`);
  return value;
}

export function readCatalogWorkbook(bytes: ArrayBuffer | Uint8Array): CatalogWorkbookRow[] {
  const workbook = XLSX.read(bytes, { type: 'array' });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  if (!sheet?.['!ref']) throw new Error('The worksheet is empty.');
  const range = XLSX.utils.decode_range(sheet['!ref']);
  if (range.e.r - range.s.r > 4000 || range.e.c - range.s.c > 200) {
    throw new Error('The worksheet is too large. Put up to 3,000 products in a clean copy of the template.');
  }
  const values = XLSX.utils.sheet_to_json<string[]>(sheet, { header: 1, raw: false, defval: '', blankrows: true });
  const candidates = values.slice(0, 25).map(productColumns);
  const header = candidates.findIndex(columns => columns.sku >= 0 && columns.name >= 0);
  if (header < 0) throw new Error('Use an SKU or Item Code column and an Item Description, Product Description, or Product Name column.');
  const columns = candidates[header];
  const seen = new Map<string, number>();
  const rows: CatalogWorkbookRow[] = [];
  for (let index = header + 1; index < values.length; index++) {
    const value = (column: number) => values[index][column]?.trim() ?? '';
    const sku = value(columns.sku);
    const name = value(columns.name);
    const category = value(columns.category);
    const stock = value(columns.stock);
    const cost = value(columns.cost);
    if (!sku && !name && !category && !stock && !cost) continue;
    const row = range.s.r + index;
    const rowNumber = row + 1;
    const label = `Row ${rowNumber}`;
    if (!sku || !name) throw new Error(`${label} needs both an item code and a product name.`);
    const previous = seen.get(sku.toLowerCase());
    if (previous !== undefined) throw new Error(`${label} repeats the item code from row ${previous}.`);
    seen.set(sku.toLowerCase(), rowNumber);
    const parts = category ? category.split('>').map(part => part.trim()) : undefined;
    if (parts && (parts.length > 3 || parts.some(part => !part || part.length > 100))) {
      throw new Error(`${label} must have one to three category levels, each containing 1–100 characters.`);
    }
    const currentStock = numberCell(sheet, row, range.s.c + columns.stock, stock, `${label} master stock`);
    if (currentStock !== undefined && !Number.isSafeInteger(currentStock)) {
      throw new Error(`${label} master stock must be a whole number.`);
    }
    rows.push({ rowNumber, sku, name, categoryPath: parts?.join(' > '), currentStock,
      purchasePrice: numberCell(sheet, row, range.s.c + columns.cost, cost, `${label} cost price`),
    });
  }
  if (!rows.length) throw new Error('The worksheet does not contain any products.');
  if (rows.length > 3000) throw new Error('Import up to 3,000 products at a time.');
  return rows;
}

export function makeCatalogSampleWorkbook() {
  const sheet = XLSX.utils.aoa_to_sheet([
    headers,
    ['EXAMPLE-001', 'Sample instrument tray', 'Instruments'],
    ['EXAMPLE-002', 'Sample straight forceps', 'Instruments > Forceps'],
    ['EXAMPLE-003', 'Sample curved locking forceps', 'Instruments > Forceps > Locking'],
  ]);
  sheet['!cols'] = [{ wch: 21 }, { wch: 41 }, { wch: 38 }];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, 'Master File');
  return workbook;
}
