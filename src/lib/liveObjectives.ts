import type { Snapshot } from "@/engine/venue";
import { liveAccountSummary, type LossRoom } from "@/trade-access/live-account";

/**
 * Dashboard Objectives: the purchased objectives answered live from the FYNX
 * Trade engine (one account snapshot). Nothing is estimated: when the engine
 * did not send a figure (no target report, no price for an open trade) the
 * row says it is waiting instead of showing a number.
 */

export type ObjectiveId = "target" | "daily" | "maximum" | "days" | "consistency";
/**
 * met: the objective is reached. progress: not reached yet / inside the limit.
 * close: 75 % or more of a loss allowance used. broken: a loss limit was reached.
 * waiting: the engine has not sent what is needed. none: the plan has no such rule.
 */
export type ObjectiveState = "met" | "progress" | "close" | "broken" | "waiting" | "none";

export interface LiveObjective {
  id: ObjectiveId;
  label: string;
  /** Glossary term for the "?" button. */
  term: string;
  kind: "target" | "limit";
  state: ObjectiveState;
  /** Main figure, e.g. "$420.00 of $800.00". */
  value: string;
  /** One plain sentence under it. */
  detail: string;
  /** Bar fill 0–100 (target: share reached; limit: share of the allowance used); null = no bar. */
  percent: number | null;
}

export interface LiveObjectives {
  rows: LiveObjective[];
  /** Objectives that apply to this plan (not "none") and how many are met; loss limits count as met while not broken. */
  applicable: number;
  met: number;
  headline: string;
  tone: "good" | "neutral" | "warn" | "bad";
  /** The engine's own list of what is still missing for the target ("" items removed). */
  missing: string[];
}

