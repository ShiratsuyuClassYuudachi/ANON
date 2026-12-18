export { formatCents } from '../demo/financeKernel';

export function decimalUnits(value: string, digits: number, max: number) {
  const raw = value.trim();
  if (raw.length > 18 || !new RegExp('^\\d+(?:\\.\\d{1,' + digits + '})?$').test(raw)) return null;
  const [whole, fraction = ''] = raw.split('.');
  const units = BigInt(whole) * 10n ** BigInt(digits) + BigInt(fraction.padEnd(digits, '0'));
  return units <= BigInt(max) ? Number(units) : null;
}
