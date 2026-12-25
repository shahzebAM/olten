-- Apply with psql as the database owner after validating an isolated copy.
-- Pass -v expected_database=<database-name>. This stages a NOLOGIN role only.
-- Use a separate, non-owner login with INHERIT and grant it olten_runtime after validation.
-- Supply that login's password through the deployment secret store, outside this script.
\set ON_ERROR_STOP on
\if :{?expected_database}
\else
  \echo 'Pass -v expected_database=<database-name> before provisioning the role.'
  \quit 3
\endif

BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '20s';
SET LOCAL search_path = pg_catalog;

SELECT set_config('olten.provision_expected_database', :'expected_database', true) AS expected_database \gset

DO $provision$
DECLARE
  runtime pg_roles%ROWTYPE;
BEGIN
  IF current_database() <> current_setting('olten.provision_expected_database') THEN
    RAISE EXCEPTION 'The database does not match expected_database.';
  END IF;

  -- The existing reset workflow takes table locks that require MAINTAIN on read/insert-only tables.
  IF current_setting('server_version_num')::integer < 170000 THEN
    RAISE EXCEPTION 'This role profile requires PostgreSQL 17 or later.';
  END IF;

  IF (SELECT count(*) FROM pg_class AS relation
      JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      WHERE namespace.nspname = 'public'
        AND relation.relname IN ('ProductCategory', 'ProductAverageCost')
        AND relation.relrowsecurity AND NOT relation.relforcerowsecurity) <> 2
    OR EXISTS (SELECT 1 FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename IN ('ProductCategory', 'ProductAverageCost')
        AND policyname <> 'olten_runtime_compat') THEN
    RAISE EXCEPTION 'The existing row-security configuration needs a reviewed role profile.';
  END IF;

  IF (SELECT count(*) FROM pg_trigger
      WHERE (tgrelid, tgname) IN (
        ('public."ErpAuditLog"'::regclass, 'ErpAuditLog_append_only'),
        ('public."AccountingJournal"'::regclass, 'AccountingJournal_immutable'),
        ('public."AccountingJournal"'::regclass, 'AccountingJournal_company_reset_statement'),
        ('public."AccountingJournal"'::regclass, 'AccountingJournal_company_reset_row'),
        ('public."LedgerEntry"'::regclass, 'LedgerEntry_immutable'),
        ('public."LedgerEntry"'::regclass, 'LedgerEntry_company_reset_statement'),
        ('public."LedgerEntry"'::regclass, 'LedgerEntry_company_reset_row'),
        ('public."CashAccountSetting"'::regclass, 'CashAccountSetting_append_only'),
        ('public."CashAccountSetting"'::regclass, 'CashAccountSetting_company_reset_statement'),
        ('public."CashAccountSetting"'::regclass, 'CashAccountSetting_company_reset_row'),
        ('public."CashFlowClassification"'::regclass, 'CashFlowClassification_append_only'),
        ('public."CashFlowClassification"'::regclass, 'CashFlowClassification_company_reset_statement'),
        ('public."CashFlowClassification"'::regclass, 'CashFlowClassification_company_reset_row'),
        ('public."ProductAverageCost"'::regclass, 'ProductAverageCost_append_only'),
        ('public."ProductAverageCost"'::regclass, 'ProductAverageCost_company_reset_statement'),
        ('public."ProductAverageCost"'::regclass, 'ProductAverageCost_company_reset_row')
      ) AND tgenabled IN ('O', 'A')) <> 16 THEN
    RAISE EXCEPTION 'The company-reset and audit protections must be installed and enabled.';
  END IF;

  SELECT * INTO runtime FROM pg_roles WHERE rolname = 'olten_runtime';
  IF NOT FOUND THEN
    CREATE ROLE olten_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  ELSIF runtime.rolcanlogin OR runtime.rolsuper OR runtime.rolcreatedb OR runtime.rolcreaterole
    OR runtime.rolreplication OR runtime.rolbypassrls
    OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member = runtime.oid)
    OR EXISTS (SELECT 1 FROM pg_shdepend WHERE refclassid = 'pg_authid'::regclass
        AND refobjid = runtime.oid AND deptype = 'o') THEN
    RAISE EXCEPTION 'The existing olten_runtime role is a login, privileged, or owns objects.';
  END IF;
END
$provision$;

SELECT format('GRANT CONNECT ON DATABASE %I TO olten_runtime', current_database()) \gexec
GRANT USAGE ON SCHEMA public TO olten_runtime;

