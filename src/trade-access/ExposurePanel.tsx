import { useState } from 'react';
import { Hourglass, Layers, ShieldAlert } from 'lucide-react';
import type { EngineHandle } from './useEngine';
import { CURRENCY_NAMES } from './instruments';
import { concentrationNote, currencyExposure, stopCase, waitingAsTrades } from './currency-exposure';
import { readWaitingView, saveWaitingView } from './exposure-prefs';

const money = (n: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(n);
const units = (n: number) => new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(Math.abs(n));
const name = (c: string) => CURRENCY_NAMES[c] ?? c;
const pairSide = (p: { symbol: string; side: string; pending?: boolean }) => `${p.symbol.slice(0, 3)}/${p.symbol.slice(3)} ${p.side}${p.pending ? ' (waiting)' : ''}`;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * "Exposure" tab of the terminal: what the open trades add up to per
 * currency, a plain warning when several trades are the same bet, and the
 * account's equity if every stop loss were hit, against the nearer loss
 * limit. Display only: it reads the account snapshot and never sends anything.
 */
export default function ExposurePanel({ engine, hasAccount }: { engine: EngineHandle; hasAccount: boolean }) {
  const snap = engine.snapshot;
  const accountId = snap?.state.accountId ?? null;
  // Switch remembered per account in this browser; a click overrides it for this visit and is saved.
  const [chosen, setChosen] = useState<Record<string, boolean>>({});
  const withWaiting = accountId ? chosen[accountId] ?? readWaitingView(accountId) : false;
  const setWithWaiting = (next: (v: boolean) => boolean) => {
    if (!accountId) return;
    const on = next(withWaiting);
    setChosen(c => ({ ...c, [accountId]: on }));
    saveWaitingView(accountId, on);
  };
  const instruments = engine.status?.instruments;
  if (!snap) return <div role="tabpanel" data-testid="engine-exposure" className="p-4 text-sm text-muted-foreground">Currency exposure and the worst case at your stops appear here once trading opens{hasAccount ? ' on this account' : ''}.</div>;
  const open = snap.state.positions, orders = snap.state.orders;
  const waiting = withWaiting && orders.length ? waitingAsTrades(orders, snap.quotes, instruments) : null;
  const toggle = orders.length > 0 && <button type="button" role="switch" aria-checked={withWaiting} data-testid="exposure-waiting-toggle" onClick={() => setWithWaiting(v => !v)}
    className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${withWaiting ? 'border-primary bg-primary/10 text-primary' : 'hover:bg-secondary'}`}>
    <Hourglass size={13} aria-hidden="true" />If waiting orders fill ({orders.length})<span className={`ml-1 inline-block h-3.5 w-6 rounded-full p-0.5 ${withWaiting ? 'bg-primary' : 'bg-muted-foreground/40'}`} aria-hidden="true"><span className={`block h-2.5 w-2.5 rounded-full bg-background transition-transform ${withWaiting ? 'translate-x-2.5' : ''}`} /></span>
  </button>;
  const positions = waiting ? [...open, ...waiting.trades] : open;
  if (!positions.length) return <div role="tabpanel" data-testid="engine-exposure" className="flex flex-wrap items-center gap-3 p-4 text-sm text-muted-foreground"><span>No open trades, so nothing is exposed.{orders.length ? ` Your ${plural(orders.length, 'waiting order', 'waiting orders')} count here once filled, or switch on the view to see what they would add up to.` : ''}</span>{toggle}</div>;
  const ex = currencyExposure(positions, snap.quotes, instruments);
  const note = concentrationNote(ex, c => name(c));
  const sc = stopCase(positions, snap.quotes, snap.metrics, instruments);
  const counted = waiting?.trades.length ?? 0;
  const head = 'whitespace-nowrap px-3 py-1.5 text-left font-medium';
  const cell = 'whitespace-nowrap px-3 py-1.5 font-mono';
  return <div role="tabpanel" data-testid="engine-exposure" className="grid gap-4 p-3 2xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
    <section aria-labelledby="exposure-title" className="min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2"><h3 id="exposure-title" className="flex items-center gap-1.5 text-sm font-semibold"><Layers size={15} aria-hidden="true" />Currency exposure</h3>{toggle}</div>
      <p className="mt-1 text-xs text-muted-foreground" data-testid="exposure-scope">Every trade holds two currencies. {waiting
        ? `Your ${plural(open.length, 'open trade', 'open trades')} and ${plural(counted, 'waiting order', 'waiting orders')} (as if filled at the order price) add up to:`
        : positions.length === 1 ? 'Your open trade holds:' : `Your ${positions.length} open trades add up to:`}</p>
      <div className="mt-2 overflow-x-auto">
        <table className="term-table w-full text-xs" data-testid="exposure-table">
          <thead className="bg-secondary/40 text-muted-foreground"><tr>{['Currency', 'Net', 'Amount', 'Value in USD'].map(h => <th key={h} scope="col" className={head}>{h}</th>)}</tr></thead>
          <tbody>
            {ex.rows.map(r => {
              const share = r.usd !== null && ex.grossUsd > 0 ? Math.round(Math.abs(r.usd) / ex.grossUsd * 100) : null;
              return <tr key={r.currency} className="border-b border-border/60" data-testid={`exposure-${r.currency}`}>
                <th scope="row" className="term-head flex-wrap px-3 py-1.5 text-left font-semibold">{r.currency} <span className="font-normal text-muted-foreground">{name(r.currency)}</span>
                  <span className="block w-full text-left text-[11px] font-normal text-muted-foreground">From {r.legs.map(l => `${pairSide(l)} ${l.lots.toFixed(2)}`).join(', ')}</span></th>
                <td data-label="Net" className={`${cell} font-semibold ${r.amount > 0 ? 'text-blue-500' : r.amount < 0 ? 'text-red-500' : ''}`}>{r.amount > 0 ? 'Long' : r.amount < 0 ? 'Short' : 'Flat'}</td>
                <td data-label="Amount" className={cell}>{units(r.amount)} {r.currency}</td>
                <td data-label="Value in USD" className={cell}>{r.usd === null ? 'No dollar price yet' : <span className="whitespace-nowrap">{money(Math.abs(r.usd))}{share !== null && <span className="text-muted-foreground"> · {share}%</span>}</span>}</td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>
      {note && <p role="note" data-testid="exposure-note" className="mt-2 rounded-md bg-amber-500/10 p-2 text-xs text-amber-700 dark:text-amber-400">{note}</p>}
      <p className="mt-2 text-[11px] text-muted-foreground">Long = you gain if the currency rises against the others. Amounts in the second currency of a pair use the entry price; values in dollars use the middle of the newest price. The % is each currency's share of the total. {waiting ? 'Waiting orders are counted at their order price; a stop or a gap can fill them at a worse one.' : 'Waiting orders are not counted until they fill (switch on the view above to include them).'}
        {waiting && waiting.ocoLeftOut.length > 0 && <span data-testid="exposure-oco"> Linked orders (one cancels the other) can never both fill, so only the one that would lose more at its stop is counted ({waiting.ocoLeftOut.map(o => `${pairSide(o)} left out`).join(', ')}).</span>}
        {ex.assumedContract.length > 0 && ` The trading server has not published the contract size for ${ex.assumedContract.join(', ')}; a standard lot of 100,000 units is used.`}</p>
    </section>
    {sc && <section aria-labelledby="stops-title" className="order-first min-w-0 rounded-md border p-3 2xl:order-last" data-testid="stop-case">
      <h3 id="stops-title" className="flex items-center gap-1.5 text-sm font-semibold"><ShieldAlert size={15} aria-hidden="true" />{waiting ? 'If waiting orders fill and every stop loss is hit' : 'If every stop loss is hit'}</h3>
      {sc.result === null
        ? <p className="mt-2 text-xs text-muted-foreground" data-testid="stop-case-missing">Waiting for prices for {sc.unpriced.join(', ')} before this can be worked out.</p>
        : <>
          <dl className="mt-2 space-y-1.5 text-sm">
            {([
              ['Result', <span key="r" className={sc.result < 0 ? 'text-red-500' : sc.result > 0 ? 'text-emerald-500' : ''}>{sc.result > 0 ? '+' : ''}{money(sc.result)}</span>],
              ['Equity after', money(sc.equity!)],
              [sc.floorKind === 'daily' ? 'Daily loss limit level' : 'Maximum loss limit level', money(sc.floor)],
              ['Room left then', <span key="room" className={sc.room! < 0 ? 'font-semibold text-red-500' : ''}>{sc.room! < 0 ? `${money(-sc.room!)} past the limit` : money(sc.room!)}</span>],
            ] as const).map(([k, v]) => <div key={k} className="flex justify-between gap-3"><dt className="text-muted-foreground">{k}</dt><dd className="text-right font-medium">{v}</dd></div>)}
          </dl>
          <p role="status" data-testid="stop-case-verdict" className={`mt-2 rounded-md p-2 text-xs ${sc.room! < 0 ? 'bg-red-500/10 text-red-600 dark:text-red-400' : 'bg-secondary/60 text-muted-foreground'}`}>
            {sc.room! < 0
              ? `Your stops are too wide together: if they were all hit, the ${sc.floorKind === 'daily' ? 'daily' : 'maximum'} loss limit would be broken and the account closed. Tighten a stop or close a trade to stay inside it.`
              : `Even if every stop is hit, the account stays ${money(sc.room!)} above the ${sc.floorKind === 'daily' ? 'daily' : 'maximum'} loss limit.`}
          </p>
        </>}
      {sc.withoutStop.length > 0 && <p data-testid="stop-case-uncapped" className="mt-2 rounded-md bg-amber-500/10 p-2 text-xs text-amber-700 dark:text-amber-400">{sc.withoutStop.length === positions.length ? 'None of your trades has' : `${sc.withoutStop.length} of ${positions.length} trades ha${sc.withoutStop.length === 1 ? 's' : 've'}`} no stop loss ({[...new Set(sc.withoutStop.map(pairSide))].join(', ')}): {sc.withoutStop.length === 1 ? 'it is' : 'they are'} counted at {waiting ? "today's price (waiting orders at their order price)" : "today's price"}, but the loss is not capped. Set a stop from the Positions tab (Edit){sc.withoutStop.some(p => p.pending) ? ' or the Pending orders tab' : ''}.</p>}
      <p className="mt-2 text-[11px] text-muted-foreground">Swap so far and the closing commission included{waiting ? ' (waiting orders: opening and closing commission)' : ''}. Stops fill at the next price, which can be worse in fast markets or after the weekend. The limit shown is the nearer one today; the daily limit resets at 22:00 UTC.</p>
    </section>}
  </div>;
}
