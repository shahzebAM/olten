-- Use only when reverting the matching payroll row-security rollout.
-- Restore the pre-rollout database policies before reverting application code.
-- Run as the trusted database owner with psql -v expected_database=<name>.
\set ON_ERROR_STOP on
\if :{?expected_database}
\else
  DO $missing$ BEGIN
    RAISE EXCEPTION 'Pass -v expected_database=<database-name> before rolling back payroll row security.';
  END $missing$;
\endif

BEGIN;
SET LOCAL statement_timeout = '20s';
SET LOCAL search_path = pg_catalog;
SELECT set_config('olten.payroll_rls_expected_database', :'expected_database', true) AS expected_database \gset

DO $check$
BEGIN
  IF current_database() <> current_setting('olten.payroll_rls_expected_database') THEN
    RAISE EXCEPTION 'The database does not match expected_database.';
  END IF;
END
$check$;

LOCK TABLE public."Employee", public."Attendance", public."Payroll" IN ACCESS EXCLUSIVE MODE NOWAIT;

DO $check$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
      AND tablename IN ('Employee', 'Attendance', 'Payroll')
      AND policyname <> 'olten_payroll_company') THEN
    RAISE EXCEPTION 'A different policy is present. Review it before rolling back.';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_class AS relation
      JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      WHERE namespace.nspname = 'public'
        AND relation.relname IN ('Employee', 'Attendance', 'Payroll')
        AND (relation.relforcerowsecurity OR (relation.relrowsecurity
          AND NOT EXISTS (SELECT 1 FROM pg_policy AS policy
            WHERE policy.polrelid = relation.oid AND policy.polname = 'olten_payroll_company')))) THEN
    RAISE EXCEPTION 'A different row-security configuration is present. Review it before rolling back.';
  END IF;
END
$check$;

ALTER TABLE public."Payroll" DISABLE ROW LEVEL SECURITY;
ALTER TABLE public."Attendance" DISABLE ROW LEVEL SECURITY;
ALTER TABLE public."Employee" DISABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS olten_payroll_company ON public."Payroll";
DROP POLICY IF EXISTS olten_payroll_company ON public."Attendance";
DROP POLICY IF EXISTS olten_payroll_company ON public."Employee";
COMMIT;
