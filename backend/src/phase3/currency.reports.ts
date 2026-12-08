import { BadRequestException } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { parseIsoDate } from '../documentation/expiry-date.utils';
import * as v from '../importation/importation.validation';
import { decimal, roundMoney, sum } from './finance.calculations';

export type CurrencyReportQuery = {
  currency?: string;
  rate?: string;
  from?: string;
  to?: string;
};

export const currencyReportIds = [
  'purchase-order-currency',
  'shipment-currency',
  'supplier-payment-currency',
] as const;
type CurrencyReportId = (typeof currencyReportIds)[number];

export function isCurrencyReport(id: string): id is CurrencyReportId {
  return (currencyReportIds as readonly string[]).includes(id);
}

function parseFilters(query: CurrencyReportQuery) {
  const currency = v.text(query.currency, 'Currency', false, 3);
  const rate = v.text(query.rate, 'Exchange rate', false, 19);
  const from = v.text(query.from, 'Start date', false, 10);
  const to = v.text(query.to, 'End date', false, 10);
  const start = from === undefined ? undefined : parseIsoDate(from);
  const end = to === undefined ? undefined : parseIsoDate(to);
  if (start === null || end === null || (start && end && start > end))
    throw new BadRequestException('Select a valid report date range.');
  const matchingRate =
    rate === undefined ? undefined : decimal(rate, 'Exchange rate', true);
  const date =
    start || end
      ? {
          ...(start ? { gte: new Date(start.getTime() - 8 * 3600000) } : {}),
          ...(end ? { lt: new Date(end.getTime() + 16 * 3600000) } : {}),
        }
      : undefined;
  return {
    filters: { currency, rate, from, to },
    rates: {
      ...(currency ? { currency: v.currency(currency) } : {}),
      ...(matchingRate ? { exchangeRate: matchingRate } : {}),
    },
    date,
  };
}

const columns = {
  'purchase-order-currency': [
    'purchaseOrder',
    'supplier',
    'orderedOn',
    'status',
    'currency',
    'originalAmount',
    'phpPerUnit',
    'phpTotal',
  ],
  'shipment-currency': [
    'shipment',
    'purchaseOrder',
    'itemCode',
    'description',
    'recordedOn',
    'status',
    'shippedQuantity',
    'currency',
    'originalAmount',
    'phpPerUnit',
    'phpTotal',
  ],
  'supplier-payment-currency': [
    'payment',
    'supplier',
    'paidOn',
    'method',
    'reference',
    'currency',
    'originalAmount',
    'phpPerUnit',
    'phpTotal',
    'phpFxLossGain',
  ],
} satisfies Record<CurrencyReportId, string[]>;

async function supplierNames(db: PrismaClient, company: string, ids: string[]) {
  const distinct = [...new Set(ids)];
  const suppliers = distinct.length
    ? await db.supplier.findMany({
        where: { company, id: { in: distinct } },
        select: { id: true, legalName: true },
      })
    : [];
  return new Map(
    suppliers.map((supplier) => [supplier.id, supplier.legalName]),
  );
}

