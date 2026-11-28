import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as v from '../importation/importation.validation';
import { decimal } from './finance.calculations';
import { money, type Tx } from './phase3.shared';

type AverageCostReceipt = {
  id: string;
  productId: number;
  sku: string;
  productName: string;
  grnNumber: string;
  quantity: number;
  receivedAt: Date;
  priorSiteQuantity: number;
};

// The lot and the stock movement were written in the same QC placement transaction.
export function averageCostReceipts(
  db: Pick<Tx, '$queryRaw'>,
  company: string,
  supplierId: string,
  receiptLineIds?: string[],
) {
  const selected = receiptLineIds?.length
    ? Prisma.sql`AND line.id IN (${Prisma.join(receiptLineIds)})`
    : Prisma.empty;
  return db.$queryRaw<AverageCostReceipt[]>(Prisma.sql`
    SELECT line.id, product.id AS "productId", product.sku,
      product.name AS "productName", receipt."grnNumber", line."placedQty" AS quantity,
      placement.date AS "receivedAt", placement."priorSiteQuantity"
    FROM "GoodsReceiptLine" line
    JOIN "GoodsReceipt" receipt ON receipt.id = line."receiptId"
    JOIN "Shipment" shipment ON shipment.id = receipt."shipmentId" AND shipment.company = receipt.company
    JOIN "ShipmentLine" shipped ON shipped.id = line."shipmentLineId" AND shipped."shipmentId" = shipment.id
    JOIN "PurchaseOrderItem" item ON item.id = shipped."purchaseOrderItemId"
    JOIN "PurchaseOrder" purchase ON purchase.id = item."purchaseOrderId" AND purchase.company = receipt.company
    JOIN "Product" product ON product.id = item."productId" AND product.company = receipt.company
    JOIN LATERAL (
      SELECT count(*) AS count, sum(movement.quantity) AS quantity, min(movement.date) AS date,
        min(movement."previousStock") AS "priorSiteQuantity",
        bool_and(movement.quantity > 0 AND movement."previousStock" >= 0 AND
          movement."newStock"::bigint - movement."previousStock" = movement.quantity) AS valid
      FROM "WarehouseLot" lot
      JOIN "InventoryMovement" movement ON movement."lotId" = lot.id
      WHERE lot."receiptLineId" = line.id AND lot.company = receipt.company AND lot."productId" = product.id
        AND movement.company = receipt.company AND movement."productId" = product.id
        AND movement.type = 'RECEIVE' AND movement.reference = receipt."grnNumber"
        AND movement.remarks = 'QC accepted import receipt'
    ) placement ON placement.count = 1 AND placement.quantity = line."placedQty" AND placement.valid
    WHERE receipt.company = ${company} AND purchase."supplierId" = ${supplierId}
      AND product."deletedAt" IS NULL AND line."heldQty" = 0
      AND line."placedQty" > 0 AND line."placedQty" = line."acceptedQty"
      AND line."acceptedQty"::bigint + line."rejectedQty" = line."receivedQty"
      AND NOT EXISTS (SELECT 1 FROM "ProductAverageCost" cost WHERE cost."receiptLineId" = line.id)
      AND NOT EXISTS (
        SELECT 1 FROM "ProductAverageCost" cost
        WHERE cost.company = receipt.company AND cost."productId" = product.id AND cost."asOf" >= placement.date
      )
      ${selected}
    ORDER BY placement.date DESC, line.id
    LIMIT 200
  `);
}

export function averageCostLink(value: unknown) {
  const input = v.object(value);
  const suppliedQuantity = input.priorQuantity;
  const priorQuantity = v.integer(
    typeof suppliedQuantity === 'string' && /^\d{1,10}$/.test(suppliedQuantity)
      ? Number(suppliedQuantity)
      : suppliedQuantity,
    'Pre-receipt stock quantity',
  );
  const priorValue = money(input.priorValue, 'Pre-receipt inventory value');
  if (priorQuantity === 0 && !priorValue.isZero())
    throw new BadRequestException(
      'Pre-receipt inventory value must be zero when there is no stock.',
    );
  return {
    receiptLineId: v.text(input.receiptLineId, 'Receipt line', true, 200)!,
    priorQuantity,
    priorValue: priorValue.toFixed(2),
    basisReference: v.text(
      input.basisReference,
      'Inventory evidence reference',
      true,
      200,
    )!,
  };
}

const AverageDecimal = Prisma.Decimal.clone({ precision: 40 });

export async function verifiedBillAverageCosts(
  tx: Tx,
  company: string,
  supplierId: string,
  billItems: unknown[],
) {
  const linked = billItems.flatMap((raw, billLineIndex) => {
    const line = v.object(raw);
    if (line.averageCost === undefined) return [];
    if (line.accountCode !== '1200')
      throw new BadRequestException(
        'Average cost can only be recorded for inventory bill lines.',
      );
    return [
      {
        ...averageCostLink(line.averageCost),
        billLineIndex,
        receivedQuantity: v.integer(
          decimal(line.quantity, 'Bill quantity', true).toNumber(),
          'Bill quantity',
          1,
        ),
        receivedValue: money(line.subtotal, 'Net PHP bill line cost'),
      },
    ];
  });
  if (!linked.length) return [];
  v.unique(linked.map((line) => line.receiptLineId));
  const available = await averageCostReceipts(
    tx,
    company,
    supplierId,
    linked.map((line) => line.receiptLineId),
  );
  const byId = new Map(available.map((receipt) => [receipt.id, receipt]));
  const placements = new Set<string>();
  const verified = linked.map(({ receivedValue, ...link }) => {
    const receipt = byId.get(link.receiptLineId);
    if (!receipt)
      throw new ConflictException(
        'This receipt is unavailable or has already been verified. Choose an eligible receipt for this supplier.',
      );
    const placement = `${receipt.productId}:${receipt.receivedAt.getTime()}`;
    if (placements.has(placement))
      throw new BadRequestException(
        'Two receipts for the same product share a placement time and cannot be ordered safely.',
      );
    placements.add(placement);
    if (receipt.quantity !== link.receivedQuantity)
      throw new BadRequestException(
        'The bill quantity must match the quantity placed from this receipt.',
      );
    if (link.priorQuantity < receipt.priorSiteQuantity)
      throw new BadRequestException(
        'Pre-receipt stock must include at least the quantity already at the receiving site.',
      );
    const quantity = v.integer(
      link.priorQuantity + link.receivedQuantity,
      'Stock quantity after receipt',
      1,
    );
    const carryingValue = money(
      new AverageDecimal(link.priorValue)
        .add(receivedValue.toFixed(2))
        .toFixed(2),
      'Inventory value after receipt',
    );
    const unitCost = new AverageDecimal(carryingValue.toFixed(2))
      .div(quantity)
      .toFixed(6, Prisma.Decimal.ROUND_HALF_UP);
    return {
      ...link,
      productId: receipt.productId,
      asOf: receipt.receivedAt,
      receivedValue: receivedValue.toFixed(2),
      quantity,
      carryingValue: carryingValue.toFixed(2),
      unitCost,
    };
  });
  return verified.sort(
    (first, second) => first.asOf.getTime() - second.asOf.getTime(),
  );
}
