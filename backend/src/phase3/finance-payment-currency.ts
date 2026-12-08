import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma, type FinanceDocument } from '@prisma/client';
import * as v from '../importation/importation.validation';
import {
  billCalculation,
  outstanding,
  roundMoney,
  sum,
} from './finance.calculations';
import { audit, money, type Actor, type Tx } from './phase3.shared';
import type { PostingLine } from './posting-accounts';

export const SUPPLIER_PAYMENT_CURRENCIES = ['PHP', 'USD', 'EUR'] as const;

type BillCurrencyFields = Pick<
  FinanceDocument,
  | 'kind'
  | 'direction'
  | 'currency'
  | 'exchangeRate'
  | 'subtotal'
  | 'taxAmount'
  | 'total'
  | 'data'
>;

export function originalSupplierBillTotal(
  items: { quantity: string; unitPrice: string; taxRate: string }[],
) {
  return sum(
    items.map((item) => {
      const subtotal = roundMoney(
        new Prisma.Decimal(item.quantity).mul(item.unitPrice),
      );
      return subtotal.add(roundMoney(subtotal.mul(item.taxRate)));
    }),
  );
}

export function supplierBillForeignTotal(document: BillCurrencyFields) {
  if (
    document.kind !== 'BILL' ||
    document.direction !== 'AP' ||
    !document.currency ||
    document.currency === 'PHP' ||
    !document.exchangeRate?.gt(0)
  )
    return null;
  try {
    const data = v.object(document.data);
    if (typeof data.foreignTotal === 'string') {
      const stored = money(data.foreignTotal, 'Original bill amount');
      return stored.gt(0) ? stored : null;
    }
    // Only recover legacy bill amounts from saved commercial lines that
    // reproduce the immutable posted peso totals.
    const calculated = billCalculation(
      v.rows(data.items),
      document.exchangeRate,
    );
    if (
      !calculated.total.eq(document.total) ||
      !calculated.subtotal.eq(document.subtotal) ||
      !calculated.taxAmount.eq(document.taxAmount)
    )
      return null;
    const amount = originalSupplierBillTotal(calculated.items);
    return amount.gt(0) ? amount : null;
  } catch (error) {
    if (error instanceof BadRequestException) return null;
    throw error;
  }
}

type PostedAllocation = {
  amount: Prisma.Decimal;
  foreignAmount?: Prisma.Decimal | null;
  payment: { status: string; currency?: string };
};
type OpenSupplierBill = BillCurrencyFields & {
  memos: { status: string; kind: string; total: Prisma.Decimal }[];
  allocations: PostedAllocation[];
};

export function supplierBillForeignOutstanding(document: OpenSupplierBill) {
  if (
    (document.currency !== 'USD' && document.currency !== 'EUR') ||
    document.memos.some((memo) => memo.status === 'POSTED')
  )
    return null;
  const settled = document.allocations.filter(
    (line) => line.payment.status === 'POSTED',
  );
  if (
    settled.some(
      (line) =>
        line.payment.currency !== document.currency ||
        !line.foreignAmount?.gt(0),
    )
  ) {
    return null;
  }
  const total = supplierBillForeignTotal(document);
  if (total === null) return null;
  const foreign = total.minus(sum(settled.map((line) => line.foreignAmount!)));
  const pesos = outstanding(document).outstanding;
  if (foreign.lt(0) || pesos.lt(0) || foreign.isZero() !== pesos.isZero())
    return null;
  return foreign;
}

export function carryingAmountForAllocation(
  document: OpenSupplierBill & { number: string },
  currency: string,
  foreignAmount: Prisma.Decimal,
) {
  if (document.currency !== currency) {
    throw new BadRequestException(
      `${document.number}: payment currency must match the bill currency.`,
    );
  }
  const remaining = supplierBillForeignOutstanding(document);
  if (remaining === null) {
    throw new BadRequestException(
      `${document.number}: the original foreign balance could not be verified from posted history.`,
    );
  }
  if (foreignAmount.gt(remaining)) {
    throw new BadRequestException(
      `${document.number}: allocation exceeds the outstanding ${currency} balance.`,
    );
  }
  const pesos = outstanding(document).outstanding;
  if (foreignAmount.eq(remaining)) return pesos;
  const carrying = roundMoney(pesos.mul(foreignAmount).div(remaining));
  if (carrying.lte(0) || carrying.gte(pesos)) {
    throw new BadRequestException(
      `${document.number}: the peso carrying balance cannot be split at this amount. Pay the full foreign balance.`,
    );
  }
  return carrying;
}

export async function realizedExchangeLine(
  tx: Tx,
  company: string,
  actor: Actor,
  difference: Prisma.Decimal,
): Promise<PostingLine[]> {
  if (difference.isZero()) return [];
  const loss = difference.gt(0);
  const code = loss ? 'FX-LOSS' : 'FX-GAIN';
  const type = loss ? 'EXPENSE' : 'REVENUE';
  const name = loss ? 'Realized exchange loss' : 'Realized exchange gain';
  const existing = await tx.ledgerAccount.findUnique({
    where: { company_code: { company, code } },
  });
  if (existing && (!existing.active || existing.type !== type)) {
    throw new ConflictException(
      `Account ${code} must be active with type ${type} to post the payment.`,
    );
  }
  if (!existing) {
    const created = await tx.ledgerAccount.create({
      data: { company, code, name, type },
    });
    await audit(tx, company, actor, 'CREATE', 'LedgerAccount', created.id, {
      code,
      name,
      type,
      initialized: true,
    });
  }
  const amount = difference.abs().toFixed(2);
  return [
    { code, debit: loss ? amount : '0.00', credit: loss ? '0.00' : amount },
  ];
}
