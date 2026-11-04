jest.mock('@prisma/client', () => {
  const actual =
    jest.requireActual<typeof import('@prisma/client')>('@prisma/client');
  const mockDatabase = {
    employee: { findUnique: jest.fn(), update: jest.fn() },
    settings: { findUnique: jest.fn() },
    attendance: { findMany: jest.fn(), update: jest.fn(), delete: jest.fn() },
    payroll: {
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      findMany: jest.fn(),
    },
    $transaction: jest.fn(),
  };
  return {
    ...actual,
    PrismaClient: jest.fn(() => mockDatabase),
    mockDatabase,
  };
});

import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  APP_ATTENDANCE_POLICY,
  calculateAttendancePayroll,
} from './attendance-calculator';
import type { AttendanceRecordInput } from './attendance-calculator';
import { EmployeesService } from './employees.service';
import {
  resolveEffectivePayrollProfile,
  resolvePayrollBasis,
  validatePayrollProfile,
} from './payroll-profile';
import type { PayrollProfile } from './payroll-profile';

const schedule = {
  shiftStart: '08:00',
  shiftEnd: '17:00',
  lunchStart: '12:00',
  lunchEnd: '13:00',
};
const profile: PayrollProfile = {
  version: 1,
  basis: 'CUTOFF',
  referenceDays: 15,
  fixedPaidDays: 15,
  paidDayBasis: 'FIXED',
  workingWeekdays: [1, 2, 3, 4, 5, 6],
  overtimeBasis: 'CUTOFF_NET',
  attendanceDeductionBasis: 'WORKED_DAYS',
};
const dates = [12, 13, 14, 15, 16, 17, 19, 20, 21, 22, 23, 24];
const row = (
  day: number,
  timeIn = '08:00',
  timeOut = '17:00',
): AttendanceRecordInput => ({
  id: day,
  employeeId: 1,
  date: `2026-10-${day}`,
  timeIn,
  timeOut,
  ...schedule,
  hours: 999,
});
const fullRows = () => dates.map((day) => row(day));
const options = {
  ...schedule,
  ...APP_ATTENDANCE_POLICY,
  employeeId: 1,
  startDate: '2026-10-11',
  endDate: '2026-10-25',
  daysWorked: 15,
  basicSalary: 20000,
  payRateSource: { amount: 20000, days: 15 },
  workingWeekdays: profile.workingWeekdays,
  attendanceDeductionBasis: 'WORKED_DAYS' as const,
  overtimeBasis: 'CUTOFF_NET' as const,
};

const employee = {
  id: 1,
  firstName: 'Fixed',
  lastName: 'Salary',
  company: 'Fixed salary example',
  baseRate: 20000,
  payrollProfile: profile,
  cashAdvanceBalance: 1000,
  cashAdvanceInstallment: 100,
  loanBalance: 1000,
  loanInstallment: 100,
};
const database = jest.requireMock<{
  mockDatabase: Record<
    'employee' | 'settings' | 'attendance' | 'payroll',
    Record<string, jest.Mock>
  > & { $transaction: jest.Mock };
}>('@prisma/client').mockDatabase;
const input = {
  employeeId: 1,
  company: employee.company,
  cutoffStart: options.startDate,
  cutoffEnd: options.endDate,
  isDeclared: false,
};

