import { Layers, ShieldAlert } from 'lucide-react';
import type { EngineHandle } from './useEngine';
import { CURRENCY_NAMES } from './instruments';
import { concentrationNote, currencyExposure, stopCase } from './currency-exposure';

const money = (n: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(n);
const units = (n: number) => new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(Math.abs(n));
const name = (c: string) => CURRENCY_NAMES[c] ?? c;

/**
 * "Exposure" tab of the terminal: what the open trades add up to per
 * currency, a plain warning when several trades are the same bet, and the
 * account's equity if every stop loss were hit, against the nearer loss
 * limit. Display only: it reads the account snapshot and never sends anything.
 */
export default function ExposurePanel({ engine, hasAccount }: { engine: EngineHandle; hasAccount: boolean }) {
  const snap = engine.snapshot;
  const instruments = engine.status?.instruments;
  if (!snap) return <div role="tabpanel" data-testid="engine-exposure" className="p-4 text-sm text-muted-foreground">Currency exposure and the worst case at your stops appear here once trading opens{hasAccount ? ' on this account' : ''}.</div>;
  const positions = snap.state.positions;
  if (!positions.length) return <div role="tabpanel" data-testid="engine-exposure" className="p-4 text-sm text-muted-foreground">No open trades, so nothing is exposed. {snap.state.orders.length ? `Your ${snap.state.orders.length} waiting order${snap.state.orders.length === 1 ? '' : 's'} count here once filled.` : ''}</div>;
  const ex = currencyExposure(positions, snap.quotes, instruments);
  const note = concentrationNote(ex, c => name(c));
  const sc = stopCase(positions, snap.quotes, snap.metrics, instruments);
  const head = 'whitespace-nowrap px-3 py-1.5 text-left font-medium';
  const cell = 'whitespace-nowrap px-3 py-1.5 font-mono';
  return <div role="tabpanel" data-testid="engine-exposure" className="grid gap-4 p-3 2xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
    <section aria-labelledby="exposure-title" className="min-w-0">
      <h3 id="exposure-title" className="flex items-center gap-1.5 text-sm font-semibold"><Layers size={15} aria-hidden="true" />Currency exposure</h3>
      <p className="mt-1 text-xs text-muted-foreground">Every trade holds two currencies. {positions.length === 1 ? 'Your open trade holds' : `Your ${positions.length} open trades add up to`}:</p>
      <div className="mt-2 overflow-x-auto">
        <table className="term-table w-full text-xs" data-testid="exposure-table">
          <thead className="bg-secondary/40 text-muted-foreground"><tr>{['Currency', 'Net', 'Amount', 'Value in USD'].map(h => <th key={h} scope="col" className={head}>{h}</th>)}</tr></thead>
          <tbody>
            {ex.rows.map(r => {
              const share = r.usd !== null && ex.grossUsd > 0 ? Math.round(Math.abs(r.usd) / ex.grossUsd * 100) : null;
              return <tr key={r.currency} className="border-b border-border/60" data-testid={`exposure-${r.currency}`}>
                <th scope="row" className="term-head flex-wrap px-3 py-1.5 text-left font-semibold">{r.currency} <span className="font-normal text-muted-foreground">{name(r.currency)}</span>
                  <span className="block w-full text-left text-[11px] font-normal text-muted-foreground">From {r.legs.map(l => `${l.symbol.slice(0, 3)}/${l.symbol.slice(3)} ${l.side} ${l.lots.toFixed(2)}`).join(', ')}</span></th>
                <td data-label="Net" className={`${cell} font-semibold ${r.amount > 0 ? 'text-blue-500' : r.amount < 0 ? 'text-red-500' : ''}`}>{r.amount > 0 ? 'Long' : r.amount < 0 ? 'Short' : 'Flat'}</td>
                <td data-label="Amount" className={cell}>{units(r.amount)} {r.currency}</td>
                <td data-label="Value in USD" className={cell}>{r.usd === null ? 'No dollar price yet' : <span className="whitespace-nowrap">{money(Math.abs(r.usd))}{share !== null && <span className="text-muted-foreground"> · {share}%</span>}</span>}</td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>
      {note && <p role="note" data-testid="exposure-note" className="mt-2 rounded-md bg-amber-500/10 p-2 text-xs text-amber-700 dark:text-amber-400">{note}</p>}
      <p className="mt-2 text-[11px] text-muted-foreground">Long = you gain if the currency rises against the others. Amounts in the second currency of a pair use the entry price; values in dollars use the middle of the newest price. The % is each currency's share of the total. Waiting orders are not counted until they fill.
        {ex.assumedContract.length > 0 && ` The trading server has not published the contract size for ${ex.assumedContract.join(', ')}; a standard lot of 100,000 units is used.`}</p>
    </section>
    {sc && <section aria-labelledby="stops-title" className="order-first min-w-0 rounded-md border p-3 2xl:order-last" data-testid="stop-case">
      <h3 id="stops-title" className="flex items-center gap-1.5 text-sm font-semibold"><ShieldAlert size={15} aria-hidden="true" />If every stop loss is hit</h3>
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
      {sc.withoutStop.length > 0 && <p data-testid="stop-case-uncapped" className="mt-2 rounded-md bg-amber-500/10 p-2 text-xs text-amber-700 dark:text-amber-400">{sc.withoutStop.length === positions.length ? 'None of your trades has' : `${sc.withoutStop.length} of ${positions.length} trades ha${sc.withoutStop.length === 1 ? 's' : 've'}`} no stop loss ({[...new Set(sc.withoutStop.map(p => `${p.symbol.slice(0, 3)}/${p.symbol.slice(3)} ${p.side}`))].join(', ')}): {sc.withoutStop.length === 1 ? 'it is' : 'they are'} counted at today's price, but the loss is not capped. Set a stop from the Positions tab (Edit).</p>}
      <p className="mt-2 text-[11px] text-muted-foreground">Swap so far and the closing commission included. Stops fill at the next price, which can be worse in fast markets or after the weekend. The limit shown is the nearer one today; the daily limit resets at 22:00 UTC.</p>
    </section>}
  </div>;
}
