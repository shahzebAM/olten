import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  decimal,
  exchangeRate,
  roundMoney,
} from '../phase3/finance.calculations';
import { currency } from './importation.validation';

const ExactDecimal = Prisma.Decimal.clone({ precision: 40 });

export const purchaseOrderCurrencySource = {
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
} as const;

type PurchaseOrderSource = Pick<
  Prisma.PurchaseOrderGetPayload<{
    include: typeof purchaseOrderCurrencySource;
  }>,
  'company' | 'requisition'
>;
type PurchaseOrderLine = { productId: number; unitCost: number };

export function purchaseOrderItemCurrency(
  order: PurchaseOrderSource,
  item: PurchaseOrderLine,
) {
  const request = order.requisition;
  if (!request) {
    return {
      sourceCurrency: 'PHP',
      sourceExchangeRate: '1',
      sourceForeignUnitCost: new Prisma.Decimal(item.unitCost)
        .toDecimalPlaces(6)
        .toFixed(),
    };
  }
  const quote = request.selectedQuotation;
  const quoted = quote?.items.find(
    (line) =>
      line.requisitionItem.productId === item.productId &&
      line.requisitionItem.requisitionId === request.id,
  );
  if (
    !quote ||
    quote.requisitionId !== request.id ||
    request.company !== order.company ||
    !quoted
  ) {
    return {
      sourceCurrency: null,
      sourceExchangeRate: null,
      sourceForeignUnitCost: null,
    };
  }
  return {
    sourceCurrency: quote.currency,
    sourceExchangeRate: quote.exchangeRate.toFixed(),
    sourceForeignUnitCost: quoted.unitCost.toFixed(),
  };
}

export function shipmentCurrency(
  order: PurchaseOrderSource,
  item: PurchaseOrderLine,
  input: {
    currency?: unknown;
    exchangeRate?: unknown;
    foreignUnitCost?: unknown;
    shippedQty: number;
  },
) {
  const source = purchaseOrderItemCurrency(order, item);
  const code = currency(
    input.currency === undefined ? source.sourceCurrency : input.currency,
  );
  const sameCurrency = code === source.sourceCurrency;
  const defaultRate = code === 'PHP' ? '1' : source.sourceExchangeRate;
  const rate = exchangeRate(
    code,
    input.exchangeRate === undefined && (sameCurrency || code === 'PHP')
      ? defaultRate
      : input.exchangeRate,
  );
  const price = decimal(
    input.foreignUnitCost === undefined && sameCurrency
      ? source.sourceForeignUnitCost
      : input.foreignUnitCost,
    'Shipment unit cost',
  );
  const foreignAmount = new ExactDecimal(price).mul(input.shippedQty);
  const phpAmount = roundMoney(foreignAmount.mul(rate));
  if (foreignAmount.gte('1000000000000') || phpAmount.gte('1000000000000')) {
    throw new BadRequestException(
      'Shipment line amount exceeds the permitted range.',
    );
  }
  return {
    currency: code,
    exchangeRate: rate,
    foreignUnitCost: price,
    foreignAmount: new Prisma.Decimal(foreignAmount.toFixed()),
    phpAmount: new Prisma.Decimal(phpAmount.toFixed(2)),
  };
}