describe('opt-in fixed salary with worked-day time deductions', () => {
  it('preserves the exact salary for twelve complete dates with a fifteen-day divisor', () => {
    const rows = fullRows();
    const before = structuredClone(rows);
    const result = calculateAttendancePayroll(rows, options);
    expect(result).toMatchObject({
      basicSalary: 20000,
      requiredMinutes: 7200,
      attendanceDayCount: 12,
      attendanceRequiredMinutes: 5760,
      ordinaryMinutes: 5760,
      regularMinutes: 5760,
      undertimeMinutes: 0,
      overtimeMinutes: 0,
      grossPay: 20000,
    });
    expect(rows).toEqual(before);
  });

  it('also preserves salary for fifteen full dates on a seven-day schedule', () => {
    const result = calculateAttendancePayroll(
      Array.from({ length: 15 }, (_, index) => row(11 + index)),
      { ...options, workingWeekdays: [0, 1, 2, 3, 4, 5, 6] },
    );
    expect(result.grossPay).toBe(20000);
    expect(result.attendanceRequiredMinutes).toBe(7200);
    expect(result.restDayMinutes).toBe(0);
  });

  it('deducts a worked-day hour at the original exact salary/divisor rate', () => {
    const rows = fullRows();
    rows[0].timeIn = '09:00';
    const result = calculateAttendancePayroll(rows, options);
    expect(result.undertimeMinutes).toBe(60);
    expect(result.undertimeDeduction).toBe(166.67);
    expect(result.grossPay).toBe(19833.33);
  });

  it('preserves daily versus cutoff-net balancing among attended dates', () => {
    const rows = fullRows();
    rows[0].timeIn = '09:00';
    rows[1].timeOut = '19:00';
    const net = calculateAttendancePayroll(rows, options);
    const daily = calculateAttendancePayroll(rows, {
      ...options,
      overtimeBasis: 'DAILY',
    });
    expect(net).toMatchObject({
      overtimeMinutes: 60,
      undertimeMinutes: 0,
      grossPay: 20208.33,
    });
    expect(daily).toMatchObject({
      overtimeMinutes: 120,
      undertimeMinutes: 60,
      otPay: 416.67,
      undertimeDeduction: 166.67,
      grossPay: 20250,
    });
  });

  it('counts multiple same-day sessions once and retains shared break deductions', () => {
    const result = calculateAttendancePayroll(
      [row(12, '08:00', '12:00'), { ...row(12, '13:00', '17:00'), id: 99 }],
      options,
    );
    expect(result.attendanceDayCount).toBe(1);
    expect(result.attendanceRequiredMinutes).toBe(480);
    expect(result.totalMinutes).toBe(480);
    expect(result.grossPay).toBe(20000);
  });

  it('does not turn rest-day work into ordinary absence or ordinary overtime', () => {
    const result = calculateAttendancePayroll([row(18)], options);
    expect(result).toMatchObject({
      attendanceDayCount: 0,
      attendanceRequiredMinutes: 0,
      overtimeMinutes: 0,
      undertimeMinutes: 0,
      restDayMinutes: 480,
      restDayPay: 1733.33,
      grossPay: 21733.33,
    });
  });

  it('credits paid leave while blanks, missing punches and unpaid leave cause no absence deduction', () => {
    const result = calculateAttendancePayroll(
      [
        row(12, 'LEAVE', 'PAID'),
        row(13, '', ''),
        row(14, '08:00', ''),
        row(15, '', '17:00'),
        row(16, 'LEAVE', 'UNPAID'),
      ],
      options,
    );
    expect(result.attendanceDayCount).toBe(1);
    expect(result.attendanceRequiredMinutes).toBe(480);
    expect(result.undertimeMinutes).toBe(0);
    expect(result.grossPay).toBe(20000);
  });

  it('still deducts time for a complete interval fully consumed by an explicit unpaid break', () => {
    const result = calculateAttendancePayroll(
      [{ ...row(12, '08:00', '09:00'), lunchOverrideMinutes: 60 }],
      options,
    );
    expect(result.totalMinutes).toBe(0);
    expect(result.attendanceDayCount).toBe(1);
    expect(result.undertimeMinutes).toBe(480);
    expect(result.grossPay).toBe(18666.67);
  });

  it('does not pay overtime or rest-day premiums for leave recorded on a rest day', () => {
    const result = calculateAttendancePayroll(
      [row(18, 'LEAVE', 'PAID')],
      options,
    );
    expect(result.attendanceDayCount).toBe(0);
    expect(result.ordinaryMinutes).toBe(0);
    expect(result.overtimeMinutes).toBe(0);
    expect(result.restDayPay).toBe(0);
    expect(result.grossPay).toBe(20000);
  });

  it('pays protected salary with no attendance and retains legacy absence deductions when not selected', () => {
    const legacy = { ...options, attendanceDeductionBasis: undefined };
    expect(calculateAttendancePayroll([], options).grossPay).toBe(20000);
    const old = calculateAttendancePayroll([], legacy);
    expect(old.grossPay).toBe(0);
    expect(old.undertimeDeduction).toBe(20000);
    expect(old).not.toHaveProperty('attendanceDeductionBasis');
    expect(old).not.toHaveProperty('attendanceRequiredMinutes');
    expect(calculateAttendancePayroll(fullRows(), legacy).grossPay).toBe(16000);
  });

  it('accepts the explicit fixed-salary policy and preserves company inheritance', () => {
    expect(validatePayrollProfile(profile)).toEqual(profile);
    const inherited = resolveEffectivePayrollProfile(
      { ...profile, rulesSource: 'COMPANY' },
      {
        version: 1,
        workingWeekdays: [1, 2, 3, 4, 5],
        overtimeBasis: 'DAILY',
      },
    );
    expect(inherited?.attendanceDeductionBasis).toBe('WORKED_DAYS');
    expect(inherited?.overtimeBasis).toBe('DAILY');
    expect(
      resolvePayrollBasis(profile, 20000, options.startDate, options.endDate)
        .basicSalary,
    ).toBe(20000);
  });

  it.each([null, false, 'ALL_DAYS', 'NONE'])(
    'rejects an invalid salary policy %s',
    (policy) => {
      expect(() =>
        validatePayrollProfile({
          ...profile,
          attendanceDeductionBasis: policy,
        }),
      ).toThrow();
    },
  );

  it('rejects the protection setting on daily wages', () => {
    expect(() =>
      validatePayrollProfile({
        version: 1,
        basis: 'DAILY',
        dailyRate: 500,
        paidDayBasis: 'SCHEDULED',
        workingWeekdays: [1, 2, 3, 4, 5, 6],
        attendanceDeductionBasis: 'WORKED_DAYS',
      }),
    ).toThrow();
  });
});

