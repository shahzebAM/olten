// Exact decimal half-up cents for the approved OS/PO preview rule. No payroll imports.
function ratio(value: number | string): [bigint, bigint] {
  const text = String(value || 0);
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!match || !Number.isFinite(Number(value))) return [0n, 1n];
  const scale = (match[3]?.length ?? 0) - Number(match[4] ?? 0);
  if (Math.abs(scale) > 320) return [0n, 1n];
  const coefficient = BigInt(`${match[2]}${match[3] ?? ''}`) * (match[1] === '-' ? -1n : 1n);
  return scale >= 0 ? [coefficient, 10n ** BigInt(scale)] : [coefficient * 10n ** BigInt(-scale), 1n];
}

function halfUp(numerator: bigint, denominator: bigint): bigint {
  const magnitude = numerator < 0n ? -numerator : numerator;
  const rounded = magnitude / denominator + (magnitude % denominator * 2n >= denominator ? 1n : 0n);
  return numerator < 0n ? -rounded : rounded;
}

function toCents(value: number | string): bigint {
  const [amount, scale] = ratio(value);
  return halfUp(amount * 100n, scale);
}

export function roundSalesLine(quantity: number | string, unitPrice: number | string): number {
  const [q, qScale] = ratio(quantity);
  const [p, pScale] = ratio(unitPrice);
  return Number(halfUp(q * p * 100n, qScale * pScale)) / 100;
}

export function salesTotals(lineAmounts: (number | string)[], vatApplied: boolean, vatRate: number | string = 0.12) {
  const subtotalCents = lineAmounts.reduce((sum, amount) => sum + toCents(amount), 0n);
  const [rate, scale] = ratio(vatRate);
  const vatCents = vatApplied ? halfUp(subtotalCents * rate, scale) : 0n;
  return { subtotal: Number(subtotalCents) / 100, vatAmount: Number(vatCents) / 100, grandTotal: Number(subtotalCents + vatCents) / 100 };
}

export function salesLinesWithVat(
  lines: { unitPrice: number | string; lineTotal: number | string }[],
  subtotal: number | string,
  vatAmount: number | string,
  vatRate: number | string,
) {
  const lineCents = lines.map(line => toCents(line.lineTotal));
  const lineSubtotal = lineCents.reduce((sum, cents) => sum + cents, 0n);
  const sign = lineSubtotal < 0n ? -1n : 1n;
  const adjustment = toCents(subtotal) + toCents(vatAmount) - lineSubtotal;
  const [rate, rateScale] = ratio(vatRate);
  let runningSubtotal = 0n;
  let allocated = 0n;

  return lines.map((line, index) => {
    const [price, priceScale] = ratio(line.unitPrice);
    const unitPrice = halfUp(price * (rateScale + rate) * 100n, priceScale * rateScale);
    runningSubtotal += lineCents[index];
    // Allocate the stored document VAT in cents. Independent row rounding can disagree with the total.
    const nextAllocated = lineSubtotal !== 0n
      ? halfUp(adjustment * runningSubtotal * sign, lineSubtotal * sign)
      : index === lines.length - 1 ? adjustment : 0n;
    const lineTotal = lineCents[index] + nextAllocated - allocated;
    allocated = nextAllocated;
    return { unitPrice: Number(unitPrice) / 100, lineTotal: Number(lineTotal) / 100 };
  });
}
