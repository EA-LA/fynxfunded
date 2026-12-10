import { findPair } from "@/trade-access/instruments";
import type { Trade } from "@/lib/tradingData";

/**
 * The trade detail sheet on /dashboard/trades: what one closed trade record
 * says, grouped into plain-language sections. Values a record does not carry
 * read "Not recorded" (never 0), so nothing is made up.
 */
export interface DetailRow { label: string; value: string; note?: string; term?: string }
export interface DetailSection { title: string; rows: DetailRow[] }

export const NOT_RECORDED = "Not recorded";

const usd = (n: number) => `$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const signedMoney = (n: number) => `${n > 0 ? "+" : n < 0 ? "-" : ""}${usd(n)}`;

/** A price with the decimals the pair is quoted in (as recorded for symbols the site does not list). */
export function formatPrice(symbol: string, value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return NOT_RECORDED;
  const digits = findPair(symbol)?.digits;
  return digits === undefined ? String(value) : value.toFixed(digits);
}

/** Pips between two prices of the pair, to one decimal; null when the pair is unknown. */
export function pipsBetween(symbol: string, a: number, b: number): number | null {
  const pip = findPair(symbol)?.pipSize;
  return pip ? Math.round(Math.abs(a - b) / pip * 10) / 10 : null;
}

/** "moved 12.5 pips" when the protection changed between entry and close (trailing stop, break-even, edits). */
function moveNote(symbol: string, atEntry: number | null, atClose: number | null): string | undefined {
  if (atEntry === null || atClose === null || atEntry === atClose) return undefined;
  const pips = pipsBetween(symbol, atEntry, atClose);
  return pips === null ? "changed while the trade was open" : `moved ${pips} pips while the trade was open`;
}

/**
 * Costs as signed amounts on the account: FYNX Trade engine records store the
 * commission charged as a positive number (netProfit = gross − commission +
 * swap); other platforms' records are shown as their broker wrote them.
 */
export function signedCommission(t: Trade): number | null {
  const c = t.details?.commission ?? null;
  if (c === null) return null;
  return t.platform === "FYNX Trade" ? -Math.abs(c) : c;
}

export function tradeDetailSections(t: Trade): DetailSection[] {
  const d = t.details;
  const entry = d?.entryPrice ?? null, exit = d?.exitPrice ?? null;
  const slEntry = d?.stopLossAtEntry ?? null, tpEntry = d?.takeProfitAtEntry ?? null;
  const slClose = d?.stopLossAtClose ?? null, tpClose = d?.takeProfitAtClose ?? null;
  const commission = signedCommission(t);
  const swap = d?.swap ?? null, gross = d?.grossProfit ?? null;

  const prices: DetailRow[] = [
    { label: "Entry price", value: formatPrice(t.symbol, entry) },
    { label: "Exit price", value: formatPrice(t.symbol, exit) },
    { label: "Price move", value: `${t.pips > 0 ? "+" : ""}${t.pips} pips`, term: "pip" },
    { label: "Volume", value: `${t.lots} lots`, term: "lot" },
  ];
  const protection: DetailRow[] = [
    { label: "Stop loss at entry", value: slEntry === null ? (t.platform === "FYNX Trade" ? "None set" : NOT_RECORDED) : formatPrice(t.symbol, slEntry), term: "stop-loss",
      note: slEntry !== null && entry !== null && pipsBetween(t.symbol, entry, slEntry) !== null ? `${pipsBetween(t.symbol, entry, slEntry)} pips from entry` : undefined },
    { label: "Take profit at entry", value: tpEntry === null ? NOT_RECORDED : formatPrice(t.symbol, tpEntry), term: "take-profit",
      note: tpEntry !== null && entry !== null && pipsBetween(t.symbol, entry, tpEntry) !== null ? `${pipsBetween(t.symbol, entry, tpEntry)} pips from entry` : undefined },
    { label: "Stop loss at close", value: slClose === null ? NOT_RECORDED : formatPrice(t.symbol, slClose), note: moveNote(t.symbol, slEntry, slClose) },
    { label: "Take profit at close", value: tpClose === null ? NOT_RECORDED : formatPrice(t.symbol, tpClose), note: moveNote(t.symbol, tpEntry, tpClose) },
  ];
  const known = [gross, commission, swap];
  const result: DetailRow[] = [
    { label: "Gross profit / loss", value: gross === null ? NOT_RECORDED : signedMoney(gross), note: "before commission and swap" },
    { label: "Commission", value: commission === null ? NOT_RECORDED : signedMoney(commission), term: "commission" },
    { label: "Swap", value: swap === null ? NOT_RECORDED : signedMoney(swap), term: "swap" },
    { label: "Net profit / loss", value: signedMoney(t.pnl),
      note: known.every(v => v !== null) && Math.abs(gross! + commission! + swap! - t.pnl) < 0.015 ? "gross + commission + swap" : undefined },
  ];
  const risk: DetailRow[] = [
    { label: "Money at risk (1R)", value: d?.riskAmount == null ? NOT_RECORDED : usd(d.riskAmount), note: d?.riskAmount != null ? "lost if the entry stop loss had been hit" : undefined, term: "risk-per-trade" },
    { label: "Risk of balance", value: t.riskPercent === null ? NOT_RECORDED : `${t.riskPercent.toFixed(2)}%` },
    { label: "Planned reward : risk", value: t.rr === null ? NOT_RECORDED : `${t.rr.toFixed(2)} : 1`, term: "risk-reward" },
    { label: "Result in R", value: t.rMultiple == null ? NOT_RECORDED : `${t.rMultiple > 0 ? "+" : t.rMultiple < 0 ? "-" : ""}${Math.abs(t.rMultiple).toFixed(2)}R` },
  ];
  return [
    { title: "Prices", rows: prices },
    { title: "Stop loss and take profit", rows: protection },
    { title: "Profit and costs", rows: result },
    { title: "Risk", rows: risk },
  ];
}
