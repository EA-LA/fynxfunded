/**
 * FYNX trading engine: the day's price range per symbol ("today's high, low
 * and change"), from the prices the server itself received.
 *
 * Pure apart from what it is fed: no clock, no I/O. `LocalVenue` feeds it
 * every stored quote (spread markup included, so it matches what the terminal
 * shows and what orders fill at) and `/v1/status` publishes `dayRanges`.
 *
 * The market day is the forex day: it starts at 17:00 New York time (22:00
 * UTC in US winter, 21:00 UTC in US summer), the same moment the forex week
 * opens and closes in `hours.ts`. Ranges are on the bid, like most terminals.
 *
 * Honest by design: nothing is guessed. The server only knows what it saw
 * since it started, so a range is marked `complete: false` when the server
 * started after the day began, and `prevClose` (yesterday's last bid, the
 * reference for "change") is only given when the server saw the previous day.
 *
 * While a market is closed (weekend, holiday) the last trading day's finished
 * range stays on show, marked `final: true`, until the new day's first price;
 * prices a provider sends while the market is closed never start a new day
 * (LocalVenue only feeds prices inside the symbol's trading hours).
 */

import { zoneOffsetMinutes } from "./hours";
import type { Quote } from "./types";

const HOUR = 3_600_000, DAY = 24 * HOUR;
/** The forex day starts at 17:00 New York time. */
export const DAY_START_HOUR_NEW_YORK = 17;

/** Start (UTC ms) of the forex day this instant belongs to: the latest 17:00 New York time at or before it. */
export function marketDayStart(utc: number): number {
  const off = (t: number) => zoneOffsetMinutes("America/New_York", t) * 60_000;
  const toUtc = (local: number) => local - off(local - off(local));
  const local = utc + off(utc);
  const localStart = Math.floor((local - DAY_START_HOUR_NEW_YORK * HOUR) / DAY) * DAY + DAY_START_HOUR_NEW_YORK * HOUR;
  const start = toUtc(localStart);
  if (start > utc) return toUtc(localStart - DAY);
  const next = toUtc(localStart + DAY);
  return next <= utc ? next : start;
}

/** Start of the forex day after the one that starts at `dayStart` (23, 24 or 25 hours later around daylight saving). */
export function nextMarketDayStart(dayStart: number): number {
  return marketDayStart(dayStart + DAY + HOUR);
}

export interface DayRange {
  /** Start of the market day (UTC ms, 17:00 New York). */
  dayStart: number;
  /** First bid the server received this day. */
  open: number;
  high: number;
  low: number;
  /** Latest bid. */
  last: number;
  highAt: number;
  lowAt: number;
  /** Time of the first price of the day the server received. */
  since: number;
  /** true when the server was running for the whole day so far, so high and low cover the full day. */
  complete: boolean;
  /** Yesterday's (the previous trading day's) last bid; only when the server saw that day. */
  prevClose?: number;
  /**
   * true when the market is closed now (weekend, holiday) and this is the last
   * trading day's finished range, kept on show until the market reopens.
   * Missing = the current market day.
   */
  final?: true;
}

/** A finished day is shown while the market is closed for at most this long after it began (long holiday closures included). */
export const MAX_FINAL_AGE_MS = 6 * DAY;

interface Entry { range: DayRange }

/** Tracks the day's range per symbol from the quotes it is given. */
export class DayRangeBook {
  private entries = new Map<string, Entry>();
  /** @param startedAt When the server started watching prices (UTC ms). */
  constructor(private startedAt: number) {}

  /** Adds one price. Prices older than the symbol's current day, or not finite, are ignored. */
  update(q: Quote): void {
    if (!Number.isFinite(q.bid) || q.bid <= 0 || !Number.isFinite(q.time) || q.time <= 0) return;
    const start = marketDayStart(q.time);
    const e = this.entries.get(q.symbol);
    if (e && start < e.range.dayStart) return;
    if (e && start === e.range.dayStart) {
      const r = e.range;
      if (q.bid > r.high) { r.high = q.bid; r.highAt = q.time; }
      if (q.bid < r.low) { r.low = q.bid; r.lowAt = q.time; }
      if (q.time >= r.since) r.last = q.bid;
      return;
    }
    // A new day: yesterday's last bid becomes the reference, if the server saw yesterday.
    const prevClose = e ? e.range.last : undefined;
    this.entries.set(q.symbol, {
      range: {
        dayStart: start, open: q.bid, high: q.bid, low: q.bid, last: q.bid, highAt: q.time, lowAt: q.time, since: q.time,
        complete: this.startedAt <= start, ...(prevClose !== undefined ? { prevClose } : {}),
      },
    });
  }

