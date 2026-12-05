import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Radio } from "lucide-react";
import GlossaryTip from "@/components/GlossaryTip";
import { liveObjectives, type ObjectiveState } from "@/lib/liveObjectives";
import { readableUsd } from "@/lib/engineText";
import { publicAccountReference } from "@/lib/publicReferences";
import { engineLabel, useEngine } from "@/trade-access/useEngine";
import { liveAccountSummary } from "@/trade-access/live-account";
import LivePacePanel from "@/components/LivePacePanel";
import type { TradingGateway } from "@/engine/gateway";

export interface LiveObjectivesChallenge {
  challengeId: string;
  name?: string;
  accountReference?: string;
  brokerAccountId?: string | null;
  accountSize: number;
  status: string;
}
export interface LiveObjectivesAccount {
  accountId: string;
  login?: string;
  challengeId?: string;
  platform?: string;
}

const stateText: Record<ObjectiveState, string> = { met: "Met", progress: "In progress", close: "Close to the limit", broken: "Reached", waiting: "Waiting", none: "Not in this plan" };
const stateClass: Record<ObjectiveState, string> = {
  met: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
  progress: "bg-secondary text-foreground",
  close: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
  broken: "bg-red-500/15 text-red-600 dark:text-red-400",
  waiting: "bg-secondary text-muted-foreground",
  none: "bg-secondary/60 text-muted-foreground",
};
const barClass: Record<ObjectiveState, string> = { met: "bg-emerald-500", progress: "bg-foreground", close: "bg-amber-500", broken: "bg-red-500", waiting: "bg-muted-foreground", none: "bg-muted-foreground" };
const toneClass = { good: "border-emerald-500/40 bg-emerald-500/10", neutral: "border-border bg-secondary/40", warn: "border-amber-500/40 bg-amber-500/10", bad: "border-red-500/40 bg-red-500/10" };

/** Live challenges (evaluation, passed or funded) with exactly one FYNX Trade account. */
export function fynxTradeAccounts(challenges: LiveObjectivesChallenge[], accounts: LiveObjectivesAccount[]) {
  return challenges.filter(c => ["active", "passed", "funded"].includes(c.status)).flatMap(c => {
    const matches = accounts.filter(a => a.challengeId === c.challengeId && (!c.brokerAccountId || [a.accountId, a.login].includes(String(c.brokerAccountId))));
    return matches.length === 1 && matches[0].platform === "FYNX Trade" ? [{ challenge: c, accountId: matches[0].accountId }] : [];
  });
}

/**
 * Dashboard Objectives: "Live objectives on FYNX Trade". Every purchased
 * objective answered from the trading engine right now (refreshed every 10 s).
 * Shows nothing for accounts on other platforms; says so honestly while the
 * engine is not connected. Reads only.
 */
