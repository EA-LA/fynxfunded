import type { DocumentData } from "firebase/firestore";
import { journalSessionForUtcHour } from "@/lib/tradingDayClock";

export interface Trade { id:string; accountId:string; challengeId:string; symbol:string; type:"Buy"|"Sell"; openTime:string; closeTime:string; lots:number; pnl:number; pips:number; duration:string; riskPercent:number|null; rr:number|null; /** Result in R (P/L ÷ dollars at risk at entry); null/missing when no risk was recorded. */ rMultiple?:number|null; session:"London"|"New York"|"Asia"; result:"Win"|"Loss"|"Breakeven"; closedBy?:string; platform?:"FYNX Trade"; /** Prices and costs for the trade detail sheet; each null when the record does not carry it. */ details?:TradeDetails }
/** What a trade record says beyond the journal columns. null = not recorded (never shown as 0). */
export interface TradeDetails { entryPrice:number|null; exitPrice:number|null; grossProfit:number|null; commission:number|null; swap:number|null; stopLossAtEntry:number|null; takeProfitAtEntry:number|null; stopLossAtClose:number|null; takeProfitAtClose:number|null; riskAmount:number|null; positionId:string }
export interface AccountObjectives { profitTarget:{current:number;target:number}; dailyLoss:{current:number;limit:number}; maxLoss:{current:number;limit:number}; minTradingDays:{current:number;target:number}; consistency:{largestWinDay:number;threshold:number}|null }
export interface PayoutInfo { availableBalance:number; eligibleAmount:number; nextWindow:string; method:string; isEligible:boolean; ineligibleReason:string; history:PayoutRecord[] }
export interface PayoutRecord { id:string; date:string; amount:number; status:"Pending"|"Approved"|"Paid"|"Rejected"; method:string }
export interface TradingData { hasAccount:boolean; hasTrades:boolean; trades:Trade[]; objectives:AccountObjectives|null; payout:PayoutInfo|null; loading:boolean; error:string; accountName:string; accountSize:number; balance:number|null; equity:number|null; brokerConnected:boolean; evaluationAt:string; /** Document id of the challenge these records belong to (absent when there is none). */ challengeId?:string }

