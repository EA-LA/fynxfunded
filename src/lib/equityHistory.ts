import type { AccountMetrics, AccountState, DayClose } from "@/engine/types";
import { dayLabel, sortedDays } from "@/trade-access/daily-statement";

/**
 * Account balance and equity by trading day for a FYNX Trade account, from
 * the end-of-day records the trading engine writes at each daily reset
 * (`state.dayCloses`) plus, optionally, today so far from the live snapshot.
 *
 * Unlike the closed-trade P/L curve, this includes open trades (equity) and
 * the lowest equity the server saw each day, so the drop from the peak is the
 * one the loss limits are measured on. Nothing is estimated: a day without a
 * recorded equity or low is shown without it and counted in `gaps`.
 */

const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export interface EquityPoint {
  /** Trading-day key (YYYY-MM-DD). */
  day: string;
  label: string;
  /** Balance when the day started. */
  start: number;
  balance: number;
  /** Equity when the day ended (or now, for today); null when not priced. */
  equity: number | null;
  /** Lowest equity the server saw that day; null when not recorded. */
  low: number | null;
  /** Equity level of the closer loss limit (higher of daily and maximum). */
  limit: number;
  dailyLossFloor: number;
  maxLossFloor: number;
  /** Lowest known equity that day (low, else closing equity, else balance). */
  trough: number;
  /** trough minus limit. */
  room: number;
  /** True for the current, still running trading day. */
  today: boolean;
  /** Recorded after the reset because the server was not running then. */
  late: boolean;
}

export interface EquityHistory {
  points: EquityPoint[];
  startBalance: number;
  /** Latest balance (today's when live, else the last day's close); null without points. */
  latestBalance: number | null;
  /** latestBalance minus startBalance. */
  change: number | null;
  /** Highest balance or equity seen at a day's end (or now). */
  peak: { value: number; day: string } | null;
  /** Deepest drop from an earlier (or the same day's) peak to a day's lowest known equity. */
  deepestDrop: { amount: number; percent: number; day: string; fromDay: string } | null;
  /** The day that came closest to a loss limit. */
  closest: { room: number; day: string; limit: "daily" | "maximum" } | null;
  /** Days without a recorded closing equity or lowest equity (figures there use what is known). */
  gaps: number;
  /** Closed (finished) trading days in the list. */
  days: number;
}

export interface LiveToday {
  state: Pick<AccountState, "tradingDay" | "dayLow" | "dayStartBalance">;
  metrics: Pick<AccountMetrics, "balance" | "equity" | "dailyLossFloor" | "maxLossFloor" | "unpriced">;
}

function point(d: DayClose): EquityPoint {
  const limit = Math.max(d.dailyLossFloor, d.maxLossFloor);
  const equity = num(d.closingEquity) ? d.closingEquity : null;
  const low = num(d.lowestEquity) ? d.lowestEquity : null;
  const known = [equity, low].filter(num);
  const trough = known.length ? Math.min(...known) : d.closingBalance;
  return { day: d.tradingDay, label: dayLabel(d.tradingDay), start: d.startBalance, balance: d.closingBalance, equity, low, limit, dailyLossFloor: d.dailyLossFloor, maxLossFloor: d.maxLossFloor, trough, room: round2(trough - limit), today: false, late: d.late };
}

function todayPoint(live: LiveToday): EquityPoint | null {
  const { state, metrics } = live;
  if (!state.tradingDay || !num(metrics.balance)) return null;
  const priced = !metrics.unpriced?.length && num(metrics.equity);
  const equity = priced ? metrics.equity : null;
  const lowRaw = state.dayLow && state.dayLow.tradingDay === state.tradingDay && num(state.dayLow.equity) ? state.dayLow.equity : null;
  const low = lowRaw === null ? null : equity === null ? lowRaw : Math.min(lowRaw, equity);
  const limit = Math.max(metrics.dailyLossFloor, metrics.maxLossFloor);
  const known = [equity, low].filter(num);
  const trough = known.length ? Math.min(...known) : metrics.balance;
  return { day: state.tradingDay, label: "Today so far", start: num(state.dayStartBalance) ? state.dayStartBalance : metrics.balance, balance: metrics.balance, equity, low, limit, dailyLossFloor: metrics.dailyLossFloor, maxLossFloor: metrics.maxLossFloor, trough, room: round2(trough - limit), today: true, late: false };
}

/**
 * Build the history, oldest day first. `live` adds today so far (skipped when
 * a record for that day already exists). `keep` filters days (e.g. a date range).
 */
export function equityHistory(closes: readonly DayClose[] | undefined, startBalance: number, live?: LiveToday | null, keep?: (day: string) => boolean): EquityHistory {
  const recorded = sortedDays(closes).reverse().map(point);
  const today = live ? todayPoint(live) : null;
  const all = today && !recorded.some(p => p.day === today.day) ? [...recorded, today] : recorded;
  const points = keep ? all.filter(p => keep(p.day)) : all;

  let peak: EquityHistory["peak"] = null, deepest: EquityHistory["deepestDrop"] = null, closest: EquityHistory["closest"] = null, gaps = 0;
  // The first day's starting balance is the first peak (the account's start when the list begins there).
  let running: { value: number; day: string } | null = points[0] ? { value: points[0].start, day: points[0].day } : null;
  for (const p of points) {
    if (p.equity === null || p.low === null) gaps++;
    const drop = running ? round2(running.value - p.trough) : 0;
    if (running && drop > 0 && (!deepest || drop > deepest.amount)) deepest = { amount: round2(drop), percent: startBalance > 0 ? round2((drop / startBalance) * 100) : 0, day: p.day, fromDay: running.day };
    if (!closest || p.room < closest.room) closest = { room: p.room, day: p.day, limit: p.dailyLossFloor >= p.maxLossFloor ? "daily" : "maximum" };
    const high = Math.max(p.balance, p.equity ?? -Infinity);
    if (!running || high > running.value) running = { value: high, day: p.day };
    if (!peak || high > peak.value) peak = { value: round2(high), day: p.day };
  }
  const last = points.at(-1);
  const latestBalance = last ? last.balance : null;
  return {
    points, startBalance, latestBalance,
    change: latestBalance === null ? null : round2(latestBalance - startBalance),
    peak, deepestDrop: deepest, closest, gaps,
    days: points.filter(p => !p.today).length,
  };
}

/** Rows for a chart: undefined instead of null so the chart leaves a gap. */
export const chartRows = (h: EquityHistory) => h.points.map(p => ({ label: p.label, day: p.day, balance: p.balance, equity: p.equity ?? undefined, low: p.low ?? undefined, limit: p.limit }));
