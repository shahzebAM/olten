import { BadRequestException } from '@nestjs/common';
import { Prisma, type PrismaClient } from '@prisma/client';
import { currencyReport } from './currency.reports';

const D = (value: number | string) => new Prisma.Decimal(value);
const date = new Date('2026-12-07T16:30:00Z');

describe('currency management reports', () => {
  const database = {
    shipmentLine: { findMany: jest.fn() },
    purchaseOrder: { findMany: jest.fn() },
    financePayment: { findMany: jest.fn() },
    supplier: { findMany: jest.fn() },
  };
  const client = database as unknown as PrismaClient;

  beforeEach(() => {
    jest.resetAllMocks();
    database.supplier.findMany.mockResolvedValue([]);
  });

  it('filters shipment currency and exact rate before truncation and shows saved line amounts', async () => {
    const line = {
      currency: 'USD',
      exchangeRate: D('57.125001'),
      foreignAmount: D('3.102345'),
      phpAmount: D('177.22'),
      shippedQty: 3,
      shipment: { shipmentNumber: 'SHP-1', createdAt: date, status: 'Cleared' },
      purchaseOrderItem: {
        sku: 'SKU1',
        productName: 'Item',
        po: { poNumber: 'PO-1' },
      },
    };
    database.shipmentLine.findMany.mockResolvedValue([line, line]);
    const report = await currencyReport(
      client,
      'Olten',
      'shipment-currency',
      {
        currency: 'USD',
        rate: '57.125001',
        from: '2026-12-08',
        to: '2026-12-08',
      },
      1,
    );
    expect(database.shipmentLine.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 2,
        where: {
          currency: 'USD',
          exchangeRate: D('57.125001'),
          shipment: {
            company: 'Olten',
            createdAt: {
              gte: new Date('2026-12-07T16:00:00Z'),
              lt: new Date('2026-12-08T16:00:00Z'),
            },
          },
          purchaseOrderItem: { po: { company: 'Olten' } },
        },
      }),
    );
    expect(report.truncated).toBe(true);
    expect(report.rows).toEqual([
      expect.objectContaining({
        originalAmount: '3.102345',
        phpPerUnit: '57.125001',
        phpTotal: '177.22',
        recordedOn: '2026-12-08',
      }),
    ]);
  });

  it('leaves the original and converted amounts blank for a shipment with no saved rate', async () => {
    database.shipmentLine.findMany.mockResolvedValue([
      {
        currency: null,
        exchangeRate: null,
        foreignAmount: null,
        phpAmount: null,
        shippedQty: 2,
        shipment: {
          shipmentNumber: 'Legacy',
          createdAt: date,
          status: 'Closed',
        },
        purchaseOrderItem: {
          sku: 'SKU1',
          productName: 'Item',
          po: { poNumber: 'PO-1' },
        },
      },
    ]);
    const report = await currencyReport(
      client,
      'Olten',
      'shipment-currency',
      {},
      5,
    );
    expect(report.rows[0]).toMatchObject({
      currency: null,
      originalAmount: null,
      phpPerUnit: null,
      phpTotal: null,
    });
  });

  it('uses the source quote for original PO amounts and the saved PHP total, with rate 1 for direct POs', async () => {
    database.supplier.findMany.mockResolvedValue([
      { id: 's1', legalName: 'Supplier' },
    ]);
    database.purchaseOrder.findMany.mockResolvedValue([
      {
        poNumber: 'PO/USD',
        supplierId: 's1',
        createdAt: date,
        status: 'Generated',
        grandTotal: 13.61,
        items: [{ productId: 2, requestedQty: 2 }],
        requisition: {
          id: 'req1',
          company: 'Olten',
          selectedQuotation: {
            requisitionId: 'req1',
            currency: 'USD',
            exchangeRate: D('57.333'),
            items: [
              {
                requisitionItem: { productId: 2, requisitionId: 'req1' },
                unitCost: D('0.118765'),
              },
            ],
          },
        },
      },
      {
        poNumber: 'PO/PHP',
        supplierId: null,
        createdAt: date,
        status: 'Generated',
        grandTotal: 57,
        items: [],
        requisition: null,
      },
    ]);
    const report = await currencyReport(
      client,
      'Olten',
      'purchase-order-currency',
      {},
      5,
    );
    expect(database.supplier.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { company: 'Olten', id: { in: ['s1'] } },
      }),
    );
    expect(report.rows).toEqual([
      expect.objectContaining({
        supplier: 'Supplier',
        originalAmount: '0.23753',
        phpPerUnit: '57.333000',
        phpTotal: '13.61',
      }),
      expect.objectContaining({
        currency: 'PHP',
        originalAmount: '57.00',
        phpPerUnit: '1.000000',
        phpTotal: '57.00',
      }),
    ]);
  });

  it('reads only posted AP payments and reports settlement amount and signed difference separately', async () => {
    database.financePayment.findMany.mockResolvedValue([
      {
        number: 'PMT-AP',
        partyId: 's1',
        paidAt: date,
        method: 'WIRE',
        reference: 'bank',
        amount: D('5800'),
        currency: 'USD',
        exchangeRate: D('58'),
        foreignAmount: D('100'),
        allocations: [{ amount: D('5750') }],
      },
    ]);
    const report = await currencyReport(
      client,
      'Olten',
      'supplier-payment-currency',
      { rate: '58.0' },
      3,
    );
    expect(database.financePayment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          company: 'Olten',
          direction: 'AP',
          status: 'POSTED',
          exchangeRate: D(58),
        },
      }),
    );
    expect(report.rows[0]).toMatchObject({
      originalAmount: '100.00',
      phpPerUnit: '58.000000',
      phpTotal: '5800.00',
      phpFxLossGain: '50.00',
    });
  });

  it.each([
    { currency: 'PESOS' },
    { rate: '0' },
    { rate: '1.1234567' },
    { from: '2026-12-09', to: '2026-12-08' },
  ])('rejects invalid filters %j before querying', async (query) => {
    await expect(
      currencyReport(client, 'Olten', 'shipment-currency', query, 5),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(database.shipmentLine.findMany).not.toHaveBeenCalled();
  });
});
