import {
  Injectable,
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
} from '@nestjs/common';
import { PrismaClient, Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { importBiometricAttendance } from './biometrics-attendance.service';
import { payrollCompanyDatabase } from './payroll-company-scope';
import { getAttendanceSourceFingerprint } from './attendance-session-source';
import {
  resolveEffectivePayrollProfile,
  resolvePayrollBasis,
  validatePayrollDefaults,
  validatePayrollProfile,
} from './payroll-profile';
import { multiplyPayrollCents, toPayrollMoneyCents } from './payroll-money';
import {
  employeeIdentifierFields,
  employeeIdentifierLookups,
  isEncryptedEmployeeIdentifier,
  loadEmployeeIdentifierProtection,
} from './employee-identifier-protection';
import type {
  EmployeeIdentifierField,
  EmployeeIdentifierLookup,
} from './employee-identifier-protection';
import type { Attendance, Employee, Settings } from '@prisma/client';
import type { AttendanceCalcResult } from './attendance-calculator';
import {
  APP_ATTENDANCE_POLICY,
  aggregateAttendanceRecords,
  attendanceSessionKey,
  calculateAttendanceMetrics,
  calculateAttendancePayroll,
  parseTimeToMinutes,
  toAttendanceDateYMD,
} from './attendance-calculator';
export {
  calculateAttendanceMetrics,
  formatMinutesToHM,
  getIntervalOverlapMinutes,
  parseTimeToMinutes,
} from './attendance-calculator';
export type {
  AttendanceCalcOptions,
  AttendanceCalcResult,
} from './attendance-calculator';

const prisma = payrollCompanyDatabase(new PrismaClient());
const employeeUpdateFields = new Set([
  'employeeId', 'firstName', 'middleName', 'lastName', 'company',
  'dateOfBirth', 'address', 'civilStatus', 'baseRate', 'payrollProfile',
  'employmentStatus', 'cashAdvanceBalance', 'cashAdvanceInstallment',
  'loanBalance', 'loanInstallment', ...employeeIdentifierFields,
]);

function employeeIdentifierInput(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string') {
    throw new BadRequestException('Employee identifiers must be text.');
  }
  const trimmed = value.trim();
  if (isEncryptedEmployeeIdentifier(trimmed)) {
    throw new BadRequestException('Enter a new employee identifier.');
  }
  return trimmed.startsWith('••••') ? null : trimmed || null;
}

// Changing calculation rules invalidates previews prepared by earlier releases.
export const PAYROLL_CALCULATION_VERSION = 'same-day-breaks-20261030-v3';
type PayrollDatabase = Pick<
  Prisma.TransactionClient,
  'employee' | 'attendance' | 'settings' | 'payroll'
>;

type AttendanceWriteInput = Partial<
  Omit<Attendance, 'id' | 'createdAt' | 'employeeId'>
> & {
  employeeId?: number | string;
  id?: number;
  company?: string;
};

type PayrollCutoffSource = {
  cutoffStart?: string | Date | null;
  cutoffEnd?: string | Date | null;
  attendanceSummary?: { cutoffStart?: string; cutoffEnd?: string } | null;
};

const getPayrollCutoff = (payroll: PayrollCutoffSource) => ({
  cutoffStart:
    payroll.cutoffStart ?? payroll.attendanceSummary?.cutoffStart ?? null,
  cutoffEnd: payroll.cutoffEnd ?? payroll.attendanceSummary?.cutoffEnd ?? null,
});

// ==========================================
// PHILIPPINE BIR WITHHOLDING TAX CALCULATOR
// ==========================================

export interface TaxBracket {
  id: number;
  min: number;
  baseTax: number;
  rate: number;
  excessOver: number;
}

export const BIR_SEMI_MONTHLY_TAX_BRACKETS: TaxBracket[] = [
  { id: 1, min: 0, baseTax: 0, rate: 0, excessOver: 0 },
  { id: 2, min: 10417, baseTax: 0, rate: 0.15, excessOver: 10417 },
  { id: 3, min: 16667, baseTax: 937.5, rate: 0.20, excessOver: 16667 },
  { id: 4, min: 33333, baseTax: 4270.7, rate: 0.25, excessOver: 33333 },
  { id: 5, min: 83333, baseTax: 16770.7, rate: 0.30, excessOver: 83333 },
  { id: 6, min: 333333, baseTax: 91770.7, rate: 0.35, excessOver: 333333 },
];

export interface PayrollTaxInput {
  grossPay: number;
  sssDeduction?: number;
  philhealthDeduct?: number;
  pagIbigDeduct?: number;
  sssProvident?: number;
  isSssProvidentMandatory?: boolean; // defaults to true (mandatory WISP/MPF share)
  isDeclared?: boolean;              // defaults to true when computing BIR tax
  cashAdvance?: number;
  companyLoan?: number;
  pagIbigLoan?: number;
  pagIbigHousingLoan?: number;
  sssSalaryLoan?: number;
  sssCalamityLoan?: number;
  pagIbigCalamity?: number;
  pagIbigSalaryLoan?: number;
  brackets?: TaxBracket[];
}

export interface PayrollTaxResult {
  grossPay: number;
  mandatoryContributions: number;
  nonExemptDeductions: number;
  taxableIncome: number;
  withholdingTax: number;
  totalDeductions: number;
  netPay: number;
  bracketMin: number;
  rate: number;
  minTax: number;
  taxBase: number;
}

export const toMoneyCents = (val: any): number => {
  const num = typeof val === 'number' ? val : parseFloat(String(val ?? '0'));
  return Number.isFinite(num) ? toPayrollMoneyCents(num) : 0;
};

// ==========================================
// TAX REPORT FILTERING & TIMEZONE HELPERS
// ==========================================

export interface PayrollFilterQuery {
  company?: string;
  startDate?: string; // YYYY-MM-DD
  endDate?: string;   // YYYY-MM-DD
  dateType?: 'payroll_date' | 'cutoff';
  search?: string;
  declaredOnly?: boolean | string;
  page?: number | string;
  limit?: number | string;
}

/**
 * Converts a Date or ISO timestamp into a YYYY-MM-DD string in Philippine Time (Asia/Manila, UTC+8).
 */
