-- Verified receipt-date cost references. These records do not post ledger entries.
CREATE TABLE "ProductAverageCost" (
    "id" TEXT NOT NULL,
    "company" TEXT NOT NULL,
    "productId" INTEGER NOT NULL,
    "receiptLineId" TEXT NOT NULL,
    "billId" TEXT NOT NULL,
    "billLineIndex" INTEGER NOT NULL,
    "asOf" TIMESTAMP(3) NOT NULL,
    "priorQuantity" INTEGER NOT NULL,
    "priorValue" DECIMAL(18,2) NOT NULL,
    "receivedQuantity" INTEGER NOT NULL,
    "receivedValue" DECIMAL(18,2) NOT NULL,
    "quantity" INTEGER NOT NULL,
    "carryingValue" DECIMAL(18,2) NOT NULL,
    "unitCost" DECIMAL(22,6) NOT NULL,
    "basisReference" TEXT NOT NULL,
    "approvedBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProductAverageCost_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ProductAverageCost_values_check" CHECK (
        "billLineIndex" >= 0 AND "priorQuantity" >= 0 AND "receivedQuantity" > 0
        AND "priorValue" >= 0 AND "priorValue" < 10000000000000000
        AND ("priorQuantity" > 0 OR "priorValue" = 0)
        AND "receivedValue" >= 0 AND "receivedValue" < 10000000000000000
        AND "quantity" = "priorQuantity"::bigint + "receivedQuantity"
        AND "carryingValue" = "priorValue" + "receivedValue"
        AND "unitCost" = round("carryingValue"::numeric(40,24) / nullif("quantity", 0), 6)
        AND length(btrim("basisReference")) BETWEEN 1 AND 200
    ),
    CONSTRAINT "ProductAverageCost_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ProductAverageCost_receiptLineId_fkey" FOREIGN KEY ("receiptLineId") REFERENCES "GoodsReceiptLine"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ProductAverageCost_billId_fkey" FOREIGN KEY ("billId") REFERENCES "FinanceDocument"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ProductAverageCost_receiptLineId_key" ON "ProductAverageCost"("receiptLineId");
CREATE UNIQUE INDEX "ProductAverageCost_billId_billLineIndex_key" ON "ProductAverageCost"("billId", "billLineIndex");
CREATE UNIQUE INDEX "ProductAverageCost_company_productId_asOf_key" ON "ProductAverageCost"("company", "productId", "asOf");
CREATE INDEX "ProductAverageCost_productId_idx" ON "ProductAverageCost"("productId");
CREATE INDEX "InventoryMovement_lotId_type_idx" ON "InventoryMovement"("lotId", "type");
CREATE INDEX "WarehouseLot_receiptLineId_idx" ON "WarehouseLot"("receiptLineId");

-- Finance references are accessed through Nest/Prisma by the table owner.
ALTER TABLE "ProductAverageCost" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "ProductAverageCost" FROM PUBLIC;

CREATE TRIGGER "ProductAverageCost_append_only"
  BEFORE UPDATE OR DELETE OR TRUNCATE ON "ProductAverageCost"
  FOR EACH STATEMENT EXECUTE FUNCTION phase3_reject_history_mutation();
