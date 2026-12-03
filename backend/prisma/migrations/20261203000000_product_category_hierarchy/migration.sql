BEGIN;

CREATE TABLE "ProductCategory" (
  "id" TEXT NOT NULL,
  "company" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "parentId" TEXT,
  CONSTRAINT "ProductCategory_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ProductCategory_id_company_key" UNIQUE ("id", "company"),
  CONSTRAINT "ProductCategory_parentId_no_self" CHECK ("parentId" IS DISTINCT FROM "id"),
  CONSTRAINT "ProductCategory_parentId_company_fkey"
    FOREIGN KEY ("parentId", "company") REFERENCES "ProductCategory" ("id", "company")
    ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX "ProductCategory_company_parentId_idx" ON "ProductCategory" ("company", "parentId");
-- Hash the name for the index because old flat category strings were unbounded.
CREATE UNIQUE INDEX "ProductCategory_root_name_key" ON "ProductCategory" ("company", md5("name"))
  WHERE "parentId" IS NULL;
CREATE UNIQUE INDEX "ProductCategory_child_name_key" ON "ProductCategory" ("company", "parentId", md5(lower("name")))
  WHERE "parentId" IS NOT NULL;

ALTER TABLE "ProductCategory" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "ProductCategory" FROM PUBLIC;

ALTER TABLE "Product"
  ADD COLUMN "productCategoryId" TEXT,
  ADD CONSTRAINT "Product_productCategoryId_company_fkey"
    FOREIGN KEY ("productCategoryId", "company") REFERENCES "ProductCategory" ("id", "company")
    ON DELETE RESTRICT ON UPDATE RESTRICT;

INSERT INTO "ProductCategory" ("id", "company", "name")
SELECT gen_random_uuid()::text, legacy."company", legacy."name"
FROM (
  SELECT DISTINCT "company", CASE WHEN "category" ~ '[^[:space:]]' THEN "category" ELSE 'General' END AS "name"
  FROM "Product"
) AS legacy;

UPDATE "Product" AS product
SET "productCategoryId" = root."id"
FROM "ProductCategory" AS root
WHERE root."company" = product."company"
  AND root."name" = CASE WHEN product."category" ~ '[^[:space:]]' THEN product."category" ELSE 'General' END;

CREATE INDEX "Product_company_productCategoryId_idx" ON "Product" ("company", "productCategoryId");

-- Keep writes from the old server compatible while the two releases overlap.
-- New product writes set the ID explicitly. An old flat edit can retain an
-- existing matching category link, use a known root, or leave the link null.
CREATE FUNCTION clear_stale_product_category_link() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."category" IS DISTINCT FROM OLD."category"
    AND NEW."productCategoryId" IS NOT DISTINCT FROM OLD."productCategoryId"
    AND NOT EXISTS (
      SELECT 1 FROM "ProductCategory"
      WHERE "id" = NEW."productCategoryId" AND "company" = NEW."company" AND "name" = NEW."category"
    )
  THEN
    NEW."productCategoryId" := (
      SELECT "id" FROM "ProductCategory"
      WHERE "company" = NEW."company" AND "parentId" IS NULL AND "name" = NEW."category"
    );
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "Product_legacy_category_link" BEFORE UPDATE OF "category" ON "Product"
FOR EACH ROW EXECUTE FUNCTION clear_stale_product_category_link();

COMMIT;
