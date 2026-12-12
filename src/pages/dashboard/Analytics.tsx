import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { analyticsAccounts } from "@/lib/analyticsAccounts";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { useTradingData, computeAnalytics } from "@/hooks/use-trading-data";
import { Activity, BarChart3, CalendarDays, Radio } from "lucide-react";
import type { ElementType } from "react";
import { ANALYTICS_RANGES, analyticsRangeLabel, filterByDateRange, type AnalyticsRange } from "@/lib/dateRange";
import { pnlByTradingDay, readTimeZoneMode, saveTimeZoneMode, type TimeZoneMode } from "@/lib/tradeTiming";
import TradeTimingCard from "@/components/analytics/TradeTimingCard";
import TradingDaysCard from "@/components/analytics/TradingDaysCard";
import TradingCalendarCard from "@/components/analytics/TradingCalendarCard";
import InstrumentSessionCard from "@/components/analytics/InstrumentSessionCard";
import JournalSimulatorCard from "@/components/analytics/JournalSimulatorCard";
import JournalReplayCard from "@/components/analytics/JournalReplayCard";
import LongShortCard from "@/components/analytics/LongShortCard";
import RMultipleCard from "@/components/analytics/RMultipleCard";
import StopManagementCard from "@/components/analytics/StopManagementCard";
import GlossaryTip from "@/components/GlossaryTip";
import { formatProfitFactor } from "@/lib/tradingData";
import LiveEquityHistoryCard from "@/components/LiveEquityHistoryCard";
import { useAuth } from "@/contexts/AuthContext";
import { dataService } from "@/services/database";
import type { Challenge, TradingAccount } from "@/services/types";
import type { TradingGateway } from "@/engine/gateway";
import { fynxTradeAccounts } from "@/components/LiveObjectivesCard";
import { useEngine } from "@/trade-access/useEngine";
import { calendarEquityDays } from "@/lib/calendarEquity";

/** Glossary entries for the headline and trade-quality labels. */
const LABEL_TERMS:Record<string,string>={"Win rate":"win-rate","Profit factor":"profit-factor","Expectancy":"expectancy","Closed-trade drawdown":"drawdown","Payoff ratio":"payoff-ratio","Below peak now":"drawdown"};