const usd = (n: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(n);
const clamp = (n: number) => Math.max(0, Math.min(100, n));
const round1 = (n: number) => Math.round(n * 10) / 10;
const pctOf = (part: number, whole: number | null) => (whole && whole > 0 ? ` (${round1((part / whole) * 100)}% of the account)` : "");

function lossRow(id: "daily" | "maximum", r: LossRoom, opts: { equityKnown: boolean; breached: boolean; hit: boolean }): LiveObjective {
  const label = id === "daily" ? "Daily loss limit" : "Maximum loss";
  const term = id === "daily" ? "daily-loss-limit" : "maximum-loss";
  const base = { id, label, term, kind: "limit" as const };
  if (opts.breached && opts.hit) return { ...base, state: "broken", value: "Limit reached", detail: `Equity reached ${usd(r.floor)}, so the account was closed.`, percent: 100 };
  if (!opts.equityKnown) return { ...base, state: "waiting", value: "Waiting for prices", detail: `The account closes if equity reaches ${usd(r.floor)}. The room left is shown once every open trade has a price.`, percent: null };
  const used = r.allowance === null ? null : Math.max(0, r.allowance - r.room);
  const value = r.allowance === null ? `${usd(r.room)} left` : `${usd(used!)} used of ${usd(r.allowance)}`;
  const when = id === "daily" ? " today" : "";
  const detail = r.room <= 0
    ? `Equity is at ${usd(r.floor)}, the level where the account closes.`
    : `${usd(r.room)} left${when} before equity reaches ${usd(r.floor)}, where the account closes.`;
  const state: ObjectiveState = r.room <= 0 ? "broken" : r.usedPercent !== null && r.usedPercent >= 75 ? "close" : "progress";
  return { ...base, state, value, detail, percent: r.usedPercent === null ? null : clamp(r.usedPercent) };
}

export function liveObjectives(snap: Snapshot, startingBalance?: number | null): LiveObjectives {
  const s = liveAccountSummary(snap, startingBalance);
  const report = snap.report;
  const start = typeof startingBalance === "number" && Number.isFinite(startingBalance) && startingBalance > 0 ? startingBalance : null;
  const breached = s.status === "breached";
  const rows: LiveObjective[] = [];

  // Profit target (closed profit, the engine's own figure).
  const target = { id: "target" as const, label: "Profit target", term: "profit-target", kind: "target" as const };
  if (!report) rows.push({ ...target, state: "waiting", value: "Not sent yet", detail: "The trading server has not sent target progress for this account.", percent: null });
  else if (report.targetProfit === null) rows.push({ ...target, state: "none", value: "No target", detail: "Funded accounts have no profit target. The loss limits still apply.", percent: null });
  else rows.push({
    ...target,
    state: report.targetMet ? "met" : "progress",
    value: `${usd(report.profit)} of ${usd(report.targetProfit)}`,
    detail: report.targetMet
      ? `Target reached with closed trades${pctOf(report.profit, start)}.`
      : `${usd(report.profitToGo ?? Math.max(0, report.targetProfit - report.profit))} to go. Only closed trades count; open profit counts once the trade is closed.`,
    percent: report.targetProfit > 0 ? clamp((report.profit / report.targetProfit) * 100) : 0,
  });

  // Loss limits from the engine's own floors.
  const hitLimit = breached ? whichBreach(snap) ?? s.closerLimit : null;
  rows.push(lossRow("daily", s.dailyLoss, { equityKnown: s.gaps.equityKnown, breached, hit: hitLimit === "daily" }));
  rows.push(lossRow("maximum", s.maxLoss, { equityKnown: s.gaps.equityKnown, breached, hit: hitLimit === "maximum" }));

  // Minimum trading days.
  const days = { id: "days" as const, label: "Minimum trading days", term: "minimum-trading-days", kind: "target" as const };
  if (!report) rows.push({ ...days, state: "waiting", value: `${snap.state.tradingDays.length} so far`, detail: "The minimum for this plan is shown once the trading server sends target progress.", percent: null });
  else if (report.minTradingDays <= 0) rows.push({ ...days, state: "none", value: `${report.tradingDays} days`, detail: "This plan has no minimum number of trading days.", percent: null });
  else rows.push({
    ...days,
    state: report.daysMet ? "met" : "progress",
    value: `${report.tradingDays} of ${report.minTradingDays}`,
    detail: report.daysMet ? "Enough trading days (a day counts when a trade was opened, 22:00–22:00 UTC)." : `${report.minTradingDays - report.tradingDays} more trading day${report.minTradingDays - report.tradingDays === 1 ? "" : "s"} needed. A day counts when a trade is opened (22:00–22:00 UTC).`,
    percent: clamp((report.tradingDays / report.minTradingDays) * 100),
  });

  // Best-day (consistency) rule.
  const cons = { id: "consistency" as const, label: "Best-day rule", term: "consistency-rule", kind: "target" as const };
  if (!report) rows.push({ ...cons, state: "waiting", value: "Not sent yet", detail: "Shown once the trading server sends target progress.", percent: null });
  else if (report.consistencyLimit === null) rows.push({ ...cons, state: "none", value: "No rule", detail: "This plan has no best-day rule.", percent: null });
  else if (report.bestDayShare === null || !report.bestDay) rows.push({ ...cons, state: "waiting", value: `Limit ${report.consistencyLimit}%`, detail: `Your best trading day may be at most ${report.consistencyLimit}% of total profit. It is measured once the total profit is above zero.`, percent: null });
  else rows.push({
    ...cons,
    state: report.consistencyMet ? "met" : "progress",
    value: `${round1(report.bestDayShare)}% (limit ${report.consistencyLimit}%)`,
    detail: report.consistencyMet
      ? `Best day ${usd(report.bestDay.profit)} on ${report.bestDay.day} fits the rule.`
      : `Best day ${usd(report.bestDay.profit)} on ${report.bestDay.day} is too large a share.${report.profitForConsistency !== null ? ` It fits once total profit reaches ${usd(report.profitForConsistency)}.` : ""}`,
    percent: clamp((report.bestDayShare / report.consistencyLimit) * 100),
  });

  const counted = rows.filter(r => r.state !== "none");
  const met = counted.filter(r => r.state === "met" || (r.kind === "limit" && (r.state === "progress" || r.state === "close"))).length;
  const missing = (report?.missing ?? []).filter(Boolean);
  let headline: string, tone: LiveObjectives["tone"];
  if (breached) { headline = "A loss limit was reached and the account is closed."; tone = "bad"; }
  else if (s.status === "disabled") { headline = "This account is disabled on FYNX Trade."; tone = "bad"; }
  else if (report?.ready || s.status === "passed") { headline = "Every objective is met. The result goes to the official review; it is not a pass until confirmed."; tone = "good"; }
  else if (rows.some(r => r.state === "close")) { headline = `${met} of ${counted.length} objectives met. Careful: a loss limit is close.`; tone = "warn"; }
  else { headline = `${met} of ${counted.length} objectives met.`; tone = "neutral"; }
  return { rows, applicable: counted.length, met, headline, tone, missing };
}

/** Which limit closed a breached account, from the newest deal's close reason (null when the history doesn't say). */
function whichBreach(snap: Snapshot): "daily" | "maximum" | null {
  const deals = snap.state.history;
  for (let i = deals.length - 1; i >= 0; i--) {
    const r = deals[i].reason;
    if (r === "daily_loss_limit") return "daily";
    if (r === "maximum_loss_limit") return "maximum";
  }
  return null;
}