  /**
   * The ranges of the market day `now` belongs to, per symbol (or the given
   * ones). A symbol with no price yet today is left out, so a stale range from
   * an earlier day is never shown as today's.
   *
   * With `isClosed`: while a symbol's market is closed (weekend, holiday) its
   * last trading day's range is kept, marked `final: true`, until the first
   * price of the new day (at most `MAX_FINAL_AGE_MS` after that day began).
   * While the market is open an earlier day is never shown.
   */
  ranges(now: number, symbols?: string[], isClosed?: (symbol: string) => boolean): Record<string, DayRange> {
    const start = marketDayStart(now), out: Record<string, DayRange> = {};
    for (const [symbol, e] of this.entries) {
      if (symbols && !symbols.includes(symbol)) continue;
      const r = { ...e.range };
      if (r.dayStart === start) out[symbol] = r;
      else if (r.dayStart < start && now - r.dayStart <= MAX_FINAL_AGE_MS && isClosed?.(symbol)) out[symbol] = { ...r, final: true };
    }
    return out;
  }
}

/** Change of a bid from yesterday's close, in price and percent; null without a reference. */
export function dayChange(range: Pick<DayRange, "prevClose">, bid: number): { change: number; percent: number } | null {
  const ref = range.prevClose;
  if (ref === undefined || !Number.isFinite(ref) || ref <= 0 || !Number.isFinite(bid)) return null;
  return { change: bid - ref, percent: ((bid - ref) / ref) * 100 };
}

/**
 * The server's range extended with a newer live price (the terminal's stream
 * between status refreshes). A price from a later day than the range returns
 * null (the server's next status brings the new day), never a mixed range.
 */
export function withLivePrice(range: DayRange, q: Pick<Quote, "bid" | "time"> | undefined): DayRange | null {
  if (!q || !Number.isFinite(q.bid) || q.bid <= 0 || !Number.isFinite(q.time)) return range;
  // A finished day (market closed) is never extended; a price of a new day means the market reopened.
  // A finished day (market closed) is never changed by live prices: the server's next status brings the new day once the market reopens.
  if (range.final) return range;
  if (q.time < range.dayStart) return range;
  if (q.time >= nextMarketDayStart(range.dayStart)) return null;
  if (q.time < range.since) return range;
  const r = { ...range, last: q.bid };
  if (q.bid > r.high) { r.high = q.bid; r.highAt = q.time; }
  if (q.bid < r.low) { r.low = q.bid; r.lowAt = q.time; }
  return r;
}

/** Keeps only well-formed day ranges from a server answer; anything else is dropped. */
export function parseDayRanges(raw: unknown): Record<string, DayRange> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, DayRange> = {};
  const pos = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
  for (const [symbol, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Z]{6}$/.test(symbol) || typeof v !== "object" || v === null || Array.isArray(v)) continue;
    const r = v as Record<string, unknown>;
    if (![r.dayStart, r.open, r.high, r.low, r.last, r.highAt, r.lowAt, r.since].every(pos)) continue;
    const d = r as unknown as DayRange;
    if (typeof r.complete !== "boolean") continue;
    if (d.low > d.high || d.open < d.low || d.open > d.high || d.last < d.low || d.last > d.high) continue;
    if (d.since < d.dayStart || d.since - d.dayStart > DAY + HOUR || d.highAt < d.since || d.lowAt < d.since) continue;
    if (r.prevClose !== undefined && !pos(r.prevClose)) continue;
    if (r.final !== undefined && r.final !== true) continue;
    out[symbol] = { dayStart: d.dayStart, open: d.open, high: d.high, low: d.low, last: d.last, highAt: d.highAt, lowAt: d.lowAt, since: d.since, complete: d.complete, ...(r.prevClose !== undefined ? { prevClose: r.prevClose as number } : {}), ...(r.final === true ? { final: true as const } : {}) };
  }
  return Object.keys(out).length ? out : undefined;
}
