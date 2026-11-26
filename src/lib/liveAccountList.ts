import type { Snapshot } from "@/engine/venue";
import { liveAccountSummary } from "@/trade-access/live-account";

/** At most this many FYNX Trade accounts are read live on My Accounts (keeps the engine's request limits far away). */
export const MAX_LIVE_ACCOUNTS = 10;
/** My Accounts refreshes live figures this often while the page is visible. */
export const LIVE_LIST_POLL_MS = 30_000;

export interface LiveListRow {
  status: string;
  statusLabel: string;
  balance: number;
  /** null while an open trade has no price yet (never guessed). */
  equity: number | null;
  /** Open profit/loss; null while prices are missing; 0 with no open trades. */
  openProfit: number | null;
  /** Closed result since the purchased starting balance; null without one. */
  sinceStart: number | null;
  openTrades: number;
  pending: number;
  /** The nearer loss limit and the dollars left above it; null while equity is unknown. */
  closer: { limit: "daily" | "maximum"; left: number; usedPercent: number | null } | null;
  /** "bad" once a limit is reached, "warn" at 75 %+ of an allowance used. */
  tone: "good" | "neutral" | "warn" | "bad";
}

/** One account's live line on My Accounts, from one engine snapshot. */
export function liveListRow(snap: Snapshot, startingBalance?: number | null): LiveListRow {
  const s = liveAccountSummary(snap, startingBalance);
  const known = s.gaps.equityKnown;
  const start = typeof startingBalance === "number" && Number.isFinite(startingBalance) && startingBalance > 0 ? startingBalance : null;
  const r = s.closerLimit === "daily" ? s.dailyLoss : s.maxLoss;
  const closer = known ? { limit: s.closerLimit, left: r.room, usedPercent: r.usedPercent } : null;
  const tone: LiveListRow["tone"] = s.status === "breached" ? "bad"
    : s.status === "passed" ? "good"
    : closer && closer.usedPercent !== null && closer.usedPercent >= 75 ? "warn" : "neutral";
  return {
    status: s.status,
    statusLabel: s.statusLabel,
    balance: s.balance,
    equity: known ? s.equity : null,
    openProfit: !s.positions.length ? 0 : known ? s.floatingProfit : null,
    sinceStart: start === null ? null : Math.round((s.balance - start) * 100) / 100,
    openTrades: s.positions.length,
    pending: s.pendingOrders,
    closer,
    tone,
  };
}

export interface LiveListTotals {
  accounts: number;
  balance: number;
  /** null when any account's equity is still unknown, so the total is never partial. */
  equity: number | null;
  openProfit: number | null;
  openTrades: number;
  /** Accounts at 75 %+ of a loss allowance or with a limit reached. */
  attention: number;
}

export function liveListTotals(rows: LiveListRow[]): LiveListTotals {
  const sum = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) * 100) / 100;
  const allKnown = rows.every(r => r.equity !== null);
  return {
    accounts: rows.length,
    balance: sum(rows.map(r => r.balance)),
    equity: allKnown ? sum(rows.map(r => r.equity as number)) : null,
    openProfit: rows.every(r => r.openProfit !== null) ? sum(rows.map(r => r.openProfit as number)) : null,
    openTrades: rows.reduce((a, r) => a + r.openTrades, 0),
    attention: rows.filter(r => r.tone === "warn" || r.tone === "bad").length,
  };
}
