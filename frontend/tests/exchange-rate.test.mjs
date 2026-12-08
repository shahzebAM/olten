import test from 'node:test';
import assert from 'node:assert/strict';
import { pesoEquivalent } from '../src/lib/exchangeRate.ts';

test('shipment and supplier payment previews round the exact FX result to peso cents', () => {
  assert.equal(pesoEquivalent('200.00', '58.50'), '11700.00');
  assert.equal(pesoEquivalent('10.125', '58.50', 3), '1776.94');
  assert.equal(pesoEquivalent('1.005', '1'), '1.01');
  assert.equal(pesoEquivalent('0.000001', '100000', 5), '0.50');
  assert.equal(pesoEquivalent('0', '63.25'), '0.00');
});

test('a missing or invalid rate, value or quantity shows no estimate', () => {
  for (const rate of ['', '0', '-1', '1.1234567', '1e2']) assert.equal(pesoEquivalent('10', rate), null);
  assert.equal(pesoEquivalent('', '58.50'), null);
  assert.equal(pesoEquivalent('10', '58.50', -1), null);
});
