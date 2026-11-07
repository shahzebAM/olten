# Complete customer manual update

Edition: 7 November 2026 (Asia/Manila). Application reference: `0f1e1a5efb5325b6461f850575d11a049ca06a3f`.

The customer PDF contains **165 pages, 60 numbered tasks and 87 freshly captured application screenshots**. It retains every previous chapter ID and adds company menu customization, company payroll defaults, selected fixed salaries, biometric imports/reuploads and session removal. All screenshots were refreshed from the current application, including customer/catalog, OS/PO, receiving, warehouse, delivery, Finance, Books, executive, device-service and payroll screens.

## What changed

- Preserved the setup order: company/access, accounts, master records, customer demand, procurement/import, receipt/QC, bins, reservation, delivery/POD, invoicing, payments and reporting.
- Retained four connection maps and the explicit action-to-handoff table. Payroll remains its own employee, attendance, payroll and payslip workflow.
- Moved pay-setup instructions to Employee Details and documented read-only payroll computation, inherited company defaults and individual exceptions.
- Added selected fixed-salary setup and the PHP 20,000 / 15-day example, worked-day time treatment, separate attendance target and unchanged other deductions.
- Added personnel-ID matching, discarded seconds/departments, missing-punch blanks, multiple daily sessions, automatic reviewed replacement on reupload, compact manual entry and confirmed session removal.
- Retained Super Admin-only account deletion/archive/restore, shared menu editing, concurrent document-number suggestions, posting roles, complete statements, cash-flow classification, inventory reference comparison and audit controls.
- Reviewed every current screenshot caption. The stock detail reference describes the actual warehouse-quantity hover breakdown. An already received GRN example explicitly says not to receive it again. The removal screenshot shows the confirmed saved result.

## Verification performed

| Check | Result |
| --- | --- |
| Content | 60 unique chapter IDs, all 55 previous IDs retained; sequential chapter numbers; no replacement characters. |
| Capture completeness | 87/87 current-edition captures with source commit, capture time, screenshot file and SHA-256 in the asset manifest; every referenced JPEG reopens successfully. |
| Capture environment | Actual current frontend and Nest backend, with an isolated loopback-only documentation database. All business/employee examples are demonstration records. No production customer data was read or changed for captures. |
| Forms and workflows | Current roles, module labels and source workflows cross-checked. The demonstration import was previewed, applied and corrected; session removal was confirmed; new saved payroll snapshots were used for the payslip. |
| PDF | 165 pages; all 165 rendered through Poppler; 68 bookmarks; 237 link annotations. No missing images, page-boundary violations, blank pages or draft placeholders. |
| Visual review | All final contact sheets reviewed, with representative pages and key screenshots opened at full size. Short orphan-note pages were removed; selected-order and bin-stock captures were corrected before final build. |
| Builder | Bundled Python/ReportLab/Pillow; Python compilation passed. The source change is documentation generation only; no application TypeScript or business rules changed. |
| Cleanup | Owned capture browsers/API/Vite and local PostgreSQL test server stopped after use. Private QA renders remain outside the delivery package. |

## Scope

The document and reminder screenshots show the actual connection-warning state of a training workspace without external Drive credentials; captions and instructions say to confirm Drive access before uploading. They do not claim a successful external upload or AI request. AI/OCR instructions require staff verification. The manual does not claim that every payroll total automatically matches an unverified spreadsheet.

Application code, payroll amounts, production database contents and migrations were not changed by this documentation update. The local demonstration-only data supports the screenshots and is not a production seed.

## Delivery package

`files.txt` lists the PDF, builder, structured content, verification report, build report, capture manifest and all 87 screenshot assets. The customer deliverable is `output/pdf/Olten_ERP_Complete_User_Guide.pdf`; private capture scripts, credentials and QA page renders are excluded.
