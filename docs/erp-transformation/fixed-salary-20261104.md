# Selected employee fixed salaries

The user requested a selected-employee exception and confirmed: full cutoff salary even when fewer days are worked, with worked-day time deductions and the usual other deductions retained.

## How to enable

1. Open **Payroll → Directory List → Employee Details** for the selected employee.
2. In **Pay setup**, choose **Fixed cutoff salary**.
3. Enter the agreed cutoff salary, for example **₱20,000**, and its agreed salary divisor, for example **15 days**. The divisor determines the daily/hourly rate; attendance does not change that rate.
4. Select **Keep full cutoff salary when days are absent**. Save **Employee & Pay Setup**.
5. Open **Compute Payroll**, choose the cutoff and review its confirmed preview. The selected policy, credited attendance dates and worked-day attendance target are shown automatically.

Do not enable this exception for employees whose agreements require absent-day deductions. It starts unchecked for new employees and for every existing profile that did not explicitly select it. Clearing it restores the existing fixed-cutoff attendance calculation for future previews.

## Calculation

The starting basic salary stays the agreed cutoff amount. Blank dates, incomplete punches and unpaid-leave-only dates do not reduce that salary under this explicit exception. Missing punches must still be reviewed: the system does not invent hours or completed sessions. A zero-attendance preview explicitly warns that the selected policy still pays basic salary.

Ordinary complete work intervals and paid leave identify credited dates, after the existing same-day merging, duplicate removal, break policy and cutoff filtering. Each such date contributes an eight-hour attendance target; multiple sessions in one day contribute one target. A complete interval whose explicit unpaid break consumes all its paid time still counts, so that its worked-day shortfall is not hidden. Paid leave on a rest day does not create an ordinary overtime entitlement.

The saved overtime method is retained:

- **Excel cutoff balance:** balance ordinary net minutes against eight hours per credited ordinary date. Extra hours can offset short days within the cutoff. Remaining excess earns the existing 125% overtime; remaining shortage uses the ordinary hourly rate.
- **Daily overtime and separate shortfalls:** retain daily overtime and deduct each credited ordinary date's shortfall below eight regular hours separately.

Rest-day work retains its existing separate calculation. All tax, contribution, cash advance, loan and other deductions continue through the existing payroll path.

Examples using ₱20,000 / 15 / 8, with no other adjustments:

| Attendance | Basic salary | Time deduction | Gross pay |
| --- | ---: | ---: | ---: |
| 12 full ordinary days | ₱20,000.00 | ₱0.00 | ₱20,000.00 |
| 15 full ordinary days on an agreed seven-day schedule | ₱20,000.00 | ₱0.00 | ₱20,000.00 |
| 12 ordinary days, one hour short, no extra hours | ₱20,000.00 | ₱166.67 | ₱19,833.33 |

Exact salary/divisor rates are retained until currency rounding. The salary divisor's `requiredMinutes` remains in the snapshot for historical presentation; the new `attendanceRequiredMinutes` is the actual attendance comparison target. The compute screen explains both.

## Compatibility and verification

- Additive optional employee JSON profile field: `attendanceDeductionBasis: "WORKED_DAYS"`, allowed only with `basis: "CUTOFF"`. No schema migration or automatic employee enrollment.
- Omitted field retains existing calculation results and preview fingerprints. Request-level attempts to enable the exception are ignored: the server reads the saved employee profile.
- Policy changes invalidate pending preview fingerprints. Saves recompute using transaction-local source data and preserve the selected policy and attendance target in the payroll snapshot.
- Existing saved payroll rows, attendance punches, company defaults and print templates are preserved. No production attendance/payroll data is written to test this feature.
- Tests cover full salaries, time shortfalls, both overtime methods, same-day sessions, unpaid breaks, paid/unpaid leave, rest days, invalid profiles, ordinary deductions, company isolation, stale previews and immutable saved history.

Rollback is a dedicated code revert while retaining saved payroll history. If reverting support for this JSON option, first disable it through Employee Details for enrolled employees; do not delete or rewrite their saved payrolls.

Verification on November 4, 2026: 63 backend suites / 1,674 tests and 121 frontend tests passed. TypeScript checks and the backend build passed; changed helper/calculator tests lint clean. Legacy service and PayrollModule lint comparisons introduced zero new diagnostics. Fifteen real API requests and the actual PayrollModule on desktop (1440 × 900) and mobile (390 × 844) verified switching the option off/on, saving and reloading it, the ₱20,000 gross, the ₱19,833.33 one-hour-shortfall gross, normal deductions, stale-preview rejection, company isolation and immutable history. The local database identity was verified before seeding synthetic data; no customer attendance or payroll rows were changed.
