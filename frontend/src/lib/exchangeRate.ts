export const purchasingCurrencies = ['PHP', 'USD', 'EUR'] as const;

function sixPlaceUnits(value: string) {
  if (!/^\d{1,12}(?:\.\d{1,6})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'));
}

export function pesoEquivalent(amount: string, rate: string, quantity = 1) {
  const value = sixPlaceUnits(amount);
  const pesosPerUnit = sixPlaceUnits(rate);
  if (value === null || pesosPerUnit === null || pesosPerUnit === 0n || !Number.isSafeInteger(quantity) || quantity < 1) return null;
  const cents = (value * pesosPerUnit * BigInt(quantity) + 5_000_000_000n) / 10_000_000_000n;
  return `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;
}

export function originalCurrencyAmount(value: unknown, currency: string) {
  return `${currency} ${Number(value).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
