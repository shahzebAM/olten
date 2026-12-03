BEGIN;

ALTER TABLE "ProductCategory" ADD COLUMN "position" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ProductCategory" ADD CONSTRAINT "ProductCategory_position_nonnegative" CHECK ("position" >= 0);

WITH ranked_categories AS (
  SELECT "id",
    (row_number() OVER (PARTITION BY "company", "parentId" ORDER BY lower("name"), "name", "id") - 1)::integer AS "position"
  FROM "ProductCategory"
)
UPDATE "ProductCategory" AS category
SET "position" = ranked_categories."position"
FROM ranked_categories
WHERE category."id" = ranked_categories."id";

COMMIT;
