import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { CalendarRange, ChevronLeft, ChevronRight } from "lucide-react";
import GlossaryTip from "@/components/GlossaryTip";
import TradeDetailSheet from "@/components/TradeDetailSheet";
import { useIsMobile } from "@/hooks/use-mobile";
import type { Trade } from "@/lib/tradingData";
import { formatTradeTime, type TimeZoneMode } from "@/lib/tradeTiming";
import { buildCalendarMonth, compactMoney, monthTitle, tradedMonths, tradesOnTradingDay, tradingCalendar, tradingDate, type CalendarCell } from "@/lib/tradingCalendar";
import { equityCalendarResults, type CalendarEquityDay } from "@/lib/calendarEquity";

const money = (v: number) => `${v > 0 ? "+" : v < 0 ? "-" : ""}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const WEEKDAYS: Array<[string, string]> = [["Mon", "M"], ["Tue", "T"], ["Wed", "W"], ["Thu", "T"], ["Fri", "F"], ["Sat", "S"], ["Sun", "S"]];
const longDate = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
const shortDate = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const tone = (v: number) => v > 0 ? "text-emerald-600 dark:text-emerald-400" : v < 0 ? "text-red-600 dark:text-red-400" : "text-muted-foreground";

function cellClass(cell: CalendarCell, selected: boolean, today: boolean) {
  const base = "relative flex h-14 w-full flex-col items-start justify-between overflow-hidden rounded-md border px-0.5 py-1 text-left sm:h-20 sm:p-2";
  const ring = selected ? " ring-2 ring-primary" : today ? " ring-1 ring-foreground/40" : "";
  if (!cell.inMonth) return `${base} border-transparent opacity-30`;
  if (!cell.day) return `${base} border-border/50 bg-transparent${ring}`;
  const fill = cell.day.pnl > 0 ? "border-emerald-500/30 bg-emerald-500/10 hover:bg-emerald-500/20"
    : cell.day.pnl < 0 ? "border-red-500/30 bg-red-500/10 hover:bg-red-500/20"
    : "border-border bg-secondary/60 hover:bg-secondary";
  return `${base} ${fill} cursor-pointer transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-primary${ring}`;
}

type CalendarView = "closed" | "equity";

/**
 * "Trading calendar": a month view of closed results per 22:00 UTC trading
 * day (the daily loss window), week totals and the month's summary. Tap a day
 * to list its trades; a trade opens the full trade record.
 *
 * FYNX Trade accounts can pass `equityDays` (the trading server's end-of-day
 * records, see calendarEquity.ts): a "Closed trades / Equity" switch then
 * shows each day's equity move with open trades included, and the day panel
 * adds the server's end-of-day figures.
 */
export default function TradingCalendarCard({ trades, zone = "local", equityDays }: { trades: Trade[]; zone?: TimeZoneMode; equityDays?: CalendarEquityDay[] }) {
  const phone = useIsMobile();
  const closed = useMemo(() => tradingCalendar(trades), [trades]);
  const hasEquity = Boolean(equityDays?.length);
  const [view, setView] = useState<CalendarView>("closed");
  const mode: CalendarView = hasEquity ? view : "closed";
  const equity = useMemo(() => {
    if (!equityDays?.length) return null;
    const closedOn = new Map(closed.days.map(d => [d.date, d.count]));
    const { results, unknown } = equityCalendarResults(equityDays, date => closedOn.get(date) ?? 0);
    const months = tradedMonths(results);
    return { days: results, months, latest: months[months.length - 1] ?? null, unknown, byDate: new Map(equityDays.map(d => [d.date, d])) };
  }, [equityDays, closed.days]);
  const { days, months, latest } = mode === "equity" && equity ? equity : closed;
  const [month, setMonth] = useState<string | null>(latest);
  const [selected, setSelected] = useState<string | null>(null);
  const [openTrade, setOpenTrade] = useState<Trade | null>(null);
  // Follow the newest month when the trades change (range filter, new records), unless the chosen month still has data.
  useEffect(() => {
    setMonth(m => (m && months.includes(m) ? m : latest));
    setSelected(s => (s && days.some(d => d.date === s) ? s : null));
  }, [months, latest, days]);

  const shown = month && months.includes(month) ? month : latest;
  const cal = useMemo(() => (shown ? buildCalendarMonth(days, shown) : null), [days, shown]);
  const index = shown ? months.indexOf(shown) : -1;
  const today = tradingDate(Date.now());
  const dayTrades = useMemo(() => (selected ? tradesOnTradingDay(trades, selected) : []), [trades, selected]);
  const selectedDay = selected ? days.find(d => d.date === selected) ?? null : null;
  const selectedEquity = selected ? equity?.byDate.get(selected) ?? null : null;
  const go = (to: number) => { setMonth(months[to]); setSelected(null); };
  const s = cal?.summary;

  return (
    <section className="premium-card" aria-labelledby="trading-calendar-title" data-testid="trading-calendar">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 id="trading-calendar-title" className="flex items-center gap-2 font-semibold"><CalendarRange size={16} aria-hidden="true" />Trading calendar</h3>
          <p className="mt-1 text-xs text-muted-foreground">{mode === "equity"
            ? <>Equity move per <GlossaryTip term="trading-day">trading day</GlossaryTip> on the trading server (22:00–22:00 UTC), open trades included, shown on the date the day mostly falls on · tap a day for its figures</>
            : <>Closed result per <GlossaryTip term="trading-day">trading day</GlossaryTip> (22:00–22:00 UTC, the daily loss window), shown on the date the day mostly falls on · tap a day for its trades</>}</p>
          {hasEquity && (
            <div className="mt-2 inline-flex rounded-lg border p-0.5 text-xs" role="group" aria-label="What the calendar shows" data-testid="calendar-view">
              {([["closed", "Closed trades"], ["equity", "Equity with open trades"]] as const).map(([id, label]) => (
                <button key={id} type="button" aria-pressed={mode === id} onClick={() => { setView(id); setSelected(null); }}
                  className={`rounded-md px-2.5 py-1 ${mode === id ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}>{label}</button>
              ))}
            </div>
          )}
        </div>
        {cal && (
          <div className="flex items-center gap-1" role="group" aria-label="Choose month">
            <button type="button" onClick={() => go(index - 1)} disabled={index <= 0} aria-label="Previous month" className="rounded-md border p-1.5 hover:bg-secondary disabled:opacity-40" data-testid="calendar-prev"><ChevronLeft size={15} aria-hidden="true" /></button>
            <p className="min-w-[8.5rem] text-center text-sm font-semibold" aria-live="polite" data-testid="calendar-month">{monthTitle(cal.month)}</p>
            <button type="button" onClick={() => go(index + 1)} disabled={index >= months.length - 1} aria-label="Next month" className="rounded-md border p-1.5 hover:bg-secondary disabled:opacity-40" data-testid="calendar-next"><ChevronRight size={15} aria-hidden="true" /></button>
          </div>
        )}
      </div>

      {!cal || !s ? (
        <p className="mt-5 rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground" data-testid="calendar-empty">{mode === "equity"
          ? "No trading day in this period has a known equity move yet. Days fill in as the trading server records each day's end at 22:00 UTC."
          : "The calendar fills in by itself once closed trades are recorded in this period. Nothing is shown before then."}</p>
      ) : (
        <>
          <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4" data-testid="calendar-summary">
            {[
              mode === "equity"
                ? ["Equity move this month", s.tradingDays ? money(s.net) : "—", s.tradingDays ? `over ${plural(s.tradingDays, "recorded day")}` : "No recorded day this month", s.net]
                : ["Month result", s.tradingDays ? money(s.net) : "—", s.tradingDays ? plural(s.trades, "closed trade") : "No trades this month", s.net],
              [mode === "equity" ? "Days recorded" : "Trading days", `${s.tradingDays}`, s.tradingDays ? `${s.greenDays} up · ${s.redDays} down${s.flatDays ? ` · ${s.flatDays} flat` : ""}` : "None this month", 0],
              ["Best day", s.best ? money(s.best.pnl) : "—", s.best ? shortDate(s.best.date) : "No profitable day", s.best?.pnl ?? 0],
              ["Worst day", s.worst ? money(s.worst.pnl) : "—", s.worst ? shortDate(s.worst.date) : "No losing day", s.worst?.pnl ?? 0],
            ].map(([k, v, d, n]) => (
              <div key={k as string} className="rounded-lg bg-secondary/50 px-3 py-2.5"><p className="text-xs text-muted-foreground">{k}</p><p className={`mt-0.5 text-base font-bold tabular-nums ${tone(n as number)}`}>{v}</p><p className="text-xs text-muted-foreground">{d}</p></div>
            ))}
          </div>

          <table className="mt-4 w-full table-fixed border-separate border-spacing-0.5 sm:border-spacing-1" data-testid="calendar-grid">
            <caption className="sr-only">Closed result per trading day, {monthTitle(cal.month)}, weeks starting Monday, with a week total</caption>
            <thead>
              <tr className="text-[11px] text-muted-foreground">
                {WEEKDAYS.map(([full, letter]) => <th key={full} scope="col" className="font-medium"><abbr title={full} className="no-underline"><span className="hidden sm:inline">{full}</span><span className="sm:hidden">{letter}</span></abbr></th>)}
                <th scope="col" className="hidden font-medium sm:table-cell">Week</th>
              </tr>
            </thead>
            <tbody>
              {cal.weeks.map(week => (
                <tr key={week.cells[0].date}>
                  {week.cells.map(cell => {
                    const num = Number(cell.date.slice(8));
                    const isToday = cell.date === today && cell.inMonth;
                    if (!cell.day) return (
                      <td key={cell.date} className="p-0 align-top">
                        <div className={cellClass(cell, false, isToday)} aria-hidden={!cell.inMonth || undefined}>
                          <span className="text-[11px] text-muted-foreground">{cell.inMonth ? num : ""}</span>
                        </div>
                      </td>
                    );
                    const d = cell.day;
                    return (
                      <td key={cell.date} className="p-0 align-top">
                        <button type="button" className={cellClass(cell, selected === cell.date, isToday)} aria-pressed={selected === cell.date}
                          aria-label={mode === "equity" ? `${longDate(cell.date)}: equity ${money(d.pnl)}, open trades included${equity?.byDate.get(cell.date)?.today ? " (today so far)" : ""}` : `${longDate(cell.date)}: ${money(d.pnl)} from ${plural(d.count, "closed trade")}`}
                          onClick={() => setSelected(sel => sel === cell.date ? null : cell.date)} data-testid={`calendar-day-${cell.date}`}>
                          <span className="text-[11px] font-medium">{num}</span>
                          <span className={`w-full whitespace-nowrap text-[9px] font-semibold leading-tight tracking-tighter tabular-nums sm:text-xs sm:tracking-normal ${tone(d.pnl)}`}>{compactMoney(d.pnl)}</span>
                          <span className="hidden text-[10px] text-muted-foreground sm:block">{mode === "equity" && equity?.byDate.get(cell.date)?.today ? "so far" : plural(d.count, "trade")}</span>
                        </button>
                      </td>
                    );
                  })}
                  <td className="hidden p-0 align-top sm:table-cell" data-testid={`calendar-week-${week.cells[0].date}`}>
                    <div className="flex h-20 flex-col justify-center rounded-md bg-secondary/40 px-2 text-right">
                      {week.tradingDays ? <>
                        <span className={`text-xs font-semibold tabular-nums ${tone(week.pnl)}`}>{compactMoney(week.pnl)}</span>
                        <span className="text-[10px] text-muted-foreground">{plural(week.tradingDays, "day")}</span>
                      </> : <span className="text-[10px] text-muted-foreground">—</span>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <ul className="mt-2 grid grid-cols-2 gap-1 text-xs sm:hidden" aria-label="Week totals" data-testid="calendar-week-list">
            {cal.weeks.filter(w => w.tradingDays).map(w => {
              const inMonth = w.cells.filter(c => c.inMonth);
              return <li key={w.cells[0].date} className="flex justify-between rounded-md bg-secondary/40 px-2 py-1"><span className="text-muted-foreground">{shortDate(inMonth[0].date)}–{Number(inMonth[inMonth.length - 1].date.slice(8))}</span><span className={`font-semibold tabular-nums ${tone(w.pnl)}`}>{money(w.pnl)}</span></li>;
            })}
          </ul>

          {selected && selectedDay && (
            <div className="mt-4 rounded-lg border p-3" data-testid="calendar-day-panel" aria-live="polite">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p className="text-sm font-semibold">{longDate(selected)}</p>
                <p className={`text-sm font-bold tabular-nums ${tone(selectedDay.pnl)}`}>{mode === "equity" ? `Equity ${money(selectedDay.pnl)}` : `${money(selectedDay.pnl)} · ${plural(selectedDay.count, "trade")}`}</p>
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground">Trading day from {formatTradeTime(selectedDay.start, zone)} to {formatTradeTime(new Date(Date.parse(selectedDay.start) + 86_400_000).toISOString(), zone)} ({zone === "utc" ? "UTC" : "your time"}) · trades listed by close time · tap one for the full record</p>
              {selectedEquity && <ServerDay day={selectedEquity} />}
              {!dayTrades.length && (selectedEquity?.trades
                ? <p className="mt-2 text-xs text-muted-foreground" data-testid="calendar-no-closed">The trading server counted {plural(selectedEquity.trades, "closed trade")} this day; {selectedEquity.trades === 1 ? "it shows" : "they show"} here once the trade records reach your dashboard.</p>
                : <p className="mt-2 text-xs text-muted-foreground" data-testid="calendar-no-closed">No trade closed this day{mode === "equity" ? "; the move came from trades still open (and any swap)." : "."}</p>)}
              <ul className="mt-2 divide-y">
                {dayTrades.map(t => (
                  <li key={t.id}>
                    <button type="button" onClick={() => setOpenTrade(t)} className="flex w-full items-center justify-between gap-3 py-2 text-left text-xs hover:bg-secondary/50" data-testid="calendar-trade">
                      <span className="min-w-0 truncate"><span className="font-medium">{t.symbol}</span> · {t.type} {t.lots.toFixed(2)} · closed {formatTradeTime(t.closeTime, zone)}{t.closedBy ? ` · ${t.closedBy}` : ""}</span>
                      <span className={`shrink-0 font-semibold tabular-nums ${tone(t.pnl)}`}>{money(t.pnl)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <p className="mt-3 text-xs text-muted-foreground">{mode === "equity"
            ? <>Straight from the trading server: each day&apos;s equity at its end (22:00 UTC) minus the equity it started with, so trades still open and swap count. {equity?.unknown ? `${plural(equity.unknown, "day")} without a known starting or closing equity (a missing record or an open trade without a price) ${equity.unknown === 1 ? "is" : "are"} left out. ` : ""}The server keeps the latest 66 days. </>
            : "Closed trades only, after the commission and swap recorded with each trade; open trades are not counted until they close. "}Not your official status: see <Link to="/dashboard/objectives" className="underline underline-offset-4">your Objectives page</Link>.</p>
        </>
      )}
      <TradeDetailSheet trade={openTrade} zone={zone} phone={phone} onClose={() => setOpenTrade(null)} />
    </section>
  );
}

/** The trading server's end-of-day figures for one calendar day (FYNX Trade accounts). */
function ServerDay({ day }: { day: CalendarEquityDay }) {
  const plain = (v: number) => `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const rows: Array<[string, string, number?]> = [
    [day.today ? "Balance now" : "Balance at the day's end", plain(day.balance)],
    [day.today ? "Equity now" : "Equity at the day's end", day.equity === null ? "No price for an open trade" : plain(day.equity)],
    ["Equity at the start", day.startEquity === null ? "Not recorded" : plain(day.startEquity)],
    ["Equity move", day.change === null ? "—" : money(day.change), day.change ?? 0],
    ["Closed that day", money(day.closedResult), day.closedResult],
    [day.today ? "Open trades now" : "Open trades at the end", day.openResult === null ? "—" : money(day.openResult), day.openResult ?? 0],
    ["Lowest equity", day.low === null ? "Not recorded" : plain(day.low)],
  ];
  if (day.openPositions !== null) rows.push(["Held through the reset", day.openPositions ? `${plural(day.openPositions, "trade")} · ${(day.openLots ?? 0).toFixed(2)} lots` : "None"]);
  if (day.swap) rows.push(["Swap charged at the day's end", money(day.swap), day.swap]);
  return (
    <div className="mt-2 rounded-md bg-secondary/40 p-2.5" data-testid="calendar-server-day">
      <p className="text-xs font-medium">On the trading server{day.today ? " · today so far" : ""}{day.late ? " · recorded late (the server was not running at the reset)" : ""}</p>
      <dl className="mt-1.5 grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:grid-cols-4">
        {rows.map(([k, v, n]) => <div key={k}><dt className="text-muted-foreground">{k}</dt><dd className={`font-semibold tabular-nums ${n === undefined ? "" : tone(n)}`}>{v}</dd></div>)}
      </dl>
    </div>
  );
}
