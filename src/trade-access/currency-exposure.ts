import Decimal from "decimal.js";
import { profitUsd, usdPerUnit } from "@/engine/core";
import type { AccountMetrics, InstrumentSpec, PendingOrder, Position, QuoteBook, Side } from "@/engine/types";
import type { TradingConditions } from "@/engine/venue";
import { CONTRACT_SIZE } from "./instruments";

/**
 * Terminal "Exposure" tab (display only; nothing here trades or changes an
 * account).
 *
 * 1. Currency exposure: every open trade is a position in two currencies
 *    (a EUR/USD buy of 1 lot holds +100,000 EUR and −110,000 USD at 1.10).
 *    Adding them up per currency shows what the trades amount to together,
 *    e.g. a EUR/USD buy and a GBP/USD buy are both short the US dollar.
 *    Amounts in the quote currency use the entry price (what the trade owes);
 *    dollar values use the mid of the newest price. A currency with no
 *    dollar price yet keeps its amount and says the value is missing.
 * 2. Worst case at the stops: the equity if every stop loss is hit at its
 *    price, with today's swap and the closing commission, against the nearer
 *    of the daily and maximum loss floors. Trades without a stop loss are not
 *    capped: they are counted at today's price and named.
 *
 * Contract size comes from the trading server's published conditions
 * (`GET /v1/status` `instruments`); without them the catalogue's standard
 * lot (100,000) is used and `assumedContract` says so.
 */

const cash = (v: Decimal.Value) => new Decimal(v).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();

/**
 * An open trade, or (with `pending: true`) a waiting order counted as if it
 * had filled at its order price (see `waitingAsTrades`).
 */
export type Pos = Pick<Position, "id" | "symbol" | "side" | "lots" | "entryPrice" | "stopLoss" | "swap"> & { pending?: boolean };

export interface CurrencyLeg {
  symbol: string;
  side: Side;
  lots: number;
  /** Signed amount of this currency the trade holds. */
  amount: number;
  /** True when the leg comes from a waiting order counted as filled. */
  pending?: boolean;
}

export interface CurrencyExposure {
  currency: string;
  /** Signed net amount in the currency (positive = long). */
  amount: number;
  /** Signed value in US dollars at the newest mid price; null without a dollar price. */
  usd: number | null;
  legs: CurrencyLeg[];
}

export interface ExposureSummary {
  rows: CurrencyExposure[];
  /** Sum of |usd| over rows with a value (each trade counts twice: both of its currencies). */
  grossUsd: number;
  /** Currencies without a dollar price yet. */
  unpriced: string[];
  /** Symbols whose contract size was not published (standard 100,000 used). */
  assumedContract: string[];
}

const pairOf = (symbol: string) => (/^[A-Z]{6}$/.test(symbol) ? { base: symbol.slice(0, 3), quote: symbol.slice(3) } : null);
const contractFor = (symbol: string, instruments: Record<string, TradingConditions> | undefined) => {
  const c = instruments?.[symbol]?.contractSize;
  return typeof c === "number" && c > 0 ? { size: c, assumed: false } : { size: CONTRACT_SIZE, assumed: true };
};
function usdRate(quotes: QuoteBook, currency: string): number | null {
  try { const r = usdPerUnit(quotes, currency); return Number.isFinite(r) && r > 0 ? r : null; } catch { return null; }
}

