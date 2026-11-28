export interface Money {
  amount: number;
  currency: string;
}

const MINOR_UNITS: Record<string, number> = { JPY: 0, USD: 2, EUR: 2 };

export function formatMoney(amount: number, currency: string): string {
  const digits = MINOR_UNITS[currency] ?? 2;
  return `${amount.toFixed(digits)} ${currency}`;
}

export function parseMoney(text: string): Money {
  const match = /^(-?\d+(?:\.\d+)?)\s+([A-Z]{3})$/.exec(text.trim());
  if (!match) throw new Error(`invalid money: ${text}`);
  return { amount: Number(match[1]), currency: match[2] };
}