export const toManilaDateYMD = (dateInput?: Date | string | null): string => {
  if (!dateInput) return '';
  if (typeof dateInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateInput.trim())) {
    return dateInput.trim();
  }
  const parsed = new Date(dateInput);
  if (isNaN(parsed.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(parsed);
};

export const matchesEmployeeSearch = (emp: any, rawSearch?: string): boolean => {
  if (!rawSearch || !rawSearch.trim()) return true;
  if (!emp) return false;
  const query = rawSearch.trim().toLowerCase().replace(/\s+/g, ' ');
  const first = (emp.firstName || '').trim().toLowerCase();
  const middle = (emp.middleName || '').trim().toLowerCase();
  const last = (emp.lastName || '').trim().toLowerCase();
  const empCode = String(emp.employeeId || '').trim().toLowerCase();
  const sysId = String(emp.id || '').trim().toLowerCase();

  const fullFML = [first, middle, last].filter(Boolean).join(' ');
  const fullFL = [first, last].filter(Boolean).join(' ');
  const fullLF = [last, first].filter(Boolean).join(', ');
  const fullLFM = [last, first, middle].filter(Boolean).join(' ');

  return (
    first.includes(query) ||
    middle.includes(query) ||
    last.includes(query) ||
    empCode.includes(query) ||
    sysId === query ||
    fullFML.includes(query) ||
    fullFL.includes(query) ||
    fullLF.includes(query) ||
    fullLFM.includes(query)
  );
};

export const filterAndAggregatePayrollRecords = (
  payrolls: any[],
  employees: any[],
  query: PayrollFilterQuery = {},
  taxBrackets: TaxBracket[] = BIR_SEMI_MONTHLY_TAX_BRACKETS,
) => {
  const startDate = query.startDate?.trim() || '';
  const endDate = query.endDate?.trim() || '';
  const dateType = query.dateType === 'cutoff' ? 'cutoff' : 'payroll_date';
  const declaredOnly =
    query.declaredOnly === true || String(query.declaredOnly).toLowerCase() === 'true';

  if (startDate && endDate && startDate > endDate) {
    throw new BadRequestException('Invalid date range: Date From cannot be later than Date To.');
  }

  const empMap = new Map<number, any>(employees.map((e) => [Number(e.id), e]));

  const matched = payrolls.filter(pr => {
    const emp = empMap.get(Number(pr.employeeId));

    // 1. Strict company / workspace isolation
    if (query.company) {
      if (!emp || emp.company !== query.company) return false;
    }

    // 2. Declared tax filter (for Tax Computation Report)
    if (declaredOnly && !(Number(pr.tax || 0) > 0)) {
      return false;
    }

    // 3. Employee name / ID search
    if (!matchesEmployeeSearch(emp, query.search)) {
      return false;
    }

    // 4. Inclusive date-range filter in Asia/Manila timezone
    if (startDate || endDate) {
      const { cutoffStart, cutoffEnd } = getPayrollCutoff(
        pr as PayrollCutoffSource,
      );
      const hasExplicitCutoff = Boolean(cutoffStart && cutoffEnd);

      if (dateType === 'cutoff' && hasExplicitCutoff) {
        const cStart = toManilaDateYMD(cutoffStart);
        const cEnd = toManilaDateYMD(cutoffEnd);
        if (startDate && cEnd < startDate) return false;
        if (endDate && cStart > endDate) return false;
      } else {
        const recordManilaDate = toManilaDateYMD(pr.createdAt);
        if (!recordManilaDate) return false;
        if (startDate && recordManilaDate < startDate) return false;
        if (endDate && recordManilaDate > endDate) return false;
      }
    }

    return true;
  });

  // Sort chronologically (newest first, deterministic tie-breaker by id)
  matched.sort((a, b) => {
    const tA = new Date(a.createdAt || 0).getTime();
    const tB = new Date(b.createdAt || 0).getTime();
    return tB !== tA ? tB - tA : Number(b.id) - Number(a.id);
  });

  // Calculate Total Collected across ALL matching records (even across pagination pages)
  let totalCollectedCents = 0;
  let totalTaxableIncomeCents = 0;

  const enriched = matched.map((pr) => {
    const emp = empMap.get(Number(pr.employeeId));
    const taxCalc = calculatePhilippinePayrollTax({
      grossPay: pr.grossPay,
      sssDeduction: pr.sssDeduction,
      philhealthDeduct: pr.philhealthDeduct,
      pagIbigDeduct: pr.pagIbigDeduct,
      sssProvident: pr.sssProvident || 0,
      isSssProvidentMandatory: true,
      isDeclared: Number(pr.tax || 0) > 0,
      brackets: taxBrackets,
    });

    // Preserve stored payroll tax if already finalized; also expose bracket breakdown
    const effectiveTaxCents = toMoneyCents(pr.tax ?? taxCalc.withholdingTax);
    totalCollectedCents += effectiveTaxCents;
    totalTaxableIncomeCents += toMoneyCents(taxCalc.taxableIncome);

    return {
      ...pr,
      payrollDateManila: toManilaDateYMD(pr.createdAt),
      ...getPayrollCutoff(pr as PayrollCutoffSource),
      taxBreakdown: {
        taxableIncome: taxCalc.taxableIncome,
        bracketMin: taxCalc.bracketMin,
        taxBase: taxCalc.taxBase,
        rate: taxCalc.rate,
        taxOnExcess: fromMoneyCents(
          Math.max(0, effectiveTaxCents - toMoneyCents(taxCalc.minTax)),
        ),
        minTax: taxCalc.minTax,
        withholdingTax: fromMoneyCents(effectiveTaxCents),
      },
    };
  });

  const page = Math.max(1, parseInt(String(query.page || '1'), 10) || 1);
  const limit = Math.max(1, parseInt(String(query.limit || '5000'), 10) || 5000);
  const totalCount = enriched.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / limit));
  const paginatedData = enriched.slice((page - 1) * limit, page * limit);

  return {
    data: paginatedData,
    totalCount,
    totalCollected: fromMoneyCents(totalCollectedCents),
    totalTaxableIncome: fromMoneyCents(totalTaxableIncomeCents),
    page,
    limit,
    totalPages,
  };
};

export const fromMoneyCents = (cents: number): number => {
  return Math.round(cents) / 100;
};