/** Net open amount per currency across `positions`, largest dollar value first. */
export function currencyExposure(positions: readonly Pos[], quotes: QuoteBook, instruments?: Record<string, TradingConditions>): ExposureSummary {
  const by = new Map<string, { amount: Decimal; legs: CurrencyLeg[] }>();
  const assumed = new Set<string>();
  const add = (ccy: string, leg: CurrencyLeg) => {
    const row = by.get(ccy) ?? { amount: new Decimal(0), legs: [] };
    row.amount = row.amount.plus(leg.amount);
    row.legs.push(leg);
    by.set(ccy, row);
  };
  for (const p of positions) {
    const pair = pairOf(p.symbol);
    if (!pair || !(p.lots > 0) || !(p.entryPrice > 0)) continue;
    const c = contractFor(p.symbol, instruments);
    if (c.assumed) assumed.add(p.symbol);
    const units = new Decimal(p.lots).times(c.size), sign = p.side === "buy" ? 1 : -1;
    const w = p.pending ? { pending: true } : {};
    add(pair.base, { symbol: p.symbol, side: p.side, lots: p.lots, amount: units.times(sign).toNumber(), ...w });
    add(pair.quote, { symbol: p.symbol, side: p.side, lots: p.lots, amount: cash(units.times(p.entryPrice).times(-sign)), ...w });
  }
  const rows: CurrencyExposure[] = [], unpriced: string[] = [];
  let gross = new Decimal(0);
  for (const [currency, r] of by) {
    const amount = cash(r.amount);
    const rate = usdRate(quotes, currency);
    const usd = rate === null ? null : cash(new Decimal(amount).times(rate));
    if (usd === null) unpriced.push(currency);
    else gross = gross.plus(Math.abs(usd));
    rows.push({ currency, amount, usd, legs: r.legs });
  }
  rows.sort((a, b) => (b.usd === null ? -1 : Math.abs(b.usd)) - (a.usd === null ? -1 : Math.abs(a.usd)) || a.currency.localeCompare(b.currency));
  return { rows, grossUsd: cash(gross), unpriced: unpriced.sort(), assumedContract: [...assumed].sort() };
}

/**
 * Plain sentence when two or more trades pile onto the same side of one
 * currency (the most common hidden risk: "different pairs, same bet").
 * Null when no currency has 2+ trades on the same side.
 */
export function concentrationNote(summary: ExposureSummary, name: (ccy: string) => string = c => c): string | null {
  let best: { row: CurrencyExposure; legs: CurrencyLeg[] } | null = null;
  for (const row of summary.rows) {
    if (row.usd === null || row.amount === 0) continue;
    const same = row.legs.filter(l => Math.sign(l.amount) === Math.sign(row.amount));
    if (same.length < 2 || new Set(same.map(l => l.symbol)).size < 2) continue;
    if (!best || Math.abs(row.usd) > Math.abs(best.row.usd!)) best = { row, legs: same };
  }
  if (!best) return null;
  const pairs = [...new Set(best.legs.map(l => `${l.symbol.slice(0, 3)}/${l.symbol.slice(3)} ${l.side}`))];
  const list = pairs.length > 2 ? `${pairs.slice(0, -1).join(", ")} and ${pairs[pairs.length - 1]}` : pairs.join(" and ");
  return `Your ${list} trades are ${pairs.length === 2 ? "both" : "all"} ${best.row.amount > 0 ? "long" : "short"} the ${name(best.row.currency)}: one move in the ${name(best.row.currency)} moves them together, so they add up like one bigger trade.`;
}

export interface StopCase {
  /** Positions with a stop loss, valued at the stop. */
  withStop: number;
  /** Positions without a stop loss (loss not capped), counted at today's price (waiting orders: at their order price). */
  withoutStop: { id: string; symbol: string; side: Side; pending?: boolean }[];
  /** Total result at the stops (stopped trades) plus today's result (the others), swap and closing commission included; null when a price is missing. */
  result: number | null;
  /** Equity after that; null when a price is missing. */
  equity: number | null;
  /** The nearer (higher) of the daily and maximum loss floors. */
  floor: number;
  floorKind: "daily" | "max";
  /** Equity left above the floor in that case (negative = the limit would be broken). */
  room: number | null;
  /** Symbols that could not be valued (no price or dollar conversion). */
  unpriced: string[];
}

const specFor = (symbol: string, instruments: Record<string, TradingConditions> | undefined): InstrumentSpec | null => {
  const pair = pairOf(symbol);
  if (!pair) return null;
  return { symbol, ...pair, contractSize: contractFor(symbol, instruments).size } as InstrumentSpec;
};

