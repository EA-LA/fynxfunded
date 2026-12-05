/**
 * The trading server writes amounts in its messages as "4037.50 USD" (part of its published contract).
 * Pages show them the way the rest of the site writes money: "$4,037.50". Other text is left as it is.
 */
export function readableUsd(text: string): string {
  return text.replace(/(-?)(\d+(?:\.\d+)?) USD\b/g, (_m, sign: string, amount: string) => {
    const value = Number(amount);
    if (!Number.isFinite(value)) return _m;
    return `${sign}$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  });
}