export async function currencyReport(
  db: PrismaClient,
  company: string,
  id: CurrencyReportId,
  query: CurrencyReportQuery,
  limit: number,
) {
  const { filters, rates, date } = parseFilters(query);
  const result = (
    rows: Record<string, string | number | null>[],
    count: number,
    note: string,
  ) => ({
    rows,
    columns: columns[id],
    truncated: count > limit,
    note,
    filters,
  });
  if (id === 'shipment-currency') {
    const lines = await db.shipmentLine.findMany({
      where: {
        ...rates,
        shipment: { company, ...(date ? { createdAt: date } : {}) },
        purchaseOrderItem: { po: { company } },
      },
      include: {
        shipment: {
          select: { shipmentNumber: true, createdAt: true, status: true },
        },
        purchaseOrderItem: {
          select: {
            sku: true,
            productName: true,
            po: { select: { poNumber: true } },
          },
        },
      },
      orderBy: [
        { shipment: { createdAt: 'desc' } },
        { shipmentId: 'asc' },
        { id: 'asc' },
      ],
      take: limit + 1,
    });
    return result(
      lines.slice(0, limit).map((line) => ({
        shipment: line.shipment.shipmentNumber,
        purchaseOrder: line.purchaseOrderItem.po.poNumber,
        itemCode: line.purchaseOrderItem.sku,
        description: line.purchaseOrderItem.productName,
        recordedOn: v.manilaDay(line.shipment.createdAt),
        status: line.shipment.status,
        shippedQuantity: line.shippedQty,
        currency: line.currency,
        originalAmount: line.foreignAmount?.toFixed() ?? null,
        phpPerUnit: line.exchangeRate?.toFixed(6) ?? null,
        phpTotal: line.phpAmount?.toFixed(2) ?? null,
      })),
      lines.length,
      'One row per shipment item. Amounts use the saved shipment rate and exclude separately recorded expenses. Older shipments without saved currency values show blank amounts.',
    );
  }

  if (id === 'supplier-payment-currency') {
    const payments = await db.financePayment.findMany({
      where: {
        company,
        direction: 'AP',
        status: 'POSTED',
        ...rates,
        ...(date ? { paidAt: date } : {}),
      },
      include: { allocations: { select: { amount: true } } },
      orderBy: [{ paidAt: 'desc' }, { id: 'asc' }],
      take: limit + 1,
    });
    const names = await supplierNames(
      db,
      company,
      payments.slice(0, limit).map((payment) => payment.partyId),
    );
    return result(
      payments.slice(0, limit).map((payment) => ({
        payment: payment.number,
        supplier: names.get(payment.partyId) ?? null,
        paidOn: v.manilaDay(payment.paidAt),
        method: payment.method,
        reference: payment.reference,
        currency: payment.currency,
        originalAmount:
          payment.currency === 'PHP'
            ? payment.amount.toFixed(2)
            : (payment.foreignAmount?.toFixed(2) ?? null),
        phpPerUnit: payment.exchangeRate.toFixed(6),
        phpTotal: payment.amount.toFixed(2),
        phpFxLossGain:
          payment.foreignAmount == null
            ? null
            : payment.amount
                .minus(sum(payment.allocations.map((entry) => entry.amount)))
                .toFixed(2),
      })),
      payments.length,
      'Posted supplier payments use their settlement rates. A positive exchange difference is a loss and a negative amount is a gain.',
    );
  }

  const includesDirectOrders =
    (!rates.currency || rates.currency === 'PHP') &&
    (!rates.exchangeRate || rates.exchangeRate.eq(1));
  const quotedOrder: Prisma.PurchaseOrderWhereInput = {
    requisition: {
      is: {
        company,
        selectedQuotation: { is: { ...rates, requisition: { company } } },
      },
    },
  };
  const orders = await db.purchaseOrder.findMany({
    where: {
      company,
      ...(date ? { createdAt: date } : {}),
      ...(Object.keys(rates).length
        ? {
            OR: includesDirectOrders
              ? [quotedOrder, { requisition: { is: null } }]
              : [quotedOrder],
          }
        : {}),
    },
    include: {
      items: { select: { productId: true, requestedQty: true } },
      requisition: {
        select: {
          id: true,
          company: true,
          selectedQuotation: {
            select: {
              requisitionId: true,
              currency: true,
              exchangeRate: true,
              items: {
                select: {
                  unitCost: true,
                  requisitionItem: {
                    select: { productId: true, requisitionId: true },
                  },
                },
              },
            },
          },
        },
      },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    take: limit + 1,
  });
  const names = await supplierNames(
    db,
    company,
    orders
      .slice(0, limit)
      .flatMap((order) => (order.supplierId ? [order.supplierId] : [])),
  );
  return result(
    orders.slice(0, limit).map((order) => {
      const requisition = order.requisition;
      const quotation = requisition?.selectedQuotation;
      const verifiedQuote =
        requisition?.company === company &&
        quotation?.requisitionId === requisition?.id
          ? quotation
          : undefined;
      const unitCosts = new Map(
        verifiedQuote?.items
          .filter(
            (item) => item.requisitionItem.requisitionId === requisition?.id,
          )
          .map((item) => [item.requisitionItem.productId, item.unitCost]),
      );
      const total = roundMoney(new Prisma.Decimal(order.grandTotal)).toFixed(2);
      const original =
        order.items.length &&
        order.items.every((item) => unitCosts.has(item.productId))
          ? sum(
              order.items.map((item) =>
                unitCosts.get(item.productId)!.mul(item.requestedQty),
              ),
            ).toFixed()
          : null;
      return {
        purchaseOrder: order.poNumber,
        supplier: names.get(order.supplierId ?? '') ?? null,
        orderedOn: v.manilaDay(order.createdAt),
        status: order.status,
        currency: verifiedQuote?.currency ?? (requisition ? null : 'PHP'),
        originalAmount: requisition ? original : total,
        phpPerUnit:
          verifiedQuote?.exchangeRate.toFixed(6) ??
          (requisition ? null : '1.000000'),
        phpTotal: total,
      };
    }),
    orders.length,
    'PHP totals come from the saved purchase order. Original amounts and rates on requisition orders come from their approved supplier quotations.',
  );
}