export const calculatePhilippinePayrollTax = (
  input: PayrollTaxInput,
): PayrollTaxResult => {
  const brackets = input.brackets?.length ? input.brackets : BIR_SEMI_MONTHLY_TAX_BRACKETS;
  const isDeclared = input.isDeclared !== undefined ? Boolean(input.isDeclared) : true;
  const isSssProvidentMandatory =
    input.isSssProvidentMandatory !== undefined ? Boolean(input.isSssProvidentMandatory) : true;

  const grossCents = toMoneyCents(input.grossPay);
  const sssCents = Math.max(0, toMoneyCents(input.sssDeduction));
  const philhealthCents = Math.max(0, toMoneyCents(input.philhealthDeduct));
  const pagIbigCents = Math.max(0, toMoneyCents(input.pagIbigDeduct));
  const sssProvidentCents = Math.max(0, toMoneyCents(input.sssProvident));

  // Only mandatory employee statutory contributions reduce taxable income
  const exemptProvidentCents = isSssProvidentMandatory ? sssProvidentCents : 0;
  const mandatoryContributionsCents =
    sssCents + philhealthCents + pagIbigCents + exemptProvidentCents;

  const taxableIncomeCents = Math.max(0, grossCents - mandatoryContributionsCents);

  let taxCents = 0;
  let bracketMin = 0;
  let rate = 0;
  let minTax = 0;
  let excessCents = 0;

  if (isDeclared && taxableIncomeCents > 0) {
    const sorted = [...brackets].sort((a, b) => b.min - a.min);
    const applicable =
      sorted.find(b => taxableIncomeCents >= toMoneyCents(b.min)) || sorted[sorted.length - 1];
    excessCents = Math.max(0, taxableIncomeCents - toMoneyCents(applicable.excessOver));
    const baseTaxCents = toMoneyCents(applicable.baseTax);
    taxCents = Math.max(
      0,
      baseTaxCents + multiplyPayrollCents(excessCents, Number(applicable.rate)),
    );
    bracketMin = applicable.min;
    rate = applicable.rate;
    minTax = applicable.baseTax;
  }

  // Loans, cash advances, and non-mandatory deductions are NOT tax-exempt, deducted once from Net Pay
  const nonExemptDeductionsCents =
    Math.max(0, toMoneyCents(input.cashAdvance)) +
    Math.max(0, toMoneyCents(input.companyLoan)) +
    Math.max(0, toMoneyCents(input.pagIbigLoan)) +
    Math.max(0, toMoneyCents(input.pagIbigHousingLoan)) +
    Math.max(0, toMoneyCents(input.sssSalaryLoan)) +
    Math.max(0, toMoneyCents(input.sssCalamityLoan)) +
    Math.max(0, toMoneyCents(input.pagIbigCalamity)) +
    Math.max(0, toMoneyCents(input.pagIbigSalaryLoan)) +
    (isSssProvidentMandatory ? 0 : sssProvidentCents);

  const totalDeductionsCents =
    mandatoryContributionsCents + nonExemptDeductionsCents + taxCents;
  const netPayCents = grossCents - totalDeductionsCents;

  return {
    grossPay: fromMoneyCents(grossCents),
    mandatoryContributions: fromMoneyCents(mandatoryContributionsCents),
    nonExemptDeductions: fromMoneyCents(nonExemptDeductionsCents),
    taxableIncome: fromMoneyCents(taxableIncomeCents),
    withholdingTax: fromMoneyCents(taxCents),
    totalDeductions: fromMoneyCents(totalDeductionsCents),
    netPay: fromMoneyCents(netPayCents),
    bracketMin,
    rate,
    minTax,
    taxBase: fromMoneyCents(excessCents),
  };
};

@Injectable()
export class EmployeesService {

  private readonly employeeIdentifiers = loadEmployeeIdentifierProtection();

  private maskEmployeeIdentifiers(employee: Employee) {
    const { tinLookup: _tin, sssNumberLookup: _sss, philhealthLookup: _ph, pagIbigLookup: _pi, ...masked } =
      employee as Employee & Partial<Record<EmployeeIdentifierLookup, string | null>>;
    for (const field of employeeIdentifierFields) {
      masked[field] = this.employeeIdentifiers.maskedValue(field, employee[field]);
    }
    return masked;
  }

  private employeeIdentifierWrite(data: Record<string, unknown>, creating: boolean) {
    const values: Partial<Record<EmployeeIdentifierField | EmployeeIdentifierLookup, string | null>> = {};
    for (const field of employeeIdentifierFields) {
      const value = employeeIdentifierInput(data[field]);
      if (value === null && !creating) continue;
      values[field] = value === null ? null : this.employeeIdentifiers.storedValue(field, value);
      if (field !== 'bankAccount' && this.employeeIdentifiers.mode !== 'off') {
        values[employeeIdentifierLookups[field]] = value === null ? null : this.employeeIdentifiers.lookupValue(field, value);
      }
    }
    return values;
  }