export const numeric = (value: unknown): number | null => {
  if ((typeof value !== "number" && typeof value !== "string") || typeof value === "string" && value.trim() === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};
export function timestamp(value: unknown): string {
  try {
    const date = value && typeof value === "object" && "toDate" in value
      ? (value as { toDate: () => Date }).toDate()
      : typeof value === "string" || value instanceof Date ? new Date(value) : null;
    return date && Number.isFinite(date.getTime()) ? date.toISOString() : "";
  } catch { return ""; }
}

/** Plain words for how a position was closed (records from the FYNX Trade engine carry `closeReason`). */
export const CLOSE_REASON_LABELS: Record<string, string> = {
  manual: "Closed by you", stop_loss: "Stop loss", take_profit: "Take profit",
  daily_loss_limit: "Daily loss limit", maximum_loss_limit: "Maximum loss limit", target_reached: "Target reached",
  weekend_close: "Closed before the weekend",
  stop_out: "Margin stop out",
  partial_take_profit: "Partial take profit",
  close_by: "Closed against opposite trade",
};

export function mapClosedTrade(id: string, data: DocumentData): Trade | null {
  // updatedAt is not evidence that an open position has closed.
  const closeTime = timestamp(data.closeTime ?? data.closedAt);
  const openTime = timestamp(data.openTime ?? data.openedAt);
  let pnl = numeric(data.netProfit ?? data.pnl ?? data.profit);
  const costs = [data.commission, data.swap, data.fees].map(value => value == null ? 0 : numeric(value));
  if (data.netProfit == null && data.pnlBasis !== "net") {
    if (costs.some(value => value === null)) return null;
    if (data.pnlBasis === "gross_signed_costs") pnl = pnl === null ? null : pnl + costs.reduce<number>((sum, value) => sum + value!, 0);
    else if (costs.some(value => value !== 0)) return null;
  }
  if (pnl !== null && !Number.isFinite(pnl)) return null;
  if (!closeTime || pnl === null || ["open", "pending", "cancelled", "canceled"].includes(String(data.status).toLowerCase())) return null;
  if (openTime && closeTime < openTime) return null;
  const minutes = openTime ? Math.round((Date.parse(closeTime) - Date.parse(openTime)) / 60000) : null;
  const hour = openTime ? new Date(openTime).getUTCHours() : new Date(closeTime).getUTCHours();
  const inferredSession = journalSessionForUtcHour(hour);
  return {
    id, accountId: String(data.accountId ?? data.brokerAccountId ?? ""), challengeId: String(data.challengeId ?? ""),
    symbol: String(data.symbol ?? data.instrument ?? "—"), type: String(data.type ?? data.side).toLowerCase() === "sell" ? "Sell" : "Buy",
    openTime, closeTime, pnl, lots: numeric(data.lots ?? data.volume) ?? 0, pips: numeric(data.pips) ?? 0,
    duration: minutes === null ? "—" : minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`,
    // Risk fields stay empty (null) when a record does not carry them: 0 would read as "no risk taken".
    riskPercent: numeric(data.riskPercent ?? data.riskPct), rr: numeric(data.rr ?? data.riskReward),
    rMultiple: recordedRMultiple(data, pnl),
    session: ["Asia", "London", "New York"].includes(data.session) ? data.session : inferredSession,
    result: pnl > 0 ? "Win" : pnl < 0 ? "Loss" : "Breakeven",
    ...(typeof data.closeReason === "string" && CLOSE_REASON_LABELS[data.closeReason] ? { closedBy: CLOSE_REASON_LABELS[data.closeReason] } : {}),
    ...(data.source === "fynx-trade-engine" ? { platform: "FYNX Trade" as const } : {}),
    details: tradeDetails(data),
  };
}

/** A price on a record: a positive number, else null (0 or missing means "not set"). */
const price = (value: unknown): number | null => { const n = numeric(value); return n !== null && n > 0 ? n : null; };
/** A money amount on a record; null when missing or not a number. */
const amount = (value: unknown): number | null => value == null ? null : numeric(value);

/**
 * Entry/exit prices, costs and stop loss / take profit of one trade record.
 * FYNX Trade engine records (src/engine/ledger.ts) carry every field; broker
 * imports may use openPrice/closePrice and stopLoss/takeProfit instead.
 */
export function tradeDetails(data: DocumentData): TradeDetails {
  return {
    entryPrice: price(data.entryPrice ?? data.openPrice), exitPrice: price(data.exitPrice ?? data.closePrice),
    grossProfit: amount(data.grossProfit), commission: amount(data.commission), swap: amount(data.swap),
    stopLossAtEntry: price(data.stopLossAtEntry), takeProfitAtEntry: price(data.takeProfitAtEntry),
    stopLossAtClose: price(data.stopLossAtClose ?? data.stopLoss ?? data.sl), takeProfitAtClose: price(data.takeProfitAtClose ?? data.takeProfit ?? data.tp),
    riskAmount: (() => { const n = numeric(data.riskAmount); return n !== null && n > 0 ? n : null; })(),
    positionId: typeof data.positionId === "string" ? data.positionId : typeof data.ticket === "string" || typeof data.ticket === "number" ? String(data.ticket) : "",
  };
}

/** The trade's result in R: the stored rMultiple, else P/L ÷ the dollars risked at entry; null without risk data. */
export function recordedRMultiple(data: DocumentData, pnl: number): number | null {
  const stored = numeric(data.rMultiple);
  if (stored !== null) return stored;
  const risk = numeric(data.riskAmount);
  return risk !== null && risk > 0 ? Math.round(pnl / risk * 100) / 100 : null;
}

const meanOf = (values: (number | null | undefined)[]): number | null => {
  const known = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  return known.length ? known.reduce((a, b) => a + b, 0) / known.length : null;
};

export function belongsToAccount(trade: Trade, challenge: DocumentData | undefined, account: DocumentData | undefined): boolean {
  const challengeId = challenge?.id ?? challenge?.challengeId;
  const accountIds = [account?.id, account?.accountId, account?.brokerAccountId, account?.login, challenge?.accountId, challenge?.brokerAccountId].filter(Boolean).map(String);
  if (trade.challengeId && challengeId && trade.challengeId !== challengeId) return false;
  if (trade.accountId) return accountIds.includes(trade.accountId);
  return Boolean(challengeId && trade.challengeId === challengeId);
}

export function recordedObjectives(challenge?: DocumentData): AccountObjectives | null {
  // Only the persisted versioned evaluation contains both the purchased rules
  // and equity-based metrics. Closed P/L alone cannot prove a risk allowance.
  const evaluation = challenge?.rulePolicyEvaluation, rule = evaluation?.rule, state = evaluation?.state, metrics = state?.metrics;
  if (!timestamp(challenge?.lastRuleEvaluationAt) || !rule || !metrics || evaluation.policy_version !== challenge?.rulePolicyVersion) return null;
  if (rule.name !== `${challenge?.rulePolicyVersion}:${challenge?.phase}:${challenge?.currentPhase ?? 1}` || rule.starting_balance !== String(challenge?.accountSize) || challenge?.rulePolicy?.phase !== (challenge?.currentPhase ?? 1)) return null;
  const size = numeric(rule.starting_balance), dailyLimit = numeric(rule.daily_loss_percent), maxLimit = numeric(rule.max_loss_percent);
  const profit = numeric(metrics.profit), target = numeric(rule.profit_target_percent), dailyUsed = numeric(metrics.daily_used_percent), maxUsed = numeric(metrics.max_used_percent), days = numeric(metrics.trading_days), minDays = numeric(rule.min_trading_days);
  if (size === null || size <= 0 || [dailyLimit, maxLimit, profit, target, dailyUsed, maxUsed, days, minDays].some(x => x === null)) return null;
  return {
    profitTarget: {current: profit! / size * 100, target: target!},
    dailyLoss: {current: dailyUsed! / 100 * dailyLimit!, limit: dailyLimit!},
    maxLoss: {current: maxUsed! / 100 * maxLimit!, limit: maxLimit!},
    minTradingDays: {current: days!, target: minDays!},
    consistency: numeric(metrics.consistency_share_percent) !== null && numeric(rule.consistency_percent) !== null
      ? {largestWinDay: numeric(metrics.consistency_share_percent)!, threshold: numeric(rule.consistency_percent)!} : null,
  };
}

export function selectTradingData(accounts: DocumentData[], challenges: DocumentData[], allTrades: Trade[], challengeId?: string): Omit<TradingData, "loading" | "error"> {
  const challenge = challengeId ? challenges.find(x => x.id === challengeId) : challenges.find(x => ["active", "passed", "funded"].includes(x.status)) ?? challenges[0];
  const boundAccount = challenge?.brokerAccountId || challenge?.accountId;
  const matches = challenge ? accounts.filter(x => (!x.challengeId || x.challengeId === challenge.id) && (boundAccount
    ? [x.id, x.accountId, x.brokerAccountId, x.login].filter(Boolean).map(String).includes(String(boundAccount))
    : x.challengeId === challenge.id)) : [];
  const account = matches.find(x => x.status === "active") ?? matches[0];
  const trades = allTrades.filter(t => belongsToAccount(t, challenge, account)).sort((a,b) => Date.parse(b.closeTime) - Date.parse(a.closeTime));
  return {
    hasAccount: Boolean(challenge || account), hasTrades: trades.length > 0, trades,
    ...(challenge?.id ? { challengeId: String(challenge.id) } : {}),
    objectives: recordedObjectives(challenge), payout: null,
    accountName: String(challenge?.name || account?.login || "No active challenge"),
    accountSize: numeric(challenge?.accountSize) ?? 0,
    balance: numeric(account?.balance), equity: numeric(account?.equity),
    // A login or historical trade does not establish current feed health.
    brokerConnected: false, evaluationAt: timestamp(challenge?.lastRuleEvaluationAt),
  };
}

export function computeAnalytics(trades: Trade[]) {
  if (!trades.length) return null;
  const ordered = [...trades].sort((a,b) => Date.parse(a.closeTime) - Date.parse(b.closeTime));
  const wins = trades.filter(t => t.pnl > 0), losses = trades.filter(t => t.pnl < 0);
  const grossProfit = wins.reduce((sum,t) => sum + t.pnl, 0), grossLoss = -losses.reduce((sum,t) => sum + t.pnl, 0);
  const totalPnl = grossProfit - grossLoss;
  const sessions = {London: 0, "New York": 0, Asia: 0}, instruments: Record<string, {pnl:number;count:number}> = {};
  let maxConsWins = 0, maxConsLosses = 0, cw = 0, cl = 0, maxDrawdown = 0, peak = 0, runningPnl = 0;
  for (const trade of ordered) {
    cw = trade.pnl > 0 ? cw + 1 : 0; cl = trade.pnl < 0 ? cl + 1 : 0;
    maxConsWins = Math.max(maxConsWins, cw); maxConsLosses = Math.max(maxConsLosses, cl);
    runningPnl += trade.pnl; peak = Math.max(peak, runningPnl); maxDrawdown = Math.max(maxDrawdown, peak - runningPnl);
    sessions[trade.session] += trade.pnl;
    instruments[trade.symbol] ??= {pnl:0,count:0}; instruments[trade.symbol].pnl += trade.pnl; instruments[trade.symbol].count++;
  }
  const sorted = Object.entries(instruments).sort((a,b) => b[1].pnl - a[1].pnl);
  return {
    totalTrades: trades.length, totalPnl, winRate: wins.length / trades.length * 100,
    avgWin: wins.length ? grossProfit / wins.length : 0, avgLoss: losses.length ? grossLoss / losses.length : 0,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? Infinity : 0,
    expectancy: totalPnl / trades.length, maxDrawdown, currentDrawdown: peak - runningPnl,
    // Averages over the trades that carry the value; null when none do (shown as "—", not 0).
    avgRisk: meanOf(trades.map(t => t.riskPercent)),
    avgRR: meanOf(trades.map(t => t.rr)),
    maxConsWins, maxConsLosses, sessions, instruments: sorted,
    bestSession: Object.entries(sessions).sort((a,b) => b[1] - a[1])[0][0],
    bestPair: sorted[0]?.[0] ?? "—", worstPair: sorted[sorted.length - 1]?.[0] ?? "—",
  };
}

/**
 * Profit factor for display. With no losing trades the ratio is unbounded
 * (Infinity), which used to show as the word "Infinity"; say what it means.
 */
export function formatProfitFactor(profitFactor: number | undefined | null): string {
  if (profitFactor === undefined || profitFactor === null || Number.isNaN(profitFactor)) return "0.00";
  return Number.isFinite(profitFactor) ? profitFactor.toFixed(2) : "No losses yet";
}
