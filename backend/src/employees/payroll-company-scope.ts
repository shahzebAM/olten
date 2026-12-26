import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import type { Prisma, PrismaClient } from '@prisma/client';
import { Observable } from 'rxjs';
import type { PayrollRequest } from '../auth/payroll-auth.guard';

const companyContext = new AsyncLocalStorage<string>();
type ProtectedModel = 'employee' | 'attendance' | 'payroll';
type TransactionOptions = { maxWait?: number; timeout?: number; isolationLevel?: Prisma.TransactionIsolationLevel };
type TransactionWork<T> = (tx: Prisma.TransactionClient) => Promise<T>;
export type PayrollTransactionRunner = {
  $transaction<T>(work: TransactionWork<T>, options?: TransactionOptions): Promise<T>;
};

export function withCompanyRows<T>(
  database: Pick<PrismaClient, '$transaction'>,
  company: string,
  work: TransactionWork<T>,
  options?: TransactionOptions,
): Promise<T> {
  return database.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT set_config('olten.company', ${company}, true)`;
    return work(tx);
  }, options);
}

@Injectable()
export class PayrollCompanyScopeInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const company = context.switchToHttp().getRequest<PayrollRequest>().payrollCompany;
    if (!company) return next.handle();
    return new Observable((subscriber) =>
      companyContext.run(company, () => next.handle().subscribe(subscriber)),
    );
  }
}

// Payroll uses only callback transactions. Keep their existing isolation options
// and apply context on each pooled connection, including standalone model calls.
export function payrollCompanyDatabase(database: PrismaClient) {
  function scopedDelegate<Model extends ProtectedModel>(model: Model): PrismaClient[Model] {
    const delegate = database[model];
    return new Proxy(delegate, {
      get(target, operation, receiver) {
        const original: unknown = Reflect.get(target, operation, receiver);
        if (typeof original !== 'function') return original;
        return (...args: unknown[]) => {
          const company = companyContext.getStore();
          if (!company) return Reflect.apply(original, target, args);
          return withCompanyRows(database, company, (tx) => {
            const delegate = tx[model];
            const scopedOperation: unknown = Reflect.get(delegate, operation);
            if (typeof scopedOperation !== 'function') throw new TypeError('Invalid company-scoped database operation.');
            return Reflect.apply(scopedOperation, delegate, args) as Promise<unknown>;
          });
        };
      },
    });
  }
  let employee: PrismaClient['employee'] | undefined;
  let attendance: PrismaClient['attendance'] | undefined;
  let payroll: PrismaClient['payroll'] | undefined;
  return {
    get employee() { return employee ??= scopedDelegate('employee'); },
    get attendance() { return attendance ??= scopedDelegate('attendance'); },
    get payroll() { return payroll ??= scopedDelegate('payroll'); },
    get settings() { return database.settings; },
    $transaction<T>(work: TransactionWork<T>, options?: TransactionOptions) {
      const company = companyContext.getStore();
      if (!company) return database.$transaction(work, options);
      return withCompanyRows(database, company, work, options);
    },
  };
}
