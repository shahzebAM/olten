ALTER TABLE "ShipmentLine"
  ADD COLUMN "currency" TEXT,
  ADD COLUMN "exchangeRate" DECIMAL(18,6),
  ADD COLUMN "foreignUnitCost" DECIMAL(18,6),
  ADD COLUMN "foreignAmount" DECIMAL(18,6),
  ADD COLUMN "phpAmount" DECIMAL(18,2),
  ADD CONSTRAINT "ShipmentLine_currency_snapshot_check" CHECK (
    (
      "currency" IS NULL AND "exchangeRate" IS NULL AND "foreignUnitCost" IS NULL
      AND "foreignAmount" IS NULL AND "phpAmount" IS NULL
    ) OR (
      "currency" IS NOT NULL AND "exchangeRate" IS NOT NULL AND "foreignUnitCost" IS NOT NULL
      AND "foreignAmount" IS NOT NULL AND "phpAmount" IS NOT NULL
      AND "currency" ~ '^[A-Z]{3}$' AND "exchangeRate" > 0 AND "exchangeRate" < 1000000000000
      AND ("currency" <> 'PHP' OR "exchangeRate" = 1)
      AND "foreignUnitCost" >= 0
      AND "foreignAmount" < 1000000000000 AND "foreignAmount" = "foreignUnitCost" * "shippedQty"
      AND "phpAmount" < 1000000000000 AND "phpAmount" = ROUND("foreignAmount" * "exchangeRate", 2)
    )
  );
