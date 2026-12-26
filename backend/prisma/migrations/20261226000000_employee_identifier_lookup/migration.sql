BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE "Employee"
  ADD COLUMN "tinLookup" TEXT,
  ADD COLUMN "sssNumberLookup" TEXT,
  ADD COLUMN "philhealthLookup" TEXT,
  ADD COLUMN "pagIbigLookup" TEXT;

CREATE UNIQUE INDEX "Employee_tinLookup_key" ON "Employee"("tinLookup");
CREATE UNIQUE INDEX "Employee_sssNumberLookup_key" ON "Employee"("sssNumberLookup");
CREATE UNIQUE INDEX "Employee_philhealthLookup_key" ON "Employee"("philhealthLookup");
CREATE UNIQUE INDEX "Employee_pagIbigLookup_key" ON "Employee"("pagIbigLookup");
COMMIT;