export default function LiveObjectivesCard({ challenges, accounts, gateway }: { challenges: LiveObjectivesChallenge[]; accounts: LiveObjectivesAccount[]; gateway?: TradingGateway }) {
  const list = useMemo(() => fynxTradeAccounts(challenges, accounts), [challenges, accounts]);
  const [selected, setSelected] = useState("");
  const current = list.find(x => x.challenge.challengeId === selected) ?? list[0];
  const engine = useEngine(current?.accountId ?? null, gateway, { pollMs: 10_000, enabled: Boolean(current) });
  if (!current) return null;
  const { status, snapshot, error } = engine;
  const terminal = `/trade/access?account=${encodeURIComponent(current.accountId)}`;
  const view = snapshot ? liveObjectives(snapshot, current.challenge.accountSize) : null;
  const refName = (c: LiveObjectivesChallenge) => publicAccountReference(c) || c.name || "Account";

  return <section className="premium-card space-y-4" aria-labelledby="live-objectives-title" data-testid="live-objectives">
    <div className="flex flex-wrap items-center gap-2">
      <Radio size={16} className="text-muted-foreground" aria-hidden="true" />
      <h2 id="live-objectives-title" className="font-semibold">Live objectives on FYNX Trade</h2>
      <span className={`ml-auto rounded-full px-2.5 py-1 text-xs font-medium ${status?.execution ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" : "bg-secondary text-muted-foreground"}`} title={status?.message} data-testid="live-objectives-engine">{status ? engineLabel(status) : "Checking…"}</span>
    </div>
    {list.length > 1 && <div className="flex flex-wrap gap-2" role="group" aria-label="Choose an account">
      {list.map(x => <button key={x.challenge.challengeId} type="button" onClick={() => setSelected(x.challenge.challengeId)} aria-pressed={x === current}
        className={`rounded-full border px-3 py-1.5 text-xs ${x === current ? "border-foreground bg-foreground text-background" : "text-muted-foreground hover:text-foreground"}`}>
        {refName(x.challenge)} · {x.challenge.status === "funded" ? "Funded" : x.challenge.status === "passed" ? "Passed" : "Evaluation"}
      </button>)}
    </div>}
    <p className="text-xs text-muted-foreground">Account {refName(current.challenge)} · ${current.challenge.accountSize.toLocaleString("en-US")}. These are the figures the trading engine checks your rules with; the official result is confirmed by review.</p>

    {!status ? <p className="text-sm text-muted-foreground" aria-busy="true">Checking the trading engine…</p>
      : !status.connected ? <p className="text-sm leading-6 text-muted-foreground" data-testid="live-objectives-off">The trading engine is not connected yet, so there are no live figures. Once it is, every objective below fills in from your FYNX Trade account and refreshes every 10 seconds.</p>
      : !view ? (error ? <p role="alert" className="text-sm text-red-500">This account could not be loaded from FYNX Trade: {error}</p> : <p className="text-sm text-muted-foreground" aria-busy="true">Loading this account from FYNX Trade…</p>)
      : <>
        <p role="status" data-testid="live-objectives-headline" className={`rounded-lg border p-3 text-sm font-medium ${toneClass[view.tone]}`}>{view.headline}</p>
        <ul className="grid gap-3 lg:grid-cols-2">
          {view.rows.map(r => <li key={r.id} data-objective={r.id} data-state={r.state} className="rounded-lg border p-4">
            <div className="flex items-start justify-between gap-2">
              <h3 className="text-sm font-semibold"><GlossaryTip term={r.term}>{r.label}</GlossaryTip></h3>
              <span className={`shrink-0 rounded px-2 py-0.5 text-[11px] font-semibold ${stateClass[r.state]}`}>{stateText[r.state]}</span>
            </div>
            <p className="mt-2 text-xl font-bold">{r.value}</p>
            {r.percent !== null && <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-secondary" role="progressbar" aria-label={`${r.label}: ${r.kind === "limit" ? "allowance used" : "progress"}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(r.percent)}>
              <div className={`h-full rounded-full ${barClass[r.state]}`} style={{ width: `${r.percent}%` }} />
            </div>}
            <p className="mt-2 text-xs leading-5 text-muted-foreground">{r.detail}</p>
          </li>)}
        </ul>
        {snapshot?.report && current.challenge.status === "active" && view.tone !== "bad" && !view.rows.some(r => r.state === "broken") &&
          <LivePacePanel key={current.accountId} report={snapshot.report} accountSize={current.challenge.accountSize} dailyAllowance={liveAccountSummary(snapshot, current.challenge.accountSize).dailyLoss.allowance} />}
        {view.missing.length > 0 && view.tone !== "bad" && <div className="text-xs leading-5" data-testid="live-objectives-missing"><p className="font-semibold">Still needed for the target</p><ul className="mt-1 list-disc pl-5 text-muted-foreground">{view.missing.map(m => <li key={m}>{readableUsd(m)}</li>)}</ul></div>}
      </>}
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
      <Link to={terminal} className="underline-offset-4 hover:underline">Open FYNX Trade</Link>
      <Link to={`/dashboard/accounts/${encodeURIComponent(current.challenge.challengeId)}`} className="underline-offset-4 hover:underline">Account workspace</Link>
    </div>
  </section>;
}
