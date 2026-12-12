import TradingAccess from "@/components/TradingAccess";
import OrderProgress from "@/components/OrderProgress";
import AccountEquityHistory from "@/components/AccountEquityHistory";
import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Area, AreaChart, Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { ArrowLeft, BarChart3, KeyRound, Radio, TrendingUp, Wallet } from "lucide-react";
import { useAuth } from "@/contexts/AuthContext";
import { useTradingData, computeAnalytics } from "@/hooks/use-trading-data";
import { dataService } from "@/services/database";
import type { Challenge, TradingAccount } from "@/services/types";
import type { Trade } from "@/lib/tradingData";
import { publicAccountReference } from "@/lib/publicReferences";
import { readTimeZoneMode, saveTimeZoneMode, type TimeZoneMode } from "@/lib/tradeTiming";
import TradeTimingCard from "@/components/analytics/TradeTimingCard";
import TradingDaysCard from "@/components/analytics/TradingDaysCard";
import TradingCalendarCard from "@/components/analytics/TradingCalendarCard";
import InstrumentSessionCard from "@/components/analytics/InstrumentSessionCard";
import JournalSimulatorCard from "@/components/analytics/JournalSimulatorCard";
import JournalReplayCard from "@/components/analytics/JournalReplayCard";
import GlossaryTip from "@/components/GlossaryTip";
import { formatProfitFactor } from "@/lib/tradingData";
import LongShortCard from "@/components/analytics/LongShortCard";
import RMultipleCard from "@/components/analytics/RMultipleCard";
import StopManagementCard from "@/components/analytics/StopManagementCard";
import LiveTradeAccountCard from "@/components/LiveTradeAccountCard";
import { useEngine } from "@/trade-access/useEngine";
import type { TradingGateway } from "@/engine/gateway";
import { calendarEquityDays, type CalendarEquityDay } from "@/lib/calendarEquity";
import { ANALYTICS_RANGES, analyticsRangeLabel, filterByDateRange, type AnalyticsRange } from "@/lib/dateRange";

