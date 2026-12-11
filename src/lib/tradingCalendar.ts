import type { Trade } from "@/lib/tradingData";
import { pnlByTradingDay, type TradingDayResult } from "@/lib/tradeTiming";
import { previousReset } from "@/lib/tradingDayClock";

/**
 * Month calendar of closed results per trading day (dashboard Analytics and
 * the account Analysis tab). A trading day runs 22:00–22:00 UTC, the window
 * of the daily loss limit, and is shown on the calendar date it mostly falls
 * on (a trade closed Monday 23:00 UTC counts on Tuesday). Nothing is
 * estimated: each figure is the sum of the recorded closed trades.
 */

const round2 = (n: number) => Math.round(n * 100) / 100;
const DAY_MS = 86_400_000;

/** "YYYY-MM" month key. */
export type MonthKey = string;

export interface CalendarCell {
  /** YYYY-MM-DD. */
  date: string;
  /** False for the leading/trailing days of the neighbouring months. */
  inMonth: boolean;
  /** 0 = Monday … 6 = Sunday. */
  weekday: number;
  /** Closed result that trading day; null when no trade closed. */
  day: TradingDayResult | null;
}

export interface CalendarWeek {
  cells: CalendarCell[];
  /** Totals of this month's days in the row only. */
  pnl: number;
  trades: number;
  tradingDays: number;
}

export interface CalendarMonthSummary {
  net: number;
  trades: number;
  tradingDays: number;
  greenDays: number;
  redDays: number;
  flatDays: number;
  best: TradingDayResult | null;
  worst: TradingDayResult | null;
  /** Share of trading days that closed above zero, one decimal; null without days. */
  greenShare: number | null;
}

export interface CalendarMonth {
  month: MonthKey;
  weeks: CalendarWeek[];
  summary: CalendarMonthSummary;
}

export const monthKey = (date: string): MonthKey => date.slice(0, 7);

const parseMonth = (m: MonthKey): { y: number; mo: number } | null => {
  const match = /^(\d{4})-(\d{2})$/.exec(m);
  if (!match) return null;
  const y = Number(match[1]), mo = Number(match[2]);
  return mo >= 1 && mo <= 12 ? { y, mo } : null;
};

/** Next/previous month key. */
export function shiftMonth(m: MonthKey, by: number): MonthKey {
  const p = parseMonth(m);
  if (!p) return m;
  const d = new Date(Date.UTC(p.y, p.mo - 1 + by, 1));
  return d.toISOString().slice(0, 7);
}

/** Months from the first to the last month with a closed trade, oldest first (gaps included). */
export function tradedMonths(days: TradingDayResult[]): MonthKey[] {
  if (!days.length) return [];
  const sorted = days.map(d => monthKey(d.date)).sort();
  const out: MonthKey[] = [];
  for (let m = sorted[0]; m <= sorted[sorted.length - 1]; m = shiftMonth(m, 1)) out.push(m);
  return out;
}

/** Plain month title, e.g. "December 2026". */
export function monthTitle(m: MonthKey, locale?: string): string {
  const p = parseMonth(m);
  if (!p) return m;
  return new Date(Date.UTC(p.y, p.mo - 1, 1)).toLocaleDateString(locale ?? "en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

export function summarizeMonth(days: TradingDayResult[]): CalendarMonthSummary {
  let best: TradingDayResult | null = null, worst: TradingDayResult | null = null;
  for (const d of days) {
    if (d.pnl > 0 && (!best || d.pnl > best.pnl)) best = d;
    if (d.pnl < 0 && (!worst || d.pnl < worst.pnl)) worst = d;
  }
  const green = days.filter(d => d.pnl > 0).length;
  return {
    net: round2(days.reduce((s, d) => s + d.pnl, 0)),
    trades: days.reduce((s, d) => s + d.count, 0),
    tradingDays: days.length,
    greenDays: green,
    redDays: days.filter(d => d.pnl < 0).length,
    flatDays: days.filter(d => d.pnl === 0).length,
    best,
    worst,
    greenShare: days.length ? Math.round((green / days.length) * 1000) / 10 : null,
  };
}

/** Weeks (Monday first) covering the month, with each trading day's result. */
export function buildCalendarMonth(days: TradingDayResult[], month: MonthKey): CalendarMonth {
  const p = parseMonth(month);
  if (!p) return { month, weeks: [], summary: summarizeMonth([]) };
  const byDate = new Map(days.map(d => [d.date, d]));
  const first = Date.UTC(p.y, p.mo - 1, 1);
  const last = Date.UTC(p.y, p.mo, 0);
  const lead = (new Date(first).getUTCDay() + 6) % 7;
  const weeks: CalendarWeek[] = [];
  for (let start = first - lead * DAY_MS; start <= last; start += 7 * DAY_MS) {
    const cells: CalendarCell[] = [];
    for (let i = 0; i < 7; i++) {
      const date = new Date(start + i * DAY_MS).toISOString().slice(0, 10);
      const inMonth = monthKey(date) === month;
      cells.push({ date, inMonth, weekday: i, day: inMonth ? byDate.get(date) ?? null : null });
    }
    const traded = cells.filter(c => c.day).map(c => c.day!);
    weeks.push({ cells, pnl: round2(traded.reduce((s, d) => s + d.pnl, 0)), trades: traded.reduce((s, d) => s + d.count, 0), tradingDays: traded.length });
  }
  return { month, weeks, summary: summarizeMonth(days.filter(d => monthKey(d.date) === month)) };
}

/** Calendar date (YYYY-MM-DD) of the 22:00 UTC trading day a moment belongs to. */
export function tradingDate(ms: number): string {
  return new Date(previousReset(new Date(ms)).getTime() + DAY_MS).toISOString().slice(0, 10);
}

/** Closed trades of one trading day, in closing order. */
export function tradesOnTradingDay(trades: Trade[], date: string): Trade[] {
  return trades
    .filter(t => { const ms = Date.parse(t.closeTime); return Number.isFinite(ms) && tradingDate(ms) === date; })
    .sort((a, b) => Date.parse(a.closeTime) - Date.parse(b.closeTime));
}

/** Everything the calendar card needs, from the closed trades. */
export function tradingCalendar(trades: Trade[]) {
  const days = pnlByTradingDay(trades);
  const months = tradedMonths(days);
  return { days, months, latest: months[months.length - 1] ?? null };
}

/** Short money for small calendar cells: "+$8.50", "+$85", "-$1.2k", "+$12.5k". Exact figures are in the day panel. */
export function compactMoney(v: number): string {
  const sign = v > 0 ? "+" : v < 0 ? "-" : "";
  const a = Math.abs(v);
  if (a >= 1_000_000) return `${sign}$${(a / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
  if (a >= 1000) return `${sign}$${(a / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  if (a >= 10) return `${sign}$${Math.round(a)}`;
  return `${sign}$${a.toFixed(2)}`;
}
