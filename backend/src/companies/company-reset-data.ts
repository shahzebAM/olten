import { ConflictException } from '@nestjs/common';
import {
  initializeAccounts,
  type Actor,
  type Tx,
} from '../phase3/phase3.shared';

export const COMPANY_RESET_TABLES = [
  'AccountingJournal',
  'AccountingMapping',
  'BankReconciliation',
  'BankStatementLine',
  'CashAccountSetting',
  'CashFlowClassification',
  'Customer',
  'CustomerOrder',
  'CustomerOrderLine',
  'CycleCount',
  'CycleCountLine',
  'Delivery',
  'DeliveryItem',
  'DeliveryPick',
  'DeliveryPod',
  'DeliverySource',
  'DeviceAsset',
  'Document',
  'ErpAuditLog',
  'FinanceAllocation',
  'FinanceDocument',
  'FinancePayment',
  'GoodsReceipt',
  'GoodsReceiptLine',
  'ImportExpense',
  'ImportFile',
  'IncomingAllocation',
  'InventoryMovement',
  'LandedCost',
  'LedgerAccount',
  'LedgerEntry',
  'OrderSlip',
  'OrderSlipItem',
  'PackingList',
  'PackingListItem',
  'PaymentRequest',
  'Product',
  'ProductAverageCost',
  'ProductCostHistory',
  'PurchaseOrder',
  'PurchaseOrderItem',
  'PurchaseRequisition',
  'PurchaseRequisitionItem',
  'Quotation',
  'QuotationItem',
  'RetiredSalesDocumentNumber',
  'ServiceVisit',
  'Shipment',
  'ShipmentClearance',
  'ShipmentLine',
  'Shortage',
  'StockReservation',
  'Supplier',
  'SupplierQuotation',
  'SupplierQuotationItem',
  'WarehouseLot',
  'WarehouseStock',
  'WarehouseTransfer',
] as const;

export async function getCompanyResetCounts(tx: Tx, company: string) {
  const where = { company };
  const [sales, purchasing, inventory, finance, accounts, service] =
    await Promise.all([
      Promise.all([
        tx.orderSlip.count({ where }),
        tx.quotation.count({ where }),
        tx.packingList.count({ where }),
        tx.shortage.count({ where }),
        tx.customerOrder.count({ where }),
        tx.delivery.count({ where }),
      ]),
      Promise.all([
        tx.purchaseOrder.count({ where }),
        tx.purchaseRequisition.count({ where }),
        tx.supplierQuotation.count({ where: { requisition: where } }),
        tx.importFile.count({ where }),
        tx.shipment.count({ where }),
        tx.goodsReceipt.count({ where }),
      ]),
      Promise.all([
        tx.inventoryMovement.count({ where }),
        tx.warehouseTransfer.count({ where }),
        tx.warehouseStock.count({ where }),
        tx.warehouseLot.count({ where }),
        tx.cycleCount.count({ where }),
      ]),
      Promise.all([
        tx.financeDocument.count({ where }),
        tx.financePayment.count({ where }),
        tx.paymentRequest.count({ where }),
        tx.landedCost.count({ where }),
        tx.accountingJournal.count({ where }),
        tx.bankReconciliation.count({ where }),
      ]),
      tx.ledgerAccount.count({ where }),
      Promise.all([
        tx.deviceAsset.count({ where }),
        tx.serviceVisit.count({ where }),
      ]),
    ]);
  const total = (counts: number[]) =>
    counts.reduce((sum, count) => sum + count, 0);
  return {
    sales: total(sales),
    purchasing: total(purchasing),
    inventory: total(inventory),
    finance: total(finance),
    accounts,
    service: total(service),
  };
}