const money=(v:number)=>`${v>=0?"+":"-"}$${Math.abs(v).toFixed(2)}`;
export default function Analytics({ gateway }: { gateway?: TradingGateway } = {}){
  // Which account the page analyses: `?account=<challenge id>` (shortcuts link here with it), else the main account.
  const [params,setParams]=useSearchParams(), chosen=params.get("account")||undefined;
  const data=useTradingData(chosen),[range,setRange]=useState<AnalyticsRange>("All");
  const { user } = useAuth();
  const userId = user?.userId;
  // The account picker, and finding accounts on FYNX Trade for the balance/equity chart and the calendar.
  const [challenges, setChallenges] = useState<Challenge[]>([]);
  const [accounts, setAccounts] = useState<TradingAccount[]>([]);
  useEffect(() => {
    setChallenges([]); setAccounts([]);
    if (!userId) return;
    let active = true;
    Promise.all([dataService.getChallenges(userId), dataService.getAccounts(userId)])
      .then(([c, a]) => { if (active) { setChallenges(c); setAccounts(a); } })
      .catch(() => { /* the live chart is extra; the recorded analytics still show */ });
    return () => { active = false; };
  }, [userId]);
  const pickable=useMemo(()=>analyticsAccounts(challenges),[challenges]);
  const pick=(id:string)=>setParams(prev=>{const next=new URLSearchParams(prev);next.set("account",id);return next;},{replace:true});
  // Trading-day keys are dates; noon UTC keeps them inside the calendar-day range.
  const keepDay = useCallback((day: string) => filterByDateRange([day], range, d => `${d}T12:00:00Z`).length > 0, [range]);
  const [zone,setZoneState]=useState<TimeZoneMode>(readTimeZoneMode);
  const setZone=(m:TimeZoneMode)=>{setZoneState(m);saveTimeZoneMode(m)};
  const trades=useMemo(()=>filterByDateRange(data.trades,range,t=>t.closeTime),[data.trades,range]);
  // Trading calendar "Equity with open trades": only when the account these records belong to runs on FYNX Trade
  // (same account the page shows, never another one); nothing is called before the engine is connected.
  const calendarAccount=useMemo(()=>data.challengeId?fynxTradeAccounts(challenges,accounts).find(x=>x.challenge.challengeId===data.challengeId):undefined,[challenges,accounts,data.challengeId]);
  const calendarEngine=useEngine(calendarAccount?.accountId??null,gateway,{pollMs:30_000,enabled:Boolean(calendarAccount)});
  const calendarSnap=calendarAccount?calendarEngine.snapshot:null;
  const equityDays=useMemo(()=>calendarSnap?filterByDateRange(calendarEquityDays(calendarSnap.state.dayCloses,{live:{state:calendarSnap.state,metrics:calendarSnap.metrics}}),range,d=>`${d.date}T12:00:00Z`):undefined,[calendarSnap,range]);
  const analytics=computeAnalytics(trades);
  const curve=useMemo(()=>{let total=0;return trades.slice().reverse().map((t,i)=>({name:t.closeTime?new Date(t.closeTime).toLocaleDateString(undefined,{month:"short",day:"numeric"}):`Trade ${i+1}`,pnl:Number((total+=t.pnl).toFixed(2))}))},[trades]);
  const stats=["Total trades",analytics?.totalTrades||0,"Net P/L",money(analytics?.totalPnl||0),"Win rate",`${(analytics?.winRate||0).toFixed(1)}%`,"Profit factor",formatProfitFactor(analytics?.profitFactor),"Expectancy",money(analytics?.expectancy||0),"Closed-trade drawdown",`$${(analytics?.maxDrawdown||0).toFixed(2)}`];
  const tradingDays=useMemo(()=>pnlByTradingDay(trades).length,[trades]);
  const payoff=analytics&&analytics.avgLoss>0&&analytics.avgWin>0?(analytics.avgWin/analytics.avgLoss).toFixed(2):"—";
  const quality:Array<[string,string,string]>=[["Average win",analytics?.avgWin?money(analytics.avgWin):"—","Mean of winning trades"],["Average loss",analytics?.avgLoss?money(-analytics.avgLoss):"—","Mean of losing trades"],["Payoff ratio",payoff,"Average win ÷ average loss"],["Longest win streak",String(analytics?.maxConsWins||0),"Winning trades in a row"],["Longest losing streak",String(analytics?.maxConsLosses||0),"Losing trades in a row"],["Below peak now",`$${(analytics?.currentDrawdown||0).toFixed(2)}`,"Closed P/L under its highest point"]];
  if (data.loading || data.error) return <div className="space-y-4"><h1 className="text-2xl font-bold">Analytics</h1><p role={data.error ? "alert" : "status"}>{data.error || "Loading account records…"}</p></div>;
  return <div className="space-y-6 animate-fade-up">
    <div className="flex flex-wrap items-end justify-between gap-3"><div><h1 className="text-2xl font-bold tracking-tight">Analytics</h1><p className="mt-1 text-sm text-muted-foreground">Recorded closed-trade performance · {data.accountName}</p><p className="mt-1 text-xs text-muted-foreground">{analyticsRangeLabel(range)} · showing {trades.length} of {data.trades.length} closed trades</p></div>{pickable.length>1&&<label className="flex w-full flex-col gap-1 text-xs text-muted-foreground sm:w-auto">Account<select data-testid="analytics-account" value={data.challengeId??""} onChange={e=>pick(e.target.value)} className="h-9 w-full sm:min-w-[14rem] rounded-lg border bg-background px-2 text-sm text-foreground">{!data.challengeId&&<option value="">Choose an account</option>}{pickable.map(x=><option key={x.id} value={x.id}>{x.label}</option>)}</select></label>}<div className="flex rounded-lg border p-1" aria-label="Analytics date range">{ANALYTICS_RANGES.map(x=><button type="button" aria-pressed={range===x} onClick={()=>setRange(x)} className={`rounded-md px-3 py-1.5 text-xs ${range===x?"bg-primary text-primary-foreground":"text-muted-foreground"}`} key={x}>{x}</button>)}</div></div>
    {data.loading && <p role="status">Loading trading records…</p>}{data.error && <p role="alert">{data.error}</p>}
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">{Array.from({length:6},(_,i)=><div className="premium-card" key={String(stats[i*2])}><p className="flex items-center gap-1 text-xs text-muted-foreground">{stats[i*2]}{LABEL_TERMS[String(stats[i*2])]&&<GlossaryTip term={LABEL_TERMS[String(stats[i*2])]}/>}</p><p className="mt-2 text-xl font-bold">{stats[i*2+1]}</p></div>)}</div>
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6" data-testid="trade-quality">{quality.map(([k,v,d])=><div className="rounded-xl border bg-card/60 px-4 py-3" key={k}><p className="flex items-center gap-1 text-xs text-muted-foreground">{k}{LABEL_TERMS[k]&&<GlossaryTip term={LABEL_TERMS[k]}/>}</p><p className="mt-1 text-lg font-bold">{v}</p><p className="text-[11px] text-muted-foreground">{d}</p></div>)}</div>
    <div className="grid gap-5 lg:grid-cols-[2fr_1fr]">
      <div className="premium-card"><div className="flex items-center justify-between"><div><h3 className="font-semibold">Cumulative P/L</h3><p className="text-xs text-muted-foreground">Recorded closed trades · {range}</p></div><BarChart3 size={18}/></div><div className="mt-5 h-72">{curve.length?<ResponsiveContainer width="100%" height="100%"><AreaChart data={curve}><defs><linearGradient id="pnl" x1="0" y1="0" x2="0" y2="1"><stop offset="5%" stopColor="currentColor" stopOpacity={.25}/><stop offset="95%" stopColor="currentColor" stopOpacity={0}/></linearGradient></defs><CartesianGrid strokeDasharray="3 3" opacity={.25}/><XAxis dataKey="name" fontSize={11}/><YAxis fontSize={11}/><Tooltip/><Area type="monotone" dataKey="pnl" stroke="currentColor" fill="url(#pnl)" strokeWidth={2}/></AreaChart></ResponsiveContainer>:<div className="flex h-full flex-col items-center justify-center rounded-lg border border-dashed"><Activity className="text-muted-foreground"/><p className="mt-3 text-sm font-semibold">No closed trades in this period</p><p className="mt-1 max-w-sm text-center text-xs text-muted-foreground">The cumulative P/L chart uses recorded closed trades in the selected period. It does not include open-position equity.</p></div>}</div></div>
      <div className="premium-card"><h3 className="font-semibold">Data status</h3><div className="mt-5 space-y-4">{([[Radio,data.brokerConnected?"Broker connected":"Live feed unverified",data.brokerConnected?"Listening for verified trade events":"Stored records do not establish a live connection"],[CalendarDays,`${tradingDays} trading day${tradingDays===1?"":"s"}`,`${range} · days run 22:00–22:00 UTC · from closed trades`],[Activity,trades.length?"Recorded analytics":"No trade history in this range","This workspace stays ready before purchase"]] as Array<[ElementType,string,string]>).map(([Icon,t,d])=><div className="flex gap-3" key={t}><span className="rounded-lg bg-secondary p-2"><Icon size={16}/></span><div><p className="text-sm font-medium">{t}</p><p className="text-xs text-muted-foreground">{d}</p></div></div>)}</div></div>
    </div>
    <div className="grid gap-5 lg:grid-cols-2"><div className="premium-card"><h3 className="font-semibold">Session performance</h3><div className="mt-4 space-y-3">{Object.entries(analytics?.sessions||{London:0,"New York":0,Asia:0}).map(([x,v])=><div className="flex items-center justify-between rounded-lg bg-secondary/50 px-4 py-3" key={x}><span className="text-sm">{x}</span><b>{money(v)}</b></div>)}</div></div><div className="premium-card"><h3 className="font-semibold">Instrument performance</h3><div className="mt-4 space-y-3">{analytics?.instruments.length?analytics.instruments.slice(0,6).map(([x,v])=><div className="flex items-center justify-between rounded-lg bg-secondary/50 px-4 py-3" key={x}><span className="text-sm">{x} <small className="text-muted-foreground">· {v.count} trades</small></span><b>{money(v.pnl)}</b></div>):<p className="rounded-lg bg-secondary/50 p-5 text-sm text-muted-foreground">Pairs will be ranked here after trading begins.</p>}</div></div></div>
    <LiveEquityHistoryCard key={data.challengeId??""} preferredChallengeId={data.challengeId} challenges={challenges} accounts={accounts} gateway={gateway} keep={keepDay} periodLabel={analyticsRangeLabel(range)}/>
    <TradingCalendarCard trades={trades} zone={zone} equityDays={equityDays}/>
    <div className="grid gap-5 xl:grid-cols-2"><TradeTimingCard trades={trades} mode={zone} onModeChange={setZone}/><TradingDaysCard trades={trades}/></div>
    <InstrumentSessionCard trades={trades}/>
    <div className="grid gap-5 xl:grid-cols-2"><LongShortCard trades={trades} description="Buy and Sell trades compared across the closed trades in this period."/><RMultipleCard trades={trades}/></div>
    <StopManagementCard trades={trades}/>
    <JournalSimulatorCard trades={trades} accountSize={data.accountSize} periodLabel={analyticsRangeLabel(range).toLowerCase()}/>
    <JournalReplayCard trades={trades} accountSize={data.accountSize} periodLabel={analyticsRangeLabel(range).toLowerCase()}/>
  </div>
}

