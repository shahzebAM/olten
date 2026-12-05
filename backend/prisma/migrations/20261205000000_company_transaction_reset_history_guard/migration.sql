BEGIN;

CREATE FUNCTION public.phase3_allow_company_reset_delete() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  reset_company text;
  journal_company text;
  account_company text;
BEGIN
  SELECT audit.company
  INTO reset_company
  FROM public."ErpAuditLog" audit
  JOIN public."Company" company
    ON company.id = audit."entityId" AND company.name = audit.company
  JOIN public."Admin" actor
    ON actor.id = audit."actorId" AND actor.username = audit.actor
  WHERE audit.id = current_setting('olten.company_reset_audit_id', true)
    AND audit.action = 'COMPANY_TRANSACTIONS_CLEARED'
    AND audit."entityType" = 'Company'
    AND audit.details->>'transactionId' = pg_current_xact_id()::text
    AND actor.role = 'Super Admin'
    AND actor.status = 'Active';

  IF reset_company IS NULL OR TG_OP <> 'DELETE' OR TG_TABLE_SCHEMA <> 'public' THEN
    RAISE EXCEPTION 'Phase 3 audit and posted ledger history cannot be updated or deleted'
      USING ERRCODE = '23514';
  END IF;

  -- The statement trigger also rejects ordinary DELETE statements matching no rows.
  IF TG_LEVEL = 'STATEMENT' THEN
    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'LedgerEntry' THEN
    SELECT journal.company, account.company
    INTO journal_company, account_company
    FROM public."AccountingJournal" journal
    CROSS JOIN public."LedgerAccount" account
    WHERE journal.id = OLD."journalId" AND account.id = OLD."accountId";

    IF journal_company IS DISTINCT FROM reset_company
      OR account_company IS DISTINCT FROM reset_company THEN
      RAISE EXCEPTION 'Posted ledger entries must belong to the authorized reset workspace'
        USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME NOT IN (
      'AccountingJournal', 'CashAccountSetting', 'CashFlowClassification', 'ProductAverageCost'
    ) OR OLD.company IS DISTINCT FROM reset_company THEN
    RAISE EXCEPTION 'Posted history must belong to the authorized reset workspace'
      USING ERRCODE = '23514';
  END IF;

  RETURN OLD;
END;
$$;

DROP TRIGGER "AccountingJournal_immutable" ON public."AccountingJournal";
CREATE TRIGGER "AccountingJournal_immutable"
  BEFORE UPDATE OR TRUNCATE ON public."AccountingJournal"
  FOR EACH STATEMENT EXECUTE FUNCTION public.phase3_reject_history_mutation();
CREATE TRIGGER "AccountingJournal_company_reset_statement"
  BEFORE DELETE ON public."AccountingJournal"
  FOR EACH STATEMENT EXECUTE FUNCTION public.phase3_allow_company_reset_delete();
CREATE TRIGGER "AccountingJournal_company_reset_row"
  BEFORE DELETE ON public."AccountingJournal"
  FOR EACH ROW EXECUTE FUNCTION public.phase3_allow_company_reset_delete();

DROP TRIGGER "LedgerEntry_immutable" ON public."LedgerEntry";
CREATE TRIGGER "LedgerEntry_immutable"
  BEFORE UPDATE OR TRUNCATE ON public."LedgerEntry"
  FOR EACH STATEMENT EXECUTE FUNCTION public.phase3_reject_history_mutation();
CREATE TRIGGER "LedgerEntry_company_reset_statement"
  BEFORE DELETE ON public."LedgerEntry"
  FOR EACH STATEMENT EXECUTE FUNCTION public.phase3_allow_company_reset_delete();
CREATE TRIGGER "LedgerEntry_company_reset_row"
  BEFORE DELETE ON public."LedgerEntry"
  FOR EACH ROW EXECUTE FUNCTION public.phase3_allow_company_reset_delete();

DROP TRIGGER "CashAccountSetting_append_only" ON public."CashAccountSetting";
CREATE TRIGGER "CashAccountSetting_append_only"
  BEFORE UPDATE OR TRUNCATE ON public."CashAccountSetting"
  FOR EACH STATEMENT EXECUTE FUNCTION public.phase3_reject_history_mutation();
CREATE TRIGGER "CashAccountSetting_company_reset_statement"
  BEFORE DELETE ON public."CashAccountSetting"
  FOR EACH STATEMENT EXECUTE FUNCTION public.phase3_allow_company_reset_delete();
CREATE TRIGGER "CashAccountSetting_company_reset_row"
  BEFORE DELETE ON public."CashAccountSetting"
  FOR EACH ROW EXECUTE FUNCTION public.phase3_allow_company_reset_delete();

DROP TRIGGER "CashFlowClassification_append_only" ON public."CashFlowClassification";
CREATE TRIGGER "CashFlowClassification_append_only"
  BEFORE UPDATE OR TRUNCATE ON public."CashFlowClassification"
  FOR EACH STATEMENT EXECUTE FUNCTION public.phase3_reject_history_mutation();
CREATE TRIGGER "CashFlowClassification_company_reset_statement"
  BEFORE DELETE ON public."CashFlowClassification"
  FOR EACH STATEMENT EXECUTE FUNCTION public.phase3_allow_company_reset_delete();
CREATE TRIGGER "CashFlowClassification_company_reset_row"
  BEFORE DELETE ON public."CashFlowClassification"
  FOR EACH ROW EXECUTE FUNCTION public.phase3_allow_company_reset_delete();

DROP TRIGGER "ProductAverageCost_append_only" ON public."ProductAverageCost";
CREATE TRIGGER "ProductAverageCost_append_only"
  BEFORE UPDATE OR TRUNCATE ON public."ProductAverageCost"
  FOR EACH STATEMENT EXECUTE FUNCTION public.phase3_reject_history_mutation();
CREATE TRIGGER "ProductAverageCost_company_reset_statement"
  BEFORE DELETE ON public."ProductAverageCost"
  FOR EACH STATEMENT EXECUTE FUNCTION public.phase3_allow_company_reset_delete();
CREATE TRIGGER "ProductAverageCost_company_reset_row"
  BEFORE DELETE ON public."ProductAverageCost"
  FOR EACH ROW EXECUTE FUNCTION public.phase3_allow_company_reset_delete();

CREATE TABLE public."RetiredSalesDocumentNumber" (
  family text NOT NULL CHECK (family IN ('OS', 'PO', 'QT', 'PL')),
  number text NOT NULL,
  CONSTRAINT "RetiredSalesDocumentNumber_pkey" PRIMARY KEY (family, number)
);

COMMIT;
