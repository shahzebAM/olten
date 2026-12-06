import { BadRequestException } from '@nestjs/common';
import {
  amount,
  integer,
  object,
  text,
} from '../importation/importation.validation';

export function importSkuKey(sku: string) {
  return sku.trim().toLowerCase();
}

export function readProductCatalogImport(input: unknown) {
  const { rows, username } = object(input);
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > 3000) {
    throw new BadRequestException(
      'Import between 1 and 3,000 product rows at a time.',
    );
  }
  const seen = new Map<string, number>();
  return {
    username: text(username, 'Import user', false, 200) ?? 'Catalog import',
    rows: rows.map((value: unknown, index) => {
      const row = object(value);
      const rowNumber =
        row.rowNumber === undefined
          ? index + 2
          : integer(row.rowNumber, 'Spreadsheet row', 1);
      const label = `Row ${rowNumber}`;
      const sku = text(row.sku, `${label} item code`, true, 200)!;
      const name = text(row.name, `${label} product name`, true, 2000)!;
      const key = importSkuKey(sku);
      const duplicate = seen.get(key);
      if (duplicate !== undefined) {
        throw new BadRequestException(
          `${label} repeats the item code from row ${duplicate}.`,
        );
      }
      seen.set(key, rowNumber);
      const path = text(row.categoryPath, `${label} category`, false, 310)
        ?.split('>')
        .map((part) => part.trim());
      if (
        path &&
        (path.length > 3 || path.some((part) => !part || part.length > 100))
      ) {
        throw new BadRequestException(
          `${label} must have one to three category levels, each containing 1–100 characters.`,
        );
      }
      return {
        rowNumber,
        sku,
        key,
        name,
        path,
        currentStock:
          row.currentStock === undefined
            ? undefined
            : integer(row.currentStock, `${label} master stock`),
        purchasePrice:
          row.purchasePrice === undefined
            ? undefined
            : amount(row.purchasePrice, `${label} cost price`),
      };
    }),
  };
}