-- Explicit tables keep Prisma migration history and future unrelated objects outside the runtime grants.
GRANT SELECT ON TABLE
  public."AccountingJournal", public."AccountingMapping", public."Admin", public."Attendance",
  public."BankReconciliation", public."BankStatementLine", public."CashAccountSetting",
  public."CashFlowClassification", public."CategoryPrice", public."Company", public."CompanyNavigation",
  public."Customer", public."CustomerCategory", public."CustomerOrder", public."CustomerOrderLine",
  public."CycleCount", public."CycleCountLine", public."Delivery", public."DeliveryItem", public."DeliveryPick",
  public."DeliveryPod", public."DeliverySource", public."DeviceAsset", public."Document", public."DocumentReminder",
  public."Employee", public."ErpAuditLog", public."ExpiryNotification", public."FinanceAllocation",
  public."FinanceDocument", public."FinancePayment", public."GoodsReceipt", public."GoodsReceiptLine",
  public."ImportExpense", public."ImportFile", public."ImportSequence", public."IncomingAllocation",
  public."InventoryMovement", public."LandedCost", public."LedgerAccount", public."LedgerEntry",
  public."OrderSlip", public."OrderSlipItem", public."PackingList", public."PackingListItem", public."PaymentRequest",
  public."Payroll", public."Product", public."ProductAverageCost", public."ProductCategory", public."ProductCostHistory",
  public."PurchaseOrder", public."PurchaseOrderItem", public."PurchaseRequisition", public."PurchaseRequisitionItem",
  public."Quotation", public."QuotationItem", public."RetiredSalesDocumentNumber", public."SearchHistory",
  public."ServiceVisit", public."Settings", public."Shipment", public."ShipmentClearance", public."ShipmentLine",
  public."Shortage", public."StockReservation", public."Supplier", public."SupplierQuotation", public."SupplierQuotationItem",
  public."Warehouse", public."WarehouseBin", public."WarehouseLot", public."WarehouseStock", public."WarehouseTransfer"
TO olten_runtime;

GRANT INSERT ON TABLE
  public."AccountingJournal", public."AccountingMapping", public."Admin", public."Attendance",
  public."BankReconciliation", public."BankStatementLine", public."CashAccountSetting",
  public."CashFlowClassification", public."CategoryPrice", public."Company", public."CompanyNavigation",
  public."Customer", public."CustomerCategory", public."CustomerOrder", public."CustomerOrderLine",
  public."CycleCount", public."CycleCountLine", public."Delivery", public."DeliveryItem", public."DeliveryPick",
  public."DeliveryPod", public."DeliverySource", public."DeviceAsset", public."Document", public."DocumentReminder",
  public."Employee", public."ErpAuditLog", public."FinanceAllocation", public."FinanceDocument", public."FinancePayment",
  public."GoodsReceipt", public."GoodsReceiptLine", public."ImportExpense", public."ImportFile", public."ImportSequence",
  public."IncomingAllocation", public."InventoryMovement", public."LandedCost", public."LedgerAccount", public."LedgerEntry",
  public."OrderSlip", public."OrderSlipItem", public."PackingList", public."PackingListItem", public."PaymentRequest",
  public."Payroll", public."Product", public."ProductAverageCost", public."ProductCategory", public."ProductCostHistory",
  public."PurchaseOrder", public."PurchaseOrderItem", public."PurchaseRequisition", public."PurchaseRequisitionItem",
  public."Quotation", public."QuotationItem", public."RetiredSalesDocumentNumber", public."SearchHistory",
  public."ServiceVisit", public."Settings", public."Shipment", public."ShipmentClearance", public."ShipmentLine",
  public."Shortage", public."StockReservation", public."Supplier", public."SupplierQuotation", public."SupplierQuotationItem",
  public."Warehouse", public."WarehouseBin", public."WarehouseLot", public."WarehouseStock"
TO olten_runtime;

