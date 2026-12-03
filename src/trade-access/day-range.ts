/**
 * Terminal side of "today's range": the trading server's day range for a pair
 * (GET /v1/status `dayRanges`, src/engine/day-range.ts) extended with the
 * newest live price, turned into what Market Watch and the price bar show.
 * Nothing is guessed: without the server's range there is no range, and
 * without yesterday's close there is no change.
 */

import { dayChange, withLivePrice, type DayRange } from "@/engine/day-range";
import type { GatewayStatus } from "@/engine/gateway";
import type { Quote } from "@/engine/types";
import type { ForexPair } from "./instruments";

export interface DayView {
  low: number;
  high: number;
  /** Where the bid sits between the day's low (0) and high (1); 0.5 when the range is flat. */
  position: number;
  /** Change from yesterday's close, null without it. */
  change: { price: number; pips: number; percent: number } | null;
  /** false when the server started after the day began (range since `since` only). */
  complete: boolean;
  since: number;
  dayStart: number;
  prevClose: number | null;
  /** Range in pips. */
  rangePips: number;
  /** true while the market is closed: this is the last trading day's finished range, not today's. */
  final: boolean;
}

export function pairDay(status: GatewayStatus | null | undefined, pair: Pick<ForexPair, "symbol" | "pipSize">, quote: Pick<Quote, "bid" | "time"> | undefined | null): DayView | null {
  const server: DayRange | undefined = status?.dayRanges?.[pair.symbol];
  if (!server) return null;
  const r = withLivePrice(server, quote ?? undefined);
  if (!r) return null;
  const bid = r.last;
  const c = dayChange(r, bid);
  const span = r.high - r.low;
  return {
    low: r.low, high: r.high, position: span > 0 ? Math.min(1, Math.max(0, (bid - r.low) / span)) : 0.5,
    change: c ? { price: c.change, pips: Math.round((c.change / pair.pipSize) * 10) / 10, percent: c.percent } : null,
    complete: r.complete, since: r.since, dayStart: r.dayStart, prevClose: r.prevClose ?? null,
    rangePips: Math.round((span / pair.pipSize) * 10) / 10,
    final: r.final === true,
  };
}

/** "+0.21%", "−0.05%", "0.00%". */
export function percentLabel(percent: number): string {
  const v = Math.round(percent * 100) / 100;
  if (v === 0) return "0.00%";
  return `${v > 0 ? "+" : "−"}${Math.abs(v).toFixed(2)}%`;
}

/** "+12.4 pips", "−3.0 pips". */
export function pipsLabel(pips: number): string {
  if (pips === 0) return "0.0 pips";
  return `${pips > 0 ? "+" : "−"}${Math.abs(pips).toFixed(1)} pips`;
}

const hm = (ms: number, utc: boolean) => {
  const d = new Date(ms);
  const h = utc ? d.getUTCHours() : d.getHours(), m = utc ? d.getUTCMinutes() : d.getMinutes();
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
};

const WEEKDAY = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** Weekday a market day is named after: the day it closes on (17:00 New York), e.g. the day that opens Thursday evening is "Friday". */
export function tradingDayName(dayStart: number): string {
  return WEEKDAY[new Date(dayStart + 12 * 3_600_000).getUTCDay()];
}

/** The price bar's heading: "Today", "Today since 14:05", or "Last trading day · Friday" while the market is closed. */
export function dayHeading(day: DayView): string {
  if (day.final) return `Last trading day · ${tradingDayName(day.dayStart)}`;
  return day.complete ? "Today" : `Today since ${new Date(day.since).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

/** Plain sentence about what the range covers, for the price bar's tooltip and screen readers. */
export function daySentence(pair: Pick<ForexPair, "symbol" | "digits">, day: DayView, utc = false): string {
  const zone = utc ? " UTC" : "";
  if (day.final) {
    const name = tradingDayName(day.dayStart);
    const cover = day.complete ? "the whole day" : `since ${hm(day.since, utc)}${zone} only (the trading server started after that day began)`;
    const ref = day.change ? ` Change is ${name}'s last bid against the day before's last bid, ${day.prevClose?.toFixed(pair.digits)}.` : " No change is shown because the trading server did not see the day before's last price.";
    return `The market is closed. ${pair.symbol} bid range of the last trading day (${name}, ${cover}), from the trading server's own prices; it is replaced by today's range with the first price after the market reopens.${ref}`;
  }
  const from = day.complete
    ? `since the market day began at ${hm(day.dayStart, utc)}${zone} (17:00 New York)`
    : `since ${hm(day.since, utc)}${zone} only: the trading server started after today's market day began, so the full day's high and low are not known`;
  const change = day.change ? ` Change is against yesterday's last bid, ${day.prevClose?.toFixed(pair.digits)}.` : " No change is shown because the trading server did not see yesterday's last price.";
  return `${pair.symbol} bid range ${from}, from the trading server's own prices.${change}`;
}
