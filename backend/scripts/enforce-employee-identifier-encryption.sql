-- Run as database owner after the encrypted backfill and verification succeed.
\set ON_ERROR_STOP on
\if :{?expected_database}
\else
  \echo 'Pass -v expected_database=<database-name>.'
  \quit 3
\endif
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
SELECT set_config('olten.encryption_expected_database', :'expected_database', true) \gset
DO $check$
BEGIN
  IF current_database() <> current_setting('olten.encryption_expected_database') THEN
    RAISE EXCEPTION 'The database does not match expected_database.';
  END IF;
END
$check$;

ALTER TABLE public."Employee"
  ADD CONSTRAINT "Employee_identifiers_encrypted_check"
  CHECK (
    (("tin" IS NULL AND "tinLookup" IS NULL) OR
      ("tin" IS NOT NULL AND "tin" ~ '^olten:employee:v1:[A-Za-z0-9_-]{1,32}:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]*$' AND
        "tinLookup" IS NOT NULL AND "tinLookup" ~ '^[A-Za-z0-9_-]{43}$'))
    AND (("sssNumber" IS NULL AND "sssNumberLookup" IS NULL) OR
      ("sssNumber" IS NOT NULL AND "sssNumber" ~ '^olten:employee:v1:[A-Za-z0-9_-]{1,32}:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]*$' AND
        "sssNumberLookup" IS NOT NULL AND "sssNumberLookup" ~ '^[A-Za-z0-9_-]{43}$'))
    AND (("philhealth" IS NULL AND "philhealthLookup" IS NULL) OR
      ("philhealth" IS NOT NULL AND "philhealth" ~ '^olten:employee:v1:[A-Za-z0-9_-]{1,32}:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]*$' AND
        "philhealthLookup" IS NOT NULL AND "philhealthLookup" ~ '^[A-Za-z0-9_-]{43}$'))
    AND (("pagIbig" IS NULL AND "pagIbigLookup" IS NULL) OR
      ("pagIbig" IS NOT NULL AND "pagIbig" ~ '^olten:employee:v1:[A-Za-z0-9_-]{1,32}:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]*$' AND
        "pagIbigLookup" IS NOT NULL AND "pagIbigLookup" ~ '^[A-Za-z0-9_-]{43}$'))
    AND ("bankAccount" IS NULL OR "bankAccount" ~ '^olten:employee:v1:[A-Za-z0-9_-]{1,32}:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]*$')
  ) NOT VALID;

ALTER TABLE public."Employee"
  VALIDATE CONSTRAINT "Employee_identifiers_encrypted_check";
COMMIT;
