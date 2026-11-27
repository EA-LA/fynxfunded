import { Link } from "react-router-dom";
import { Radio } from "lucide-react";
import GlossaryTip from "@/components/GlossaryTip";
import { engineLabel } from "@/trade-access/useEngine";
import type { LiveAccountEntry, LiveAccounts } from "@/hooks/use-live-accounts";
import { LIVE_LIST_POLL_MS, liveListRow, liveListTotals, type LiveListRow } from "@/lib/liveAccountList";
import { publicAccountReference } from "@/lib/publicReferences";
import type { Challenge } from "@/services/types";

const money = (n: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(n);
const signed = (n: number) => (n > 0 ? `+${money(n)}` : money(n));
const tone = (n: number | null) => (n === null ? "" : n < 0 ? "text-red-500" : n > 0 ? "text-emerald-500" : "");
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const limitName = { daily: "daily loss limit", maximum: "maximum loss" } as const;
const toneBorder: Record<LiveListRow["tone"], string> = { good: "border-emerald-500/40", neutral: "", warn: "border-amber-500/50 bg-amber-500/5", bad: "border-red-500/50 bg-red-500/5" };

/**
 * My Accounts: "Live on FYNX Trade" totals across the trader's FYNX Trade
 * accounts (balance, equity, open profit/loss, open trades, accounts close to
 * a loss limit). Says honestly when the engine is not connected; never shows a
 * partial total while some figures are still missing.
 */
export function LiveAccountsSummary({ live, data }: { live: { challenge: Challenge; accountId: string }[]; data: LiveAccounts }) {
  const { status, entries, skipped } = data;
  const read = live.slice(0, live.length - skipped);
  const rows = read.flatMap(x => { const e = entries[x.accountId]; return e?.snapshot ? [liveListRow(e.snapshot, x.challenge.accountSize)] : []; });
  const loaded = rows.length === read.length;
  const t = liveListTotals(rows);
  const times = read.map(x => entries[x.accountId]?.at).filter((n): n is number => typeof n === "number");
  const attention = read.flatMap(x => { const e = entries[x.accountId]; if (!e?.snapshot) return []; const r = liveListRow(e.snapshot, x.challenge.accountSize); return r.tone === "warn" || r.tone === "bad" ? [publicAccountReference(x.challenge) || x.challenge.name] : []; });

  return <section className="premium-card space-y-3" aria-labelledby="live-accounts-title" data-testid="live-accounts">
    <div className="flex flex-wrap items-center gap-2">
      <Radio size={16} className="text-muted-foreground" aria-hidden="true" />
      <h2 id="live-accounts-title" className="font-semibold">Live on FYNX Trade</h2>
      <span className={`ml-auto rounded-full px-2.5 py-1 text-xs font-medium ${status?.execution ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" : "bg-secondary text-muted-foreground"}`} title={status?.message} data-testid="live-accounts-engine">{status ? engineLabel(status) : "Checking…"}</span>
    </div>
    {!status ? <p className="text-sm text-muted-foreground" aria-busy="true">Checking the trading engine…</p>
      : !status.connected ? <p className="text-sm leading-6 text-muted-foreground" data-testid="live-accounts-off">
        You have {live.length} FYNX Trade account{live.length === 1 ? "" : "s"}. The trading engine is not connected yet, so there are no live figures. Once it is, the balance, equity, open trades and room before the nearer loss limit of each account show here and on each card below, refreshed every {LIVE_LIST_POLL_MS / 1000} seconds. Nothing is estimated.
      </p>
      : <>
        <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4" data-testid="live-accounts-totals">
          {([
            ["Balance", rows.length ? money(t.balance) : "—", "", "balance"],
            ["Equity", !loaded || t.equity === null ? "Waiting for prices" : money(t.equity), "", "equity"],
            ["Open profit/loss", !loaded || t.openProfit === null ? "Waiting for prices" : t.openTrades ? signed(t.openProfit) : "—", loaded ? tone(t.openProfit) : ""],
            ["Open trades", loaded ? String(t.openTrades) : "—", ""],
          ] as [string, string, string, string?][]).map(([k, v, cls, term]) => <div key={k} className="rounded-lg border p-3">
            <dt className="flex items-center gap-1 text-xs text-muted-foreground">{k}{term && <GlossaryTip term={term} />}</dt>
            <dd className={`mt-1 text-lg font-bold ${cls}`}>{v}</dd>
          </div>)}
        </dl>
        {attention.length > 0 && <p role="status" data-testid="live-accounts-attention" className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs leading-5">
          <span className="font-semibold">Check {attention.length === 1 ? "this account" : "these accounts"}:</span> {attention.join(", ")}: 75% or more of a loss allowance is used, or a limit has been reached.
        </p>}
        <p className="text-xs text-muted-foreground" role="status">
          {loaded ? `Totals across ${read.length} account${read.length === 1 ? "" : "s"}` : `Loading ${read.length - rows.length} of ${read.length} accounts…`}
          {times.length > 0 && <> · updated {clock(Math.max(...times))}</>}
          {skipped > 0 && <> · {skipped} more not read live here; open them in FYNX Trade</>}
          . Refreshed every {LIVE_LIST_POLL_MS / 1000} seconds. These are the figures the trading engine uses for your rules; official results are confirmed by review.
        </p>
      </>}
  </section>;
}

/** One card's live line: balance, equity, open P/L, trades and room before the nearer loss limit. */
export function LiveAccountLine({ entry, startingBalance }: { entry?: LiveAccountEntry; startingBalance: number }) {
  if (!entry?.snapshot) return <p className="mt-3 text-xs text-muted-foreground" data-testid="account-live" aria-busy={!entry?.error}>
    {entry?.error ? <span role="alert" className="text-red-500">Live figures could not be loaded: {entry.error}</span> : "Loading live figures from FYNX Trade…"}
  </p>;
  const r = liveListRow(entry.snapshot, startingBalance);
  const cells: [string, string, string][] = [
    ["Balance", money(r.balance), ""],
    ["Equity", r.equity === null ? "Waiting for prices" : money(r.equity), ""],
    ["Open P/L", r.openTrades === 0 ? "—" : r.openProfit === null ? "Waiting for prices" : signed(r.openProfit), tone(r.openProfit)],
    ["Trades", `${r.openTrades} open${r.pending ? ` · ${r.pending} pending` : ""}`, ""],
  ];
  return <div className={`mt-3 rounded-lg border p-3 ${toneBorder[r.tone]}`} data-testid="account-live" data-tone={r.tone}>
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
      <span className="font-semibold">Live · {r.statusLabel}</span>
      {r.sinceStart !== null && <span className={tone(r.sinceStart)}>Closed result since start: {signed(r.sinceStart)}</span>}
    </div>
    <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-4">
      {cells.map(([k, v, cls]) => <div key={k}><dt className="text-xs text-muted-foreground">{k}</dt><dd className={`font-medium ${cls}`}>{v}</dd></div>)}
    </dl>
    <p className="mt-2 text-xs text-muted-foreground">
      {r.status === "breached" ? "A loss limit was reached; trading on this account has stopped."
        : r.closer ? <>{money(r.closer.left)} left before the {limitName[r.closer.limit]}{r.closer.usedPercent !== null && <> ({Math.round(r.closer.usedPercent)}% of it used)</>}.</>
        : "Room before the loss limits shows once every open trade has a price."}
      {entry.error && <span className="text-amber-600 dark:text-amber-400"> Last refresh failed; showing the previous figures.</span>}
      {" "}<Link to="/dashboard/objectives" className="underline">Objectives</Link>
    </p>
  </div>;
}

/**
 * Dashboard home: the selected account's live line from FYNX Trade under the
 * main account card. Honest "not connected" text until the engine is plugged
 * in; nothing is estimated.
 */
export function HomeLiveAccount({ data, accountId, startingBalance }: { data: LiveAccounts; accountId: string; startingBalance: number }) {
  const { status, entries } = data;
  const entry = entries[accountId];
  const terminal = `/trade/access?account=${encodeURIComponent(accountId)}`;
  return <section className="premium-card" aria-labelledby="home-live-title" data-testid="home-live">
    <div className="flex flex-wrap items-center gap-2">
      <Radio size={16} className="text-muted-foreground" aria-hidden="true" />
      <h3 id="home-live-title" className="text-sm font-semibold">Live on FYNX Trade</h3>
      <span className={`ml-auto rounded-full px-2.5 py-1 text-xs font-medium ${status?.execution ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" : "bg-secondary text-muted-foreground"}`} title={status?.message} data-testid="home-live-engine">{status ? engineLabel(status) : "Checking…"}</span>
    </div>
    {!status ? <p className="mt-3 text-sm text-muted-foreground" aria-busy="true">Checking the trading engine…</p>
      : !status.connected ? <p className="mt-3 text-sm leading-6 text-muted-foreground" data-testid="home-live-off">
        The trading engine is not connected yet, so this account has no live figures. Once it is, its balance, equity, open trades and the room left before the nearer loss limit show here, refreshed every {LIVE_LIST_POLL_MS / 1000} seconds. Nothing is estimated.
      </p>
      : <>
        <LiveAccountLine entry={entry} startingBalance={startingBalance} />
        {status.paused && <p role="status" data-testid="home-live-paused" className="mt-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs leading-5"><span className="font-semibold">New trading is paused by FYNX:</span> {status.paused.reason} Open trades, stops and loss limits keep working.</p>}
        {entry?.at && <p className="mt-2 text-xs text-muted-foreground" role="status">Updated {clock(entry.at)} · refreshed every {LIVE_LIST_POLL_MS / 1000} seconds. Official results are confirmed by review.</p>}
      </>}
    <Link to={terminal} className="mt-3 inline-block text-sm underline">Open FYNX Trade</Link>
  </section>;
}

/** Short live label for an account switcher button ("Equity $10,240.00", "Close to a loss limit"); null without figures. */
export function liveSwitcherLabel(entry: LiveAccountEntry | undefined, startingBalance: number): { text: string; tone: LiveListRow["tone"] } | null {
  if (!entry?.snapshot) return null;
  const r = liveListRow(entry.snapshot, startingBalance);
  if (r.tone === "bad") return { text: r.status === "breached" ? "Loss limit reached" : r.statusLabel, tone: "bad" };
  if (r.tone === "warn") return { text: "Close to a loss limit", tone: "warn" };
  return { text: r.equity === null ? `Balance ${money(r.balance)}` : `Equity ${money(r.equity)}`, tone: r.tone };
}