  private async maskEmployeeWrite(write: Promise<Employee>) {
    try {
      return this.maskEmployeeIdentifiers(await write);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'P2002') {
        throw new ConflictException('An employee identifier is already registered.');
      }
      throw new InternalServerErrorException('Employee details could not be saved.');
    }
  }
  
  // ==========================================
  // EMPLOYEES
  // ==========================================
  async getEmployees(company?: string) {
    const employees = company
      ? await prisma.employee.findMany({ where: { company } })
      : await prisma.employee.findMany();
    return employees.map((employee) => this.maskEmployeeIdentifiers(employee));
  }

  async createEmployee(data: any) {
    const payrollProfile = (data as Record<string, unknown>).payrollProfile;
    // SECURITY FIX: Forces empty strings to NULL to prevent Unique Constraint crashes
    const sanitize = (val: any) => (val && val.toString().trim() !== '') ? val.toString().trim() : null;

    const identifierData = this.employeeIdentifierWrite(data as Record<string, unknown>, true);
    return this.maskEmployeeWrite(prisma.employee.create({
      data: {
        employeeId: data.employeeId,
        firstName: data.firstName,
        middleName: sanitize(data.middleName),
        lastName: data.lastName,
        company: data.company,
        dateOfBirth: data.dateOfBirth,
        address: data.address,
        civilStatus: data.civilStatus,
        baseRate: data.baseRate,
        ...(payrollProfile !== undefined
          ? {
              payrollProfile:
                this.checkedPayrollProfile(payrollProfile) ?? Prisma.DbNull,
            }
          : {}),
        employmentStatus: data.employmentStatus,
        ...identifierData,
        cashAdvanceBalance: data.cashAdvanceBalance || 0,
        cashAdvanceInstallment: data.cashAdvanceInstallment || 0,
        loanBalance: data.loanBalance || 0,
        loanInstallment: data.loanInstallment || 0,
      }
    }));
  }

  async updateEmployee(id: number, data: any) {
    const { id: _id, ...cleanData } = data;
    const employeePatch = cleanData as Record<string, unknown>;
    if (Object.keys(employeePatch).some((field) => !employeeUpdateFields.has(field))) {
      throw new BadRequestException('Invalid employee update fields.');
    }
    const payrollProfile = employeePatch.payrollProfile;
    if (payrollProfile !== undefined)
      employeePatch.payrollProfile =
        this.checkedPayrollProfile(payrollProfile) ?? Prisma.DbNull;
    
    // SECURITY FIX: Strip out empty values on updates too
    const sanitize = (val: any) => (val && val.toString().trim() !== '') ? val.toString().trim() : null;
    
    const identifierData = this.employeeIdentifierWrite(employeePatch, false);
    for (const field of employeeIdentifierFields) delete employeePatch[field];
    if (cleanData.middleName !== undefined) cleanData.middleName = sanitize(cleanData.middleName);

    return this.maskEmployeeWrite(prisma.employee.update({
      where: { id },
      data: { ...cleanData, ...identifierData },
    }));
  }

  async deleteEmployee(id: number) {
    const employee = await prisma.employee.delete({
      where: { id },
    });
    return this.maskEmployeeIdentifiers(employee);
  }

  // ==========================================
  // ATTENDANCES
  // ==========================================
  async getAttendances(company?: string) {
    const [logs, employees] = await Promise.all([
      prisma.attendance.findMany({
        where: company ? { employee: { company } } : undefined,
      }),
      prisma.employee.findMany({ where: company ? { company } : undefined }),
    ]);
    const result: Array<
      (typeof logs)[number] & {
        metrics: AttendanceCalcResult;
        sourceFingerprint: string;
      }
    > = [];
    const settingsByCompany = new Map<
      string,
      Awaited<ReturnType<EmployeesService['getSettings']>>
    >();
    for (const employee of employees) {
      if (company && employee.company !== company) continue;
      const employeeLogs = logs.filter((log) => log.employeeId === employee.id);
      if (!employeeLogs.length) continue;
      let settings = settingsByCompany.get(employee.company);
      if (!settings) {
        settings = await this.getSettings(employee.company);
        settingsByCompany.set(employee.company, settings);
      }
      const summary = aggregateAttendanceRecords(employeeLogs, {
        ...settings,
        ...APP_ATTENDANCE_POLICY,
      });
      result.push(
        ...summary.records.map((log) => ({
          ...log,
          hours: log.metrics.total,
          sourceFingerprint: getAttendanceSourceFingerprint(log),
        })),
      );
    }
    return result;
  }

  private async computeNormalizedAttendanceData(
    data: AttendanceWriteInput,
    existingRecord?: Attendance,
    database: Pick<Prisma.TransactionClient, 'employee' | 'settings'> = prisma,
  ) {
    const employeeId = Number(data.employeeId ?? existingRecord?.employeeId);
    if (!Number.isSafeInteger(employeeId) || employeeId <= 0) {
      throw new BadRequestException('A valid employee is required.');
    }
    const employee = await database.employee.findUnique({
      where: { id: employeeId },
    });
    if (!employee) throw new BadRequestException('Employee not found.');
    if (
      data.company !== undefined &&
      (typeof data.company !== 'string' ||
        data.company.trim() !== employee.company)
    ) {
      throw new BadRequestException(
        'Employee does not belong to this company.',
      );
    }
    const date = toAttendanceDateYMD(data.date ?? existingRecord?.date);
    if (!date)
      throw new BadRequestException('A valid attendance date is required.');
    const settings = await this.getSettings(employee.company, database);
    const normalizePunch = (value: unknown): string => {
      if (value === null || value === undefined || value === '') return '';
      if (typeof value !== 'string')
        throw new BadRequestException('Invalid attendance time.');
      const text = value.trim().toUpperCase();
      if (['LEAVE', 'PAID', 'UNPAID'].includes(text)) return text;
      const minutes = parseTimeToMinutes(text);
      if (minutes === null)
        throw new BadRequestException('Invalid attendance time.');
      return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
    };
    const timeIn = normalizePunch(
      data.timeIn !== undefined ? data.timeIn : existingRecord?.timeIn,
    );
    const timeOut = normalizePunch(
      data.timeOut !== undefined ? data.timeOut : existingRecord?.timeOut,
    );
    if (
      (timeIn === 'LEAVE' && !['PAID', 'UNPAID'].includes(timeOut)) ||
      (timeIn !== 'LEAVE' &&
        (['PAID', 'UNPAID', 'LEAVE'].includes(timeIn) ||
          ['PAID', 'UNPAID', 'LEAVE'].includes(timeOut)))
    ) {
      throw new BadRequestException('Invalid leave attendance.');
    }
    const sourceValue = <
      K extends keyof AttendanceWriteInput & keyof Attendance,
    >(
      field: K,
    ) => (data[field] !== undefined ? data[field] : existingRecord?.[field]);
    const shiftStart = normalizePunch(
      sourceValue('shiftStart') || settings.shiftStart,
    );
    const shiftEnd = normalizePunch(
      sourceValue('shiftEnd') || settings.shiftEnd,
    );
    const lunchStart = normalizePunch(
      sourceValue('lunchStart') ?? settings.lunchStart,
    );
    const lunchEnd = normalizePunch(
      sourceValue('lunchEnd') ?? settings.lunchEnd,
    );
    const breakOut = normalizePunch(sourceValue('breakOut')) || null;
    const breakIn = normalizePunch(sourceValue('breakIn')) || null;
    if (
      [shiftStart, shiftEnd, lunchStart, lunchEnd, breakOut, breakIn].some(
        (time) => time && parseTimeToMinutes(time) === null,
      )
    ) {
      throw new BadRequestException('Invalid shift or break time.');
    }
    const override = sourceValue('lunchOverrideMinutes');
    const lunchOverrideMinutes =
      override === null || override === undefined ? null : Number(override);
    if (
      lunchOverrideMinutes !== null &&
      (!Number.isInteger(lunchOverrideMinutes) ||
        lunchOverrideMinutes < 0 ||
        lunchOverrideMinutes > 2147483647)
    ) {
      throw new BadRequestException(
        'Lunch override must be a non-negative integer number of minutes.',
      );
    }
    const metrics = calculateAttendanceMetrics({
      ...APP_ATTENDANCE_POLICY,
      timeIn,
      timeOut,
      shiftStart,
      shiftEnd,
      lunchStart,
      lunchEnd,
      breakOut,
      breakIn,
      lunchOverrideMinutes,
    });
    return {
      employeeId,
      date,
      timeIn,
      timeOut,
      shiftStart,
      shiftEnd,
      lunchStart,
      lunchEnd,
      breakOut,
      breakIn,
      lunchOverrideMinutes,
      reason:
        data.reason !== undefined
          ? data.reason
          : (existingRecord?.reason ?? null),
      hours: timeIn === 'LEAVE' ? (timeOut === 'PAID' ? 8 : 0) : metrics.total,
    };
  }

  private async lockAttendanceEmployees(
    database: Pick<Prisma.TransactionClient, '$executeRaw'>,
    employeeIds: number[],
  ) {
    const sortedIds = [...new Set(employeeIds)].sort((a, b) => a - b);
    if (sortedIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
      throw new BadRequestException('A valid employee is required.');
    }
    // Biometrics replacement locks these same employee rows. Serialize manual
    // writers before they read/normalize attendance, and order reassignment
    // locks consistently with the importer's ascending employee order.
    for (const employeeId of sortedIds) {
      await database.$executeRaw`SELECT "id" FROM "Employee" WHERE "id" = ${employeeId} FOR UPDATE`;
    }
  }

  private async assertAttendanceOwnerCompany(
    database: Pick<Prisma.TransactionClient, 'employee'>,
    employeeId: number,
    company?: string,
  ) {
    if (company === undefined) return;
    const employee = await database.employee.findUnique({
      where: { id: employeeId },
    });
    if (
      !employee ||
      typeof company !== 'string' ||
      company.trim() !== employee.company
    ) {
      throw new BadRequestException(
        'Employee does not belong to this company.',
      );
    }
  }

  async createAttendance(data: any) {
    const input = data as AttendanceWriteInput;
    return await prisma.$transaction(async (database) => {
      await this.lockAttendanceEmployees(database, [Number(input.employeeId)]);
      const normalized = await this.computeNormalizedAttendanceData(
        input,
        undefined,
        database,
      );
      const existing = await database.attendance.findMany({
        where: { employeeId: normalized.employeeId },
      });
      const duplicate = existing.find(
        (log) => attendanceSessionKey(log) === attendanceSessionKey(normalized),
      );
      if (duplicate) return duplicate;
      return await database.attendance.create({ data: normalized });
    });
  }

  async importBiometrics(
    data: Record<string, unknown>,
    actor?: { id: number; username: string },
  ) {
    return await importBiometricAttendance(prisma, data, actor);
  }

  async updateAttendance(id: number, data: any) {
    const { id: _id, ...cleanData } = data as AttendanceWriteInput;
    return await prisma.$transaction(async (database) => {
      const owner = await database.attendance.findUnique({ where: { id } });
      if (!owner) throw new BadRequestException('Attendance record not found.');
      await this.lockAttendanceEmployees(database, [
        owner.employeeId,
        Number(cleanData.employeeId ?? owner.employeeId),
      ]);
      const existing = await database.attendance.findUnique({ where: { id } });
      if (!existing || existing.employeeId !== owner.employeeId) {
        throw new ConflictException(
          'Attendance record changed. Refresh attendance before editing again.',
        );
      }
      await this.assertAttendanceOwnerCompany(
        database,
        existing.employeeId,
        cleanData.company,
      );
      const normalized = await this.computeNormalizedAttendanceData(
        cleanData,
        existing,
        database,
      );
      return await database.attendance.update({
        where: { id },
        data: normalized,
      });
    });
  }

  async deleteAttendance(
    id: number,
    company?: string,
    options: { sourceFingerprint?: unknown } = {},
    actor?: { id: number; username: string },
  ) {
    const fingerprint = options.sourceFingerprint;
    if (
      fingerprint !== undefined &&
      (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/i.test(fingerprint))
    )
      throw new BadRequestException(
        'A valid attendance source fingerprint is required.',
      );
    if (
      actor &&
      (!Number.isSafeInteger(actor.id) ||
        actor.id <= 0 ||
        typeof actor.username !== 'string' ||
        !actor.username.trim())
    )
      throw new BadRequestException(
        'A valid attendance removal actor is required.',
      );
    return await prisma.$transaction(async (database) => {
      const owner = await database.attendance.findUnique({ where: { id } });
      if (!owner) throw new BadRequestException('Attendance record not found.');
      await this.lockAttendanceEmployees(database, [owner.employeeId]);
      const existing = await database.attendance.findUnique({ where: { id } });
      if (!existing || existing.employeeId !== owner.employeeId) {
        throw new ConflictException(
          'Attendance record changed. Refresh attendance before deleting again.',
        );
      }
      await this.assertAttendanceOwnerCompany(
        database,
        existing.employeeId,
        company,
      );
      const sourceFingerprint = getAttendanceSourceFingerprint(existing);
      if (
        typeof fingerprint === 'string' &&
        fingerprint.toLowerCase() !== sourceFingerprint
      )
        throw new ConflictException(
          'This attendance session changed. Refresh attendance before removing it.',
        );
      const removed = await database.attendance.delete({ where: { id } });
      if (actor) {
        const employee = await database.employee.findUnique({
          where: { id: existing.employeeId },
        });
        if (!employee) throw new BadRequestException('Employee not found.');
        await database.erpAuditLog.create({
          data: {
            company: employee.company,
            actorId: actor.id,
            actor: actor.username,
            action: 'ATTENDANCE_SESSION_REMOVED',
            entityType: 'Attendance',
            entityId: String(existing.id),
            details: JSON.parse(
              JSON.stringify({
                before: existing,
                sourceFingerprint,
              }),
            ) as Prisma.InputJsonValue,
          },
        });
      }
      return removed;
    });
  }

  // ==========================================
  // HISTORICAL AUDIT & SAFE RECALCULATION
  // ==========================================
  async auditHistoricalAttendance(company?: string) {
    const [allLogs, employees, recalculated] = await Promise.all([
      prisma.attendance.findMany(company ? { where: { employee: { company } } } : undefined),
      prisma.employee.findMany(company ? { where: { company } } : undefined),
      this.getAttendances(company),
    ]);
    const sourceById = new Map(allLogs.map((log) => [log.id, log]));
    const employeeById = new Map(
      employees.map((employee) => [employee.id, employee]),
    );
    const affectedRecords = recalculated.flatMap((log) => {
      const source = sourceById.get(log.id);
      if (!source) return [];
      const previousMinutes = Math.round((Number(source.hours) || 0) * 60);
      const correctedMinutes = Math.round(log.hours * 60);
      if (previousMinutes === correctedMinutes) return [];
      const employee = employeeById.get(log.employeeId);
      return [
        {
          id: log.id,
          employeeId: log.employeeId,
          employeeName: employee
            ? employee.lastName + ', ' + employee.firstName
            : 'ID #' + log.employeeId,
          date: log.date,
          timeIn: log.timeIn,
          timeOut: log.timeOut,
          previousHours: Number(source.hours) || 0,
          correctedHours: log.hours,
          previousMinutes,
          correctedMinutes,
          lunchDeductionMinutes: log.metrics.lunchDeductionMinutes,
          differenceMinutes: correctedMinutes - previousMinutes,
        },
      ];
    });
    return {
      totalScanned: recalculated.length,
      affectedCount: affectedRecords.length,
      affectedRecords,
    };
  }

  async recalculateHistoricalAttendance(options: {
    company?: string;
    recordIds?: number[];
    dryRun?: boolean;
  }) {
    const audit = await this.auditHistoricalAttendance(options?.company);
    const targets = options?.recordIds?.length
      ? audit.affectedRecords.filter((r) => options.recordIds!.includes(r.id))
      : audit.affectedRecords;

    if (options?.dryRun !== false) {
      return { mode: 'DRY_RUN', updatedCount: 0, preview: targets };
    }
    if (!options.recordIds?.length) {
      throw new BadRequestException(
        'Review the attendance audit and supply explicit recordIds before applying corrections.',
      );
    }

    const recalculated = await this.getAttendances(options.company);
    let updatedCount = 0;
    for (const item of targets) {
      const log = recalculated.find((record) => record.id === item.id);
      if (!log) continue;
      await prisma.attendance.update({
        where: { id: log.id },
        data: { hours: log.hours },
      });
      updatedCount++;
    }

    return { mode: 'APPLIED', updatedCount, updatedRecords: targets };
  }

