import Decimal from "decimal.js";
import { closingPrice, metrics, profitUsd } from "./core";
import type { AccountMetrics, AccountState, InstrumentSpec, Position, QuoteBook, RuleSet } from "./types";
import type { Snapshot, TradingConditions } from "./venue";

/**
 * Account figures that move with the live price stream between account
 * refreshes (terminal side; nothing here trades or changes an account).
 *
 * The trading server sends the account's figures with every snapshot, valued
 * at the prices it had at that moment. When newer prices arrive on the stream
 * (src/engine/quote-stream.ts), `liveMetrics` values the same open positions
 * at those prices with the engine's own maths (`metrics` / `profitUsd` in
 * core.ts) and the contract size and leverage the server publishes in
 * `GET /v1/status` (`instruments`). The loss floors and profit target come
 * unchanged from the server's snapshot: they do not depend on prices.
 *
 * It never guesses: when any open position's trading conditions are not
 * published, or a price or dollar conversion the server had is missing, or
 * the server itself could not value every position yet, the server's own
 * figures are returned unchanged (`live: false`). The server still checks
 * loss limits and margin on its own prices; these figures are for display.
 */

const cash = (v: Decimal.Value) => new Decimal(v).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();

/** Why the figures are the server's own rather than repriced. */
export type LiveMetricsHold = "no_positions" | "no_newer_price" | "no_conditions" | "server_incomplete" | "missing_price";

export interface LiveMetrics {
  metrics: AccountMetrics;
  /** true when the figures were revalued at prices newer than the snapshot's. */
  live: boolean;
  /** Set when `live` is false: why the server's figures are shown unchanged. */
  hold?: LiveMetricsHold;
}

/** Engine spec fields needed to value a position, from the published trading conditions; null when not published. */
export function valuationSpec(symbol: string, instruments: Record<string, TradingConditions> | undefined): InstrumentSpec | null {
  const c = instruments?.[symbol];
  if (!c || !/^[A-Z]{6}$/.test(symbol)) return null;
  return { symbol, base: symbol.slice(0, 3), quote: symbol.slice(3), contractSize: c.contractSize, leverage: c.leverage } as InstrumentSpec;
}

/**
 * Open profit of one position in USD at the current closing price in `quotes`,
 * swap included, with the server's published contract size; NaN without the
 * conditions, a price or a dollar conversion.
 */
export function livePositionProfit(p: Pick<Position, "symbol" | "side" | "lots" | "entryPrice" | "swap">, quotes: QuoteBook, instruments: Record<string, TradingConditions> | undefined): number {
  const s = valuationSpec(p.symbol, instruments), q = quotes[p.symbol];
  if (!s || !q) return NaN;
  try { return cash(new Decimal(profitUsd(s, p.side, p.lots, p.entryPrice, closingPrice(p.side, q), quotes)).plus(p.swap ?? 0)); } catch { return NaN; }
}

/** True when `live` has a strictly newer price than `base` for at least one of `symbols`. */
function anyNewer(symbols: Iterable<string>, base: QuoteBook, live: QuoteBook): boolean {
  for (const s of symbols) {
    const l = live[s], b = base[s];
    if (l && (!b || l.time > b.time)) return true;
  }
  return false;
}

/**
 * The snapshot's account figures valued at `quotes` (the snapshot's prices
 * merged with newer streamed ones). See the file comment for when the
 * server's figures are kept unchanged.
 */
export function liveMetrics(snapshot: Pick<Snapshot, "state" | "metrics" | "quotes">, quotes: QuoteBook, instruments: Record<string, TradingConditions> | undefined): LiveMetrics {
  const server = snapshot.metrics, { state } = snapshot;
  const keep = (hold: LiveMetricsHold): LiveMetrics => ({ metrics: server, live: false, hold });
  if (!state.positions.length) return keep("no_positions");
  if (server.unpriced?.length || server.marginUnpriced?.length) return keep("server_incomplete");
  const specs: Record<string, InstrumentSpec> = {};
  for (const p of state.positions) {
    const s = valuationSpec(p.symbol, instruments);
    if (!s) return keep("no_conditions");
    specs[p.symbol] = s;
  }
  // Conversion prices count too: a newer EURUSD changes a EURJPY trade's dollar value.
  if (!anyNewer(Object.keys(quotes), snapshot.quotes, quotes)) return keep("no_newer_price");
  // Floors and target are taken from the server below; these rules only feed the price-dependent maths.
  const rules = { dailyLossPercent: 0, maxLossPercent: 0, startingBalance: state.balance, profitTargetPercent: null } as unknown as RuleSet;
  const m = metrics(state as AccountState, { specs, quotes, rules });
  if (m.unpriced?.length || m.marginUnpriced?.length) return keep("missing_price");
  return {
    live: true,
    metrics: {
      ...m,
      dailyLossFloor: server.dailyLossFloor,
      maxLossFloor: server.maxLossFloor,
      profitTargetBalance: server.profitTargetBalance,
      roomToFloor: cash(new Decimal(m.equity).minus(Math.max(server.dailyLossFloor, server.maxLossFloor))),
    },
  };
}
