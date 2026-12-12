import { useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { LineChart as LineChartIcon } from "lucide-react";
import GlossaryTip from "@/components/GlossaryTip";
import { fynxTradeAccounts, type LiveObjectivesAccount, type LiveObjectivesChallenge } from "@/components/LiveObjectivesCard";
import { chartRows, equityHistory, type EquityPoint } from "@/lib/equityHistory";
import { publicAccountReference } from "@/lib/publicReferences";
import { engineLabel, useEngine } from "@/trade-access/useEngine";
import type { TradingGateway } from "@/engine/gateway";

const money = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });
const signed = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${money(Math.abs(n))}`;
const short = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
const SERIES = [
  { key: "balance", name: "Balance", color: "hsl(var(--foreground))", dash: undefined },
  { key: "equity", name: "Equity", color: "#10b981", dash: undefined },
  { key: "low", name: "Lowest equity", color: "#f59e0b", dash: "4 3" },
  { key: "limit", name: "Loss limit level", color: "#ef4444", dash: "2 4" },
] as const;

/**
 * Dashboard Analytics: "Balance and equity by day" for a FYNX Trade account,
 * from the trading engine's end-of-day records and today so far. Includes
 * open trades, the lowest equity of each day and the loss-limit level, so the
 * drop from the peak is the one the rules measure. Reads only; honest text
 * while the engine is not connected or no day has ended yet.
 */
export default function LiveEquityHistoryCard({ challenges, accounts, gateway, keep, periodLabel, preferredChallengeId }: {
  challenges: LiveObjectivesChallenge[];
  accounts: LiveObjectivesAccount[];
  gateway?: TradingGateway;
  /** Day filter from the page's date range. */
  keep?: (day: string) => boolean;
  periodLabel?: string;
  /** Account shown first (e.g. the one the page analyses) when it runs on FYNX Trade. */
  preferredChallengeId?: string;
}) {
  const list = useMemo(() => fynxTradeAccounts(challenges, accounts), [challenges, accounts]);
  const [selected, setSelected] = useState("");
  const [table, setTable] = useState(false);
  const current = list.find(x => x.challenge.challengeId === selected) ?? list.find(x => x.challenge.challengeId === preferredChallengeId) ?? list[0];
  const engine = useEngine(current?.accountId ?? null, gateway, { pollMs: 30_000, enabled: Boolean(current) });
  const { status, snapshot, error } = engine;
  const history = useMemo(() => snapshot && current
    ? equityHistory(snapshot.state.dayCloses, current.challenge.accountSize, { state: snapshot.state, metrics: snapshot.metrics }, keep)
    : null, [snapshot, current, keep]);
  if (!current) return null;
  const refName = (c: LiveObjectivesChallenge) => publicAccountReference(c) || c.name || "Account";
  const rows = history ? chartRows(history) : [];
  const finished = history?.days ?? 0;

  return <section className="premium-card space-y-4" aria-labelledby="equity-history-title" data-testid="equity-history">
    <div className="flex flex-wrap items-center gap-2">
      <LineChartIcon size={16} className="text-muted-foreground" aria-hidden="true" />
      <h3 id="equity-history-title" className="font-semibold">Balance and equity by day · FYNX Trade</h3>
      <span className={`ml-auto rounded-full px-2.5 py-1 text-xs font-medium ${status?.execution ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" : "bg-secondary text-muted-foreground"}`} title={status?.message}>{status ? engineLabel(status) : "Checking…"}</span>
    </div>
    {list.length > 1 && <div className="flex flex-wrap gap-2" role="group" aria-label="Choose an account for the balance and equity chart">
      {list.map(x => <button key={x.challenge.challengeId} type="button" onClick={() => setSelected(x.challenge.challengeId)} aria-pressed={x === current}
        className={`rounded-full border px-3 py-1.5 text-xs ${x === current ? "border-foreground bg-foreground text-background" : "text-muted-foreground hover:text-foreground"}`}>{refName(x.challenge)}</button>)}
    </div>}
    <p className="text-xs text-muted-foreground">Account {refName(current.challenge)} · ${current.challenge.accountSize.toLocaleString("en-US")}. Straight from the trading server: the balance and equity each trading day ended with (22:00 UTC), the lowest equity it saw that day and the loss-limit level that applied. Unlike the closed-trade chart, open trades count here.{periodLabel ? ` ${periodLabel}.` : ""}</p>

    {!status ? <p className="text-sm text-muted-foreground" aria-busy="true">Checking the trading engine…</p>
      : !status.connected ? <p className="text-sm leading-6 text-muted-foreground" data-testid="equity-history-off">The trading engine is not connected yet, so there is no balance and equity history. Once it is, this chart fills in from your FYNX Trade account: one point for every trading day that ends, plus today so far.</p>
      : !history ? (error ? <p role="alert" className="text-sm text-red-500">This account could not be loaded from FYNX Trade: {error}</p> : <p className="text-sm text-muted-foreground" aria-busy="true">Loading this account from FYNX Trade…</p>)
      : !history.points.length ? <p className="text-sm text-muted-foreground" data-testid="equity-history-empty">No trading day in this period yet. The first point appears when a trading day ends at 22:00 UTC.</p>
      : <>
        <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="equity-history-stats">
          <Stat label="Balance now" value={money(history.latestBalance ?? 0)} note={history.change === null ? "" : `${signed(history.change)} since the start (${money(history.startBalance)})`} />
          <Stat label="Highest point" value={history.peak ? money(history.peak.value) : "—"} note={history.peak ? labelOf(history.points, history.peak.day) : ""} />
          <Stat label={<GlossaryTip term="drawdown">Deepest drop from a high</GlossaryTip>} value={history.deepestDrop ? `−${money(history.deepestDrop.amount)}` : "None"} note={history.deepestDrop ? `${history.deepestDrop.percent.toFixed(2)}% of the account, on ${labelOf(history.points, history.deepestDrop.day)} (high on ${labelOf(history.points, history.deepestDrop.fromDay)})` : "Equity never went below an earlier high"} testId="equity-history-drop" />
          <Stat label="Closest to a loss limit" value={history.closest ? money(history.closest.room) : "—"} note={history.closest ? `above the ${history.closest.limit} loss level, ${labelOf(history.points, history.closest.day)}` : ""} tone={history.closest && history.closest.room <= 0 ? "bad" : undefined} testId="equity-history-closest" />
        </dl>
        {rows.length > 1 ? <div className="h-72" role="img" aria-label={`Balance, equity, lowest equity and loss-limit level for ${rows.length} trading days`}>
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
              <CartesianGrid strokeDasharray="3 3" opacity={0.25} />
              <XAxis dataKey="label" fontSize={11} />
              <YAxis fontSize={11} width={72} domain={["auto", "auto"]} tickFormatter={short} />
              <Tooltip formatter={(v: number, name: string) => [money(v), name]} />
              {SERIES.map(s => <Line key={s.key} type={s.key === "limit" ? "stepAfter" : "linear"} dataKey={s.key} name={s.name} stroke={s.color} strokeDasharray={s.dash} strokeWidth={s.key === "balance" ? 2 : 1.5} dot={rows.length <= 12} connectNulls={false} isAnimationActive={false} />)}
            </LineChart>
          </ResponsiveContainer>
        </div> : <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground" data-testid="equity-history-one">One point so far ({rows[0].label}). The chart draws once a second trading day is recorded; the figures are in the table below.</p>}
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground" aria-label="Chart key">
          {SERIES.map(s => <li key={s.key} className="flex items-center gap-1.5"><svg width="18" height="6" aria-hidden="true"><line x1="0" y1="3" x2="18" y2="3" stroke={s.color} strokeWidth="2" strokeDasharray={s.dash} /></svg>{s.name}</li>)}
        </ul>
        <button type="button" className="text-xs underline" aria-expanded={table || rows.length === 1} onClick={() => setTable(v => !v)} hidden={rows.length === 1}>{table ? "Hide the numbers" : "Show the numbers"}</button>
        {(table || rows.length === 1) && <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-xs" data-testid="equity-history-table">
            <caption className="sr-only">Balance and equity by trading day, oldest first</caption>
            <thead className="text-muted-foreground"><tr>{["Day", "Balance", "Equity", "Lowest equity", "Loss limit level", "Room at lowest"].map(h => <th key={h} scope="col" className="px-2 py-1 text-left font-medium">{h}</th>)}</tr></thead>
            <tbody>{history.points.map(p => <tr key={p.day} className="border-t" data-testid="equity-history-row">
              <th scope="row" className="whitespace-nowrap px-2 py-1.5 text-left font-medium">{p.label}{p.late && <span className="ml-0.5 text-muted-foreground" title="Recorded after the reset because the trading server was not running then">*</span>}</th>
              <td className="px-2 py-1.5 font-mono">{money(p.balance)}</td>
              <td className="px-2 py-1.5 font-mono">{p.equity === null ? "No price" : money(p.equity)}</td>
              <td className="px-2 py-1.5 font-mono">{p.low === null ? "—" : money(p.low)}</td>
              <td className="px-2 py-1.5 font-mono">{money(p.limit)}</td>
              <td className={`px-2 py-1.5 font-mono ${p.room <= 0 ? "text-red-500" : ""}`}>{money(p.room)}</td>
            </tr>)}</tbody>
          </table>
        </div>}
        <p className="text-xs text-muted-foreground">{finished} finished trading day{finished === 1 ? "" : "s"}{history.points.some(p => p.today) ? " and today so far" : ""}. "Deepest drop" runs from the highest balance or equity reached to the lowest equity seen afterwards (or that day); it is measured in dollars of the ${current.challenge.accountSize.toLocaleString("en-US")} account. {history.gaps ? `${history.gaps} day${history.gaps === 1 ? " has" : "s have"} no recorded equity or lowest equity; there the lowest known figure is used. ` : ""}The trading server keeps the latest 66 days. <Link className="underline" to={`/trade/access?account=${encodeURIComponent(current.accountId)}`}>Full daily statement in FYNX Trade</Link></p>
      </>}
  </section>;
}

function labelOf(points: EquityPoint[], day: string) {
  return points.find(p => p.day === day)?.label ?? day;
}

function Stat({ label, value, note, tone, testId }: { label: ReactNode; value: string; note: string; tone?: "bad"; testId?: string }) {
  return <div className={`rounded-lg border px-4 py-3 ${tone === "bad" ? "border-red-500/50" : ""}`} data-testid={testId}>
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className={`mt-1 text-lg font-bold ${tone === "bad" ? "text-red-500" : ""}`}>{value}</dd>
    {note && <dd className="text-[11px] text-muted-foreground">{note}</dd>}
  </div>;
}