async function assertCompanyResetScope(tx: Tx, company: string) {
  const own = { company };
  const other = { company: { not: company } };
  const select = { id: true };
  // Check reverse ownership before a cascade or SET NULL can change another workspace.
  const matches = await Promise.all([
    tx.document.findFirst({
      where: { ...other, OR: [{ importFile: own }, { shipment: own }] },
      select,
    }),
    tx.shortage.findFirst({
      where: {
        ...other,
        OR: [{ orderSlip: own }, { orderSlipItem: { orderSlip: own } }],
      },
      select,
    }),
    tx.purchaseRequisition.findFirst({
      where: {
        ...other,
        OR: [
          { purchaseOrder: own },
          { selectedQuotation: { requisition: own } },
        ],
      },
      select,
    }),
    tx.warehouseLot.findFirst({
      where: {
        ...other,
        OR: [{ warehouseStock: own }, { receiptLine: { receipt: own } }],
      },
      select,
    }),
    tx.inventoryMovement.findFirst({ where: { ...other, lot: own }, select }),
    tx.ledgerEntry.findFirst({
      where: { journal: own, account: other },
      select,
    }),
    tx.deliverySource.findFirst({ where: { ...own, delivery: other }, select }),
    // Reservations in a different workspace's lot would leave its stock reserved.
    tx.stockReservation.findFirst({
      where: { orderLine: { order: own }, lot: other },
      select,
    }),
  ]);
  if (matches.some(Boolean)) {
    throw new ConflictException(
      'A transaction links to a different workspace. The reset was cancelled.',
    );
  }

  // These legacy scalar references are not enforced by foreign keys.
  const [legacyLink] = await tx.$queryRaw<{ hasConflict: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM "CustomerOrder" co
      JOIN "OrderSlip" os ON os.id = co."sourceOrderSlipId"
      WHERE os.company = ${company} AND co.company <> os.company
      UNION ALL
      SELECT 1 FROM "Shortage" s
      JOIN "PurchaseOrder" po ON po.id = s."purchaseOrderId"
      WHERE po.company = ${company} AND s.company <> po.company
      UNION ALL
      SELECT 1 FROM "Shortage" s
      JOIN "PurchaseOrderItem" poi ON poi.id = s."purchaseOrderItemId"
      JOIN "PurchaseOrder" po ON po.id = poi."purchaseOrderId"
      WHERE po.company = ${company} AND s.company <> po.company
      UNION ALL
      SELECT 1 FROM "IncomingAllocation" ia
      JOIN "ShipmentLine" sl ON sl.id = ia."shipmentLineId"
      JOIN "Shipment" s ON s.id = sl."shipmentId"
      JOIN "CustomerOrderLine" col ON col.id = ia."orderLineId"
      JOIN "CustomerOrder" co ON co.id = col."orderId"
      WHERE ${company} IN (s.company, co.company) AND co.company <> s.company
      UNION ALL
      SELECT 1 FROM "DeliverySource" ds
      JOIN "OrderSlip" os ON os.id = ds."sourceId"
      WHERE ${company} IN (ds.company, os.company) AND ds.company <> os.company
      UNION ALL
      SELECT 1 FROM "DeliverySource" ds
      JOIN "PackingList" pl ON pl.id = ds."sourceId" AND ds."sourceType" = 'PL'
      WHERE ${company} IN (ds.company, pl.company) AND ds.company <> pl.company
    ) AS "hasConflict"
  `;
  if (legacyLink.hasConflict) {
    throw new ConflictException(
      'A transaction links to a different workspace. The reset was cancelled.',
    );
  }
}

/** Run with the company reset locks and history deletion authorization held. */
export async function resetCompanyData(tx: Tx, company: string, actor: Actor) {
  await assertCompanyResetScope(tx, company);
  const where = { company };

  await tx.bankStatementLine.deleteMany({ where: { reconciliation: where } });
  await tx.bankReconciliation.deleteMany({ where });
  await tx.cashFlowClassification.deleteMany({ where });
  await tx.cashAccountSetting.deleteMany({ where });
  await tx.ledgerEntry.deleteMany({ where: { journal: where } });
  await tx.accountingJournal.deleteMany({ where });
  await tx.accountingMapping.deleteMany({ where });
  await tx.ledgerAccount.updateMany({
    where: { ...where, parentAccountId: { not: null } },
    data: { parentAccountId: null },
  });
  await tx.ledgerAccount.deleteMany({ where });

  await tx.productAverageCost.deleteMany({ where });
  await tx.financeAllocation.deleteMany({ where });
  await tx.paymentRequest.deleteMany({ where });
  await tx.financePayment.deleteMany({ where });
  await tx.financeDocument.updateMany({
    where: { ...where, relatedDocumentId: { not: null } },
    data: { relatedDocumentId: null },
  });
  await tx.financeDocument.deleteMany({ where });
  await tx.productCostHistory.deleteMany({ where });
  await tx.landedCost.deleteMany({ where });

  await tx.serviceVisit.deleteMany({ where });
  await tx.deviceAsset.deleteMany({ where });
  await tx.deliveryPod.deleteMany({ where: { delivery: where } });
  await tx.deliverySource.deleteMany({ where });
  // Delivery items and picks cascade before reservations and customer orders.
  await tx.delivery.deleteMany({ where });
  await tx.stockReservation.deleteMany({
    where: { orderLine: { order: where } },
  });
  await tx.customerOrder.deleteMany({ where });

  // Preserve the item catalog and warehouse layout, and empty all stock positions.
  await tx.cycleCount.deleteMany({ where });
  await tx.inventoryMovement.deleteMany({ where });
  await tx.warehouseTransfer.deleteMany({ where });
  await tx.warehouseLot.deleteMany({ where });
  await tx.warehouseStock.deleteMany({ where });
  await tx.product.updateMany({
    where: {
      ...where,
      OR: [
        { currentStock: { not: 0 } },
        { landedCostReference: { not: null } },
      ],
    },
    data: { currentStock: 0, landedCostReference: null },
  });

  // Import attachments keep their file and reminder records. Their old links are cleared by the foreign keys.
  await tx.goodsReceipt.deleteMany({ where });
  await tx.shipment.deleteMany({ where });
  await tx.importFile.deleteMany({ where });
  await tx.supplierQuotation.deleteMany({ where: { requisition: where } });
  await tx.purchaseRequisition.deleteMany({ where });
  await tx.shortage.deleteMany({ where });
  await tx.$executeRaw`
    INSERT INTO "RetiredSalesDocumentNumber" (family, number)
    SELECT 'OS', "osNumber" FROM "OrderSlip" WHERE company = ${company}
    UNION ALL
    SELECT 'PO', "poNumber" FROM "PurchaseOrder" WHERE company = ${company}
    UNION ALL
    SELECT 'QT', "qtNumber" FROM "Quotation" WHERE company = ${company}
    UNION ALL
    SELECT 'PL', "plNumber" FROM "PackingList" WHERE company = ${company}
    ON CONFLICT DO NOTHING
  `;
  await tx.purchaseOrder.deleteMany({ where });
  await tx.orderSlip.deleteMany({ where });
  await tx.quotation.deleteMany({ where });
  await tx.packingList.deleteMany({ where });

  await tx.customer.updateMany({
    where: { ...where, balance: { not: 0 } },
    data: { balance: 0 },
  });
  await tx.supplier.updateMany({
    where: { ...where, apBalance: { not: 0 } },
    data: { apBalance: 0 },
  });
  await initializeAccounts(tx, company, actor);
}
