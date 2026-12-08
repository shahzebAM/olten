jest.mock('./phase3.shared', () => {
  const actual =
    jest.requireActual<typeof import('./phase3.shared')>('./phase3.shared');
  return {
    ...actual,
    audit: jest.fn(),
    nextNumber: jest.fn(),
    postJournal: jest.fn(),
  };
});

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { FinanceService } from './finance.service';
import { audit, nextNumber, postJournal, type Actor } from './phase3.shared';

const d = (value: string | number) => new Prisma.Decimal(value);
const containing = (value: Record<string, unknown>): unknown =>
  expect.objectContaining(value);
const actor = (roles = ['Finance'], limit = '10000.00'): Actor => ({
  id: 1,
  username: 'finance-test',
  role: 'Admin',
  modules: {
    erpRoles: roles,
    finance: true,
    purchasing: true,
    companies: { Test: true },
    approvalLimits: { Test: limit },
  },
});
const document = (overrides: Record<string, unknown> = {}) => ({
  id: 'invoice-1',
  company: 'Test',
  number: 'INV-2026-000001',
  kind: 'INVOICE',
  direction: 'AR',
  partyId: 'customer-1',
  status: 'POSTED',
  total: d('112'),
  subtotal: d('100'),
  taxAmount: d('12'),
  dueDate: new Date('2026-10-11'),
  issueDate: new Date('2026-10-01'),
  data:
    overrides.kind === 'BILL'
      ? { items: [{ accountCode: '5000', subtotal: '100.00' }] }
      : { items: [{ productId: 1, quantity: 2, unitCost: '25.000000' }] },
  memos: [],
  allocations: [],
  ...overrides,
});
const payment = (overrides: Record<string, unknown> = {}) => ({
  direction: 'AR',
  partyId: 'customer-1',
  amount: '112.00',
  paidAt: '2026-10-11',
  method: 'Bank transfer',
  reference: 'BANK-123',
  idempotencyKey: 'payment-unique',
  allocations: [{ documentId: 'invoice-1', amount: '112.00' }],
  ...overrides,
});

const costReceipt = {
  id: 'receipt-line-1',
  productId: 5,
  sku: 'SKU-5',
  productName: 'Verified item',
  grnNumber: 'GRN-5',
  quantity: 4,
  receivedAt: new Date('2026-11-02T02:00:00Z'),
  priorSiteQuantity: 2,
};
const costLink = {
  receiptLineId: costReceipt.id,
  priorQuantity: 6,
  priorValue: '80.00',
  basisReference: 'Approved count IC-12',
};
const costBill = (overrides: Record<string, unknown> = {}) =>
  document({
    id: 'cost-bill-1',
    number: 'BILL-5',
    kind: 'BILL',
    direction: 'AP',
    partyId: 'supplier-1',
    status: 'DRAFT',
    data: {
      items: [
        {
          accountCode: '1200',
          quantity: '4',
          subtotal: '100.00',
          averageCost: costLink,
        },
      ],
    },
    ...overrides,
  });