/** What the account would look like if every stop loss were hit (see the file comment). Null without open positions. */
export function stopCase(
  positions: readonly Pos[],
  quotes: QuoteBook,
  m: Pick<AccountMetrics, "balance" | "dailyLossFloor" | "maxLossFloor">,
  instruments?: Record<string, TradingConditions>,
): StopCase | null {
  if (!positions.length) return null;
  let total = new Decimal(0);
  const unpriced = new Set<string>(), withoutStop: StopCase["withoutStop"] = [];
  let withStop = 0;
  for (const p of positions) {
    const s = specFor(p.symbol, instruments), q = quotes[p.symbol];
    const hasStop = typeof p.stopLoss === "number" && p.stopLoss > 0;
    if (hasStop) withStop++; else withoutStop.push({ id: p.id, symbol: p.symbol, side: p.side, ...(p.pending ? { pending: true } : {}) });
    const exit = hasStop ? p.stopLoss! : p.pending ? p.entryPrice : q ? (p.side === "buy" ? q.bid : q.ask) : null;
    if (!s || exit === null) { unpriced.add(p.symbol); continue; }
    try { total = total.plus(profitUsd(s, p.side, p.lots, p.entryPrice, exit, quotes)); }
    catch { unpriced.add(p.symbol); continue; }
    total = total.plus(p.swap ?? 0);
    const fee = instruments?.[p.symbol]?.commissionPerLotPerSide;
    // Open trades already paid the opening commission; a waiting order pays both sides.
    if (typeof fee === "number" && fee > 0) total = total.minus(new Decimal(fee).times(p.lots).times(p.pending ? 2 : 1));
  }
  const floorKind = m.dailyLossFloor >= m.maxLossFloor ? "daily" : "max";
  const floor = Math.max(m.dailyLossFloor, m.maxLossFloor);
  if (unpriced.size) return { withStop, withoutStop, result: null, equity: null, floor, floorKind, room: null, unpriced: [...unpriced].sort() };
  const result = cash(total), equity = cash(new Decimal(m.balance).plus(total));
  return { withStop, withoutStop, result, equity, floor, floorKind, room: cash(new Decimal(equity).minus(floor)), unpriced: [] };
}

type Waiting = Pick<PendingOrder, "id" | "symbol" | "side" | "lots" | "price" | "stopLoss" | "ocoWith">;

export interface WaitingTrades {
  /** Waiting orders as trades filled at their order price (`pending: true`, no swap yet). */
  trades: Pos[];
  /** Linked (OCO) orders left out because only one of the pair can fill. */
  ocoLeftOut: { id: string; symbol: string; side: Side; keptId: string }[];
}

/**
 * "If waiting orders fill": every waiting order as a trade opened at its
 * order price, for the Exposure tab's optional view (display only).
 *
 * Linked orders ("one cancels the other") can never both fill, so only one
 * of each pair is counted: the one that would lose more at its stop loss
 * (an order without a stop counts as the worse one, its loss is not capped;
 * without a dollar price for either, the bigger volume). Ties keep the
 * order listed first. Expiry is ignored: an order counts until it is gone.
 */
export function waitingAsTrades(orders: readonly Waiting[], quotes: QuoteBook, instruments?: Record<string, TradingConditions>): WaitingTrades {
  const asTrade = (o: Waiting): Pos => ({ id: o.id, symbol: o.symbol, side: o.side, lots: o.lots, entryPrice: o.price, ...(o.stopLoss !== undefined ? { stopLoss: o.stopLoss } : {}), pending: true });
  const lossAtStop = (o: Waiting): number => {
    if (!(typeof o.stopLoss === "number" && o.stopLoss > 0)) return -Infinity;
    const s = specFor(o.symbol, instruments);
    if (!s) return NaN;
    try { return profitUsd(s, o.side, o.lots, o.price, o.stopLoss, quotes); } catch { return NaN; }
  };
  /** True when `a` is worse (loses more at its stop) than `b`. */
  const worse = (a: Waiting, b: Waiting) => {
    const la = lossAtStop(a), lb = lossAtStop(b);
    if (Number.isNaN(la) || Number.isNaN(lb)) return la === -Infinity || (lb !== -Infinity && a.lots > b.lots);
    return la < lb;
  };
  const byId = new Map(orders.map(o => [o.id, o]));
  const done = new Set<string>();
  const trades: Pos[] = [], ocoLeftOut: WaitingTrades["ocoLeftOut"] = [];
  for (const o of orders) {
    if (done.has(o.id)) continue;
    done.add(o.id);
    const partner = o.ocoWith ? byId.get(o.ocoWith) : undefined;
    if (!partner || done.has(partner.id)) { trades.push(asTrade(o)); continue; }
    done.add(partner.id);
    const [kept, left] = worse(partner, o) ? [partner, o] : [o, partner];
    trades.push(asTrade(kept));
    ocoLeftOut.push({ id: left.id, symbol: left.symbol, side: left.side, keptId: kept.id });
  }
  return { trades, ocoLeftOut };
}
