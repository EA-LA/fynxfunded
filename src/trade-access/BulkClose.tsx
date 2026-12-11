import { useState } from 'react';
import { LockKeyhole, X } from 'lucide-react';
import type { Snapshot } from '@/engine/venue';
import type { EngineHandle } from './useEngine';
import { pairMarket } from './market-hours';
import { closeEach, closeSummary, planClose, SCOPE_LABEL, type CloseOutcome, type CloseScope } from './bulk-close';
import { closeByAllPlan, hedgedSymbols } from './close-by';
import { findPair } from './instruments';

const money = (n: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(n);
const SCOPES: CloseScope[] = ['all', 'winning', 'losing'];

/**
 * "Close all / winning / losing" bar on the Positions tab. Shows how many
 * positions each button closes and their result now, asks once, then closes
 * them one by one with the same request as the row's Close button.
 * For each pair with a buy and a sell open (hedging), "Close opposite
 * trades" closes every opposite pair against each other in one server step
 * at the entry prices, without the spread ("multiple close by").
 */
export default function BulkClose({ snapshot, engine, now }: { snapshot: Snapshot; engine: EngineHandle; now: number }) {
  const [scope, setScope] = useState<CloseScope | null>(null);
  const [result, setResult] = useState<{ text: string; ok: boolean } | null>(null);
  const [bySymbol, setBySymbol] = useState<string | null>(null);
  const isOpen = (symbol: string) => pairMarket(engine.status, symbol, now).open;
  const plans = Object.fromEntries(SCOPES.map(s => [s, planClose(snapshot, s, isOpen)])) as Record<CloseScope, ReturnType<typeof planClose>>;
  const accountId = snapshot.state.accountId;
  if (!snapshot.state.positions.length && !result) return null;
  const plan = scope ? plans[scope] : null;
  const hedged = hedgedSymbols(snapshot.state.positions).filter(sym => findPair(sym));
  const byPair = bySymbol && hedged.includes(bySymbol) ? findPair(bySymbol) : undefined;
  const byPlan = byPair ? closeByAllPlan(byPair, snapshot.state.positions, snapshot.quotes) : null;
  const byOpen = bySymbol ? isOpen(bySymbol) : false;
  const byDigits = byPair?.digits ?? 5;
  const entryOf = (id: string) => snapshot.state.positions.find(p => p.id === id);
  const symbols = (ids: string[]) => [...new Set(snapshot.state.positions.filter(p => ids.includes(p.id)).map(p => p.symbol))].join(', ');

  const confirm = async () => {
    if (!scope || !plan?.ids.length) return;
    let outcome: CloseOutcome | null = null;
    const known = snapshot.state.history.map(d => d.id);
    await engine.run(async g => {
      outcome = await closeEach(g, accountId, plan.ids, known);
      return outcome.snapshot ?? await g.snapshot(accountId);
    });
    setScope(null);
    const o = outcome as CloseOutcome | null;
    setResult(o ? { text: closeSummary(o, money), ok: !o.failed.length } : { text: engine.error || 'The request failed.', ok: false });
  };

  const confirmBy = async () => {
    if (!byPlan || !byOpen) return;
    const p = byPlan;
    const ok = await engine.run(g => g.closeByAll(accountId, p.symbol));
    setBySymbol(null);
    setResult(ok
      ? { text: `Closed ${p.rounds.length} opposite pair${p.rounds.length === 1 ? '' : 's'} on ${p.symbol} (${p.lots.toFixed(2)} lots each way) at the entry prices${p.dollars === null ? '' : `: ${money(p.dollars)} before commission`}. ${p.left ? `${p.left.lots.toFixed(2)} lots ${p.left.side.toUpperCase()} stay open.` : `No ${p.symbol} trades are left open.`}`, ok: true }
      : { text: engine.error || 'The request failed.', ok: false });
  };

  return <div className="border-b px-3 py-2" data-testid="bulk-close">
    {snapshot.state.positions.length > 0 && <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Close several positions">
      {SCOPES.map(s => { const p = plans[s], n = p.ids.length + p.marketClosed.length; return <button key={s} type="button" disabled={engine.busy || n === 0} aria-pressed={scope === s} onClick={() => { setResult(null); setBySymbol(null); setScope(scope === s ? null : s); }} className={`rounded border px-2 py-1 text-xs disabled:opacity-40 ${scope === s ? 'border-primary bg-primary/10' : 'hover:bg-secondary'}`}>{SCOPE_LABEL[s]} ({n})</button>; })}
      {hedged.map(sym => <button key={`by-${sym}`} type="button" data-testid={`close-by-all-${sym}`} disabled={engine.busy} aria-pressed={bySymbol === sym} onClick={() => { setResult(null); setScope(null); setBySymbol(bySymbol === sym ? null : sym); }} className={`rounded border px-2 py-1 text-xs disabled:opacity-40 ${bySymbol === sym ? 'border-primary bg-primary/10' : 'hover:bg-secondary'}`}>Close opposite {sym}</button>)}
      {plans.all.unpriced > 0 && <span className="text-[11px] text-muted-foreground">{plans.all.unpriced} without a current price {plans.all.unpriced === 1 ? 'is' : 'are'} only in “Close all”.</span>}
    </div>}
    {scope && plan && <div role="dialog" aria-label={`${SCOPE_LABEL[scope]} positions`} className="mt-2 rounded-md border bg-secondary/30 p-3 text-xs" data-testid="bulk-close-review">
      <div className="flex items-start justify-between gap-2">
        <p className="font-semibold">{plan.ids.length ? `${SCOPE_LABEL[scope]}: ${plan.ids.length} position${plan.ids.length === 1 ? '' : 's'} (${symbols(plan.ids)})` : 'Nothing can be closed right now'}</p>
        <button type="button" aria-label="Cancel" onClick={() => setScope(null)}><X size={14} /></button>
      </div>
      {plan.ids.length > 0 && <p className="mt-1 text-muted-foreground">Result at today’s prices: <span className={`font-mono font-semibold ${plan.profit < 0 ? 'text-red-500' : plan.profit > 0 ? 'text-emerald-500' : ''}`}>{money(plan.profit)}</span> (swap included, before closing commission). Each position closes at the market price when the trading server receives it, so the final result can differ.</p>}
      {plan.marketClosed.length > 0 && <p className="mt-1 flex items-start gap-1.5"><LockKeyhole size={12} className="mt-0.5 shrink-0 text-amber-600" aria-hidden="true" />{plan.marketClosed.length} stay{plan.marketClosed.length === 1 ? 's' : ''} open because the market is closed: {[...new Set(plan.marketClosed.map(m => m.symbol))].join(', ')}.</p>}
      {plan.ids.length > 0 && <div className="mt-2 flex gap-2">
        <button type="button" disabled={engine.busy} onClick={() => void confirm()} className="rounded-md bg-red-600 px-3 py-1.5 font-semibold text-white hover:bg-red-700 disabled:opacity-60" data-testid="bulk-close-confirm">{engine.busy ? 'Closing…' : `Close ${plan.ids.length} now`}</button>
        <button type="button" onClick={() => setScope(null)} className="rounded-md border px-3 py-1.5 hover:bg-secondary">Keep them open</button>
      </div>}
    </div>}
    {byPlan && byPair && <div role="dialog" aria-label={`Close opposite ${byPlan.symbol} trades`} className="mt-2 rounded-md border bg-secondary/30 p-3 text-xs" data-testid="close-by-all-review">
      <div className="flex items-start justify-between gap-2">
        <p className="font-semibold">Close opposite {byPlan.symbol} trades against each other: {byPlan.rounds.length} pair{byPlan.rounds.length === 1 ? '' : 's'}, {byPlan.lots.toFixed(2)} lots each way</p>
        <button type="button" aria-label="Cancel" onClick={() => setBySymbol(null)}><X size={14} /></button>
      </div>
      <ol className="mt-1 list-decimal space-y-0.5 pl-4 font-mono text-muted-foreground" data-testid="close-by-all-rounds">
        {byPlan.rounds.map((r, i) => { const a = entryOf(r.a), b = entryOf(r.b); return <li key={i}>{r.lots.toFixed(2)} lots: #{r.a} {a?.side.toUpperCase()} at {a?.entryPrice.toFixed(byDigits)} against #{r.b} {b?.side.toUpperCase()} at {b?.entryPrice.toFixed(byDigits)} <span className={r.dollars !== null && r.dollars < 0 ? 'text-red-500' : 'text-emerald-500'}>{r.dollars === null ? '' : money(r.dollars)}</span></li>; })}
      </ol>
      <p className="mt-1 text-muted-foreground" data-testid="close-by-all-summary">Oldest trades first, all in one step on the trading server, without the market. Result of all pairs: <span className={`font-mono font-semibold ${byPlan.dollars !== null && byPlan.dollars < 0 ? 'text-red-500' : 'text-emerald-500'}`}>{byPlan.dollars === null ? '—' : money(byPlan.dollars)}</span> before commission, the distance between the entries.{byPlan.saved !== null && byPlan.saved > 0 && <> Closing them at today’s bid and ask would give {byPlan.atMarket === null ? '—' : money(byPlan.atMarket)}: about <span className="text-emerald-500">{money(byPlan.saved)}</span> of spread saved.</>} Closing commission and swap are charged as for any close.</p>
      <p className="mt-1" data-testid="close-by-all-left">{byPlan.left ? <>Stays open: {byPlan.left.lots.toFixed(2)} lots {byPlan.left.side.toUpperCase()} ({byPlan.left.trades.map(t => `#${t.id} ${t.lots.toFixed(2)}`).join(', ')}) with their stop loss and take profit.</> : <>Nothing stays open on {byPlan.symbol}.</>} If any step is refused, nothing is closed.</p>
      {!byOpen && <p className="mt-1 flex items-start gap-1.5"><LockKeyhole size={12} className="mt-0.5 shrink-0 text-amber-600" aria-hidden="true" />The {byPlan.symbol} market is closed: this unlocks when it opens.</p>}
      <div className="mt-2 flex gap-2">
        <button type="button" disabled={engine.busy || !byOpen} onClick={() => void confirmBy()} className="rounded-md bg-primary px-3 py-1.5 font-semibold text-primary-foreground disabled:opacity-60" data-testid="close-by-all-confirm">{engine.busy ? 'Closing…' : `Close ${byPlan.rounds.length} pair${byPlan.rounds.length === 1 ? '' : 's'} now`}</button>
        <button type="button" onClick={() => setBySymbol(null)} className="rounded-md border px-3 py-1.5 hover:bg-secondary">Keep them open</button>
      </div>
    </div>}
    {result && <p role="status" data-testid="bulk-close-result" className={`mt-1 text-xs ${result.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-400'}`}>{result.text}</p>}
  </div>;
}
