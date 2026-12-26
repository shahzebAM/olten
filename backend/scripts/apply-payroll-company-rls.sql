-- Run as the trusted database owner with psql -v expected_database=<name>.
-- Apply after the scoped guards and service transactions are live and verified.
-- Every payroll transaction must set olten.company locally to the authorized workspace.
-- Global settings and unrelated tables do not participate in these policies.
\set ON_ERROR_STOP on
\if :{?expected_database}
\else
  DO $missing$ BEGIN
    RAISE EXCEPTION 'Pass -v expected_database=<database-name> before applying payroll row security.';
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

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'olten_runtime'
      AND NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls)
    OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'olten_runtime_login'
      AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls) THEN
    RAISE EXCEPTION 'The restricted Olten runtime roles must be provisioned first.';
  END IF;

  IF NOT pg_has_role('olten_runtime_login', 'olten_runtime', 'USAGE') THEN
    RAISE EXCEPTION 'The application login must inherit the restricted runtime role.';
  END IF;
END
$check$;

-- Abort immediately if the tables are busy instead of queuing against payroll traffic.
LOCK TABLE public."Employee", public."Attendance", public."Payroll" IN ACCESS EXCLUSIVE MODE NOWAIT;

DO $check$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_class AS relation
      JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      JOIN pg_roles AS owner ON owner.oid = relation.relowner
      WHERE namespace.nspname = 'public'
        AND relation.relname IN ('Employee', 'Attendance', 'Payroll')
        AND (relation.relforcerowsecurity
          OR pg_has_role('olten_runtime_login', owner.oid, 'USAGE')
          OR pg_has_role('olten_runtime_login', owner.oid, 'SET'))) THEN
    RAISE EXCEPTION 'An existing owner or force-row-security setting requires a reviewed rollout.';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
      AND tablename IN ('Employee', 'Attendance', 'Payroll')
      AND policyname <> 'olten_payroll_company') THEN
    RAISE EXCEPTION 'An existing row-security policy requires a reviewed rollout.';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_class AS relation
      JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      WHERE namespace.nspname = 'public'
        AND relation.relname IN ('Employee', 'Attendance', 'Payroll')
        AND relation.relrowsecurity
        AND NOT EXISTS (SELECT 1 FROM pg_policy AS policy
          WHERE policy.polrelid = relation.oid AND policy.polname = 'olten_payroll_company')) THEN
    RAISE EXCEPTION 'Row security already enabled without the expected Olten policy.';
  END IF;
END
$check$;

DROP POLICY IF EXISTS olten_payroll_company ON public."Employee";
CREATE POLICY olten_payroll_company ON public."Employee" FOR ALL TO olten_runtime
  USING ("company" = (SELECT NULLIF(current_setting('olten.company', true), '')))
  WITH CHECK ("company" = (SELECT NULLIF(current_setting('olten.company', true), '')));

DROP POLICY IF EXISTS olten_payroll_company ON public."Attendance";
CREATE POLICY olten_payroll_company ON public."Attendance" FOR ALL TO olten_runtime
  USING (EXISTS (
    SELECT 1 FROM public."Employee" AS employee
    WHERE employee."id" = "Attendance"."employeeId"
      AND employee."company" = (SELECT NULLIF(current_setting('olten.company', true), ''))
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public."Employee" AS employee
    WHERE employee."id" = "Attendance"."employeeId"
      AND employee."company" = (SELECT NULLIF(current_setting('olten.company', true), ''))
  ));

DROP POLICY IF EXISTS olten_payroll_company ON public."Payroll";
CREATE POLICY olten_payroll_company ON public."Payroll" FOR ALL TO olten_runtime
  USING (EXISTS (
    SELECT 1 FROM public."Employee" AS employee
    WHERE employee."id" = "Payroll"."employeeId"
      AND employee."company" = (SELECT NULLIF(current_setting('olten.company', true), ''))
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public."Employee" AS employee
    WHERE employee."id" = "Payroll"."employeeId"
      AND employee."company" = (SELECT NULLIF(current_setting('olten.company', true), ''))
  ));

ALTER TABLE public."Employee" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Attendance" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Payroll" ENABLE ROW LEVEL SECURITY;
COMMIT;