describe('fixed salary through authoritative preview and save', () => {
  let service: EmployeesService;
  beforeEach(() => {
    jest.clearAllMocks();
    database.employee.findUnique.mockResolvedValue(structuredClone(employee));
    database.settings.findUnique.mockResolvedValue({
      company: employee.company,
      ...schedule,
    });
    database.attendance.findMany.mockResolvedValue(fullRows());
    database.payroll.create.mockImplementation(
      ({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: 10, ...data }),
    );
    database.$transaction.mockImplementation(
      (work: (client: typeof database) => Promise<unknown>) => work(database),
    );
    service = new EmployeesService();
  });

  it('uses the saved selected policy and keeps normal deductions', async () => {
    const result = await service.previewPayroll({
      ...input,
      cashAdvance: 100,
      companyLoan: 200,
      pagIbigDeduct: 300,
      philhealthDeduct: 400,
      sssDeduction: 500,
    });
    expect(result.attendanceSummary.grossPay).toBe(20000);
    expect(result.computed.totalDeductions).toBe(1500);
    expect(result.computed.netPay).toBe(18500);
    expect(result.source.workedDateCount).toBe(12);
    expect(database.payroll.create).not.toHaveBeenCalled();
    expect(database.employee.update).not.toHaveBeenCalled();
    expect(database.attendance.update).not.toHaveBeenCalled();
  });

  it('saves the exact policy snapshot and ignores client salary/attendance tampering', async () => {
    const preview = await service.previewPayroll(input);
    const saved = await service.createPayroll({
      ...input,
      previewFingerprint: preview.previewFingerprint,
      grossPay: 1,
      totalHours: 1,
      daysWorked: 1,
      attendanceDeductionBasis: 'ALL_DAYS',
    });
    expect(saved).toMatchObject({
      daysWorked: 15,
      totalHours: 96,
      grossPay: 20000,
      netPay: 20000,
      attendanceSummary: preview.attendanceSummary,
    });
    const original = structuredClone(saved);
    database.attendance.findMany.mockResolvedValue([]);
    await service.previewPayroll(input);
    expect(saved).toEqual(original);
    expect(database.payroll.update).not.toHaveBeenCalled();
    expect(database.payroll.delete).not.toHaveBeenCalled();
  });

  it('cannot opt an unselected employee in through a payroll request', async () => {
    const old = { ...profile };
    delete old.attendanceDeductionBasis;
    database.employee.findUnique.mockResolvedValue({
      ...employee,
      payrollProfile: old,
    });
    const result = await service.previewPayroll({
      ...input,
      attendanceDeductionBasis: 'WORKED_DAYS',
    });
    expect(result.attendanceSummary.grossPay).toBe(16000);
    expect(result.attendanceSummary).not.toHaveProperty(
      'attendanceDeductionBasis',
    );
  });

  it('rejects an obsolete preview after the selected protection setting changes', async () => {
    const preview = await service.previewPayroll(input);
    const old = { ...profile };
    delete old.attendanceDeductionBasis;
    database.employee.findUnique.mockResolvedValue({
      ...employee,
      payrollProfile: old,
    });
    await expect(
      service.createPayroll({
        ...input,
        previewFingerprint: preview.previewFingerprint,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(database.payroll.create).not.toHaveBeenCalled();
  });

  it('keeps existing company ownership checks', async () => {
    await expect(
      service.previewPayroll({ ...input, company: 'Another company' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(database.payroll.create).not.toHaveBeenCalled();
  });
});
