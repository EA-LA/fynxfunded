import { useState } from "react";
import { Link } from "react-router-dom";
import GlossaryTip from "@/components/GlossaryTip";
import { livePace, MAX_PACE_DAYS } from "@/lib/livePace";
import { riskPlannerLink } from "@/lib/riskPlanner";
import type { TargetReport } from "@/engine/types";

const usd = (n: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(n);
const signedUsd = (n: number) => `${n > 0 ? "+" : n < 0 ? "-" : ""}${usd(Math.abs(n))}`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * "Your pace from here": the risk planner's steady pace, started from the
 * account's real progress on FYNX Trade (the engine's target report). Shown
 * under the live objectives for evaluation accounts that still have
 * something to reach. Arithmetic only, never a forecast.
 */
export default function LivePacePanel({ report, dailyAllowance, accountSize }: { report: TargetReport; dailyAllowance: number | null; accountSize: number }) {
  const [daysInput, setDaysInput] = useState("");
  const requested = daysInput.trim() === "" ? undefined : Number(daysInput);
  const pace = livePace(report, { plannedDays: requested, dailyAllowance });
  if (!pace || pace.kind === "done") return null;

  if (pace.kind === "days-only") return <section className="rounded-lg border p-4" aria-labelledby="live-pace-title" data-testid="live-pace" data-kind="days-only">
    <h3 id="live-pace-title" className="text-sm font-semibold">Your pace from here</h3>
    <p className="mt-2 text-sm leading-6">The profit is in place. What is left is <strong>{plural(pace.daysLeftForMinimum, "more trading day")}</strong> with at least one trade opened (22:00–22:00 UTC). No more profit is needed: small trades and tight losses keep the result you have.</p>
  </section>;

  const why = pace.reason === "best-day"
    ? `Your best day may be at most ${report.consistencyLimit}% of the total, so no single day should add more than ${usd(pace.dayCap ?? 0)}.`
    : pace.reason === "minimum-days"
      ? `The plan needs ${plural(pace.daysLeftForMinimum, "more trading day")} anyway.`
      : "One more trading day could do it under the rules.";
  const heavy = pace.perDayOfDailyAllowance !== null && pace.perDayOfDailyAllowance >= 100;

  return <section className="rounded-lg border p-4 space-y-3" aria-labelledby="live-pace-title" data-testid="live-pace" data-kind="pace">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h3 id="live-pace-title" className="text-sm font-semibold">Your pace from here</h3>
      <p className="text-xs text-muted-foreground">From your real progress · arithmetic, not a forecast</p>
    </div>
    <dl className="grid grid-cols-3 gap-2 sm:gap-3">
      <div className="rounded-md bg-secondary/50 px-2.5 py-2 sm:px-3"><dt className="text-xs text-muted-foreground">Profit still needed</dt><dd className="mt-1 text-base font-bold tabular-nums sm:text-lg" data-testid="live-pace-to-go">{usd(pace.toGo)}</dd></div>
      <div className="rounded-md bg-secondary/50 px-2.5 py-2 sm:px-3"><dt className="text-xs text-muted-foreground">Fewest trading days</dt><dd className="mt-1 text-base font-bold tabular-nums sm:text-lg" data-testid="live-pace-fewest">{pace.fewestDays}</dd></div>
      <div className="rounded-md bg-secondary/50 px-2.5 py-2 sm:px-3"><dt className="text-xs text-muted-foreground">Per trading day</dt><dd className="mt-1 text-base font-bold tabular-nums sm:text-lg" data-testid="live-pace-per-day">{usd(pace.perDay)}</dd></div>
    </dl>
    {pace.raisedByBestDay && <p className="text-xs leading-5 text-amber-700 dark:text-amber-400" data-testid="live-pace-raised-goal">The best-day rule raises the total you need to {usd(pace.goal)} (the target is {usd(report.targetProfit ?? 0)}), so your best day fits.</p>}
    <p className="text-xs leading-5 text-muted-foreground">{why} <GlossaryTip term="consistency-rule" /></p>
    <div className="flex flex-wrap items-end gap-3">
      <label className="text-xs font-medium" htmlFor="live-pace-days">Spread it over (trading days)
        <input id="live-pace-days" type="number" inputMode="numeric" min={pace.fewestDays} max={MAX_PACE_DAYS} step={1} placeholder={String(pace.fewestDays)} value={daysInput}
          onChange={e => setDaysInput(e.target.value)} className="mt-1 block w-28 rounded-md border bg-card px-3 py-2 text-sm" />
      </label>
      <p className="pb-2 text-sm" role="status" data-testid="live-pace-sentence">
        {usd(pace.toGo)} over {plural(pace.days, "trading day")} is <strong>{usd(pace.perDay)} a day</strong>
        {pace.perDayOfDailyAllowance !== null && dailyAllowance !== null && <> ({pace.perDayOfDailyAllowance}% of your {usd(dailyAllowance)} daily loss allowance)</>}.
      </p>
    </div>
    {pace.raised && <p className="text-xs text-amber-700 dark:text-amber-400" data-testid="live-pace-raised">Raised to {plural(pace.fewestDays, "trading day")}, the fewest that fit the rules.</p>}
    {heavy && <p className="text-xs leading-5 text-amber-700 dark:text-amber-400" data-testid="live-pace-heavy">That is as much per day as you are allowed to lose in a day. More days make each day smaller; there is no time limit.</p>}
    <p className="text-xs leading-5 text-muted-foreground" data-testid="live-pace-average">
      {pace.averageSoFar === null ? "Your average per trading day appears after your first trading day."
        : pace.averageSoFar > 0 && pace.daysAtAverage !== null
          ? <>So far: {signedUsd(pace.averageSoFar)} per trading day over {plural(pace.tradingDays, "day")}. At that pace, about {plural(pace.daysAtAverage, "more trading day")}. Past results, not a promise.</>
          : <>So far: {signedUsd(pace.averageSoFar)} per trading day over {plural(pace.tradingDays, "day")}, so there is no pace to project yet.</>}
    </p>
    <Link to={riskPlannerLink({ accountSize, plannedDays: pace.days })} className="inline-block text-sm underline underline-offset-4">Plan the risk per trade for this pace</Link>
  </section>;
}
