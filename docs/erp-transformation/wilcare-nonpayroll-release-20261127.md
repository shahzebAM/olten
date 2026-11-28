# Willcare nonpayroll feature port — 27 November 2026

## Scope and provenance

The user requested Willcare's changes in Olten, excluding payroll, and authorized deployment. The reviewed source is `shahzebAM/wilcare_erp` at `6d6b28c`; the business feature delta begins after `229b95b`. Olten's starting release is `b1d2a04615a58b3e0ff6fe80285d0a22621b3ee5`.

This is a selective feature port, not a replacement of either repository. Olten retains its companies, branding, production API, CORS origins, session keys, environment configuration, existing migration history, and customer manual. No Willcare database, bootstrap SQL, credentials, deployment target, payroll implementation, or customer data is copied.

## Included behavior

- Books: journal line memos, editable entry grid, exact cent balancing, numbered journals, per-user/company layouts, print/export, paginated audit views, and audited same-day corrections through appended reversal and replacement journals. Original posted entries remain immutable.
- Chart of accounts: descriptions/notes, account editing, up to five hierarchy levels, same-company/type validation, and report rollups that keep direct balances distinct from subtotals.
- Inventory: catalog descriptions, manufacturer part numbers, notes/custom fields, preferred suppliers, parent items, optional purchase costs, product posting-account controls, and cost-history presentation.
- Accounting: product-specific sales/COGS/inventory posting accounts with original-account provenance retained for subsequent reversals; refined bill, payment and party-history workflows.
- Verified inventory average costs: eligible QC-placed supplier receipts can be linked to bill lines and approved with explicit prior quantity/value evidence. The resulting cost reference is append-only. It does not change existing stock quantities, manual purchase costs, landed-cost references, or historical COGS. An explicit authorized skip is audited.
- Sales: compact order entry and VAT-inclusive presentation improvements, with the existing saved numbering and posting rules retained.
- Documents: bulk-upload expiry review, direct Drive file counts, recovery of expired search references, and project-local environment loading. Hosted environment values retain precedence.

Costing limitation retained from the source: verified averages are references, not a new perpetual moving-average COGS engine. Items without a landed/manual cost are marked as missing cost references in inventory reports; the existing invoice zero-cost fallback remains unchanged. Finance must review missing costs before posting or relying on margin figures. This release does not certify historical costing or automatically repair historical balances.

## Payroll boundary

The port changes no payroll/attendance service, formula, pay profile, company payroll setting, biometrics importer, session-removal behavior, payroll screen, or saved payslip. A comparison with the starting release verifies 66 protected files and 63 unaffected schema models. The existing historical payroll approval hashes remain enforced; only the precise new nonpayroll schema additions are normalized for that existing check.

## Database changes

Only these six new migrations are added to Olten's existing history:

1. `20261112000000_ledger_entry_memo`
2. `20261118000000_product_posting_accounts`
3. `20261118100000_product_catalog_details`
4. `20261119100000_ledger_account_subaccounts`
5. `20261126100000_nullable_product_purchase_price`
6. `20261126110000_verified_product_average_cost`

They add metadata, constraints/indexes and an append-only cost-reference table, and permit an unknown purchase cost to remain NULL. They contain no update or deletion of existing financial, stock, employee, attendance or payroll rows. Historical migration files are not rewritten. Existing production checksums include both historical CRLF and LF forms; verification checks the exact recorded form without changing migration history.

The isolated rehearsal restored production schema only, seeded synthetic records, applied all six migrations through Prisma, and verified the original columns and rows of all 71 tables. Employee, attendance, payroll and settings records remained unchanged. All 19 migrations were installed, and a second migration run was a no-op.

## Verification for the 28 November release

- TypeScript checks and production builds passed for both projects. The backend Jest run included the independent audit suites and passed all 1,817 tests across 66 suites. The frontend passed all 154 tests.
- Four database-backed suites passed 51 groups covering journal balances, financial reports, payment allocations, posting mappings, and inventory reconciliation.
- Seven authenticated API workflows passed with the migrated test database, including purchase receipts, posted bills, item-specific posting, immutable journal corrections, and the verified cost calculation.
- Nine desktop and mobile browser checks passed with no page errors or failed API requests. The checks covered product edits, subaccounts, journal memos, Excel export, journal corrections, Finance, and order entry. Live Google Drive uploads were outside the isolated test environment. Document expiry review and search recovery were checked by automated tests.
- Production release uses the existing GitHub integration for Vercel and Railway. The pre-release database backup, migration comparison, and production verification evidence are retained locally outside Git.

## Recovery

Keep the verified pre-release backup and additive schema/history. Do not drop new columns/tables, delete posted rows, or reset Prisma history to roll back the application. Prefer a tested forward fix. Before restoring an older application build, verify its handling of newly optional purchase costs and new accounting records; the old non-null purchase-cost client cannot safely read newly created NULL costs.
