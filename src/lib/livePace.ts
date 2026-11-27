import type { TargetReport } from "@/engine/types";

/**
 * "Your pace from here" on the dashboard's live objectives: the risk
 * planner's steady-pace arithmetic, but started from the account's REAL
 * progress as the FYNX Trade engine reports it (closed profit, trading days,
 * best day). Plain arithmetic on the engine's own figures; it never predicts
 * results. Returns null when the engine sent nothing to pace against.
 */

const round2 = (n: number) => Math.round(n * 100) / 100;
// Guards ceil() against binary rounding (e.g. 0.3 / 0.1 = 2.9999…).
const safeCeil = (n: number) => Math.ceil(n - 1e-9);

/** Most trading days the pace can be spread over (same bound as the risk planner's share link). */
export const MAX_PACE_DAYS = 250;

export type PaceReason = "minimum-days" | "best-day" | "one-day";

export interface LivePace {
  /** "pace": profit still needed. "days-only": profit done, only trading days missing. "done": nothing left to pace. */
  kind: "pace" | "days-only" | "done";
  /** Closed profit so far (engine figure). */
  profit: number;
  /** Total closed profit the phase has to end at: the target, raised when the best day needs more for the best-day rule. */
  goal: number;
  /** True when the best-day rule raised the goal above the target. */
  raisedByBestDay: boolean;
  /** Profit still needed to reach the goal (0 when reached). */
  toGo: number;
  tradingDays: number;
  /** Trading days still needed for the minimum (0 when met). */
  daysLeftForMinimum: number;
  /** Largest single future day that keeps the best day within the rule if the phase ends at the goal; null without the rule. */
  dayCap: number | null;
  /** Fewest more trading days that fit both the minimum days and the best-day rule; 0 when nothing is left. */
  fewestDays: number;
  /** What sets the fewest days. */
  reason: PaceReason;
  /** Trading days the pace is spread over (the request, raised to fewestDays, at most MAX_PACE_DAYS). */
  days: number;
  /** The request was below the fewest days and was raised. */
  raised: boolean;
  /** Closed profit needed per trading day over `days`. */
  perDay: number;
  /** perDay as a share of the daily loss allowance; null without an allowance. */
  perDayOfDailyAllowance: number | null;
  /** Average closed result per trading day so far; null before the first trading day. */
  averageSoFar: number | null;
  /** More trading days at the average so far (raised to the minimum days); null when the average is not positive. */
  daysAtAverage: number | null;
}

export interface LivePaceOptions {
  /** Trading days the trader wants to spread the rest over; defaults to the fewest that fit. */
  plannedDays?: number;
  /** Today's daily loss allowance in dollars, to put the pace in proportion. */
  dailyAllowance?: number | null;
}

export function livePace(report: TargetReport | undefined | null, options: LivePaceOptions = {}): LivePace | null {
  if (!report || report.targetProfit === null || !Number.isFinite(report.targetProfit)) return null;
  const profit = round2(report.profit);
  const tradingDays = Math.max(0, Math.trunc(report.tradingDays));
  const daysLeftForMinimum = Math.max(0, Math.trunc(report.minTradingDays) - tradingDays);
  const limit = report.consistencyLimit !== null && report.consistencyLimit > 0 ? report.consistencyLimit : null;

  const consistencyGoal = limit !== null && !report.consistencyMet && report.profitForConsistency !== null ? report.profitForConsistency : 0;
  const goal = round2(Math.max(report.targetProfit, consistencyGoal));
  const raisedByBestDay = goal > report.targetProfit;
  const toGo = round2(Math.max(0, goal - profit));
  const dayCap = limit === null ? null : round2((goal * limit) / 100);

  const averageSoFar = tradingDays > 0 ? round2(profit / tradingDays) : null;
  const allowance = typeof options.dailyAllowance === "number" && options.dailyAllowance > 0 ? options.dailyAllowance : null;

  let kind: LivePace["kind"];
  let fewestDays: number;
  let reason: PaceReason;
  if (toGo > 0) {
    kind = "pace";
    const forBestDay = dayCap !== null && dayCap > 0 ? safeCeil(toGo / dayCap) : 1;
    fewestDays = Math.max(1, daysLeftForMinimum, forBestDay);
    reason = forBestDay > 1 && forBestDay >= daysLeftForMinimum ? "best-day" : daysLeftForMinimum > 1 ? "minimum-days" : "one-day";
  } else if (daysLeftForMinimum > 0) {
    kind = "days-only"; fewestDays = daysLeftForMinimum; reason = "minimum-days";
  } else {
    kind = "done"; fewestDays = 0; reason = "one-day";
  }
  fewestDays = Math.min(fewestDays, MAX_PACE_DAYS);

  const requested = options.plannedDays !== undefined && Number.isFinite(options.plannedDays) ? Math.trunc(options.plannedDays) : fewestDays;
  const days = kind === "done" ? 0 : Math.min(MAX_PACE_DAYS, Math.max(requested, fewestDays));
  const perDay = kind === "pace" && days > 0 ? round2(toGo / days) : 0;

  return {
    kind, profit, goal, raisedByBestDay, toGo, tradingDays, daysLeftForMinimum, dayCap,
    fewestDays, reason, days, raised: kind !== "done" && requested < fewestDays && options.plannedDays !== undefined, perDay,
    perDayOfDailyAllowance: allowance === null || kind !== "pace" ? null : Math.round((perDay / allowance) * 1000) / 10,
    averageSoFar,
    daysAtAverage: kind === "pace" && averageSoFar !== null && averageSoFar > 0 ? Math.max(daysLeftForMinimum, safeCeil(toGo / averageSoFar)) : null,
  };
}