/** Glossary entry behind each analysis label ("?" button beside it). */
const METRIC_TERMS:Record<string,string>={"Win rate":"win-rate","Profit factor":"profit-factor","Avg. R:R":"risk-reward","Closed-trade drawdown":"drawdown","Average profit":"payoff-ratio","Average loss":"payoff-ratio","Expectancy":"expectancy","Best session":"sessions"};
const money=(v:number)=>new Intl.NumberFormat("en-US",{style:"currency",currency:"USD"}).format(v||0);
const safeDate=(v?:string)=>v&&Number.isFinite(new Date(v).getTime())?new Date(v).toLocaleDateString():"Pending";
export default function AccountWorkspace({gateway}:{gateway?:TradingGateway}={}){
  const {challengeId=""}=useParams(),{user}=useAuth(),data=useTradingData(challengeId); const [error,setError]=useState(""),[loading,setLoading]=useState(true),[challenge,setChallenge]=useState<Challenge|null>(null),[account,setAccount]=useState<TradingAccount|null>(null),[tab,setTab]=useState("overview");
  useEffect(() => {
    let active = true;
    setChallenge(null); setAccount(null); setError(""); setLoading(true);
    if (!user) { setLoading(false); return; }
    Promise.all([dataService.getChallenges(user.userId), dataService.getAccounts(user.userId)])
      .then(([challenges, accounts]) => {
        if (!active) return;
        const selected = challenges.find(item => item.challengeId === challengeId) ?? null;
        setChallenge(selected);
        const matches = selected ? accounts.filter(item => item.challengeId === selected.challengeId && (!selected.brokerAccountId || [item.accountId, item.login].includes(String(selected.brokerAccountId)))) : [];
        setAccount(matches.length === 1 ? matches[0] : null);
      })
      .catch(() => { if (active) setError("This account could not be loaded. Please retry or contact support."); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [challengeId, user]);
  // FYNX Trade accounts: live figures from the trading engine (nothing is called before it is connected).
  const onFynxTrade=account?.platform==="FYNX Trade", engine=useEngine(onFynxTrade?account.accountId:null,gateway,{pollMs:5000,enabled:onFynxTrade}), live=engine.snapshot?.metrics;
  // Open-trade equity per day for the Trading calendar, from the engine's end-of-day records (FYNX Trade accounts only).
  const snap=engine.snapshot, equityDays=useMemo(()=>onFynxTrade&&snap?calendarEquityDays(snap.state.dayCloses,{live:{state:snap.state,metrics:snap.metrics}}):undefined,[onFynxTrade,snap]);
  const trades=useMemo(()=>data.trades.filter(t=>t.challengeId===challengeId||!!account&&(t.accountId===account.accountId||t.accountId===account.login)),[data.trades,challengeId,account]); const a=computeAnalytics(trades);
  const curve=useMemo(()=>{let running=0;return [{label:"Start",balance:running},...trades.slice().reverse().map((t,i)=>({label:t.closeTime?new Date(t.closeTime).toLocaleDateString(undefined,{month:"short",day:"numeric"}):String(i+1),balance:Number((running+=t.pnl).toFixed(2))}))]},[trades]);
  const bySymbol=useMemo(()=>Object.entries(trades.reduce<Record<string,number>>((m,t)=>(m[t.symbol]=(m[t.symbol]||0)+t.pnl,m),{})).map(([symbol,pnl])=>({symbol,pnl})),[trades]);
  if (data.error) return <div className="premium-card"><p role="alert">{data.error}</p><Link to="/dashboard/accounts">Back to accounts</Link></div>;
  if(!challenge || data.loading)return <div className="premium-card py-16 text-center"><p className="font-semibold">{loading ? "Loading account workspace…" : error || "Account not found"}</p><Link className="mt-3 inline-block text-sm underline" to="/dashboard">Back to overview</Link></div>;
  return <div className="space-y-6 animate-fade-up">
    <div><Link to="/dashboard" className="inline-flex items-center gap-2 text-xs text-muted-foreground hover:text-foreground"><ArrowLeft size={14}/>All challenges</Link><div className="mt-4 flex flex-wrap items-start justify-between gap-4"><div><p className="text-xs uppercase tracking-[.2em] text-muted-foreground">Account workspace</p><h1 className="mt-1 text-2xl font-bold">{challenge.name}</h1><p className="mt-1 font-mono text-xs text-muted-foreground">Account {publicAccountReference(challenge)}</p></div><span className="rounded-full bg-secondary px-3 py-1 text-xs font-semibold capitalize">{challenge.status}</span></div></div>
    {challenge.orderId && <OrderProgress orderId={challenge.orderId}/>}
    <div className="flex gap-1 overflow-x-auto rounded-xl border bg-card p-1">{[["overview","Overview",Wallet],["metrix","Account MetriX",TrendingUp],["analysis","Analysis",BarChart3],["credentials","Credentials",KeyRound]].map(([id,label,Icon]:any)=><button key={id} onClick={()=>setTab(id)} className={`inline-flex shrink-0 items-center gap-2 rounded-lg px-4 py-2.5 text-sm font-medium ${tab===id?"bg-primary text-primary-foreground":"text-muted-foreground hover:bg-secondary"}`}><Icon size={15}/>{label}</button>)}</div>
    {tab==="overview"&&<><div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">{[[live?"Balance · live":"Balance",live?money(live.balance):account?.balance == null ? "—" : money(account.balance)],[live?"Equity · live":"Equity",live?money(live.equity):account?.equity == null ? "—" : money(account.equity)],["Net P/L",money(a?.totalPnl||0)],["Closed trades",trades.length]].map(([x,v])=><div className="premium-card" key={x}><p className="text-xs text-muted-foreground">{x}</p><p className="mt-2 text-2xl font-bold">{v}</p></div>)}</div>{onFynxTrade&&account&&<LiveTradeAccountCard engine={engine} accountId={account.accountId} startingBalance={challenge.accountSize}/>}<div className="grid gap-5 lg:grid-cols-2"><Info challenge={challenge} account={account}/><Status account={account}/></div><AccountEquityHistory key={`${user?.userId}:${challengeId}`} challengeId={challengeId} program={challenge.phase} initialPhase={challenge.currentPhase ?? 1} /></>}
    {tab==="metrix"&&<><div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">{[["Win rate",`${(a?.winRate||0).toFixed(1)}%`],["Profit factor",formatProfitFactor(a?.profitFactor)],["Avg. R:R",a?.avgRR!=null?a.avgRR.toFixed(2):"—"],["Closed-trade drawdown",`$${(a?.maxDrawdown||0).toFixed(2)}`]].map(([x,v])=><div className="premium-card" key={x}><p className="flex items-center gap-1 text-xs text-muted-foreground">{x}{METRIC_TERMS[x]&&<GlossaryTip term={METRIC_TERMS[x]}/>}</p><p className="mt-2 text-2xl font-bold">{v}</p></div>)}</div><Chart title="Cumulative closed-trade P/L" data={curve} dataKey="balance"/><div className="grid gap-5 lg:grid-cols-2"><Chart title="Results by instrument" data={bySymbol} dataKey="pnl" bar/><Metrics a={a}/></div></>}
    {tab==="analysis"&&<Analysis trades={trades} accountSize={challenge.accountSize} program={challenge.phase} equityDays={equityDays}/>} 
    {tab==="credentials"&&(account?.platform === "FYNX Trade" ? <div className="premium-card"><h2 className="font-semibold">Use your existing FYNX login</h2><p className="my-3 text-sm text-muted-foreground">Your FYNX Trade account is ready to view. Trading is not available yet. No separate trading password is needed.</p><Link className="underline" to={`/trade/access?account=${encodeURIComponent(account.accountId)}`}>Open FYNX Trade</Link></div> : <TradingAccess key={`${user?.userId}:${challengeId}`} accountId={account?.accountId} challengeId={challengeId}/>)}
  </div>
}
function Info({challenge:c,account:a}:{challenge:Challenge;account:TradingAccount|null}){return <div className="premium-card"><h2 className="font-semibold">Account information</h2><div className="mt-4 divide-y">{[["Account size",money(c.accountSize)],["Evaluation",c.phase.replace("-"," ")],["Style",c.style],["Started",safeDate(c.startDate)],["Broker account",c.accountReference||a?.login||c.brokerAccountId||"Pending"]].map(([k,v])=><div className="flex justify-between py-3 text-sm" key={k}><span className="text-muted-foreground">{k}</span><b className="capitalize">{v}</b></div>)}</div></div>}
function Status({account}:{account:TradingAccount|null}){return <div className="premium-card"><h2 className="font-semibold">Connection & access</h2><div className="mt-5 flex items-start gap-3"><span className="rounded-lg bg-secondary p-2"><Radio size={17}/></span><div><p className="text-sm font-semibold">{account?.platform === "FYNX Trade" ? "FYNX Trade access ready" : account?"Broker account provisioned":"Awaiting broker provisioning"}</p><p className="mt-1 text-xs text-muted-foreground">{account?.platform === "FYNX Trade" ? "Sign in with your existing FYNX login to view your account. Order placement is disabled." : account?"Stored credentials do not verify a live feed. Balance, equity and trade records show the latest stored data.":"Broker setup and verified market history are still required."}</p></div></div></div>}
function Chart({title,data,dataKey,bar=false}:{title:string;data:any[];dataKey:string;bar?:boolean}){return <div className="premium-card"><h2 className="font-semibold">{title}</h2><div className="mt-5 h-72">{data.length>1||bar&&data.length?<ResponsiveContainer width="100%" height="100%">{bar?<BarChart data={data}><CartesianGrid strokeDasharray="3 3" opacity={.2}/><XAxis dataKey="symbol" fontSize={10}/><YAxis fontSize={10}/><Tooltip/><Bar dataKey={dataKey} fill="currentColor" opacity={.75}/></BarChart>:<AreaChart data={data}><CartesianGrid strokeDasharray="3 3" opacity={.2}/><XAxis dataKey="label" fontSize={10}/><YAxis fontSize={10}/><Tooltip/><Area dataKey={dataKey} stroke="currentColor" fill="currentColor" fillOpacity={.12}/></AreaChart>}</ResponsiveContainer>:<div className="flex h-full items-center justify-center rounded-lg border border-dashed text-sm text-muted-foreground">Waiting for broker trade data</div>}</div></div>}
function Metrics({a}:{a:ReturnType<typeof computeAnalytics>}){return <div className="premium-card"><h2 className="font-semibold">General statistics</h2><div className="mt-4 divide-y">{[["Result",money(a?.totalPnl||0)],["Average profit",a?.avgWin?money(a.avgWin):"—"],["Average loss",a?.avgLoss?money(-a.avgLoss):"—"],["Expectancy",money(a?.expectancy||0)],["Best instrument",a?.bestPair||"—"],["Best session",a?.totalTrades?a.bestSession:"—"]].map(([k,v])=><div className="flex justify-between py-3 text-sm" key={k}><span className="flex items-center gap-1 text-muted-foreground">{k}{METRIC_TERMS[k]&&<GlossaryTip term={METRIC_TERMS[k]}/>}</span><b>{v}</b></div>)}</div></div>}
function Analysis({trades:allTrades,accountSize,program,equityDays:allEquityDays}:{trades:Trade[];accountSize:number;program:string;equityDays?:CalendarEquityDay[]}){const [range,setRange]=useState<AnalyticsRange>("All"),trades=useMemo(()=>filterByDateRange(allTrades,range,t=>t.closeTime),[allTrades,range]),equityDays=useMemo(()=>allEquityDays&&filterByDateRange(allEquityDays,range,d=>`${d.date}T12:00:00Z`),[allEquityDays,range]),a=useMemo(()=>computeAnalytics(trades),[trades]);const [zone,setZoneState]=useState<TimeZoneMode>(readTimeZoneMode),setZone=(m:TimeZoneMode)=>{setZoneState(m);saveTimeZoneMode(m)};return <><div className="flex flex-wrap items-center justify-between gap-3"><p className="text-xs text-muted-foreground" data-testid="analysis-range-status">{analyticsRangeLabel(range)} · showing {trades.length} of {allTrades.length} closed trades</p><div className="flex rounded-lg border p-1" role="group" aria-label="Analysis date range">{ANALYTICS_RANGES.map(x=><button type="button" aria-pressed={range===x} onClick={()=>setRange(x)} className={`rounded-md px-3 py-1.5 text-xs ${range===x?"bg-primary text-primary-foreground":"text-muted-foreground"}`} key={x}>{x}</button>)}</div></div><div className="premium-card"><h2 className="font-semibold">Automated account analysis</h2><p className="mt-3 text-sm leading-7 text-muted-foreground">{trades.length?`${range==="All"?"This account has":`In this period this account has`} ${trades.length} closed trade${trades.length===1?"":"s"} with a ${(a?.winRate||0).toFixed(1)}% win rate and ${money(a?.totalPnl||0)} net result. ${a?.avgRR!=null?`Average planned reward-to-risk is ${a.avgRR.toFixed(2)} and maximum`:"Maximum"} closed-trade drawdown is ${money(a?.maxDrawdown||0)}. Review the long/short split and instrument results below before changing risk.`:allTrades.length?"No closed trades in this period. Choose a longer range to see this account's analysis.":"Analysis will be generated from verified broker trades. No sample results are presented as real account performance."}</p></div><div className="grid gap-5 lg:grid-cols-2"><LongShortCard trades={trades}/><Metrics a={a}/></div><div className="grid gap-5 xl:grid-cols-2"><RMultipleCard trades={trades}/><StopManagementCard trades={trades}/></div><InstrumentSessionCard trades={trades}/><TradingCalendarCard trades={trades} zone={zone} equityDays={equityDays}/><div className="grid gap-5 xl:grid-cols-2"><TradeTimingCard trades={trades} mode={zone} onModeChange={setZone}/><TradingDaysCard trades={trades}/></div><JournalSimulatorCard trades={trades} accountSize={accountSize} program={program} periodLabel={analyticsRangeLabel(range).toLowerCase()}/><JournalReplayCard trades={trades} accountSize={accountSize} program={program} periodLabel={analyticsRangeLabel(range).toLowerCase()}/></>}

