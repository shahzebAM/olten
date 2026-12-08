BEGIN;

ALTER TABLE "FinancePayment"
  ADD COLUMN "currency" TEXT NOT NULL DEFAULT 'PHP',
  ADD COLUMN "exchangeRate" DECIMAL(18, 6) NOT NULL DEFAULT 1,
  ADD COLUMN "foreignAmount" DECIMAL(18, 2),
  ADD CONSTRAINT "FinancePayment_currency_check" CHECK (
    ("currency" = 'PHP' AND "exchangeRate" = 1 AND "foreignAmount" IS NULL)
    OR (
      "direction" = 'AP'
      AND "currency" IN ('USD', 'EUR')
      AND "exchangeRate" > 0
      AND "foreignAmount" IS NOT NULL
      AND "foreignAmount" > 0
      AND "amount" = ROUND("foreignAmount" * "exchangeRate", 2)
    )
  );

ALTER TABLE "FinanceAllocation"
  ADD COLUMN "foreignAmount" DECIMAL(18, 2),
  ADD CONSTRAINT "FinanceAllocation_foreign_amount_check" CHECK (
    "foreignAmount" IS NULL OR ("direction" = 'AP' AND "foreignAmount" > 0)
  );

COMMIT;