// ==========================================
  // PAYROLLS
  // ==========================================
// ==========================================
  // PAYROLLS
  // ==========================================
  async getPayrolls(query?: PayrollFilterQuery) {
    const allPayrolls = query?.company
      ? await prisma.payroll.findMany({ where: { employee: { company: query.company } } })
      : await prisma.payroll.findMany();
    if (!query || Object.keys(query).length === 0) {
      return allPayrolls;
    }
    const employees = query.company
      ? await prisma.employee.findMany({ where: { company: query.company } })
      : await prisma.employee.findMany();
    return filterAndAggregatePayrollRecords(allPayrolls, employees, query);
  }

  private checkedPayrollProfile(value: unknown) {
    try {
      return validatePayrollProfile(value);
    } catch (error) {
      throw new BadRequestException(
        error instanceof Error ? error.message : 'Invalid pay profile.',
      );
    }
  }

  private checkedPayrollDefaults(value: unknown) {
    try {
      return validatePayrollDefaults(value);
    } catch (error) {
      throw new BadRequestException(
        error instanceof Error
          ? error.message
          : 'Invalid company payroll defaults.',
      );
    }
  }

  async getPayrollDefaults(
    company: string,
    database: Pick<Prisma.TransactionClient, 'settings'> = prisma,
  ) {
    const requestedCompany = company?.trim();
    if (!requestedCompany)
      throw new BadRequestException('A valid company is required.');
    const configured = await database.settings.findUnique({
      where: { company: requestedCompany },
    });
    return {
      company: requestedCompany,
      defaults: this.checkedPayrollDefaults(configured?.payrollDefaults),
      configured: configured?.payrollDefaults != null,
    };
  }

  async updatePayrollDefaults(company: string, data: Record<string, unknown>) {
    const requestedCompany = company?.trim();
    if (!requestedCompany)
      throw new BadRequestException('A valid company is required.');
    if (
      !data ||
      data.defaults === undefined ||
      Object.keys(data).some((key) => !['company', 'defaults'].includes(key))
    )
      throw new BadRequestException(
        'Provide only the company payroll defaults.',
      );
    if (data.company !== undefined && data.company !== requestedCompany)
      throw new BadRequestException(
        'Payroll defaults do not belong to this company.',
      );
    const defaults = this.checkedPayrollDefaults(data.defaults);
    const payrollDefaults = data.defaults === null ? Prisma.DbNull : defaults;
    const schedule = await this.getSettings(requestedCompany);
    await prisma.settings.upsert({
      where: { company: requestedCompany },
      create: {
        company: requestedCompany,
        payrollDefaults,
        shiftStart: schedule.shiftStart,
        shiftEnd: schedule.shiftEnd,
        lunchStart: schedule.lunchStart,
        lunchEnd: schedule.lunchEnd,
      },
      update: { payrollDefaults },
    });
    return {
      company: requestedCompany,
      defaults,
      configured: data.defaults !== null,
    };
  }

  async previewPayroll(data: Record<string, unknown>) {
    return this.preparePayroll(data, prisma);
  }

  private async preparePayroll(
    data: Record<string, unknown>,
    database: PayrollDatabase,
  ) {
    const employeeId = Number(data.employeeId);
    const cutoffStart = toAttendanceDateYMD(
      typeof data.cutoffStart === 'string' ? data.cutoffStart : null,
    );
    const cutoffEnd = toAttendanceDateYMD(
      typeof data.cutoffEnd === 'string' ? data.cutoffEnd : null,
    );
    if (!Number.isSafeInteger(employeeId) || employeeId <= 0)
      throw new BadRequestException('A valid employee is required.');
    if (!cutoffStart || !cutoffEnd || cutoffStart > cutoffEnd) {
      throw new BadRequestException(
        'A valid payroll cutoff start and end are required.',
      );
    }
    const employee = await database.employee.findUnique({
      where: { id: employeeId },
    });
    if (!employee) throw new BadRequestException('Employee not found.');
    if (data.company !== undefined && data.company !== employee.company)
      throw new BadRequestException(
        'Employee does not belong to this company.',
      );
    const settings = await this.getSettings(employee.company, database);
    const logs = await database.attendance.findMany({ where: { employeeId } });
    const rawProfile = this.checkedPayrollProfile(
      employee.payrollProfile ?? null,
    );
    // Global shift fallback must not inherit another company's payroll rules.
    const companyPayrollDefaults = this.checkedPayrollDefaults(
      settings.company === employee.company && 'payrollDefaults' in settings
        ? settings.payrollDefaults
        : null,
    );
    const profile = resolveEffectivePayrollProfile(
      rawProfile,
      companyPayrollDefaults,
    );
    let basis: ReturnType<typeof resolvePayrollBasis> | null = null;
    if (profile) {
      try {
        basis = resolvePayrollBasis(
          profile,
          employee.baseRate,
          cutoffStart,
          cutoffEnd,
        );
      } catch (error) {
        throw new BadRequestException(
          error instanceof Error ? error.message : 'Invalid payroll basis.',
        );
      }
    }
    const daysWorked = basis?.paidDays ?? Number(data.daysWorked);
    if (!Number.isFinite(daysWorked) || daysWorked < 0)
      throw new BadRequestException(
        'Valid non-negative working days are required.',
      );
    const govHolidayAmt = Number(data.govHolidayAmt ?? 0);
    if (!Number.isFinite(govHolidayAmt))
      throw new BadRequestException('Invalid holiday adjustment.');
    const calculated = calculateAttendancePayroll(logs, {
      ...settings,
      ...APP_ATTENDANCE_POLICY,
      employeeId,
      startDate: cutoffStart,
      endDate: cutoffEnd,
      daysWorked,
      basicSalary: basis?.basicSalary ?? employee.baseRate,
      overtimeBasis: profile?.overtimeBasis ?? 'CUTOFF_NET',
      workingWeekdays: profile?.workingWeekdays,
      ...(profile?.attendanceDeductionBasis === 'WORKED_DAYS'
        ? { attendanceDeductionBasis: profile.attendanceDeductionBasis }
        : {}),
      ...(basis ? { ratePerDay: basis.ratePerDay } : {}),
      ...(profile?.basis === 'CUTOFF'
        ? {
            payRateSource: {
              amount: employee.baseRate,
              days: profile.referenceDays,
            },
          }
        : {}),
      govHolidayAmt,
    });
    const selected = logs.filter((log) => {
      const date = toAttendanceDateYMD(log.date);
      return date >= cutoffStart && date <= cutoffEnd;
    });
    const datesOf = (predicate: (log: (typeof logs)[number]) => boolean) =>
      new Set(
        selected.filter(predicate).map((log) => toAttendanceDateYMD(log.date)),
      ).size;
    const source = {
      fetchedAt: new Date().toISOString(),
      attendanceDateCount: datesOf(() => true),
      workedDateCount: datesOf((log) => {
        const start = parseTimeToMinutes(log.timeIn);
        const end = parseTimeToMinutes(log.timeOut);
        return start !== null && end !== null && start !== end;
      }),
      paidLeaveDateCount: datesOf(
        (log) =>
          log.timeIn.toUpperCase() === 'LEAVE' &&
          log.timeOut.toUpperCase() === 'PAID',
      ),
      unpaidLeaveDateCount: datesOf(
        (log) =>
          log.timeIn.toUpperCase() === 'LEAVE' &&
          log.timeOut.toUpperCase() === 'UNPAID',
      ),
      sessionCount: selected.length,
    };
    const attendanceSummary = {
      ...calculated,
      calculationVersion: PAYROLL_CALCULATION_VERSION,
      ...(profile && basis
        ? {
            version: 2,
            payrollProfile: profile,
            ...(rawProfile?.rulesSource === 'COMPANY'
              ? { companyPayrollDefaults }
              : {}),
            paidDays: basis.paidDays,
            scheduledDates: basis.scheduledDates,
            workedDateCount: source.workedDateCount,
            paidLeaveDateCount: source.paidLeaveDateCount,
            unpaidLeaveDateCount: source.unpaidLeaveDateCount,
            sourceSessionCount: source.sessionCount,
          }
        : {}),
    };
    const isDeclared =
      data.isDeclared !== undefined
        ? Boolean(data.isDeclared)
        : Number(data.tax || 0) > 0;

    const deduction = (key: string) => {
      const amount = Number(data[key] ?? 0);
      if (!Number.isFinite(amount) || amount < 0)
        throw new BadRequestException(`Invalid ${key} deduction.`);
      return amount;
    };

    const computed = calculatePhilippinePayrollTax({
      grossPay: attendanceSummary.grossPay,
      sssDeduction: deduction('sssDeduction'),
      pagIbigDeduct: deduction('pagIbigDeduct'),
      philhealthDeduct: deduction('philhealthDeduct'),
      sssProvident: deduction('sssProvident'),
      isSssProvidentMandatory:
        data.isSssProvidentMandatory === undefined
          ? true
          : Boolean(data.isSssProvidentMandatory),
      isDeclared,
      cashAdvance: deduction('cashAdvance'),
      companyLoan: deduction('companyLoan'),
      pagIbigLoan: deduction('pagIbigLoan'),
      pagIbigHousingLoan: deduction('pagIbigHousingLoan'),
      sssSalaryLoan: deduction('sssSalaryLoan'),
      sssCalamityLoan: deduction('sssCalamityLoan'),
      pagIbigCalamity: deduction('pagIbigCalamity'),
      pagIbigSalaryLoan: deduction('pagIbigSalaryLoan'),
    });

    const previewFingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          calculation: {
            version: PAYROLL_CALCULATION_VERSION,
            ...APP_ATTENDANCE_POLICY,
          },
          employee: {
            id: employee.id,
            company: employee.company,
            baseRate: employee.baseRate,
            profile: rawProfile,
            cashAdvanceBalance: employee.cashAdvanceBalance,
            loanBalance: employee.loanBalance,
          },
          settings: {
            shiftStart: settings.shiftStart,
            shiftEnd: settings.shiftEnd,
            lunchStart: settings.lunchStart,
            lunchEnd: settings.lunchEnd,
            ...(rawProfile?.rulesSource === 'COMPANY'
              ? { companyPayrollDefaults }
              : {}),
          },
          cutoffStart,
          cutoffEnd,
          logs: [...logs]
            .sort((a, b) => a.id - b.id)
            .map((log) => ({
              id: log.id,
              employeeId: log.employeeId,
              date: log.date,
              timeIn: log.timeIn,
              timeOut: log.timeOut,
              shiftStart: log.shiftStart,
              shiftEnd: log.shiftEnd,
              lunchStart: log.lunchStart,
              lunchEnd: log.lunchEnd,
              breakOut: log.breakOut,
              breakIn: log.breakIn,
              lunchOverrideMinutes: log.lunchOverrideMinutes,
            })),
        }),
      )
      .digest('hex');
    return {
      employee: {
        id: employee.id,
        firstName: employee.firstName,
        lastName: employee.lastName,
        company: employee.company,
        baseRate: employee.baseRate,
        payrollProfile: rawProfile,
        cashAdvanceBalance: employee.cashAdvanceBalance,
        cashAdvanceInstallment: employee.cashAdvanceInstallment,
        loanBalance: employee.loanBalance,
        loanInstallment: employee.loanInstallment,
      },
      attendanceSummary,
      computed,
      source,
      companyPayrollDefaults,
      configurationRequired: rawProfile === null,
      previewFingerprint,
    };
  }

  async createPayroll(data: any) {
    const input = data as Record<string, unknown>;
    const previewFingerprint = input.previewFingerprint;
    const save = async (database: PayrollDatabase) => {
      const preview = await this.preparePayroll(
        data as Record<string, unknown>,
        database,
      );
      if (
        previewFingerprint !== undefined &&
        previewFingerprint !== preview.previewFingerprint
      )
        throw new ConflictException(
          'Attendance, pay profile or shift settings changed. Refresh the payroll preview before saving.',
        );
      const { attendanceSummary, computed } = preview;

      return await database.payroll.create({
        data: {
          employeeId: preview.employee.id,
          daysWorked: attendanceSummary.requiredMinutes / 480,
          totalHours: attendanceSummary.totalMinutes / 60,
          attendanceSummary,
          cashAdvance: data.cashAdvance || 0,
          companyLoan: data.companyLoan || 0,
          sssDeduction: data.sssDeduction || 0,
          pagIbigDeduct: data.pagIbigDeduct || 0,
          philhealthDeduct: data.philhealthDeduct || 0,
          tax: computed.withholdingTax,
          grossPay: computed.grossPay,
          netPay: computed.netPay,
          pagIbigLoan: data.pagIbigLoan || 0,
          pagIbigHousingLoan: data.pagIbigHousingLoan || 0,
          sssProvident: data.sssProvident || 0,
          sssSalaryLoan: data.sssSalaryLoan || 0,
          sssCalamityLoan: data.sssCalamityLoan || 0,
          pagIbigCalamity: data.pagIbigCalamity || 0,
          pagIbigSalaryLoan: data.pagIbigSalaryLoan || 0,
        },
      });
    };
    if (previewFingerprint === undefined) return save(prisma);
    try {
      return await prisma.$transaction(save, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2034'
      )
        throw new ConflictException(
          'Attendance, pay profile or shift settings changed. Refresh the payroll preview before saving.',
        );
      throw error;
    }
  }

  async deletePayroll(id: number) {
    return await prisma.payroll.delete({
      where: { id },
    });
  }

  // ==========================================
  // HISTORICAL PAYROLL TAX AUDIT & SAFE RECALCULATION
  // ==========================================
  async auditHistoricalPayrollTax(company?: string) {
    const allPayrolls = company
      ? await prisma.payroll.findMany({ where: { employee: { company } } })
      : await prisma.payroll.findMany();
    const employees = company
      ? await prisma.employee.findMany({ where: { company } })
      : await prisma.employee.findMany();
    const empMap = new Map(employees.map(e => [e.id, e]));

    const discrepancies: any[] = [];

    for (const pr of allPayrolls) {
      const emp = empMap.get(pr.employeeId);
      if (company && emp && emp.company !== company) continue;

      const isDeclared = Number(pr.tax || 0) > 0;
      const expected = calculatePhilippinePayrollTax({
        grossPay: pr.grossPay,
        sssDeduction: pr.sssDeduction,
        philhealthDeduct: pr.philhealthDeduct,
        pagIbigDeduct: pr.pagIbigDeduct,
        sssProvident: pr.sssProvident,
        isSssProvidentMandatory: true,
        isDeclared,
        cashAdvance: pr.cashAdvance,
        companyLoan: pr.companyLoan,
        pagIbigLoan: pr.pagIbigLoan,
        pagIbigHousingLoan: pr.pagIbigHousingLoan,
        sssSalaryLoan: pr.sssSalaryLoan,
        sssCalamityLoan: pr.sssCalamityLoan,
        pagIbigCalamity: pr.pagIbigCalamity,
        pagIbigSalaryLoan: pr.pagIbigSalaryLoan,
      });

      const storedTaxCents = toMoneyCents(pr.tax);
      const expectedTaxCents = toMoneyCents(expected.withholdingTax);
      const storedNetCents = toMoneyCents(pr.netPay);
      const expectedNetCents = toMoneyCents(expected.netPay);

      if (storedTaxCents !== expectedTaxCents || storedNetCents !== expectedNetCents) {
        discrepancies.push({
          payrollId: pr.id,
          employeeId: pr.employeeId,
          employeeName: emp ? `${emp.firstName} ${emp.lastName}` : `ID #${pr.employeeId}`,
          createdAt: pr.createdAt,
          grossPay: pr.grossPay,
          sssDeduction: pr.sssDeduction,
          sssProvident: pr.sssProvident,
          expectedTaxableIncome: expected.taxableIncome,
          storedTax: fromMoneyCents(storedTaxCents),
          expectedTax: expected.withholdingTax,
          taxDifference: fromMoneyCents(storedTaxCents - expectedTaxCents),
          storedNetPay: fromMoneyCents(storedNetCents),
          expectedNetPay: expected.netPay,
        });
      }
    }

    return {
      totalScanned: allPayrolls.length,
      discrepancyCount: discrepancies.length,
      discrepancies,
    };
  }

  async recalculateHistoricalPayrollTax(options: {
    company?: string;
    payrollIds?: number[];
    dryRun?: boolean;
  }) {
    const audit = await this.auditHistoricalPayrollTax(options?.company);
    const targets = options?.payrollIds?.length
      ? audit.discrepancies.filter(d => options.payrollIds!.includes(d.payrollId))
      : audit.discrepancies;

    if (options?.dryRun !== false) {
      return { mode: 'DRY_RUN', updatedCount: 0, preview: targets };
    }

    let updatedCount = 0;
    for (const item of targets) {
      await prisma.payroll.update({
        where: { id: item.payrollId },
        data: {
          tax: item.expectedTax,
          netPay: item.expectedNetPay,
        },
      });
      updatedCount++;
    }

    return { mode: 'APPLIED', updatedCount, updatedRecords: targets };
  }

  // ==========================================
  // SETTINGS (Global Shift Times)
  // ==========================================
  async getSettings(
    company?: string,
    database: Pick<Prisma.TransactionClient, 'settings'> = prisma,
  ) {
    const requestedCompany = company?.trim() || 'Global';
    const configured = await database.settings.findUnique({
      where: { company: requestedCompany },
    });
    if (configured) return configured;
    const fallback =
      requestedCompany === 'Global'
        ? null
        : await database.settings.findUnique({ where: { company: 'Global' } });
    return (
      fallback ?? {
        id: 0,
        company: 'Global',
        shiftStart: '08:00',
        shiftEnd: '17:00',
        lunchStart: '12:00',
        lunchEnd: '13:00',
      }
    );
  }

  async updateSettings(data: any) {
    const input = data as Partial<
      Pick<
        Settings,
        'company' | 'shiftStart' | 'shiftEnd' | 'lunchStart' | 'lunchEnd'
      >
    >;
    const company = input.company?.trim() || 'Global';
    const schedule = {
      shiftStart: input.shiftStart,
      shiftEnd: input.shiftEnd,
      lunchStart: input.lunchStart,
      lunchEnd: input.lunchEnd,
    };
    for (const field of Object.keys(schedule) as Array<keyof typeof schedule>) {
      if (schedule[field] === undefined) continue;
      const minutes = parseTimeToMinutes(schedule[field]);
      if (minutes === null)
        throw new BadRequestException('Invalid shift or lunch time.');
      schedule[field] =
        `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
    }
    return await prisma.settings.upsert({
      where: { company },
      create: { company, ...schedule },
      update: schedule,
    });
  }
}