describe('Phase 3 Finance service business safeguards', () => {
  const db = {
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
    $disconnect: jest.fn(),
    financeDocument: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    company: { findUnique: jest.fn() },
    accountingMapping: { findMany: jest.fn() },
    accountingJournal: { findUnique: jest.fn() },
    ledgerAccount: { findUnique: jest.fn(), create: jest.fn() },
    financePayment: {
      findUnique: jest.fn(),
      create: jest.fn(),
      findMany: jest.fn(),
    },
    customer: { findFirst: jest.fn(), findMany: jest.fn() },
    delivery: { findMany: jest.fn(), findFirst: jest.fn() },
    orderSlip: { findFirst: jest.fn() },
    supplier: { findFirst: jest.fn() },
    paymentRequest: {
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    landedCost: { findFirst: jest.fn(), update: jest.fn() },
    product: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      updateMany: jest.fn(),
    },
    productCostHistory: { create: jest.fn(), findMany: jest.fn() },
    productAverageCost: { createMany: jest.fn(), findFirst: jest.fn() },
  };
  let service: FinanceService;
  beforeEach(() => {
    jest.resetAllMocks();
    service = Object.create(FinanceService.prototype) as FinanceService;
    Object.defineProperty(service, 'prisma', { value: db });
    db.$transaction.mockImplementation(
      (work: (tx: typeof db) => Promise<unknown>) => work(db),
    );
    db.$queryRaw.mockResolvedValue([]);
    db.company.findUnique.mockResolvedValue({ id: 'company-1', name: 'Test' });
    db.accountingMapping.findMany.mockResolvedValue([]);
    db.accountingJournal.findUnique.mockImplementation(async () => {
      const latest = db.financeDocument.findFirst.mock.results.at(-1);
      const original = (await latest?.value) as
        ReturnType<typeof document> | undefined;
      const source = original ?? document();
      const lines: {
        code: string;
        debit: Prisma.Decimal;
        credit: Prisma.Decimal;
      }[] = [];
      const add = (code: string, value: Prisma.Decimal, debit: boolean) => {
        if (!value.isZero())
          lines.push({
            code,
            debit: debit ? value : d(0),
            credit: debit ? d(0) : value,
          });
      };
      if (source.direction === 'AR') {
        add('1300', source.total, true);
        add('4000', source.subtotal, false);
        add('2200', source.taxAmount, false);
      } else {
        add('2100', source.total, false);
        add('1400', source.taxAmount, true);
      }
      const items = source.data.items as {
        accountCode?: string;
        subtotal?: string;
        unitCost?: string;
        quantity?: number;
      }[];
      if (source.kind === 'BILL')
        for (const item of items)
          add(item.accountCode!, d(item.subtotal!), true);
      else {
        const cost = items.reduce(
          (sum, item) =>
            sum.add(d(item.unitCost!).mul(item.quantity!).toDecimalPlaces(2)),
          d(0),
        );
        add('5100', cost, true);
        add('1200', cost, false);
      }
      return {
        sourceId: source.id,
        sourceType: source.kind,
        status: 'POSTED',
        entries: lines.map((line) => ({
          ...line,
          account: { code: line.code, company: source.company },
        })),
      };
    });
    db.customer.findFirst.mockResolvedValue({ id: 'customer-1' });
    db.customer.findMany.mockResolvedValue([
      { id: 'customer-1', name: 'Test hospital' },
    ]);
    db.delivery.findMany.mockResolvedValue([]);
    db.financePayment.findMany.mockResolvedValue([]);
    db.supplier.findFirst.mockResolvedValue({ id: 'supplier-1' });
    db.financeDocument.findFirst.mockResolvedValue(document());
    db.financeDocument.findMany.mockResolvedValue([]);
    db.financeDocument.update.mockImplementation((input: { data: unknown }) =>
      Promise.resolve({ ...document(), ...(input.data as object) }),
    );
    db.financeDocument.create.mockImplementation((input: { data: unknown }) =>
      Promise.resolve({
        ...document(),
        id: 'new-document',
        ...(input.data as object),
      }),
    );
    db.financePayment.findUnique.mockResolvedValue(null);
    db.ledgerAccount.findUnique.mockResolvedValue(null);
    db.ledgerAccount.create.mockResolvedValue({ id: 'exchange-account' });
    db.financePayment.create.mockResolvedValue({
      id: 'new-payment',
      number: 'RCPT-2026-000001',
    });
    jest.mocked(nextNumber).mockResolvedValue('TEST-2026-000001');
  });

  it('denies legacy Admin with no ERP role before database access', async () => {
    await expect(
      service.createPayment('Test', actor([]), payment()),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('rejects a company deleted before the financial write transaction', async () => {
    db.company.findUnique.mockResolvedValue(null);
    await expect(
      service.createPayment('Test', actor(), payment()),
    ).rejects.toThrow('workspace is unavailable');
    expect(db.financePayment.create).not.toHaveBeenCalled();
    expect(db.financeDocument.findFirst).not.toHaveBeenCalled();
  });
  it('omits cost snapshots from Sales finance overview responses', async () => {
    db.financeDocument.findMany.mockResolvedValue([document()]);
    const result = await service.overview('Test', actor(['Sales']));
    expect(result.documents).toHaveLength(1);
    expect(result.documents[0]).not.toHaveProperty('data');
    expect(result.suppliers).toHaveLength(0);
    expect(result.products).toHaveLength(0);
  });
  it('allows Sales AR reads but denies AP financial data before querying', async () => {
    const result = await service.balances('Test', actor(['Sales']), 'AR');
    expect(result.totalOutstanding).toBe('0.00');
    db.financeDocument.findMany.mockClear();
    await expect(
      service.balances('Test', actor(['Sales']), 'AP'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(db.financeDocument.findMany).not.toHaveBeenCalled();
  });
  it('denies Auditor financial writes even with another writable role', async () => {
    await expect(
      service.createPayment('Test', actor(['Auditor', 'Finance']), payment()),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('requires document to exist in the selected company', async () => {
    db.financeDocument.findFirst.mockResolvedValue(null);
    await expect(
      service.postDocument('Test', actor(), 'foreign-document'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(db.financeDocument.findFirst).toHaveBeenCalledWith(
      containing({ where: { id: 'foreign-document', company: 'Test' } }),
    );
    expect(postJournal).not.toHaveBeenCalled();
  });
  it.each([
    { status: 'Delivered', pods: [], sources: [{ sourceType: 'FO' }] },
    { status: 'Delivered', pods: [{ id: 'pod' }], sources: [] },
    {
      status: 'Dispatched',
      pods: [{ id: 'pod' }],
      sources: [{ sourceType: 'FO' }],
    },
  ])(
    'requires both confirmed POD and active Final Order before invoice drafting',
    async (delivery) => {
      db.delivery.findFirst.mockResolvedValue({
        ...delivery,
        order: { company: 'Test' },
      });
      await expect(
        service.invoiceFromDelivery('Test', actor(), {
          deliveryId: 'delivery-1',
          dueDate: '2099-12-31',
        }),
      ).rejects.toThrow('confirmed POD');
      expect(db.financeDocument.create).not.toHaveBeenCalled();
    },
  );
  it.each([
    [
      '  Sales line text  ',
      'Sales line text',
      25,
      '25.000000',
      'MANUAL_COST_REFERENCE',
    ],
    [null, 'Saved Final Order item', 25, '25.000000', 'MANUAL_COST_REFERENCE'],
    ['   ', 'Saved Final Order item', 0, '0.000000', 'MANUAL_COST_REFERENCE'],
    [
      null,
      'Saved Final Order item',
      null,
      '0.000000',
      'MISSING_COST_REFERENCE',
    ],
  ])(
    'snapshots catalogue sales description %j as %j with unit cost %j',
    async (
      salesDescription,
      expectedDescription,
      purchasePrice,
      unitCost,
      costSource,
    ) => {
      db.delivery.findFirst.mockResolvedValue({
        id: 'delivery-1',
        delNumber: 'DEL-001',
        status: 'Delivered',
        order: { company: 'Test', customerId: 'customer-1' },
        pods: [{ id: 'pod-1' }],
        sources: [{ sourceId: 'fo-1', documentNumber: 'FO-001' }],
        items: [{ productId: 1, deliveredQty: 2 }],
      });
      db.orderSlip.findFirst.mockResolvedValue({
        id: 'fo-1',
        osNumber: 'FO-001',
        status: 'Generated',
        vatApplied: true,
        vatRate: d('0.12'),
        items: [
          {
            productId: 1,
            sku: 'ITEM-01',
            productName: 'Saved Final Order item',
            requestedQty: 2,
            unitPrice: d('50.00'),
          },
        ],
      });
      db.product.findMany.mockResolvedValue([
        {
          id: 1,
          salesDescription,
          purchasePrice,
          landedCostReference: null,
        },
      ]);
      const invoice = await service.invoiceFromDelivery('Test', actor(), {
        deliveryId: 'delivery-1',
        dueDate: '2099-12-31',
      });
      expect(invoice.data).toMatchObject({
        items: [
          {
            productId: 1,
            sku: 'ITEM-01',
            description: expectedDescription,
            quantity: 2,
            unitPrice: '50.00',
            subtotal: '100.00',
            taxAmount: '12.00',
            total: '112.00',
            unitCost,
            costSource,
          },
        ],
      });
      db.financeDocument.findUnique.mockResolvedValue(invoice);
      db.product.findMany.mockClear();
      await expect(
        service.invoiceFromDelivery('Test', actor(), {
          deliveryId: 'delivery-1',
          dueDate: '2099-12-31',
        }),
      ).resolves.toBe(invoice);
      expect(db.product.findMany).not.toHaveBeenCalled();
      expect(db.financeDocument.create).toHaveBeenCalledTimes(1);
    },
  );
  it('enforces approval limit before posting and leaves the document unchanged', async () => {
    db.financeDocument.findFirst.mockResolvedValue(
      document({ status: 'DRAFT' }),
    );
    await expect(
      service.postDocument('Test', actor(['Finance'], '111.99'), 'invoice-1'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(postJournal).not.toHaveBeenCalled();
    expect(db.financeDocument.update).not.toHaveBeenCalled();
  });
  it('returns an already posted document without creating another journal or audit', async () => {
    await expect(
      service.postDocument('Test', actor(), 'invoice-1'),
    ).resolves.toMatchObject({ status: 'POSTED' });
    expect(postJournal).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });
  it('posts invoice VAT and COGS from saved cost snapshots, with gross approval amount', async () => {
    db.financeDocument.findFirst.mockResolvedValue(
      document({ status: 'DRAFT' }),
    );
    await service.postDocument(
      'Test',
      actor(['Finance'], '112.00'),
      'invoice-1',
    );
    expect(postJournal).toHaveBeenCalledWith(
      db,
      'Test',
      expect.any(Object),
      containing({
        approvalAmount: '112.00',
        sourceId: 'invoice-1',
        lines: [
          { code: '1300', debit: '112.00', credit: '0.00' },
          { code: '4000', debit: '0.00', credit: '100.00' },
          { code: '2200', debit: '0.00', credit: '12.00' },
          { code: '5100', debit: '50.00', credit: '0.00' },
          { code: '1200', debit: '0.00', credit: '50.00' },
        ],
      }),
    );
  });
  it('posts mixed invoice products to their own accounts or to the respective company defaults', async () => {
    db.financeDocument.findFirst.mockResolvedValue(
      document({
        status: 'DRAFT',
        data: {
          items: [
            {
              productId: 1,
              quantity: 2,
              unitCost: '25.005000',
              subtotal: '60.00',
            },
            {
              productId: 2,
              quantity: 1,
              unitCost: '5.005000',
              subtotal: '40.00',
            },
          ],
        },
      }),
    );
    const account = (code: string, type: string) => ({
      code,
      type,
      active: true,
      company: 'Test',
    });
    db.accountingMapping.findMany
      .mockResolvedValueOnce([
        { sourceId: 'SALES_REVENUE', account: account('4200', 'REVENUE') },
        { sourceId: 'IMPORT_EXPENSE', account: account('5010', 'EXPENSE') },
      ])
      .mockResolvedValueOnce([
        {
          kind: 'ITEM_SALES',
          sourceId: '1',
          account: account('4100', 'REVENUE'),
        },
        {
          kind: 'ITEM_COGS',
          sourceId: '1',
          account: account('5000', 'EXPENSE'),
        },
        {
          kind: 'ITEM_INVENTORY',
          sourceId: '1',
          account: account('1210', 'ASSET'),
        },
      ]);

    const posted = await service.postDocument('Test', actor(), 'invoice-1');

    expect(db.accountingMapping.findMany).toHaveBeenLastCalledWith({
      where: {
        company: 'Test',
        kind: { in: ['ITEM_SALES', 'ITEM_COGS', 'ITEM_INVENTORY'] },
        sourceId: { in: ['1', '2'] },
      },
      include: { account: true },
    });
    expect(posted.data).toMatchObject({
      postingAccounts: { '4000': '4200', '5000': '5010' },
      itemPostingAccounts: {
        '1': { '4000': '4100', '5100': '5000', '1200': '1210' },
      },
    });
    expect(jest.mocked(postJournal).mock.calls[0][3].lines).toEqual([
      { code: '1300', debit: '112.00', credit: '0.00' },
      { code: '2200', debit: '0.00', credit: '12.00' },
      { code: '4100', debit: '0.00', credit: '60.00' },
      { code: '4200', debit: '0.00', credit: '40.00' },
      { code: '5000', debit: '50.01', credit: '0.00' },
      { code: '5100', debit: '5.01', credit: '0.00' },
      { code: '1210', debit: '0.00', credit: '50.01' },
      { code: '1200', debit: '0.00', credit: '5.01' },
    ]);
  });
  it.each([
    { active: false },
    { company: 'Other' },
    { type: 'EXPENSE' },
    { code: '1300' },
  ])(
    'rejects ineligible item inventory accounts before posting (%j)',
    async (invalid) => {
      db.financeDocument.findFirst.mockResolvedValue(
        document({ status: 'DRAFT' }),
      );
      db.accountingMapping.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            kind: 'ITEM_INVENTORY',
            sourceId: '1',
            account: {
              code: '1210',
              type: 'ASSET',
              company: 'Test',
              active: true,
              ...invalid,
            },
          },
        ]);
      await expect(
        service.postDocument('Test', actor(), 'invoice-1'),
      ).rejects.toThrow('invalid, archived or incompatible posting account');
      expect(postJournal).not.toHaveBeenCalled();
      expect(db.financeDocument.update).not.toHaveBeenCalled();
    },
  );
  it('posts bills to their selected inventory/expense accounts and input VAT', async () => {
    db.financeDocument.findFirst.mockResolvedValue(
      document({
        kind: 'BILL',
        direction: 'AP',
        partyId: 'supplier-1',
        status: 'DRAFT',
        data: {
          items: [
            { accountCode: '1200', subtotal: '60.00' },
            { accountCode: '5000', subtotal: '40.00' },
          ],
        },
      }),
    );
    await service.postDocument('Test', actor(), 'bill-1');
    expect(postJournal).toHaveBeenCalledWith(
      db,
      'Test',
      expect.any(Object),
      containing({
        lines: [
          { code: '2100', debit: '0.00', credit: '112.00' },
          { code: '1400', debit: '12.00', credit: '0.00' },
          { code: '1200', debit: '60.00', credit: '0.00' },
          { code: '5000', debit: '40.00', credit: '0.00' },
        ],
      }),
    );
  });

  it('lists eligible same-workspace supplier receipts for Finance', async () => {
    db.supplier.findFirst.mockResolvedValueOnce({ id: 'supplier-1' });
    db.$queryRaw.mockResolvedValueOnce([costReceipt]);
    await expect(
      service.listAverageCostReceipts('Test', actor(), 'supplier-1'),
    ).resolves.toEqual({
      supplierId: 'supplier-1',
      receipts: [costReceipt],
    });
    expect(db.supplier.findFirst).toHaveBeenCalledWith({
      where: { id: 'supplier-1', company: 'Test' },
      select: { id: true },
    });
    await expect(
      service.listAverageCostReceipts('Test', actor(['Sales']), 'supplier-1'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    db.supplier.findFirst.mockResolvedValueOnce(null);
    await expect(
      service.listAverageCostReceipts('Test', actor(), 'foreign-supplier'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('keeps a validated, normalized receipt link in the bill draft', async () => {
    db.supplier.findFirst.mockResolvedValueOnce({ id: 'supplier-1' });
    db.$queryRaw.mockResolvedValueOnce([costReceipt]);
    await service.createBill('Test', actor(), {
      supplierId: 'supplier-1',
      invoiceReference: 'S-005',
      currency: 'PHP',
      exchangeRate: '1',
      issueDate: '2026-11-20',
      dueDate: '2026-12-02',
      items: [
        {
          description: 'Verified item',
          quantity: '4',
          unitPrice: '25',
          averageCost: {
            ...costLink,
            priorQuantity: '6',
            priorValue: '80',
            basisReference: ' Approved count IC-12 ',
          },
        },
      ],
    });
    expect(db.financeDocument.create).toHaveBeenCalledWith(
      containing({
        data: containing({
          data: containing({
            items: [containing({ averageCost: costLink, subtotal: '100.00' })],
          }),
        }),
      }),
    );
    expect(postJournal).not.toHaveBeenCalled();
    expect(db.productAverageCost.createMany).not.toHaveBeenCalled();
  });

  it('records an approved receipt-date weighted reference from the posted net PHP line', async () => {
    db.financeDocument.findFirst.mockResolvedValueOnce(costBill());
    db.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([costReceipt]);
    await service.postDocument('Test', actor(), 'cost-bill-1');
    expect(db.productAverageCost.createMany).toHaveBeenCalledWith({
      data: [
        {
          ...costLink,
          company: 'Test',
          billId: 'cost-bill-1',
          billLineIndex: 0,
          approvedBy: 'finance-test',
          asOf: costReceipt.receivedAt,
          productId: 5,
          receivedQuantity: 4,
          receivedValue: '100.00',
          quantity: 10,
          carryingValue: '180.00',
          unitCost: '18.000000',
        },
      ],
    });
    expect(postJournal).toHaveBeenCalledTimes(1);
    expect(postJournal).toHaveBeenCalledWith(
      db,
      'Test',
      expect.any(Object),
      containing({
        lines: [
          { code: '2100', debit: '0.00', credit: '112.00' },
          { code: '1400', debit: '12.00', credit: '0.00' },
          { code: '1200', debit: '100.00', credit: '0.00' },
        ],
      }),
    );
    expect(audit).toHaveBeenCalledWith(
      db,
      'Test',
      expect.any(Object),
      'VERIFY_AVERAGE_COST',
      'FinanceDocument',
      'cost-bill-1',
      containing({ billNumber: 'BILL-5' }),
    );
    db.financeDocument.findFirst.mockResolvedValueOnce(
      costBill({ status: 'POSTED' }),
    );
    await service.postDocument('Test', actor(), 'cost-bill-1');
    expect(db.productAverageCost.createMany).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['already used', []],
    ['mismatched quantity', [{ ...costReceipt, quantity: 3 }]],
    [
      'insufficient baseline quantity',
      [{ ...costReceipt, priorSiteQuantity: 7 }],
    ],
  ])('rejects a %s receipt before posting', async (_name, receipts) => {
    db.financeDocument.findFirst.mockResolvedValueOnce(costBill());
    db.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce(receipts);
    await expect(
      service.postDocument('Test', actor(), 'cost-bill-1'),
    ).rejects.toThrow();
    expect(postJournal).not.toHaveBeenCalled();
    expect(db.productAverageCost.createMany).not.toHaveBeenCalled();
  });

  it('enforces approval against the valuation as well as the linked bill', async () => {
    db.financeDocument.findFirst.mockResolvedValueOnce(costBill());
    db.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([costReceipt]);
    await expect(
      service.postDocument('Test', actor(['Finance'], '179.99'), 'cost-bill-1'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(postJournal).not.toHaveBeenCalled();
  });

  it('keeps two distinct receipts for the same product on one bill in placement order', async () => {
    const laterReceipt = {
      ...costReceipt,
      id: 'receipt-line-2',
      receivedAt: new Date('2026-11-13T02:00:00Z'),
    };
    db.financeDocument.findFirst.mockResolvedValueOnce(
      costBill({
        total: d('224.00'),
        subtotal: d('200.00'),
        taxAmount: d('24.00'),
        data: {
          items: [
            {
              accountCode: '1200',
              quantity: '4',
              subtotal: '100.00',
              averageCost: {
                ...costLink,
                receiptLineId: laterReceipt.id,
                priorQuantity: 8,
                priorValue: '144.00',
              },
            },
            {
              accountCode: '1200',
              quantity: '4',
              subtotal: '100.00',
              averageCost: costLink,
            },
          ],
        },
      }),
    );
    db.$queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([laterReceipt, costReceipt]);
    await service.postDocument('Test', actor(), 'cost-bill-1');
    expect(db.productAverageCost.createMany).toHaveBeenCalledWith({
      data: [
        containing({
          receiptLineId: costReceipt.id,
          billLineIndex: 1,
          unitCost: '18.000000',
        }),
        containing({
          receiptLineId: laterReceipt.id,
          billLineIndex: 0,
          unitCost: '20.333333',
        }),
      ],
    });
  });

  it('only skips verification for an explicitly approved linked draft bill and audits the choice', async () => {
    db.financeDocument.findFirst.mockResolvedValueOnce(costBill());
    await service.postDocument('Test', actor(), 'cost-bill-1', {
      skipAverageCost: true,
    });
    expect(postJournal).toHaveBeenCalledTimes(1);
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    expect(db.productAverageCost.createMany).not.toHaveBeenCalled();
    expect(db.financeDocument.update).toHaveBeenCalledWith(
      containing({
        data: containing({ data: containing({ averageCostSkipped: true }) }),
      }),
    );
    expect(audit).toHaveBeenCalledWith(
      db,
      'Test',
      expect.any(Object),
      'POST',
      'FinanceDocument',
      'cost-bill-1',
      containing({ averageCostSkipped: true }),
    );
    db.financeDocument.findFirst.mockResolvedValueOnce(
      costBill({
        data: { items: [{ accountCode: '1200', subtotal: '100.00' }] },
      }),
    );
    await expect(
      service.postDocument('Test', actor(), 'cost-bill-1', {
        skipAverageCost: true,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(postJournal).toHaveBeenCalledTimes(1);
  });

  it('returns the latest approved as-of value and omits it after a posted supplier memo', async () => {
    db.product.findFirst.mockResolvedValue({ id: 5, sku: 'SKU-5' });
    db.productCostHistory.findMany.mockResolvedValue([]);
    const verified = {
      asOf: costReceipt.receivedAt,
      unitCost: d('18.000000'),
      quantity: 10,
      carryingValue: d('180.00'),
      receiptLine: { receipt: { grnNumber: 'GRN-5' } },
      bill: { number: 'BILL-5', status: 'POSTED', memos: [] },
    };
    db.productAverageCost.findFirst
      .mockResolvedValueOnce(verified)
      .mockResolvedValueOnce({
        ...verified,
        bill: { ...verified.bill, memos: [{ id: 'posted-credit' }] },
      });
    await expect(
      service.costHistory('Test', actor(), 5),
    ).resolves.toMatchObject({
      averageCost: {
        asOf: costReceipt.receivedAt,
        unitCost: '18.000000',
        quantity: 10,
        carryingValue: '180.00',
        billNumber: 'BILL-5',
        grnNumber: 'GRN-5',
      },
    });
    await expect(
      service.costHistory('Test', actor(), 5),
    ).resolves.toMatchObject({ averageCost: null });
  });

  it.each([
    { amount: '111.00' },
    {
      allocations: [{ documentId: 'invoice-1', amount: '0.00' }],
      amount: '0.00',
    },
    {
      allocations: [
        { documentId: 'invoice-1', amount: '56.00' },
        { documentId: 'invoice-1', amount: '56.00' },
      ],
    },
  ])(
    'rejects inconsistent, zero, or duplicate payment allocations before writes',
    async (override) => {
      await expect(
        service.createPayment('Test', actor(), payment(override)),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(db.financePayment.create).not.toHaveBeenCalled();
    },
  );
  it('rejects cross-party payment allocation', async () => {
    db.financeDocument.findFirst.mockResolvedValue(
      document({ partyId: 'different-customer' }),
    );
    await expect(
      service.createPayment('Test', actor(), payment()),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(db.financePayment.create).not.toHaveBeenCalled();
  });
  it('rejects overpayment after posted credit memos and previous payments', async () => {
    db.financeDocument.findFirst.mockResolvedValue(
      document({
        memos: [{ kind: 'CREDIT_MEMO', status: 'POSTED', total: d('10') }],
        allocations: [{ amount: d('2'), payment: { status: 'POSTED' } }],
      }),
    );
    await expect(
      service.createPayment('Test', actor(), payment()),
    ).rejects.toThrow('exceeds the outstanding balance');
    expect(db.financePayment.create).not.toHaveBeenCalled();
  });
  const foreignBill = (overrides: Record<string, unknown> = {}) =>
    document({
      id: 'supplier-bill',
      number: 'BILL-USD',
      kind: 'BILL',
      direction: 'AP',
      partyId: 'supplier-1',
      currency: 'USD',
      exchangeRate: d('56'),
      total: d('5600'),
      subtotal: d('5600'),
      taxAmount: d('0'),
      // Legacy bill lines must reproduce the original posted peso totals.
      data: {
        items: [
          {
            accountCode: '5000',
            description: 'Imported products',
            quantity: '10',
            unitPrice: '10',
            taxRate: '0',
            subtotal: '5600.00',
          },
        ],
      },
      ...overrides,
    });
  const foreignPayment = (overrides: Record<string, unknown> = {}) =>
    payment({
      direction: 'AP',
      partyId: 'supplier-1',
      amount: '40.00',
      currency: 'USD',
      exchangeRate: '55',
      allocations: [{ documentId: 'supplier-bill', amount: '40.00' }],
      ...overrides,
    });

  it('posts separate cash and payable carrying amounts and realizes gain and loss across partial foreign payments', async () => {
    db.financeDocument.findFirst.mockResolvedValue(foreignBill());
    await service.createPayment('Test', actor(), foreignPayment());
    expect(db.financePayment.create).toHaveBeenCalledWith(
      containing({
        data: containing({
          amount: d(2200),
          currency: 'USD',
          exchangeRate: d(55),
          foreignAmount: d(40),
          allocations: {
            create: [
              {
                documentId: 'supplier-bill',
                amount: d(2240),
                foreignAmount: d(40),
              },
            ],
          },
        }),
      }),
    );
    expect(db.ledgerAccount.create).toHaveBeenCalledWith({
      data: {
        company: 'Test',
        code: 'FX-GAIN',
        name: 'Realized exchange gain',
        type: 'REVENUE',
      },
    });
    expect(postJournal).toHaveBeenCalledWith(
      db,
      'Test',
      actor(),
      containing({
        lines: [
          { code: '2100', debit: '2240.00', credit: '0.00' },
          { code: '1000', debit: '0.00', credit: '2200.00' },
          { code: 'FX-GAIN', debit: '0.00', credit: '40.00' },
        ],
      }),
    );

    const remaining = foreignBill({
      allocations: [
        {
          amount: d(2240),
          foreignAmount: d(40),
          payment: { status: 'POSTED', currency: 'USD' },
        },
      ],
    });
    db.financeDocument.findFirst.mockResolvedValue(remaining);
    db.financeDocument.findMany.mockResolvedValue([remaining]);
    await expect(
      service.balances('Test', actor(), 'AP'),
    ).resolves.toMatchObject({
      documents: [
        {
          currency: 'USD',
          exchangeRate: '56',
          outstanding: '3360.00',
          foreignOutstanding: '60.00',
        },
      ],
    });
    await service.createPayment(
      'Test',
      actor(),
      foreignPayment({
        amount: '60.00',
        exchangeRate: '57',
        idempotencyKey: 'foreign-final',
        allocations: [{ documentId: 'supplier-bill', amount: '60.00' }],
      }),
    );
    expect(postJournal).toHaveBeenLastCalledWith(
      db,
      'Test',
      actor(),
      containing({
        lines: [
          { code: '2100', debit: '3360.00', credit: '0.00' },
          { code: '1000', debit: '0.00', credit: '3420.00' },
          { code: 'FX-LOSS', debit: '60.00', credit: '0.00' },
        ],
      }),
    );
  });

  it('replays equal foreign settlement submissions and rejects a changed payment rate', async () => {
    db.financePayment.findUnique.mockResolvedValue({
      ...foreignPayment(),
      id: 'existing-foreign',
      amount: d(2200),
      exchangeRate: d(55),
      foreignAmount: d(40),
      paidAt: new Date('2026-10-11'),
      allocations: [
        { documentId: 'supplier-bill', amount: d(2240), foreignAmount: d(40) },
      ],
      paymentRequests: [],
    });
    await expect(
      service.createPayment('Test', actor(), foreignPayment()),
    ).resolves.toMatchObject({ id: 'existing-foreign' });
    await expect(
      service.createPayment(
        'Test',
        actor(),
        foreignPayment({ exchangeRate: '55.1' }),
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(db.financePayment.create).not.toHaveBeenCalled();
    expect(postJournal).not.toHaveBeenCalled();
  });

  it('requires a known same-currency balance and rejects over-allocation in the bill currency', async () => {
    db.financeDocument.findFirst.mockResolvedValue(foreignBill());
    await expect(
      service.createPayment(
        'Test',
        actor(),
        foreignPayment({ currency: 'EUR' }),
      ),
    ).rejects.toThrow('must match the bill currency');
    await expect(
      service.createPayment(
        'Test',
        actor(),
        foreignPayment({
          amount: '101.00',
          allocations: [{ documentId: 'supplier-bill', amount: '101.00' }],
        }),
      ),
    ).rejects.toThrow('exceeds the outstanding USD balance');
    for (const history of [
      {
        allocations: [
          { amount: d(560), payment: { status: 'POSTED', currency: 'PHP' } },
        ],
      },
      { memos: [{ kind: 'CREDIT_MEMO', status: 'POSTED', total: d(560) }] },
    ]) {
      db.financeDocument.findFirst.mockResolvedValue(foreignBill(history));
      await expect(
        service.createPayment('Test', actor(), foreignPayment()),
      ).rejects.toThrow('foreign balance could not be verified');
    }
    expect(db.financePayment.create).not.toHaveBeenCalled();
    expect(postJournal).not.toHaveBeenCalled();
  });
  it('reuses an identical payment submission without another allocation or journal', async () => {
    db.financePayment.findUnique.mockResolvedValue({
      id: 'existing',
      ...payment(),
      amount: d('112'),
      paidAt: new Date('2026-10-11'),
      allocations: [{ documentId: 'invoice-1', amount: d('112') }],
      paymentRequests: [],
    });
    await expect(
      service.createPayment('Test', actor(), payment()),
    ).resolves.toMatchObject({ id: 'existing' });
    expect(db.financePayment.create).not.toHaveBeenCalled();
    expect(postJournal).not.toHaveBeenCalled();
  });
  it('rejects reuse of the same submission key with changed payment details', async () => {
    db.financePayment.findUnique.mockResolvedValue({
      ...payment(),
      amount: d('112'),
      paidAt: new Date('2026-10-11'),
      reference: 'Different bank receipt',
      allocations: [{ documentId: 'invoice-1', amount: d('112') }],
      paymentRequests: [],
    });
    await expect(
      service.createPayment('Test', actor(), payment()),
    ).rejects.toBeInstanceOf(ConflictException);
  });
  it('rejects retrying a payment submission with a different supplier request identity', async () => {
    db.financePayment.findUnique.mockResolvedValue({
      id: 'existing',
      ...payment(),
      amount: d('112'),
      paidAt: new Date('2026-10-11'),
      allocations: [{ documentId: 'invoice-1', amount: d('112') }],
      paymentRequests: [{ id: 'request-1' }],
    });
    await expect(
      service.createPayment(
        'Test',
        actor(),
        payment({ paymentRequestId: 'request-2' }),
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(db.financePayment.create).not.toHaveBeenCalled();
  });
  it('does not pay an unapproved supplier request', async () => {
    db.financeDocument.findFirst.mockResolvedValue(
      document({ kind: 'BILL', direction: 'AP', partyId: 'supplier-1' }),
    );
    db.paymentRequest.findFirst.mockResolvedValue({
      status: 'SUBMITTED',
      supplierId: 'supplier-1',
      amount: d('112'),
    });
    await expect(
      service.createPayment(
        'Test',
        actor(),
        payment({
          direction: 'AP',
          partyId: 'supplier-1',
          paymentRequestId: 'request-1',
        }),
      ),
    ).rejects.toThrow('approved, unpaid supplier request');
    expect(db.financePayment.create).not.toHaveBeenCalled();
  });
  it('does not allow a credit memo beyond the original document plus debit memos', async () => {
    await expect(
      service.createMemo('Test', actor(), {
        submissionKey: 'memo-single',
        documentId: 'invoice-1',
        kind: 'CREDIT_MEMO',
        amount: '112.01',
        reason: 'Adjustment',
      }),
    ).rejects.toThrow('cannot exceed');
    expect(db.financeDocument.create).not.toHaveBeenCalled();
  });
  const memoInput = (overrides: Record<string, unknown> = {}) => ({
    documentId: 'invoice-1',
    kind: 'CREDIT_MEMO',
    amount: '11.20',
    reason: 'Adjustment',
    submissionKey: 'memo-test',
    ...overrides,
  });
  it('fully reverses item revenue across one-cent memos, including signed rounding reclassifications', async () => {
    const original = document({
      total: d('0.10'),
      subtotal: d('0.09'),
      taxAmount: d('0.01'),
      data: {
        items: [
          { productId: 1, quantity: 1, unitCost: '0.00', subtotal: '0.05' },
          { productId: 2, quantity: 1, unitCost: '0.00', subtotal: '0.03' },
          { productId: 3, quantity: 1, unitCost: '0.00', subtotal: '0.01' },
        ],
        itemPostingAccounts: {
          '1': { '4000': '4100' },
          '3': { '4000': '4300' },
        },
      },
    });
    const memos: Awaited<ReturnType<FinanceService['createMemo']>>[] = [];
    db.financeDocument.findFirst.mockImplementation(() =>
      Promise.resolve({ ...original, memos }),
    );
    db.accountingJournal.findUnique.mockResolvedValue({
      sourceId: original.id,
      sourceType: original.kind,
      status: 'POSTED',
      entries: [
        ['1300', '0.10', '0.00'],
        ['2200', '0.00', '0.01'],
        ['4100', '0.00', '0.05'],
        ['4000', '0.00', '0.03'],
        ['4300', '0.00', '0.01'],
      ].map(([code, debit, credit]) => ({
        account: { code, company: original.company },
        debit: d(debit),
        credit: d(credit),
      })),
    });
    for (let index = 0; index < 10; index++) {
      memos.push(
        await service.createMemo(
          'Test',
          actor(),
          memoInput({
            amount: '0.01',
            submissionKey: `item-credit-${index}`,
          }),
        ),
      );
    }
    const debits = new Map<string, Prisma.Decimal>();
    for (const [, , , journal] of jest.mocked(postJournal).mock.calls) {
      expect(
        journal.lines
          .reduce((net, line) => net.add(line.debit).sub(line.credit), d(0))
          .toFixed(2),
      ).toBe('0.00');
      for (const line of journal.lines) {
        debits.set(
          line.code,
          (debits.get(line.code) ?? d(0)).add(line.debit).sub(line.credit),
        );
      }
    }
    expect(memos[5].data).toMatchObject({
      accountAllocations: [
        { code: '4100', amount: '0.01' },
        { code: '4000', amount: '0.01' },
        { code: '4300', amount: '-0.01' },
      ],
    });
    expect([...debits.keys()].sort()).toEqual([
      '1300',
      '2200',
      '4000',
      '4100',
      '4300',
    ]);
    expect(debits.get('1300')?.toFixed(2)).toBe('-0.10');
    expect(debits.get('2200')?.toFixed(2)).toBe('0.01');
    expect(debits.get('4000')?.toFixed(2)).toBe('0.03');
    expect(debits.get('4100')?.toFixed(2)).toBe('0.05');
    expect(debits.get('4300')?.toFixed(2)).toBe('0.01');
    expect(db.accountingMapping.findMany).not.toHaveBeenCalled();
  });
  it('posts and reverses a legacy tax-only invoice without reading missing item subtotals', async () => {
    const original = document({
      total: d('0.01'),
      subtotal: d('0'),
      taxAmount: d('0.01'),
      data: {
        items: [{ productId: 1, quantity: 1, unitCost: '0.00' }],
        itemPostingAccounts: { '1': { '4000': '4100' } },
      },
    });
    db.financeDocument.findFirst
      .mockResolvedValueOnce({ ...original, status: 'DRAFT' })
      .mockResolvedValue(original);
    db.accountingMapping.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          kind: 'ITEM_SALES',
          sourceId: '1',
          account: {
            code: '4100',
            type: 'REVENUE',
            company: 'Test',
            active: true,
          },
        },
      ]);

    await service.postDocument('Test', actor(), 'invoice-1');
    await service.createMemo('Test', actor(), memoInput({ amount: '0.01' }));

    expect(
      jest
        .mocked(postJournal)
        .mock.calls.map(([, , , journal]) => journal.lines),
    ).toEqual([
      [
        { code: '1300', debit: '0.01', credit: '0.00' },
        { code: '2200', debit: '0.00', credit: '0.01' },
      ],
      [
        { code: '1300', debit: '0.00', credit: '0.01' },
        { code: '2200', debit: '0.01', credit: '0.00' },
      ],
    ]);
  });
  it('rejects payments and memos whose frozen item accounts disagree with the original journal', async () => {
    db.financeDocument.findFirst.mockResolvedValue(
      document({
        data: {
          items: [
            {
              productId: 1,
              quantity: 2,
              unitCost: '25.00',
              subtotal: '100.00',
            },
          ],
          itemPostingAccounts: { '1': { '4000': '4100' } },
        },
      }),
    );
    // The saved journal still shows the revenue posted to account 4000.
    await expect(
      service.createMemo('Test', actor(), memoInput()),
    ).rejects.toThrow('could not be verified');
    await expect(
      service.createPayment('Test', actor(), payment()),
    ).rejects.toThrow('could not be verified');
    expect(db.financeDocument.create).not.toHaveBeenCalled();
    expect(db.financePayment.create).not.toHaveBeenCalled();
    expect(postJournal).not.toHaveBeenCalled();
  });
  it('returns an exact memo replay without another number, document, journal or audit', async () => {
    const first = await service.createMemo('Test', actor(), memoInput());
    db.financeDocument.findUnique.mockResolvedValue(first);
    expect(
      await service.createMemo(
        'Test',
        actor(),
        memoInput({ amount: '11.2', reason: ' Adjustment ' }),
      ),
    ).toBe(first);
    expect(db.financeDocument.findUnique).toHaveBeenLastCalledWith({
      where: {
        company_sourceKey: { company: 'Test', sourceKey: 'MEMO:memo-test' },
      },
    });
    for (const call of [
      db.financeDocument.create,
      nextNumber,
      postJournal,
      audit,
    ])
      expect(call).toHaveBeenCalledTimes(1);
  });
  it.each([
    { documentId: 'other' },
    { kind: 'DEBIT_MEMO' },
    { amount: '11.21' },
    { reason: 'Different reason' },
  ])(
    'rejects changed memo details under an existing submission key: %j',
    async (change) => {
      const first = await service.createMemo('Test', actor(), memoInput());
      db.financeDocument.findUnique.mockResolvedValue(first);
      await expect(
        service.createMemo('Test', actor(), memoInput(change)),
      ).rejects.toThrow('different memo details');
      expect(db.financeDocument.create).toHaveBeenCalledTimes(1);
      expect(postJournal).toHaveBeenCalledTimes(1);
    },
  );
  it('permits intentional separate memos with different keys', async () => {
    await service.createMemo('Test', actor(), memoInput());
    await service.createMemo(
      'Test',
      actor(),
      memoInput({ submissionKey: 'second-intent' }),
    );
    expect(db.financeDocument.create).toHaveBeenCalledTimes(2);
    expect(db.financeDocument.create).toHaveBeenLastCalledWith(
      containing({ data: containing({ sourceKey: 'MEMO:second-intent' }) }),
    );
  });
  it('resolves a committed exact memo after a concurrent transaction conflict', async () => {
    const first = await service.createMemo('Test', actor(), memoInput());
    db.$transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('serialization', {
        code: 'P2034',
        clientVersion: 'test',
      }),
    );
    db.financeDocument.findUnique.mockResolvedValue(first);
    expect(await service.createMemo('Test', actor(), memoInput())).toBe(first);
    expect(db.financeDocument.create).toHaveBeenCalledTimes(1);
  });
  it('rejects missing or blank memo submission keys before any write', async () => {
    for (const submissionKey of [undefined, '', ' ']) {
      await expect(
        service.createMemo('Test', actor(), memoInput({ submissionKey })),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('conserves VAT when a document is fully credited through one-cent memos', async () => {
    const original = document({
      total: d('0.11'),
      subtotal: d('0.10'),
      taxAmount: d('0.01'),
      memos: [] as unknown[],
    });
    const memos: {
      total: Prisma.Decimal;
      taxAmount: Prisma.Decimal;
      subtotal: Prisma.Decimal;
      kind: string;
      status: string;
      data: Prisma.JsonValue;
    }[] = [];
    db.financeDocument.findFirst.mockImplementation(() =>
      Promise.resolve({ ...original, memos }),
    );
    for (let index = 0; index < 11; index++) {
      const memo = await service.createMemo('Test', actor(), {
        submissionKey: 'memo-' + index,
        documentId: 'invoice-1',
        kind: 'CREDIT_MEMO',
        amount: '0.01',
        reason: 'Split adjustment',
      });
      memos.push(memo);
    }
    expect(
      memos.reduce((total, memo) => total.add(memo.taxAmount), d(0)).toFixed(2),
    ).toBe('0.01');
    expect(
      memos.reduce((total, memo) => total.add(memo.subtotal), d(0)).toFixed(2),
    ).toBe('0.10');
  });
  it('fully reverses AP cost accounts across one-cent memos, including signed rounding reclassifications', async () => {
    const original = document({
      kind: 'BILL',
      direction: 'AP',
      total: d('0.09'),
      subtotal: d('0.09'),
      taxAmount: d('0'),
      data: {
        items: [
          { accountCode: '1200', subtotal: '0.05' },
          { accountCode: '5000', subtotal: '0.03' },
          { accountCode: '6000', subtotal: '0.01' },
        ],
      },
    });
    const memos: {
      total: Prisma.Decimal;
      taxAmount: Prisma.Decimal;
      subtotal: Prisma.Decimal;
      kind: string;
      status: string;
      data: Prisma.JsonValue;
    }[] = [];
    db.financeDocument.findFirst.mockImplementation(() =>
      Promise.resolve({ ...original, memos }),
    );
    for (let index = 0; index < 9; index++) {
      const memo = await service.createMemo('Test', actor(), {
        submissionKey: 'memo-' + index,
        documentId: 'invoice-1',
        kind: 'CREDIT_MEMO',
        amount: '0.01',
        reason: 'Split supplier credit',
      });
      memos.push(memo);
    }
    const netCredits = new Map<string, Prisma.Decimal>();
    for (const [, , , journal] of jest.mocked(postJournal).mock.calls) {
      expect(
        journal.lines
          .reduce((total, line) => total.add(line.debit).sub(line.credit), d(0))
          .toFixed(2),
      ).toBe('0.00');
      for (const line of journal.lines)
        netCredits.set(
          line.code,
          (netCredits.get(line.code) ?? d(0)).add(line.credit).sub(line.debit),
        );
    }
    expect(netCredits.get('1200')?.toFixed(2)).toBe('0.05');
    expect(netCredits.get('5000')?.toFixed(2)).toBe('0.03');
    expect(netCredits.get('6000')?.toFixed(2)).toBe('0.01');
    expect(
      jest
        .mocked(postJournal)
        .mock.calls.some(([, , , journal]) =>
          journal.lines.some(
            (line) => line.code === '6000' && d(line.debit).gt(0),
          ),
        ),
    ).toBe(true);
  });
  it('keeps draft documents out of posted balance queries and preserves customer credits', async () => {
    db.financeDocument.findMany.mockResolvedValue([
      document({
        allocations: [{ amount: d('112'), payment: { status: 'POSTED' } }],
        memos: [{ kind: 'CREDIT_MEMO', status: 'POSTED', total: d('12') }],
      }),
    ]);
    const result = await service.balances('Test', actor(), 'AR');
    expect(result.totalOutstanding).toBe('-12.00');
    expect(result.creditBalance).toBe('12.00');
    expect(result.aging).toEqual({
      current: '0.00',
      days1to30: '0.00',
      days31to60: '0.00',
      days61to90: '0.00',
      over90: '0.00',
    });
    expect(db.financeDocument.findMany).toHaveBeenCalledWith(
      containing({
        where: {
          company: 'Test',
          direction: 'AR',
          status: 'POSTED',
          kind: 'INVOICE',
        },
      }),
    );
  });
  it('finalizes weighted product costs without writing manual cost or tier pricing', async () => {
    db.landedCost.findFirst.mockResolvedValue({
      id: 'cost-1',
      company: 'Test',
      shipmentId: 'shipment-1',
      status: 'PROVISIONAL',
      total: d('100'),
      data: {
        allocations: [
          { productId: 1, quantity: 1, totalCost: '25.00' },
          { productId: 1, quantity: 3, totalCost: '75.00' },
        ],
      },
    });
    db.product.updateMany.mockResolvedValue({ count: 1 });
    db.landedCost.update.mockResolvedValue({ status: 'FINAL' });
    await service.finalizeLandedCost('Test', actor(), 'cost-1');
    expect(db.product.updateMany).toHaveBeenCalledWith({
      where: { id: 1, company: 'Test' },
      data: { landedCostReference: d('25') },
    });
    expect(db.productCostHistory.create).toHaveBeenCalledWith(
      containing({ data: containing({ quantity: 4, unitCost: d('25') }) }),
    );
  });
  it.each(['40001', '40P01'])(
    'returns a controlled conflict for raw SQL concurrency code %s without retrying a posting',
    async (code) => {
      db.$transaction.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('Transaction conflict', {
          code: 'P2010',
          clientVersion: 'test',
          meta: { code },
        }),
      );
      await expect(
        service.postDocument('Test', actor(), 'invoice-1'),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(postJournal).not.toHaveBeenCalled();
      expect(db.financeDocument.update).not.toHaveBeenCalled();
    },
  );

  it('preserves unrelated raw SQL errors instead of misclassifying constraint failures', async () => {
    const error = new Prisma.PrismaClientKnownRequestError(
      'Constraint failed',
      {
        code: 'P2010',
        clientVersion: 'test',
        meta: { code: '23514' },
      },
    );
    db.$transaction.mockRejectedValueOnce(error);
    await expect(
      service.postDocument('Test', actor(), 'invoice-1'),
    ).rejects.toBe(error);
  });

  it('rejects grouped landed quantity above the database integer boundary', async () => {
    db.landedCost.findFirst.mockResolvedValue({
      id: 'cost-1',
      company: 'Test',
      shipmentId: 'shipment-1',
      status: 'PROVISIONAL',
      total: d('100'),
      data: {
        allocations: [
          { productId: 1, quantity: 2147483647, totalCost: '25.00' },
          { productId: 1, quantity: 1, totalCost: '75.00' },
        ],
      },
    });
    await expect(
      service.finalizeLandedCost('Test', actor(), 'cost-1'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(db.product.updateMany).not.toHaveBeenCalled();
    expect(db.productCostHistory.create).not.toHaveBeenCalled();
  });
});
