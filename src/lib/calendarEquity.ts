import type { AccountMetrics, AccountState, DayClose } from "@/engine/types";
import type { TradingDayResult } from "@/lib/tradeTiming";
import { sortedDays } from "@/trade-access/daily-statement";

/**
 * Open-trade equity per day for the Trading calendar (FYNX Trade accounts).
 *
 * The trading engine writes one end-of-day record at every daily reset
 * (`state.dayCloses`): balance, equity with the open trades at the last
 * prices, the lowest equity of the day and the trades held through the reset.
 * This turns those records (plus, optionally, today so far from the live
 * snapshot) into calendar days, so the calendar can show how much the
 * account's equity moved each day, open trades included, next to the closed
 * results.
 *
 * Nothing is estimated. The equity change of a day needs the equity it
 * started with:
 * - the previous trading day's closing equity, when that day was recorded
 *   (it is the equity at this day's start: same moment, same prices);
 * - or the day's starting balance, when no trade was opened on any earlier
 *   day (then no trade can have been held into this day, so equity = balance).
 * Otherwise (a missing previous record, or an open trade without a price) the
 * change is null and the calendar leaves that day out of the equity view.
 */

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** When an engine trading day (key = date of the reset that opened it) starts, in ms. */
export const engineDayStart = (key: string, resetHourUtc: number) => Date.parse(`${key}T00:00:00Z`) + resetHourUtc * HOUR_MS;

/**
 * Calendar date (YYYY-MM-DD) an engine trading day mostly falls on, the same
 * rule the calendar uses for closed trades: with the 22:00 UTC reset, the day
 * keyed "2026-11-03" runs 3 Nov 22:00 → 4 Nov 22:00 and shows on 4 Nov.
 */
export function calendarDateOfEngineDay(key: string, resetHourUtc = 22): string {
  const start = engineDayStart(key, resetHourUtc);
  return Number.isFinite(start) ? new Date(start + DAY_MS / 2).toISOString().slice(0, 10) : key;
}

const previousKey = (key: string) => new Date(Date.parse(`${key}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);

export interface CalendarEquityDay {
  /** Calendar date shown on the calendar. */
  date: string;
  /** Engine trading-day key. */
  engineDay: string;
  /** When the trading day started (ISO). */
  start: string;
  startBalance: number;
  /** Balance when the day ended (now, for today). */
  balance: number;
  /** Equity when the day ended (now, for today); null when an open trade had no price. */
  equity: number | null;
  /** Equity the day started with; null when unknown (see the file comment). */
  startEquity: number | null;
  /** equity − startEquity: the day's move, open trades included; null when either is unknown. */
  change: number | null;
  /** equity − balance: result of the trades still open at the day's end; null without equity. */
  openResult: number | null;
  /** Lowest equity the server saw that day; null when not recorded. */
  low: number | null;
  /** Result of the trades closed that day (commission and swap included), from the server. */
  closedResult: number;
  /** Trades closed that day (from the server's record; null for today, where the closed trades are counted by the calendar). */
  trades: number | null;
  /** Trades held through the day's end and their lots (null for today: still running). */
  openPositions: number | null;
  openLots: number | null;
  /** Swap charged (negative) or paid at the day's reset. */
  swap: number;
  /** True for the current, still running trading day. */
  today: boolean;
  /** Recorded after the reset because the trading server was not running then. */
  late: boolean;
}

export interface LiveEquityToday {
  state: Pick<AccountState, "tradingDay" | "dayStartBalance" | "dayLow" | "tradingDays" | "positions">;
  metrics: Pick<AccountMetrics, "balance" | "equity" | "unpriced">;
}

/**
 * Calendar days from the engine's end-of-day records, oldest first. `live`
 * adds today so far (skipped when a record for that day already exists).
 * `tradingDays` are the engine keys on which a trade was opened (state.tradingDays).
 */
export function calendarEquityDays(closes: readonly DayClose[] | undefined, opts: { live?: LiveEquityToday | null; tradingDays?: readonly string[]; resetHourUtc?: number } = {}): CalendarEquityDay[] {
  const reset = opts.resetHourUtc ?? 22;
  const opened = [...(opts.tradingDays ?? opts.live?.state.tradingDays ?? [])].sort();
  const firstOpened = opened[0] ?? null;
  // No trade opened on an earlier day → nothing can have been held into this one.
  const freshStart = (key: string) => firstOpened === null || firstOpened >= key;
  const records = sortedDays(closes).reverse();
  const byKey = new Map(records.map(d => [d.tradingDay, d]));
  const startEquityOf = (key: string, startBalance: number): number | null => {
    const prev = byKey.get(previousKey(key));
    if (prev) return num(prev.closingEquity) ? prev.closingEquity : null;
    return freshStart(key) ? startBalance : null;
  };
  const out: CalendarEquityDay[] = records.map(d => {
    const equity = num(d.closingEquity) ? d.closingEquity : null;
    const startEquity = startEquityOf(d.tradingDay, d.startBalance);
    return {
      date: calendarDateOfEngineDay(d.tradingDay, reset), engineDay: d.tradingDay, start: new Date(engineDayStart(d.tradingDay, reset)).toISOString(),
      startBalance: d.startBalance, balance: d.closingBalance, equity, startEquity,
      change: equity !== null && startEquity !== null ? round2(equity - startEquity) : null,
      openResult: equity !== null ? round2(equity - d.closingBalance) : null,
      low: num(d.lowestEquity) ? d.lowestEquity : null,
      closedResult: d.closedResult, trades: d.trades, openPositions: d.openPositions, openLots: d.openLots, swap: d.swapAtRollover,
      today: false, late: d.late,
    };
  });
  const live = opts.live;
  if (live && live.state.tradingDay && num(live.metrics.balance) && !byKey.has(live.state.tradingDay)) {
    const key = live.state.tradingDay;
    const startBalance = num(live.state.dayStartBalance) ? live.state.dayStartBalance : live.metrics.balance;
    const equity = !live.metrics.unpriced?.length && num(live.metrics.equity) ? live.metrics.equity : null;
    const startEquity = startEquityOf(key, startBalance);
    const lowRaw = live.state.dayLow && live.state.dayLow.tradingDay === key && num(live.state.dayLow.equity) ? live.state.dayLow.equity : null;
    out.push({
      date: calendarDateOfEngineDay(key, reset), engineDay: key, start: new Date(engineDayStart(key, reset)).toISOString(),
      startBalance, balance: live.metrics.balance, equity, startEquity,
      change: equity !== null && startEquity !== null ? round2(equity - startEquity) : null,
      openResult: equity !== null ? round2(equity - live.metrics.balance) : null,
      low: lowRaw === null ? null : equity === null ? lowRaw : Math.min(lowRaw, equity),
      closedResult: round2(live.metrics.balance - startBalance), trades: null,
      openPositions: null, openLots: null, swap: 0, today: true, late: false,
    });
  }
  return out;
}

/**
 * Equity days as calendar results (the shape the calendar draws): the day's
 * equity change as the result. Days without a known change are left out and
 * counted in `unknown`. `closedCount` gives today's closed trades (the server
 * record has none yet).
 */
export function equityCalendarResults(days: readonly CalendarEquityDay[], closedCount?: (date: string) => number): { results: TradingDayResult[]; unknown: number } {
  const results: TradingDayResult[] = [];
  let unknown = 0;
  for (const d of days) {
    if (d.change === null) { unknown++; continue; }
    results.push({ date: d.date, start: d.start, pnl: d.change, count: d.trades ?? closedCount?.(d.date) ?? 0 });
  }
  return { results, unknown };
}