GRANT UPDATE ON TABLE
  public."AccountingMapping", public."Admin", public."Attendance", public."BankReconciliation", public."BankStatementLine",
  public."CategoryPrice", public."CompanyNavigation", public."Customer", public."CustomerOrder", public."CustomerOrderLine",
  public."CycleCount", public."CycleCountLine", public."Delivery", public."DeliveryItem", public."DeliveryPick",
  public."DeliverySource", public."DeviceAsset", public."Document", public."DocumentReminder", public."Employee",
  public."FinanceDocument", public."GoodsReceiptLine", public."ImportExpense", public."ImportFile", public."ImportSequence",
  public."IncomingAllocation", public."InventoryMovement", public."LandedCost", public."LedgerAccount", public."OrderSlip",
  public."OrderSlipItem", public."PackingList", public."PaymentRequest", public."Payroll", public."Product",
  public."ProductCategory", public."PurchaseOrder", public."PurchaseOrderItem", public."PurchaseRequisition",
  public."ServiceVisit", public."Settings", public."Shipment", public."ShipmentClearance", public."ShipmentLine", public."Shortage",
  public."StockReservation", public."Supplier", public."Warehouse", public."WarehouseLot", public."WarehouseStock"
TO olten_runtime;

-- PostgreSQL requires an UPDATE column privilege for row locks. Ledger immutability still applies.
GRANT UPDATE ("createdAt") ON TABLE public."Company" TO olten_runtime;
GRANT UPDATE ("id") ON TABLE public."LedgerEntry" TO olten_runtime;

GRANT DELETE ON TABLE
  public."AccountingJournal", public."AccountingMapping", public."Admin", public."Attendance", public."BankReconciliation",
  public."BankStatementLine", public."CashAccountSetting", public."CashFlowClassification", public."Company", public."Customer",
  public."CustomerCategory", public."CustomerOrder", public."CycleCount", public."Delivery", public."DeliveryPick",
  public."DeliveryPod", public."DeliverySource", public."DeviceAsset", public."Document", public."DocumentReminder",
  public."Employee", public."ExpiryNotification", public."FinanceAllocation", public."FinanceDocument", public."FinancePayment",
  public."GoodsReceipt", public."ImportFile", public."IncomingAllocation", public."InventoryMovement", public."LandedCost",
  public."LedgerAccount", public."LedgerEntry", public."OrderSlip", public."OrderSlipItem", public."PackingList", public."PaymentRequest",
  public."Payroll", public."Product", public."ProductAverageCost", public."ProductCategory", public."ProductCostHistory",
  public."PurchaseOrder", public."PurchaseRequisition", public."Quotation", public."SearchHistory", public."ServiceVisit",
  public."Shipment", public."Shortage", public."StockReservation", public."Supplier", public."SupplierQuotation",
  public."Warehouse", public."WarehouseLot", public."WarehouseStock", public."WarehouseTransfer"
TO olten_runtime;

-- Company reset locks these tables even though this code path neither updates nor deletes them.
GRANT MAINTAIN ON TABLE public."ErpAuditLog", public."PackingListItem", public."PurchaseRequisitionItem",
  public."QuotationItem", public."RetiredSalesDocumentNumber", public."SupplierQuotationItem"
TO olten_runtime;

GRANT USAGE ON SEQUENCE public."Admin_id_seq", public."Attendance_id_seq", public."Document_id_seq",
  public."DocumentReminder_id_seq", public."Employee_id_seq", public."Payroll_id_seq", public."Product_id_seq",
  public."SearchHistory_id_seq", public."Settings_id_seq", public."Warehouse_id_seq"
TO olten_runtime;

-- Compatibility grants apply only to the application role. Tenant filtering still runs in the API.
-- Replace these policies when the application establishes tenant context for every transaction.
DROP POLICY IF EXISTS olten_runtime_compat ON public."ProductCategory";
CREATE POLICY olten_runtime_compat ON public."ProductCategory"
  FOR ALL TO olten_runtime USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS olten_runtime_compat ON public."ProductAverageCost";
CREATE POLICY olten_runtime_compat ON public."ProductAverageCost"
  FOR ALL TO olten_runtime USING (true) WITH CHECK (true);

DO $check$
BEGIN
  IF has_schema_privilege('olten_runtime', 'public', 'CREATE')
    OR has_database_privilege('olten_runtime', current_database(), 'CREATE')
    OR has_table_privilege('olten_runtime', 'public."_prisma_migrations"',
      'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
    OR has_any_column_privilege('olten_runtime', 'public."_prisma_migrations"', 'SELECT, INSERT, UPDATE, REFERENCES')
    OR EXISTS (SELECT 1 FROM pg_class AS relation
      JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
      WHERE namespace.nspname = 'public' AND relation.relkind IN ('r', 'p')
        AND has_table_privilege('olten_runtime', relation.oid, 'TRUNCATE, TRIGGER')) THEN
    RAISE EXCEPTION 'The runtime role already receives unsafe schema or migration privileges.';
  END IF;
END
$check$;

COMMIT;
