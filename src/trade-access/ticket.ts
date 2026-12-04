import type { QuoteBook } from "@/engine/types";
import { CONTRACT_SIZE, type ForexPair } from "./instruments";
import { pipValuePerLot } from "./sizing";
import { parseBreakEven } from "./protection";

export interface AccountRules {
  profit_target_percent: string;
  daily_loss_percent: string;
  max_loss_percent: string;
  min_trading_days: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const pct = (v: string) => { const n = Number.parseFloat(String(v).replace("%", "")); return Number.isFinite(n) ? n : null; };

/** Purchased rules in dollars for an account's starting balance. */
export function rulesInDollars(startingBalance: number, rules: AccountRules) {
  const target = pct(rules.profit_target_percent), daily = pct(rules.daily_loss_percent), max = pct(rules.max_loss_percent);
  const ok = Number.isFinite(startingBalance) && startingBalance > 0;
  return {
    targetAmount: ok && target !== null ? round2((startingBalance * target) / 100) : null,
    targetBalance: ok && target !== null ? round2(startingBalance * (1 + target / 100)) : null,
    dailyLossAmount: ok && daily !== null ? round2((startingBalance * daily) / 100) : null,
    maxLossAmount: ok && max !== null ? round2((startingBalance * max) / 100) : null,
    maxLossFloor: ok && max !== null ? round2(startingBalance * (1 - max / 100)) : null,
  };
}

export interface TicketInput {
  pair: ForexPair;
  lots: number | null;
  slPips: number | null;
  tpPips: number | null;
  balance?: number;
  dailyLossAmount?: number | null;
  /** The trading server's prices, used to convert pip values of pairs not quoted in US dollars. */
  quotes?: QuoteBook | null;
}

export interface TicketFigures {
  units: number | null;
  pipValue: number | null;
  /** "server" when the pip value was converted with the trading server's prices (it moves with them). */
  pipSource: "contract" | "server" | null;
  risk: number | null;
  reward: number | null;
  riskPercent: number | null;
  /** Share of the daily loss allowance the stop would use (100 = all of it). */
  riskShareOfDaily: number | null;
  rewardRatio: number | null;
}

/**
 * Order-ticket arithmetic. Dollar figures for pairs not quoted in US dollars are
 * only given with the trading server's prices (`quotes`); nothing is estimated.
 */
export function ticketFigures({ pair, lots, slPips, tpPips, balance, dailyLossAmount, quotes }: TicketInput): TicketFigures {
  const units = lots ? Math.round(lots * CONTRACT_SIZE) : null;
  const pv = lots && lots > 0 ? pipValuePerLot(pair, quotes) : null;
  const pipValue = pv && lots ? round2(pv.perLot * lots) : null;
  const sl = slPips && slPips > 0 ? slPips : null, tp = tpPips && tpPips > 0 ? tpPips : null;
  const risk = pipValue !== null && sl !== null ? round2(pipValue * sl) : null;
  const reward = pipValue !== null && tp !== null ? round2(pipValue * tp) : null;
  return {
    units,
    pipValue,
    pipSource: pipValue !== null ? pv!.source : null,
    risk,
    reward,
    riskPercent: risk !== null && balance && balance > 0 ? round2((risk / balance) * 100) : null,
    riskShareOfDaily: risk !== null && dailyLossAmount && dailyLossAmount > 0 ? Math.round((risk / dailyLossAmount) * 100) : null,
    rewardRatio: sl !== null && tp !== null ? round2(tp / sl) : null,
  };
}

/** Whole positive pips from a text field; null when empty or invalid. */
export function parsePips(value: string): number | null {
  if (!value.trim()) return null;
  const n = Number(value.replace(",", "."));
  return Number.isFinite(n) && n > 0 && n <= 100_000 ? Math.round(n * 10) / 10 : null;
}

/**
 * Stop-loss / take-profit prices from distances in pips, measured from the
 * entry: the ask for market buys, the bid for market sells, or the order price
 * for pending orders.
 */
export function protectionPrices(side: "buy" | "sell", reference: number, slPips: number | null, tpPips: number | null, pipSize: number, digits: number) {
  const round = (v: number) => Number(v.toFixed(digits));
  const dir = side === "buy" ? 1 : -1;
  return {
    stopLoss: slPips ? round(reference - dir * slPips * pipSize) : undefined,
    takeProfit: tpPips ? round(reference + dir * tpPips * pipSize) : undefined,
  };
}

/** A partial take profit typed in the order ticket: pips from the entry and lots to close. */
export interface TicketPartialDraft { pips: number | null; lots: number | null; breakEven: boolean }

/**
 * Turns the ticket's partial take profit (pips in profit from the entry, lots
 * to close) into the engine's `partialTake` for `side`, with the same checks
 * as the engine in plain words: a level inside the take profit and a volume
 * on the 0.01 step that leaves part of the trade open. `reference` is the ask
 * (buy) / bid (sell) for a market order or the order price for a pending
 * order; null when the draft is empty (the field is off).
 */
export function ticketPartialTake(side: "buy" | "sell", reference: number | null, orderLots: number | null, tpPips: number | null, draft: TicketPartialDraft, pipSize: number, digits: number): { value: { price: number; lots: number; breakEven?: true } | null; errors: string[] } {
  if (draft.pips === null && draft.lots === null) return { value: null, errors: [] };
  const errors: string[] = [];
  if (draft.pips === null || draft.lots === null) errors.push("Partial take profit: type both the pips and the lots to close, or clear both.");
  if (draft.pips !== null && tpPips !== null && draft.pips >= tpPips) errors.push(`Partial take profit must be closer than the take profit (${tpPips} pips), which closes everything.`);
  if (draft.lots !== null && orderLots !== null) {
    if (orderLots <= 0.01) errors.push(`A ${orderLots.toFixed(2)}-lot trade cannot be split: use the take profit.`);
    else if (!(draft.lots >= 0.01) || draft.lots >= orderLots || Math.abs(Math.round(draft.lots * 100) - draft.lots * 100) > 1e-6) errors.push(`Partial take profit closes between 0.01 and ${(Math.round((orderLots - 0.01) * 100) / 100).toFixed(2)} lots; to close it all, use the take profit.`);
  }
  if (errors.length || reference === null || !Number.isFinite(reference) || reference <= 0 || draft.pips === null || draft.lots === null) return { value: null, errors };
  const price = Number((reference + (side === "buy" ? 1 : -1) * draft.pips * pipSize).toFixed(digits));
  return { value: { price, lots: draft.lots, ...(draft.breakEven ? { breakEven: true as const } : {}) }, errors };
}

/**
 * Reads the ticket's automatic break-even (profit in pips that moves the stop,
 * pips to lock in; both empty = off) with the engine's checks in plain words,
 * plus one ticket check: it must fire before the take profit closes the trade.
 * The trading server checks again against the real fill.
 */
export function ticketBreakEven(triggerText: string, lockText: string, tpPips: number | null): { value: { pips: number; lockPips?: number } | null; errors: string[] } {
  const be = parseBreakEven(triggerText, lockText);
  if ("error" in be) return { value: null, errors: [be.error] };
  if (!be.value) return { value: null, errors: [] };
  const { pips, lockPips } = be.value;
  const errors: string[] = [];
  if (lockPips >= pips) errors.push(`Pips to lock in must be less than the trigger (${pips} pips), or the stop would sit at or beyond the price that moves it.`);
  if (tpPips !== null && pips >= tpPips) errors.push(`Automatic break-even must trigger before the take profit (${tpPips} pips), which closes the whole trade first.`);
  return errors.length ? { value: null, errors } : { value: { pips, ...(lockPips ? { lockPips } : {}) }, errors };
}
