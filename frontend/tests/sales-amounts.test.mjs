import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { roundSalesLine, salesLinesWithVat, salesTotals } from '../src/lib/salesAmounts.ts';
const require = createRequire(import.meta.url);
const { Prisma } = require('../../backend/node_modules/@prisma/client');

test('approved decimal half-up prices preserve cents at binary floating-point boundaries', () => {
  for (const [quantity, price, expected] of [
    [1, '1.005', 1.01], [1, '2.675', 2.68], [3, '2.675', 8.03],
    [1, '10.075', 10.08], [2, '0.005', 0.01], [-1, '1.005', -1.01],
    [1000000, '1e-7', 0.1], [1, '6e-3', 0.01], [0, '10.01', 0],
  ]) assert.equal(roundSalesLine(quantity, price), expected);
});

test('line cents accumulate exactly and VAT is rounded once on the subtotal', () => {
  assert.deepEqual(salesTotals([0.1, 0.2], true), { subtotal: 0.3, vatAmount: 0.04, grandTotal: 0.34 });
  assert.deepEqual(salesTotals([roundSalesLine(1, '1.005')], true), { subtotal: 1.01, vatAmount: 0.12, grandTotal: 1.13 });
  assert.deepEqual(salesTotals([0.25], true, '0.1'), { subtotal: 0.25, vatAmount: 0.03, grandTotal: 0.28 });
  assert.deepEqual(salesTotals([roundSalesLine(1, '0.005'), roundSalesLine(1, '0.005')], false), { subtotal: 0.02, vatAmount: 0, grandTotal: 0.02 });
  assert.deepEqual(salesTotals([], true), { subtotal: 0, vatAmount: 0, grandTotal: 0 });
});

test('order VAT preview shows ₱308.00 per unit and ₱1,540.00 for five units at ₱275.00 net', () => {
  const line = { unitPrice: 275, lineTotal: roundSalesLine(5, 275) };
  const totals = salesTotals([line.lineTotal], true);
  assert.deepEqual(salesLinesWithVat([line], totals.subtotal, totals.vatAmount, 0.12), [
    { unitPrice: 308, lineTotal: 1540 },
  ]);
  assert.deepEqual(totals, { subtotal: 1375, vatAmount: 165, grandTotal: 1540 });
  assert.deepEqual(line, { unitPrice: 275, lineTotal: 1375 });
});

test('VAT display uses the saved rate and distributes the rounded tax without changing the document total', () => {
  const lines = Array.from({ length: 3 }, () => ({ unitPrice: '0.05', lineTotal: '0.05' }));
  const gross = salesLinesWithVat(lines, '0.15', '0.02', '0.12');
  assert.deepEqual(gross, [{ unitPrice: 0.06, lineTotal: 0.06 }, { unitPrice: 0.06, lineTotal: 0.05 }, { unitPrice: 0.06, lineTotal: 0.06 }]);
  assert.equal(salesTotals(gross.map(line => line.lineTotal), false).grandTotal, 0.17);
  assert.deepEqual(salesLinesWithVat([{ unitPrice: '2.50', lineTotal: '5.00' }], '5.00', '0.50', '0.10'), [{ unitPrice: 2.75, lineTotal: 5.50 }]);
  assert.deepEqual(salesLinesWithVat([], 0, 0, '0.12'), []);
});

test('frontend OS/PO previews match Prisma decimal arithmetic for 240 independent price and VAT cases', () => {
  for (let i = 1; i <= 240; i++) {
    const quantity = i % 11 + 1;
    const price = `${i % 29}.${String(i * 173 % 1000).padStart(3, '0')}`;
    const expectedLine = new Prisma.Decimal(quantity).mul(price).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const line = roundSalesLine(quantity, price);
    assert.equal(line, expectedLine.toNumber());
    const rate = i % 3 ? '0.12' : '0';
    const expectedVat = expectedLine.mul(rate).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    assert.deepEqual(salesTotals([line], true, rate), { subtotal: expectedLine.toNumber(), vatAmount: expectedVat.toNumber(), grandTotal: expectedLine.add(expectedVat).toNumber() });
  }
});
