import type { Trade } from "@/lib/tradingData";

/**
 * "How did you manage your stops?" (dashboard Analytics, account Analysis tab).
 * Compares the stop loss a trade opened with to the one it had when it closed
 * (FYNX Trade records both; other platforms usually record neither). Only
 * trades that carry both values are counted, and nothing is estimated.
 *
 * - Protected: the stop ended at the entry price or beyond it in the trade's
 *   favour (break-even or a locked-in profit), e.g. by a trailing stop.
 * - Tightened: moved toward the entry but still below break-even risk.
 * - Widened: moved further away from the entry, so the trade risked more than planned.
 * - Unchanged: same stop at close as at entry.
 */
export type StopMove = "protected" | "tightened" | "widened" | "unchanged";

export interface StopGroup { key: StopMove; label: string; count: number; pnl: number; wins: number; winRate: number | null }
export interface StopSummary {
  /** Closed trades looked at. */
  total: number;
  /** Trades that recorded a stop at entry and at close (and an entry price). */
  counted: number;
  groups: StopGroup[];
  moved: number;
  /** Protected trades that were closed by their (moved) stop: exits at break-even or better instead of a loss. */
  protectedStopExits: number;
  /** Plain sentence once there is enough to say something; null otherwise. */
  note: string | null;
}

export const STOP_MIN_TRADES = 5;
const LABELS: Record<StopMove, string> = {
  protected: "Moved to break-even or better",
  tightened: "Tightened (less risk, not yet break-even)",
  widened: "Widened (more risk than planned)",
  unchanged: "Not moved",
};

/** How the stop changed between entry and close; null when the record lacks a value. */
export function classifyStop(t: Trade): StopMove | null {
  const d = t.details;
  const entry = d?.entryPrice ?? null, start = d?.stopLossAtEntry ?? null, end = d?.stopLossAtClose ?? null;
  if (entry === null || start === null || end === null || ![entry, start, end].every(Number.isFinite)) return null;
  // Price tolerance: a hair of float noise is not a move.
  const eps = Math.max(Math.abs(entry), 1) * 1e-9;
  if (Math.abs(end - start) <= eps) return "unchanged";
  const dir = t.type === "Buy" ? 1 : -1;
  // Signed distance of the stop below (buy) / above (sell) the entry: positive = money at risk.
  const riskStart = (entry - start) * dir, riskEnd = (entry - end) * dir;
  if (riskEnd <= eps) return "protected";
  return riskEnd < riskStart ? "tightened" : "widened";
}

const money = (n: number) => `${n > 0 ? "+" : n < 0 ? "-" : ""}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function stopSummary(trades: Trade[]): StopSummary {
  const order: StopMove[] = ["protected", "tightened", "widened", "unchanged"];
  const acc = Object.fromEntries(order.map(k => [k, { count: 0, pnl: 0, wins: 0 }])) as Record<StopMove, { count: number; pnl: number; wins: number }>;
  let counted = 0, protectedStopExits = 0;
  for (const t of trades) {
    const kind = classifyStop(t);
    if (!kind) continue;
    counted++;
    acc[kind].count++;
    acc[kind].pnl += t.pnl;
    if (t.result === "Win") acc[kind].wins++;
    if (kind === "protected" && t.closedBy === "Stop loss") protectedStopExits++;
  }
  const groups = order.map(key => ({ key, label: LABELS[key], count: acc[key].count, pnl: Math.round(acc[key].pnl * 100) / 100, wins: acc[key].wins,
    winRate: acc[key].count ? acc[key].wins / acc[key].count * 100 : null }));
  const moved = counted - acc.unchanged.count;
  let note: string | null = null;
  if (counted >= STOP_MIN_TRADES) {
    const share = (n: number) => `${Math.round(n / counted * 100)}%`;
    const parts = [moved
      ? `You moved the stop on ${moved} of ${counted} trades (${share(moved)}).`
      : `You kept the original stop on all ${counted} trades.`];
    if (protectedStopExits) parts.push(`${protectedStopExits} protected trade${protectedStopExits === 1 ? "" : "s"} then closed at the moved stop, at break-even or better instead of the original stop.`);
    if (acc.widened.count) parts.push(`${acc.widened.count} trade${acc.widened.count === 1 ? " was" : "s were"} given a wider stop than planned (result ${money(acc.widened.pnl)}): that risks more than the size was planned for.`);
    note = parts.join(" ");
  }
  return { total: trades.length, counted, groups, moved, protectedStopExits, note };
}

export { money as signedStopMoney };
