import Decimal from "decimal.js";
import type {
  AccountMetrics, AccountState, AlertRequest, BreakEvenTrigger, CloseReason, DayClose, DayLow, Deal, EngineEvent, EntryRisk, ExpiredOrder, InstrumentSpec, OcoCancelledOrder, OrderRequest, PartialTakeProfit, PendingOrder, Position, NearLimitWarning, NoticeChange, NoticeKind, NoticePrefs, PriceAlert, Quote, QuoteBook, RuleSet, Side, TargetReport, TriggeredAlert,
} from "./types";
import { EngineError } from "./types";
import { formatUtc, isMarketOpen, marketState } from "./hours";
import { activeNewsWindow, newsWindowMessage, type NewsState } from "./news";
import { inWeekendCutoff, weekendCloseMessage } from "./weekend";
import { stopOutFirst, stoppedOut } from "./stop-out";
import { exposureLimits, stateExposureBreach, type ExposureState } from "./exposure";
import { hedgeHoldsFill, hedgeProblem } from "./hedging";
import { stopsOnTarget } from "./target-stop";
import { changeRiskProblem, newOrderRiskProblem, tradeRiskRule, type RiskAtStop } from "./trade-risk";

/**
 * FYNX trading engine core: pure, deterministic functions. Every function takes
 * the current state and returns a new state plus events; nothing is mutated and
 * nothing reads the clock. A host (Cloud Function, FYNX API worker) supplies
 * quotes, the time and ids, stores the state, and publishes the events.
 *
 * Money is computed with decimal.js and rounded to cents.
 */

export interface EngineContext {
  specs: Record<string, InstrumentSpec | undefined>;
  quotes: QuoteBook;
  rules: RuleSet;
  now: number;
  /** Quotes older than this are refused for execution. */
  maxQuoteAgeMs: number;
  newId: (prefix: string) => string;
  /**
   * The owner's restricted news windows (src/engine/news.ts). Only with
   * `enforce: true` are new orders and pending-price moves refused inside a
   * window on the pairs it affects. Missing = no news rule.
   */
  news?: NewsState;
  /**
   * The owner's "pause new trading" switch with `holdPending: true`
   * (src/engine/trading-pause.ts): while true, pending orders already waiting
   * do not fill. Stops, targets, trailing stops, expiry and loss limits keep
   * working. Missing/false = pending orders fill at their price as usual.
   */
  holdPendingFills?: boolean;
}

export interface Step {
  state: AccountState;
  events: EngineEvent[];
}

const cash = (v: Decimal.Value) => new Decimal(v).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();

export function spec(ctx: Pick<EngineContext, "specs">, symbol: string): InstrumentSpec {
  const s = ctx.specs[symbol];
  if (!s) throw new EngineError("unknown_symbol", `${symbol} is not available on this account.`);
  return s;
}

/** A quote that is fresh, consistent and usable for execution. */
export function executableQuote(ctx: Pick<EngineContext, "quotes" | "now" | "maxQuoteAgeMs">, symbol: string): Quote {
  const q = ctx.quotes[symbol];
  if (!q || q.symbol !== symbol) throw new EngineError("no_quote", `No price for ${symbol} right now.`);
  if (!Number.isFinite(q.bid) || !Number.isFinite(q.ask) || q.bid <= 0 || q.ask < q.bid) throw new EngineError("bad_quote", `The ${symbol} price is not valid.`);
  if (q.time > ctx.now + 1000 || ctx.now - q.time > ctx.maxQuoteAgeMs) throw new EngineError("stale_quote", `The ${symbol} price is out of date.`);
  return q;
}

/** Refuses trading actions while the instrument's market is closed (weekend, holiday, outside its hours). */
export function assertMarketOpen(s: InstrumentSpec, now: number) {
  if (isMarketOpen(s.hours, now)) return;
  const st = marketState(s.hours, now);
  throw new EngineError("market_closed", `The ${s.symbol} market is closed${st.reason && st.reason !== "Outside trading hours" ? ` (${st.reason})` : ""}${st.nextChange ? `; it opens ${formatUtc(st.nextChange)}` : ""}. Nothing was sent.`);
}

/**
 * Why a waiting pending order on this symbol must not fill right now, or null:
 * "paused" = the owner paused new trading and chose to hold pending orders too;
 * "news" = an enforced restricted news window with `holdPending` is in force on
 * the pair. The order stays in the book and is checked again on every step;
 * when the hold ends the first fresh price decides, like after a weekend gap
 * (a limit fills at its price or better, a stop at the market).
 */
export function pendingFillHold(symbol: string, ctx: Pick<EngineContext, "specs" | "news" | "now" | "holdPendingFills">): "paused" | "news" | null {
  if (ctx.holdPendingFills) return "paused";
  const s = ctx.specs[symbol];
  if (s && ctx.news?.enforce && ctx.news.holdPending && activeNewsWindow(ctx.news.windows, s, ctx.now)) return "news";
  return null;
}

/** Refuses opening trades on a pair inside an enforced restricted news window (closing and risk changes are never refused). */
export function assertNoNewsWindow(s: InstrumentSpec, ctx: Pick<EngineContext, "news" | "now">) {
  if (!ctx.news?.enforce) return;
  const w = activeNewsWindow(ctx.news.windows, s, ctx.now);
  if (w) throw new EngineError("news_window", newsWindowMessage(w, s.symbol));
}

/**
 * "No weekend holding" (RuleSet.weekendCloseMinutes): from the cutoff before
 * the weekend close, new market orders are refused with `weekend_close`.
 * Pending orders may still be placed; they do not fill until the reopen.
 */
export function assertWeekendOpen(s: InstrumentSpec, ctx: Pick<EngineContext, "rules" | "now">) {
  const c = inWeekendCutoff(s.hours, ctx.now, ctx.rules.weekendCloseMinutes);
  if (c) throw new EngineError("weekend_close", weekendCloseMessage(s.symbol, c, formatUtc));
}

/**
 * Open-exposure limits (RuleSet.maxOpenLots / maxOpenTrades): refuses a change
 * that would take the account past a limit (`exposure_limit`). Fills of
 * waiting orders are never checked: they already count while waiting.
 */
export function assertExposure(before: ExposureState, after: ExposureState, rules: Pick<RuleSet, "maxOpenLots" | "maxOpenTrades">) {
  const b = stateExposureBreach(before, after, exposureLimits(rules));
  if (b) throw new EngineError("exposure_limit", b.message);
}

/** Whether the account's weekend rule says this symbol must be flat right now. */
export function weekendFlat(symbol: string, ctx: Pick<EngineContext, "specs" | "rules" | "now">): boolean {
  const s = ctx.specs[symbol];
  return !!s && !!inWeekendCutoff(s.hours, ctx.now, ctx.rules.weekendCloseMinutes);
}

const mid = (q: Quote) => (q.bid + q.ask) / 2;

/** How many US dollars one unit of `currency` is worth, from the quote book. */
export function usdPerUnit(quotes: QuoteBook, currency: string): number {
  if (currency === "USD") return 1;
  const direct = quotes[`${currency}USD`];
  if (direct) return mid(direct);
  const inverse = quotes[`USD${currency}`];
  if (inverse) return 1 / mid(inverse);
  throw new EngineError("no_conversion", `No ${currency}/USD price to convert profit into dollars.`);
}

/** Closing price for a position: buys close at the bid, sells at the ask. */
export const closingPrice = (side: Side, q: Quote) => (side === "buy" ? q.bid : q.ask);
/** Opening price for a market order: buys at the ask, sells at the bid. */
export const openingPrice = (side: Side, q: Quote) => (side === "buy" ? q.ask : q.bid);

export function profitUsd(s: InstrumentSpec, side: Side, lots: number, entry: number, exit: number, quotes: QuoteBook): number {
  const quoteCcy = new Decimal(exit).minus(entry).times(side === "buy" ? 1 : -1).times(s.contractSize).times(lots);
  return cash(quoteCcy.times(usdPerUnit(quotes, s.quote)));
}

export function marginUsd(s: InstrumentSpec, lots: number, quotes: QuoteBook): number {
  return cash(new Decimal(lots).times(s.contractSize).times(usdPerUnit(quotes, s.base)).div(s.leverage));
}

const commission = (s: InstrumentSpec, lots: number) => cash(new Decimal(lots).times(s.commissionPerLotPerSide));

export function tradingDayKey(now: number, resetHourUtc: number): string {
  return new Date(now - resetHourUtc * 3_600_000).toISOString().slice(0, 10);
}

/**
 * Account figures at the current prices. Never throws for missing prices: an
 * open position whose own price or dollar conversion is not in the quote book
 * yet (e.g. right after a restart) is left out of the open P/L and listed in
 * `unpriced`, and one whose margin cannot be valued is left out of the margin
 * and listed in `marginUnpriced`. While either list is present the equity /
 * margin figures are incomplete: `tick` waits before checking loss limits and
 * `placeOrder` refuses new orders.
 */
export function metrics(state: AccountState, ctx: Pick<EngineContext, "specs" | "quotes" | "rules">): AccountMetrics {
  let floating = new Decimal(0), margin = new Decimal(0);
  const unpriced = new Set<string>(), marginUnpriced = new Set<string>();
  for (const p of state.positions) {
    const s = spec(ctx, p.symbol), q = ctx.quotes[p.symbol];
    if (!q) unpriced.add(p.symbol);
    else {
      try { floating = floating.plus(profitUsd(s, p.side, p.lots, p.entryPrice, closingPrice(p.side, q), ctx.quotes)); }
      catch (e) { if (!(e instanceof EngineError) || e.code !== "no_conversion") throw e; unpriced.add(p.symbol); }
    }
    floating = floating.plus(p.swap ?? 0);
    try { margin = margin.plus(marginUsd(s, p.lots, ctx.quotes)); }
    catch (e) { if (!(e instanceof EngineError) || e.code !== "no_conversion") throw e; marginUnpriced.add(p.symbol); }
  }
  const equity = cash(new Decimal(state.balance).plus(floating));
  const { rules } = ctx;
  const dailyLossFloor = cash(new Decimal(state.dayStartBalance).times(new Decimal(1).minus(new Decimal(rules.dailyLossPercent).div(100))));
  const maxLossFloor = cash(new Decimal(rules.startingBalance).times(new Decimal(1).minus(new Decimal(rules.maxLossPercent).div(100))));
  const m = cash(margin);
  return {
    balance: state.balance,
    equity,
    floatingProfit: cash(floating),
    margin: m,
    freeMargin: cash(new Decimal(equity).minus(m)),
    marginLevel: m > 0 ? cash(new Decimal(equity).div(m).times(100)) : null,
    dailyLossFloor,
    maxLossFloor,
    roomToFloor: cash(new Decimal(equity).minus(Math.max(dailyLossFloor, maxLossFloor))),
    profitTargetBalance: rules.profitTargetPercent === null ? null : cash(new Decimal(rules.startingBalance).times(new Decimal(1).plus(new Decimal(rules.profitTargetPercent).div(100)))),
    ...(unpriced.size ? { unpriced: [...unpriced].sort() } : {}),
    ...(marginUnpriced.size ? { marginUnpriced: [...marginUnpriced].sort() } : {}),
  };
}

/** Symbols whose figures are missing from `m` (open P/L or margin), sorted; empty when everything is valued. */
export function missingPrices(m: Pick<AccountMetrics, "unpriced" | "marginUnpriced">): string[] {
  return [...new Set([...(m.unpriced ?? []), ...(m.marginUnpriced ?? [])])].sort();
}

function checkLots(s: InstrumentSpec, lots: number) {
  if (!Number.isFinite(lots) || lots < s.minLots || lots > s.maxLots) throw new EngineError("bad_volume", `Volume must be between ${s.minLots} and ${s.maxLots} lots.`);
  if (!new Decimal(lots).div(s.lotStep).isInteger()) throw new EngineError("bad_volume", `Volume must be in steps of ${s.lotStep} lots.`);
}

function checkPrice(s: InstrumentSpec, value: number | undefined, label: string) {
  if (value === undefined) return;
  if (!Number.isFinite(value) || value <= 0) throw new EngineError("bad_price", `${label} must be a positive price.`);
  if (!new Decimal(value).div(s.tickSize).isInteger()) throw new EngineError("bad_price", `${label} must be in steps of ${s.tickSize}.`);
}

/** Stop loss below / take profit above the reference price for buys (and the reverse for sells). */
function checkProtection(side: Side, reference: number, sl?: number, tp?: number) {
  if (sl !== undefined && (side === "buy" ? sl >= reference : sl <= reference)) throw new EngineError("bad_stop", `Stop loss must be ${side === "buy" ? "below" : "above"} ${reference}.`);
  if (tp !== undefined && (side === "buy" ? tp <= reference : tp >= reference)) throw new EngineError("bad_target", `Take profit must be ${side === "buy" ? "above" : "below"} ${reference}.`);
}

/** Buy limit below the market, buy stop above; the reverse for sells. */
function checkPendingSide(side: Side, type: "limit" | "stop", price: number, market: number) {
  const below = price < market;
  if ((type === "limit") !== (side === "buy" ? below : !below)) throw new EngineError("bad_price", `A ${side} ${type} must be ${(type === "limit") === (side === "buy") ? "below" : "above"} the current price.`);
}

function assertActive(state: AccountState) {
  if (state.status !== "active") throw new EngineError("account_closed", state.status === "breached" ? "This account broke a loss limit; trading is closed." : state.status === "passed" ? "This phase is passed; trading is closed on this account." : "Trading is disabled on this account.");
}

/**
 * Dollars the stop loss puts at risk from the fill price (before costs), with
 * the balance the trade opens on. null without a stop loss, when the stop is
 * not on the losing side of the fill, or when no conversion price exists.
 */
export function entryRiskFor(s: InstrumentSpec, side: Side, lots: number, price: number, stopLoss: number | undefined, takeProfit: number | undefined, balance: number, quotes: QuoteBook): EntryRisk | null {
  if (stopLoss === undefined || !(balance > 0)) return null;
  let loss: number;
  try { loss = profitUsd(s, side, lots, price, stopLoss, quotes); } catch { return null; }
  if (!(loss < 0)) return null;
  return { stopLoss, ...(takeProfit !== undefined ? { takeProfit } : {}), amount: -loss, balance };
}

/**
 * Loss at the stop loss from `entry` for the "maximum risk per trade" rule
 * (src/engine/trade-risk.ts): null without a stop loss, `priced: false` when
 * no conversion price exists yet, 0 for a stop at or beyond break-even.
 */
export function riskAtStop(s: InstrumentSpec, side: Side, lots: number, entry: number, stopLoss: number | undefined, quotes: QuoteBook): RiskAtStop | null {
  if (stopLoss === undefined) return null;
  try {
    const p = profitUsd(s, side, lots, entry, stopLoss, quotes);
    return { priced: true, amount: p < 0 ? -p : 0 };
  } catch { return { priced: false, amount: 0 }; }
}

/** Stop loss required / maximum risk per trade on a new order (`risk_limit`, nothing is sent). */
function assertNewOrderRisk(s: InstrumentSpec, side: Side, lots: number, entry: number, stopLoss: number | undefined, balance: number, ctx: EngineContext) {
  const rule = tradeRiskRule(ctx.rules);
  if (!rule) return;
  const problem = newOrderRiskProblem(rule, riskAtStop(s, side, lots, entry, stopLoss, ctx.quotes), balance);
  if (problem) throw new EngineError("risk_limit", problem);
}

/** The same rule when an open trade's or a waiting order's stop loss (or price) changes. */
function assertChangedRisk(s: InstrumentSpec, side: Side, lots: number, before: { entry: number; stopLoss?: number }, after: { entry: number; stopLoss?: number }, balance: number, ctx: EngineContext, what: "trade" | "order") {
  const rule = tradeRiskRule(ctx.rules);
  if (!rule) return;
  const problem = changeRiskProblem(rule, riskAtStop(s, side, lots, before.entry, before.stopLoss, ctx.quotes), riskAtStop(s, side, lots, after.entry, after.stopLoss, ctx.quotes), balance, what);
  if (problem) throw new EngineError("risk_limit", problem);
}

/** Entry risk for `part` of `whole` lots; null if it rounds to nothing (a sliver of a lot). */
const scaleRisk = (r: EntryRisk, part: number, whole: number): EntryRisk | null => {
  const amount = cash(new Decimal(r.amount).times(part).div(whole));
  return amount > 0 ? { ...r, amount } : null;
};

function open(state: AccountState, ctx: EngineContext, req: { symbol: string; side: Side; lots: number; stopLoss?: number; takeProfit?: number; trailingPips?: number; partialTake?: PartialTakeProfit; breakEven?: BreakEvenTrigger; clientId?: string }, price: number): Step {
  const s = spec(ctx, req.symbol);
  const fee = commission(s, req.lots);
  const risk = entryRiskFor(s, req.side, req.lots, price, req.stopLoss, req.takeProfit, state.balance, ctx.quotes);
  const position: Position = { id: ctx.newId("pos"), symbol: req.symbol, side: req.side, lots: req.lots, entryPrice: price, openedAt: ctx.now, stopLoss: req.stopLoss, takeProfit: req.takeProfit, commission: fee, ...(req.trailingPips !== undefined ? { trailingStop: { pips: req.trailingPips } } : {}), ...(req.partialTake ? { partialTake: cleanPartial(req.partialTake) } : {}), ...(req.breakEven ? { breakEven: cleanBreakEven(req.breakEven) } : {}), ...(req.clientId ? { clientId: req.clientId } : {}), ...(risk ? { entryRisk: risk } : {}) };
  const day = tradingDayKey(ctx.now, ctx.rules.resetHourUtc);
  const next: AccountState = {
    ...state,
    balance: cash(new Decimal(state.balance).minus(fee)),
    positions: [...state.positions, position],
    tradingDays: state.tradingDays.includes(day) ? state.tradingDays : [...state.tradingDays, day],
    sequence: state.sequence + 1,
  };
  return { state: next, events: [{ type: "position_opened", position }] };
}

/** Newest OCO-cancelled orders kept on the account for the terminal. */
export const OCO_CANCELLED_KEPT = 20;

/** The partner of a new OCO link must be pending, not the order itself and not linked with a third order. */
function checkOcoPartner(state: AccountState, partnerId: string, selfId: string | undefined) {
  if (typeof partnerId !== "string" || !partnerId) throw new EngineError("bad_oco", "Choose the pending order to link with.");
  if (partnerId === selfId) throw new EngineError("bad_oco", "An order cannot be linked with itself.");
  const partner = state.orders.find(o => o.id === partnerId);
  if (!partner) throw new EngineError("bad_oco", "The order to link with is no longer pending.");
  if (partner.ocoWith !== undefined && partner.ocoWith !== selfId) throw new EngineError("bad_oco", `Order ${partner.id} is already linked with order ${partner.ocoWith}. Unlink it first.`);
}

/** Removes the OCO link that points at any of `ids` from the remaining orders (their partner left without filling). */
function unlinkPartners(orders: PendingOrder[], ids: Set<string>): { orders: PendingOrder[]; changed: PendingOrder[] } {
  const changed: PendingOrder[] = [];
  const next = orders.map(o => {
    if (o.ocoWith === undefined || !ids.has(o.ocoWith)) return o;
    const { ocoWith: _gone, ...rest } = o;
    changed.push(rest);
    return rest;
  });
  return { orders: next, changed };
}

/** Validates and executes an order request. Market orders fill at the current bid/ask. */
/** True when a request with this client id already reached the account (open, pending, closed or archived). */
function knownClientId(state: AccountState, clientId: string): boolean {
  return state.positions.some(p => p.clientId === clientId) || state.orders.some(o => o.clientId === clientId) || state.history.some(d => d.clientId === clientId) || !!state.archived?.clientIds.includes(clientId);
}

export function placeOrder(state: AccountState, req: OrderRequest, ctx: EngineContext): Step {
  assertActive(state);
  if (req.clientId && knownClientId(state, req.clientId)) {
    return { state, events: [] }; // idempotent replay
  }
  const s = spec(ctx, req.symbol);
  assertMarketOpen(s, ctx.now);
  assertNoNewsWindow(s, ctx);
  checkLots(s, req.lots);
  checkPrice(s, req.stopLoss, "Stop loss");
  checkPrice(s, req.takeProfit, "Take profit");
  checkTrailing(req.trailingPips);
  if (req.expiresAt !== undefined && req.type === "market") throw new EngineError("bad_expiry", "Only pending orders can have an expiry time.");
  checkExpiry(req.expiresAt, ctx.now);
  checkDeviation(s, req);
  if (req.type === "market") assertWeekendOpen(s, ctx);
  // No hedging: a new order against an open trade in the other direction on this pair.
  const hedge = hedgeProblem(ctx.rules, state.positions, req.symbol, req.side);
  if (hedge) throw new EngineError("hedging", hedge);
  if (req.ocoWith !== undefined) {
    if (req.type === "market") throw new EngineError("bad_oco", "Only pending orders can be linked (one cancels the other).");
    checkOcoPartner(state, req.ocoWith, undefined);
  }
  const q = executableQuote(ctx, req.symbol);
  const m = metrics(state, ctx);
  const missing = missingPrices(m);
  if (missing.length) throw new EngineError("no_conversion", `Free margin cannot be worked out yet: the server has no price to value your open ${missing.join(", ")} trade${missing.length === 1 ? "" : "s"}. Try again in a moment. Nothing was sent.`);
  const required = marginUsd(s, req.lots, ctx.quotes);
  if (required > m.freeMargin) throw new EngineError("no_margin", `Not enough free margin: this order needs ${required.toFixed(2)} USD.`);
  if (req.type === "market") {
    const price = openingPrice(req.side, q);
    if (req.expectedPrice !== undefined && req.maxDeviationPips !== undefined) {
      const moved = adverseMovePips(s, req.side, req.expectedPrice, price);
      if (moved > req.maxDeviationPips) throw new EngineError("price_moved", `The ${req.symbol} price moved ${moved.toFixed(1)} pips against you (from ${req.expectedPrice.toFixed(s.digits)} to ${price.toFixed(s.digits)}), ${req.maxDeviationPips === 0 ? "and you allowed no move against you" : `more than the ${req.maxDeviationPips.toFixed(1)} pips you allowed`}. Nothing was opened.`);
    }
    checkProtection(req.side, price, req.stopLoss, req.takeProfit);
    if (req.partialTake !== undefined) checkPartialTake(s, { side: req.side, entryPrice: price, lots: req.lots }, req.partialTake, closingPrice(req.side, q), req.takeProfit);
    if (req.breakEven !== undefined) checkBreakEven(s, { side: req.side, entryPrice: price }, req.breakEven, closingPrice(req.side, q), req.stopLoss);
    assertNewOrderRisk(s, req.side, req.lots, price, req.stopLoss, state.balance, ctx);
    assertExposure(state, { positions: [...state.positions, { lots: req.lots }], orders: state.orders }, ctx.rules);
    return open(state, ctx, req, price);
  }
  checkPrice(s, req.price, "Order price");
  if (req.price === undefined) throw new EngineError("bad_price", "Pending orders need a price.");
  checkPendingSide(req.side, req.type, req.price, openingPrice(req.side, q));
  checkProtection(req.side, req.price, req.stopLoss, req.takeProfit);
  // A pending order is checked against its own price; the market reaches it only on the fill.
  if (req.partialTake !== undefined) checkPartialTake(s, { side: req.side, entryPrice: req.price, lots: req.lots }, req.partialTake, req.price, req.takeProfit);
  if (req.breakEven !== undefined) checkBreakEven(s, { side: req.side, entryPrice: req.price }, req.breakEven, req.price, req.stopLoss);
  assertNewOrderRisk(s, req.side, req.lots, req.price, req.stopLoss, state.balance, ctx);
  const order: PendingOrder = { id: ctx.newId("ord"), symbol: req.symbol, side: req.side, type: req.type, lots: req.lots, price: req.price, stopLoss: req.stopLoss, takeProfit: req.takeProfit, ...(req.trailingPips !== undefined ? { trailingPips: req.trailingPips } : {}), ...(req.partialTake ? { partialTake: cleanPartial(req.partialTake) } : {}), ...(req.breakEven ? { breakEven: cleanBreakEven(req.breakEven) } : {}), ...(req.expiresAt !== undefined ? { expiresAt: req.expiresAt } : {}), ...(req.ocoWith !== undefined ? { ocoWith: req.ocoWith } : {}), createdAt: ctx.now, ...(req.clientId ? { clientId: req.clientId } : {}) };
  const partner: PendingOrder | null = req.ocoWith === undefined ? null : { ...state.orders.find(o => o.id === req.ocoWith)!, ocoWith: order.id };
  assertExposure(state, { positions: state.positions, orders: [...state.orders.map(o => (partner && o.id === partner.id ? partner : o)), order] }, ctx.rules);
  if (!partner) return { state: { ...state, orders: [...state.orders, order], sequence: state.sequence + 1 }, events: [{ type: "order_placed", order }] };
  return { state: { ...state, orders: [...state.orders.map(o => (o.id === partner.id ? partner : o)), order], sequence: state.sequence + 1 }, events: [{ type: "order_placed", order }, { type: "order_modified", order: partner }] };
}

function closeAt(state: AccountState, ctx: Pick<EngineContext, "specs" | "quotes" | "now">, positionId: string, lots: number, price: number, reason: CloseReason): Step {
  const p = state.positions.find(x => x.id === positionId);
  if (!p) throw new EngineError("no_position", "That position is not open.");
  const s = spec(ctx, p.symbol);
  if (!(lots > 0) || lots > p.lots || !new Decimal(lots).div(s.lotStep).isInteger()) throw new EngineError("bad_volume", `Close between ${s.lotStep} and ${p.lots} lots.`);
  const gross = profitUsd(s, p.side, lots, p.entryPrice, price, ctx.quotes);
  const fee = commission(s, lots);
  const openFee = cash(new Decimal(p.commission).times(lots).div(p.lots));
  const swap = p.swap ? cash(new Decimal(p.swap).times(lots).div(p.lots)) : 0;
  const dealRisk = p.entryRisk ? (lots === p.lots ? p.entryRisk : scaleRisk(p.entryRisk, lots, p.lots)) : null;
  const deal: Deal = { id: `${p.id}:${(state.archived?.deals ?? 0) + state.history.length + 1}`, positionId: p.id, symbol: p.symbol, side: p.side, lots, entryPrice: p.entryPrice, exitPrice: price, openedAt: p.openedAt, closedAt: ctx.now, grossProfit: gross, commission: cash(new Decimal(fee).plus(openFee)), ...(swap ? { swap } : {}), netProfit: cash(new Decimal(gross).minus(fee).minus(openFee).plus(swap)), reason, ...(p.clientId ? { clientId: p.clientId } : {}), ...(dealRisk ? { entryRisk: dealRisk } : {}), ...(p.stopLoss !== undefined ? { stopLoss: p.stopLoss } : {}), ...(p.takeProfit !== undefined ? { takeProfit: p.takeProfit } : {}) };
  const remaining = new Decimal(p.lots).minus(lots).toNumber();
  // The lots left keep the rest of the entry risk (or lose it if nothing meaningful is left).
  const rest = p.entryRisk && remaining > 0 ? scaleRisk(p.entryRisk, remaining, p.lots) : null;
  const keptRisk = { entryRisk: rest ?? undefined };
  const positions = remaining > 0 ? state.positions.map(x => (x.id === p.id ? { ...withoutPartialAbove(x, remaining), lots: remaining, commission: cash(new Decimal(x.commission).minus(openFee)), ...(x.swap ? { swap: cash(new Decimal(x.swap).minus(swap)) } : {}), ...keptRisk } : x)) : state.positions.filter(x => x.id !== p.id);
  return { state: { ...state, balance: cash(new Decimal(state.balance).plus(gross).minus(fee).plus(swap)), positions, history: [...state.history, deal], sequence: state.sequence + 1 }, events: [{ type: "position_closed", deal }] };
}

/** The position without its partial take profit when that would close `remaining` lots or more (nothing would be left open). */
function withoutPartialAbove(p: Position, remaining: number): Position {
  if (!p.partialTake || p.partialTake.lots < remaining) return p;
  const { partialTake: _gone, ...rest } = p;
  return rest;
}

/** Closes all or part of a position at the current market price. */
export function closePosition(state: AccountState, positionId: string, lots: number | undefined, ctx: EngineContext): Step {
  const p = state.positions.find(x => x.id === positionId);
  if (!p) throw new EngineError("no_position", "That position is not open.");
  assertMarketOpen(spec(ctx, p.symbol), ctx.now);
  const q = executableQuote(ctx, p.symbol);
  return closeAt(state, ctx, positionId, lots ?? p.lots, closingPrice(p.side, q), "manual");
}

/**
 * Reverses an open position in one step: closes all of it at the market and
 * opens the same volume in the other direction at the same prices (a buy
 * closes at the bid and the new sell opens at the bid; a sell closes at the
 * ask and the new buy opens at the ask). The new trade starts without stop
 * loss, take profit or trailing stop.
 *
 * Every check of a new market order applies to the new trade (account active,
 * market open, news window, weekend rule, free margin after the close, no
 * hedging, stop loss required, open-exposure limits). If the new trade cannot
 * open, the step throws and nothing is closed either: the trader never ends up
 * flat by surprise. `clientId` makes a retried request a no-op once the new
 * trade exists (the HTTP contract passes the Idempotency-Key).
 */
export function reversePosition(state: AccountState, positionId: string, ctx: EngineContext, clientId?: string): Step {
  if (clientId !== undefined && (typeof clientId !== "string" || !clientId || clientId.length > 100)) throw new EngineError("bad_request", "clientId must be a short string.");
  if (clientId && knownClientId(state, clientId)) return { state, events: [] }; // idempotent replay
  assertActive(state);
  const p = state.positions.find(x => x.id === positionId);
  if (!p) throw new EngineError("no_position", "That position is not open.");
  const closed = closePosition(state, positionId, undefined, ctx);
  const side: Side = p.side === "buy" ? "sell" : "buy";
  const opened = placeOrder(closed.state, { symbol: p.symbol, side, type: "market", lots: p.lots, ...(clientId ? { clientId } : {}) }, ctx);
  return { state: opened.state, events: [...closed.events, ...opened.events] };
}

/**
 * Closes a position against an opposite position on the same pair ("close
 * by"): the overlapping volume of both closes at once without touching the
 * market, so no spread is paid on either close. The result of the pair is
 * the distance between the two entry prices: `positionId` closes at the
 * entry price of `oppositeId` (it carries the whole result), and the
 * overlapping lots of `oppositeId` close at their own entry price (gross 0).
 * Closing commission and the swap of the closed lots are charged as for any
 * close. When the volumes differ, the larger position keeps the lots left
 * over with its stop loss, take profit and other settings; the smaller one
 * is always closed in full, so a retried request finds it gone and changes
 * nothing.
 *
 * Needs an active account and an open market for the pair (both trades are
 * on it), like any close. No new trade is opened, so the rules for new
 * orders (margin, hedging, stop loss required, exposure limits) do not
 * apply.
 */
export function closeBy(state: AccountState, positionId: string, oppositeId: string, ctx: EngineContext): Step {
  assertActive(state);
  if (typeof oppositeId !== "string" || !oppositeId) throw new EngineError("bad_request", "Choose the opposite trade to close against.");
  const a = state.positions.find(x => x.id === positionId);
  if (!a) throw new EngineError("no_position", "That position is not open.");
  if (oppositeId === positionId) throw new EngineError("bad_close_by", "A trade cannot be closed against itself.");
  const b = state.positions.find(x => x.id === oppositeId);
  if (!b) throw new EngineError("no_position", `Trade #${oppositeId} is no longer open.`);
  if (b.symbol !== a.symbol) throw new EngineError("bad_close_by", `Trade #${b.id} is on ${b.symbol}, not ${a.symbol}. Close by needs two trades on the same pair.`);
  if (b.side === a.side) throw new EngineError("bad_close_by", `Trade #${b.id} is also a ${a.side}. Close by needs a buy and a sell on the same pair.`);
  assertMarketOpen(spec(ctx, a.symbol), ctx.now);
  const lots = Math.min(a.lots, b.lots);
  const tag = (step: Step, other: string): Step => {
    const deal = step.state.history[step.state.history.length - 1];
    // A trade closed at its own entry has a gross result of exactly 0 (never "-0").
    const tagged = { ...deal, grossProfit: deal.grossProfit || 0, netProfit: deal.netProfit || 0, closedBy: other };
    return { state: { ...step.state, history: [...step.state.history.slice(0, -1), tagged] }, events: step.events.map(e => (e.type === "position_closed" ? { ...e, deal: tagged } : e)) };
  };
  const one = tag(closeAt(state, ctx, a.id, lots, b.entryPrice, "close_by"), b.id);
  const two = tag(closeAt(one.state, ctx, b.id, lots, b.entryPrice, "close_by"), a.id);
  return { state: { ...two.state, sequence: state.sequence + 1 }, events: [...one.events, ...two.events] };
}

/** Oldest first; same opening time: by id, so the order is always the same. */
const oldestFirst = (a: Position, b: Position) => a.openedAt - b.openedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * "Multiple close by": closes every opposite pair of trades on one pair in a
 * single step, oldest first, until only one direction is left (or nothing).
 * Each round takes the oldest open buy and the oldest open sell and closes
 * them against each other exactly like `closeBy` (the older of the two
 * carries the result and closes at the entry of the other; the smaller
 * volume closes on both, the larger keeps the rest for the next round). The
 * total result is the same whichever pairing is used; oldest first makes it
 * predictable and matches the terminal preview (`closeByAllPlan`).
 *
 * All or nothing: if any round is refused nothing is closed. Needs an active
 * account and an open market for the pair. Refused with `bad_close_by` when
 * the pair has no buy and sell open at the same time, so a retry after a
 * full success changes nothing.
 */
export function closeByAll(state: AccountState, symbol: string, ctx: EngineContext): Step {
  assertActive(state);
  if (typeof symbol !== "string" || !/^[A-Z]{6}$/.test(symbol)) throw new EngineError("bad_request", "Choose the pair whose opposite trades should close.");
  let step: Step = { state, events: [] };
  for (let round = 0; ; round++) {
    const open = step.state.positions.filter(p => p.symbol === symbol);
    const buy = open.filter(p => p.side === "buy").sort(oldestFirst)[0];
    const sell = open.filter(p => p.side === "sell").sort(oldestFirst)[0];
    if (!buy || !sell) {
      if (round === 0) throw new EngineError("bad_close_by", `No buy and sell trades are open on ${symbol} at the same time, so there is nothing to close by.`);
      break;
    }
    const [a, b] = oldestFirst(buy, sell) <= 0 ? [buy, sell] : [sell, buy];
    const next = closeBy(step.state, a.id, b.id, ctx);
    step = { state: next.state, events: [...step.events, ...next.events] };
  }
  return { state: { ...step.state, sequence: state.sequence + 1 }, events: step.events };
}

/** Earliest and latest expiry the engine accepts for a pending order, counted from now. */
export const EXPIRY_MIN_MS = 60_000;
export const EXPIRY_MAX_MS = 366 * 86_400_000;
/** How many expired orders the account keeps for the terminal (newest first). */
export const EXPIRED_ORDERS_KEPT = 20;

function checkExpiry(at: number | undefined, now: number) {
  if (at === undefined) return;
  if (!Number.isInteger(at)) throw new EngineError("bad_expiry", "The expiry must be a time in whole milliseconds.");
  if (at < now + EXPIRY_MIN_MS) throw new EngineError("bad_expiry", "The expiry must be at least one minute from now.");
  if (at > now + EXPIRY_MAX_MS) throw new EngineError("bad_expiry", "The expiry can be at most 366 days from now.");
}

/**
 * End of the trading day that contains `now`: the next daily reset
 * (resetHourUtc, 22:00 UTC on FYNX accounts), strictly after `now`. This is
 * the "Today" expiry of a pending order.
 */
export function tradingDayEnd(now: number, resetHourUtc: number): number {
  const shifted = now - resetHourUtc * 3_600_000;
  return Math.floor(shifted / 86_400_000) * 86_400_000 + 86_400_000 + resetHourUtc * 3_600_000;
}

/** Shortest and longest trailing-stop distance the engine accepts, in pips. */
export const TRAILING_MIN_PIPS = 5;
export const TRAILING_MAX_PIPS = 5000;

/**
 * A change to an open position. A number sets the level (trailing distance in
 * pips), null removes it, leaving a field out keeps it.
 */
export interface PositionChange {
  stopLoss?: number | null;
  takeProfit?: number | null;
  /** Trailing stop distance in pips; null switches the trailing stop off. */
  trailingPips?: number | null;
  /** Partial take profit (level, lots to close, optional break-even); null removes it. */
  partialTake?: PartialTakeProfit | null;
  /** Automatic break-even (profit in pips that moves the stop, pips to lock in); null removes it. */
  breakEven?: BreakEvenTrigger | null;
}

/** Smallest and largest profit, in pips, that can trigger an automatic break-even. */
export const BREAK_EVEN_MIN_PIPS = 1;
export const BREAK_EVEN_MAX_PIPS = 5000;

const tenths = (n: number) => new Decimal(n).times(10).isInteger();

/**
 * Where an automatic break-even puts the stop loss: the entry plus `lockPips`
 * towards profit, on the tick (buys round down, sells up, so the stop never
 * locks in more than asked).
 */
export function breakEvenStop(s: Pick<InstrumentSpec, "pipSize" | "tickSize">, p: Pick<Position, "side" | "entryPrice">, be: BreakEvenTrigger): number {
  const lock = new Decimal(be.lockPips ?? 0).times(s.pipSize);
  const raw = p.side === "buy" ? new Decimal(p.entryPrice).plus(lock) : new Decimal(p.entryPrice).minus(lock);
  const ticks = raw.div(s.tickSize);
  return (p.side === "buy" ? ticks.floor() : ticks.ceil()).times(s.tickSize).toNumber();
}

/** Closing price (bid for buys, ask for sells) at which an automatic break-even fires. */
export function breakEvenTriggerPrice(s: Pick<InstrumentSpec, "pipSize">, p: Pick<Position, "side" | "entryPrice">, be: Pick<BreakEvenTrigger, "pips">): number {
  const d = new Decimal(be.pips).times(s.pipSize);
  return (p.side === "buy" ? new Decimal(p.entryPrice).plus(d) : new Decimal(p.entryPrice).minus(d)).toNumber();
}

/** Whether `closing` has reached the automatic break-even trigger. */
export const breakEvenReached = (s: Pick<InstrumentSpec, "pipSize">, p: Pick<Position, "side" | "entryPrice">, be: Pick<BreakEvenTrigger, "pips">, closing: number) => {
  const at = breakEvenTriggerPrice(s, p, be);
  return p.side === "buy" ? closing >= at : closing <= at;
};

/** Whether a stop loss already sits at or beyond `level` (towards profit). */
const stopAtOrBeyond = (side: Side, stopLoss: number | undefined, level: number) => stopLoss !== undefined && (side === "buy" ? stopLoss >= level : stopLoss <= level);

/**
 * Checks a new automatic break-even for a position: trigger 1–5000 pips and
 * lock 0 to less than the trigger, both in 0.1 pip steps; not reached yet by
 * the closing price (then the trader moves the stop now); and only when it
 * would improve the stop loss the position will have.
 */
export function checkBreakEven(s: Pick<InstrumentSpec, "pipSize" | "tickSize">, p: Pick<Position, "side" | "entryPrice">, be: BreakEvenTrigger, closing: number, stopLoss: number | undefined) {
  if (typeof be !== "object" || be === null) throw new EngineError("bad_break_even", "Automatic break-even needs the profit in pips that triggers it.");
  const { pips, lockPips = 0 } = be;
  if (typeof pips !== "number" || !Number.isFinite(pips) || pips < BREAK_EVEN_MIN_PIPS || pips > BREAK_EVEN_MAX_PIPS) throw new EngineError("bad_break_even", `Automatic break-even triggers between ${BREAK_EVEN_MIN_PIPS} and ${BREAK_EVEN_MAX_PIPS} pips in profit.`);
  if (!tenths(pips)) throw new EngineError("bad_break_even", "Automatic break-even goes in steps of 0.1 pips.");
  if (typeof lockPips !== "number" || !Number.isFinite(lockPips) || lockPips < 0 || !tenths(lockPips)) throw new EngineError("bad_break_even", "Pips to lock in must be 0 or more, in steps of 0.1 pips.");
  if (lockPips >= pips) throw new EngineError("bad_break_even", `Pips to lock in must be less than the trigger (${pips} pips), or the stop would sit at or beyond the price that moves it.`);
  if (breakEvenReached(s, p, be, closing)) throw new EngineError("bad_break_even", `The price is already ${pips} pips or more in profit: move the stop loss now instead.`);
  const level = breakEvenStop(s, p, be);
  if (stopAtOrBeyond(p.side, stopLoss, level)) throw new EngineError("bad_break_even", `The stop loss ${stopLoss} already locks in at least that; automatic break-even would not move it.`);
}

/** Only the known fields, lockPips only when above 0 (what is stored on positions). */
const cleanBreakEven = (be: BreakEvenTrigger): BreakEvenTrigger => ({ pips: be.pips, ...(be.lockPips ? { lockPips: be.lockPips } : {}) });

const sameBreakEven = (a?: BreakEvenTrigger, b?: BreakEvenTrigger) => (!a && !b) || (!!a && !!b && a.pips === b.pips && (a.lockPips ?? 0) === (b.lockPips ?? 0));

/**
 * Checks a partial take profit for a position: a valid price beyond the entry
 * in profit, not yet reached by the closing price, before the take profit
 * (when there is one), and a volume on the lot step that leaves lots open.
 */
export function checkPartialTake(s: InstrumentSpec, p: Pick<Position, "side" | "entryPrice" | "lots">, pt: PartialTakeProfit, closing: number, takeProfit: number | undefined) {
  if (typeof pt !== "object" || pt === null) throw new EngineError("bad_partial", "Partial take profit needs a price and a volume.");
  checkPrice(s, pt.price, "Partial take profit");
  if (pt.price === undefined) throw new EngineError("bad_partial", "Partial take profit needs a price.");
  const most = new Decimal(p.lots).minus(s.lotStep).toNumber();
  if (!Number.isFinite(pt.lots) || pt.lots < s.lotStep || pt.lots >= p.lots || !new Decimal(pt.lots).div(s.lotStep).isInteger()) {
    throw new EngineError("bad_partial", p.lots <= s.lotStep ? `A ${p.lots}-lot position cannot be split: use the take profit.` : `Partial take profit closes between ${s.lotStep} and ${most} lots in steps of ${s.lotStep}; to close it all, use the take profit.`);
  }
  if (pt.breakEven !== undefined && typeof pt.breakEven !== "boolean") throw new EngineError("bad_partial", "breakEven must be true or false.");
  const buy = p.side === "buy";
  const beyond = (a: number, b: number) => (buy ? a > b : a < b);
  const word = buy ? "above" : "below";
  if (!beyond(pt.price, p.entryPrice)) throw new EngineError("bad_partial", `Partial take profit must be ${word} the entry price ${p.entryPrice} (in profit).`);
  if (!beyond(pt.price, closing)) throw new EngineError("bad_partial", `Partial take profit must be ${word} the current ${buy ? "bid" : "ask"} ${closing}, or it would close part of the position straight away.`);
  if (takeProfit !== undefined && !beyond(takeProfit, pt.price)) throw new EngineError("bad_partial", `Partial take profit must be before the take profit ${takeProfit}, which closes everything.`);
}

/** Only the known fields, breakEven only when on (what is stored on orders and positions). */
const cleanPartial = (pt: PartialTakeProfit): PartialTakeProfit => ({ price: pt.price, lots: pt.lots, ...(pt.breakEven ? { breakEven: true } : {}) });

const samePartial = (a?: PartialTakeProfit, b?: PartialTakeProfit) => (!a && !b) || (!!a && !!b && a.price === b.price && a.lots === b.lots && !!a.breakEven === !!b.breakEven);

/** Whether the closing price has reached a partial take profit level. */
export const partialTakeHit = (side: Side, pt: Pick<PartialTakeProfit, "price">, closing: number) => (side === "buy" ? closing >= pt.price : closing <= pt.price);

function checkTrailing(pips: number | undefined) {
  if (pips === undefined) return;
  if (!Number.isFinite(pips) || pips < TRAILING_MIN_PIPS || pips > TRAILING_MAX_PIPS) throw new EngineError("bad_trailing", `Trailing stop must be between ${TRAILING_MIN_PIPS} and ${TRAILING_MAX_PIPS} pips.`);
  if (!new Decimal(pips).times(10).isInteger()) throw new EngineError("bad_trailing", "Trailing stop goes in steps of 0.1 pips.");
}

/** Largest price protection ("maximum deviation") a market order can carry, in pips. */
export const DEVIATION_MAX_PIPS = 500;

function checkDeviation(s: InstrumentSpec, req: OrderRequest) {
  const hasExpected = req.expectedPrice !== undefined, hasMax = req.maxDeviationPips !== undefined;
  if (!hasExpected && !hasMax) return;
  if (req.type !== "market") throw new EngineError("bad_deviation", "Price protection is for market orders only; a limit or stop order already fills at its own price.");
  if (!hasExpected || !hasMax) throw new EngineError("bad_deviation", "Price protection needs both the price you saw and the largest move you accept.");
  const pips = req.maxDeviationPips!;
  if (!Number.isFinite(pips) || pips < 0 || pips > DEVIATION_MAX_PIPS) throw new EngineError("bad_deviation", `Price protection must be between 0 and ${DEVIATION_MAX_PIPS} pips.`);
  if (!new Decimal(pips).times(10).isInteger()) throw new EngineError("bad_deviation", "Price protection goes in steps of 0.1 pips.");
  checkPrice(s, req.expectedPrice, "Expected price");
}

/**
 * How many pips the fill is worse than the price the trader saw (0 when it is
 * the same or better). Buys are worse when the fill is higher, sells when lower.
 */
export function adverseMovePips(s: Pick<InstrumentSpec, "pipSize">, side: Side, expected: number, fill: number): number {
  const diff = side === "buy" ? new Decimal(fill).minus(expected) : new Decimal(expected).minus(fill);
  return diff.lte(0) ? 0 : diff.div(s.pipSize).toDecimalPlaces(1, Decimal.ROUND_UP).toNumber();
}

export function modifyPosition(state: AccountState, positionId: string, protection: PositionChange, ctx: EngineContext): Step {
  assertActive(state);
  const p = state.positions.find(x => x.id === positionId);
  if (!p) throw new EngineError("no_position", "That position is not open.");
  const s = spec(ctx, p.symbol);
  assertMarketOpen(s, ctx.now);
  const sl = protection.stopLoss === null ? undefined : protection.stopLoss ?? p.stopLoss;
  const tp = protection.takeProfit === null ? undefined : protection.takeProfit ?? p.takeProfit;
  const trail = protection.trailingPips === null ? undefined : protection.trailingPips ?? p.trailingStop?.pips;
  const partial = protection.partialTake === null ? undefined : protection.partialTake ?? p.partialTake;
  const be = protection.breakEven === null ? undefined : protection.breakEven ?? p.breakEven;
  checkPrice(s, sl, "Stop loss"); checkPrice(s, tp, "Take profit"); checkTrailing(trail);
  const closing = closingPrice(p.side, executableQuote(ctx, p.symbol));
  checkProtection(p.side, closing, sl, tp);
  // A new partial take profit is fully checked; a kept one only has to stay before a moved take profit.
  if (protection.partialTake) checkPartialTake(s, p, protection.partialTake, closing, tp);
  else if (partial && tp !== undefined && tp !== p.takeProfit && (p.side === "buy" ? tp <= partial.price : tp >= partial.price)) throw new EngineError("bad_partial", `Take profit must be beyond the partial take profit ${partial.price}; move or remove the partial take profit first.`);
  if (protection.breakEven) checkBreakEven(s, p, protection.breakEven, closing, sl);
  if (sl === p.stopLoss && tp === p.takeProfit && trail === p.trailingStop?.pips && samePartial(partial, p.partialTake) && sameBreakEven(be, p.breakEven)) return { state, events: [] };
  if (sl !== p.stopLoss) assertChangedRisk(s, p.side, p.lots, { entry: p.entryPrice, stopLoss: p.stopLoss }, { entry: p.entryPrice, stopLoss: sl }, state.balance, ctx, "trade");
  const next = (x: Position): Position => {
    const { trailingStop: _old, partialTake: _oldPartial, breakEven: _oldBreakEven, ...rest } = x;
    return { ...rest, stopLoss: sl, takeProfit: tp, ...(trail !== undefined ? { trailingStop: { pips: trail } } : {}), ...(partial ? { partialTake: { price: partial.price, lots: partial.lots, ...(partial.breakEven ? { breakEven: true } : {}) } } : {}), ...(be ? { breakEven: cleanBreakEven(be) } : {}) };
  };
  return { state: { ...state, positions: state.positions.map(x => (x.id === p.id ? next(x) : x)), sequence: state.sequence + 1 }, events: [{ type: "position_modified", positionId }] };
}

/**
 * Where a trailing stop would put the stop loss at `closing`, or null while it
 * has not started (price not yet `pips` beyond the entry) or would not improve
 * the current stop by at least one pip. Buys round down and sells round up to
 * the tick, so the stop is never closer to the price than the distance.
 */
export function trailedStop(s: Pick<InstrumentSpec, "pipSize" | "tickSize">, p: Pick<Position, "side" | "entryPrice" | "stopLoss" | "trailingStop">, closing: number): number | null {
  if (!p.trailingStop) return null;
  const dist = new Decimal(p.trailingStop.pips).times(s.pipSize);
  const raw = p.side === "buy" ? new Decimal(closing).minus(dist) : new Decimal(closing).plus(dist);
  const ticks = raw.div(s.tickSize);
  const level = (p.side === "buy" ? ticks.floor() : ticks.ceil()).times(s.tickSize).toNumber();
  if (p.side === "buy" ? level < p.entryPrice : level > p.entryPrice) return null;
  if (p.stopLoss !== undefined && new Decimal(level).minus(p.stopLoss).times(p.side === "buy" ? 1 : -1).lt(s.pipSize)) return null;
  return level;
}

export interface OrderChange {
  /** New trigger price of the pending order. */
  price?: number;
  /** A number sets the level, null removes it, leaving it out keeps it. */
  stopLoss?: number | null;
  takeProfit?: number | null;
  /**
   * Trailing stop distance in pips the position gets when the order fills;
   * null removes it, leaving it out keeps it.
   */
  trailingPips?: number | null;
  /**
   * Partial take profit the position gets when the order fills (checked
   * against the order price, volume and take profit); null removes it,
   * leaving it out keeps it.
   */
  partialTake?: PartialTakeProfit | null;
  /**
   * Automatic break-even the position gets when the order fills (checked
   * against the order price and stop loss); null removes it, leaving it out
   * keeps it.
   */
  breakEven?: BreakEvenTrigger | null;
  /** Expiry time (ms since epoch); null makes the order good till cancelled, leaving it out keeps it. */
  expiresAt?: number | null;
  /**
   * "One cancels the other": the id of another pending order to link with,
   * null to unlink (both orders), leaving it out keeps the link. Linking to a
   * new order unlinks the previous partner.
   */
  ocoWith?: string | null;
}

/**
 * Changes the price, stop loss, take profit or trailing distance of a pending order. The same
 * checks as a new order apply: the price must still be on the right side of
 * the market for its type, and stop loss / take profit on the right side of
 * the (new) order price. Volume, side and type cannot change; cancel and place
 * a new order for that.
 */
export function modifyOrder(state: AccountState, orderId: string, change: OrderChange, ctx: EngineContext): Step {
  assertActive(state);
  const o = state.orders.find(x => x.id === orderId);
  if (!o) throw new EngineError("no_order", "That order is not pending.");
  const s = spec(ctx, o.symbol);
  assertMarketOpen(s, ctx.now);
  const price = change.price ?? o.price;
  const sl = change.stopLoss === null ? undefined : change.stopLoss ?? o.stopLoss;
  const tp = change.takeProfit === null ? undefined : change.takeProfit ?? o.takeProfit;
  const trail = change.trailingPips === null ? undefined : change.trailingPips ?? o.trailingPips;
  const expires = change.expiresAt === null ? undefined : change.expiresAt ?? o.expiresAt;
  checkPrice(s, price, "Order price"); checkPrice(s, sl, "Stop loss"); checkPrice(s, tp, "Take profit"); checkTrailing(trail);
  if (change.expiresAt != null && change.expiresAt !== o.expiresAt) checkExpiry(change.expiresAt, ctx.now);
  if (change.price !== undefined && change.price !== o.price) assertNoNewsWindow(s, ctx);
  if (change.price !== undefined) checkPendingSide(o.side, o.type, price, openingPrice(o.side, executableQuote(ctx, o.symbol)));
  checkProtection(o.side, price, sl, tp);
  const oco = change.ocoWith === null ? undefined : change.ocoWith ?? o.ocoWith;
  if (change.ocoWith != null && change.ocoWith !== o.ocoWith) checkOcoPartner(state, change.ocoWith, o.id);
  const partial = change.partialTake === null ? undefined : change.partialTake ?? o.partialTake;
  // A new partial take profit is fully checked; a kept one must stay valid for a moved price or take profit.
  if (change.partialTake) checkPartialTake(s, { side: o.side, entryPrice: price, lots: o.lots }, change.partialTake, price, tp);
  else if (partial && (price !== o.price || tp !== o.takeProfit)) {
    try { checkPartialTake(s, { side: o.side, entryPrice: price, lots: o.lots }, partial, price, tp); }
    catch (e) { throw e instanceof EngineError ? new EngineError("bad_partial", `${e.message} Move or remove the order's partial take profit first.`) : e; }
  }
  const be = change.breakEven === null ? undefined : change.breakEven ?? o.breakEven;
  // A new automatic break-even is checked against the (new) order price and stop loss. A kept one
  // stays valid when they move: it counts from the entry, and a valid stop is always on the losing side.
  if (change.breakEven) checkBreakEven(s, { side: o.side, entryPrice: price }, change.breakEven, price, sl);
  if (price === o.price && sl === o.stopLoss && tp === o.takeProfit && trail === o.trailingPips && expires === o.expiresAt && oco === o.ocoWith && samePartial(partial, o.partialTake) && sameBreakEven(be, o.breakEven)) return { state, events: [] };
  if (price !== o.price || sl !== o.stopLoss) assertChangedRisk(s, o.side, o.lots, { entry: o.price, stopLoss: o.stopLoss }, { entry: price, stopLoss: sl }, state.balance, ctx, "order");
  const { trailingPips: _oldTrail, expiresAt: _oldExpiry, ocoWith: _oldOco, partialTake: _oldPartial, breakEven: _oldBreakEven, ...rest } = o;
  const next: PendingOrder = { ...rest, price, stopLoss: sl, takeProfit: tp, ...(trail !== undefined ? { trailingPips: trail } : {}), ...(partial ? { partialTake: cleanPartial(partial) } : {}), ...(be ? { breakEven: cleanBreakEven(be) } : {}), ...(expires !== undefined ? { expiresAt: expires } : {}), ...(oco !== undefined ? { ocoWith: oco } : {}) };
  let orders = state.orders.map(x => (x.id === o.id ? next : x));
  const partners: PendingOrder[] = [];
  if (oco !== o.ocoWith) {
    // The old partner loses its link; the new partner points back at this order.
    if (o.ocoWith !== undefined) orders = orders.map(x => { if (x.id !== o.ocoWith || x.ocoWith !== o.id) return x; const { ocoWith: _x, ...r } = x; partners.push(r); return r; });
    if (oco !== undefined) orders = orders.map(x => { if (x.id !== oco) return x; const linked = { ...x, ocoWith: o.id }; partners.push(linked); return linked; });
    // Unlinking makes two orders count separately again.
    assertExposure(state, { positions: state.positions, orders }, ctx.rules);
  }
  return { state: { ...state, orders, sequence: state.sequence + 1 }, events: [{ type: "order_modified", order: next }, ...partners.map(order => ({ type: "order_modified" as const, order }))] };
}

export const MAX_ALERTS = 50;
export const TRIGGERED_ALERTS_KEPT = 20;
export const ALERT_NOTE_MAX = 80;

/** True when the bid meets the alert's level (at or beyond it). */
export function alertHit(a: Pick<PriceAlert, "condition" | "price">, bid: number): boolean {
  return a.condition === "above" ? bid >= a.price : bid <= a.price;
}

/**
 * Sets a price alert. Alerts are checked on the bid (the price you sell at),
 * like most trading terminals, and fire once. They never trade. An alert whose
 * level the current fresh bid already meets is refused so it cannot fire at
 * once by mistake. Markets may be closed: the alert waits for the next price.
 */
export function addAlert(state: AccountState, req: AlertRequest, ctx: EngineContext): Step {
  assertActive(state);
  const s = spec(ctx, req.symbol);
  if (req.condition !== "above" && req.condition !== "below") throw new EngineError("bad_alert", "Choose whether the price should go above or below the level.");
  if (typeof req.price !== "number") throw new EngineError("bad_price", "Alert price must be a positive price.");
  checkPrice(s, req.price, "Alert price");
  const note = typeof req.note === "string" ? req.note.trim() : "";
  if (req.note !== undefined && typeof req.note !== "string") throw new EngineError("bad_alert", "The note must be text.");
  if (note.length > ALERT_NOTE_MAX) throw new EngineError("bad_alert", `Keep the note to ${ALERT_NOTE_MAX} characters.`);
  const alerts = state.alerts ?? [];
  if (alerts.length >= MAX_ALERTS) throw new EngineError("too_many_alerts", `You can keep up to ${MAX_ALERTS} price alerts. Delete one first.`);
  const q = ctx.quotes[req.symbol];
  if (q && ctx.now - q.time <= ctx.maxQuoteAgeMs && alertHit(req, q.bid)) {
    throw new EngineError("bad_alert", `The ${req.symbol} bid is already ${req.condition} ${req.price} (now ${q.bid.toFixed(s.digits)}). Pick a level the price has not reached yet.`);
  }
  if (alerts.some(a => a.symbol === req.symbol && a.condition === req.condition && a.price === req.price)) throw new EngineError("bad_alert", "You already have this alert.");
  const alert: PriceAlert = { id: ctx.newId("alr"), symbol: req.symbol, condition: req.condition, price: req.price, createdAt: ctx.now, ...(note ? { note } : {}) };
  return { state: { ...state, alerts: [...alerts, alert], sequence: state.sequence + 1 }, events: [{ type: "alert_added", alert }] };
}

export const NOTICE_KINDS: readonly NoticeKind[] = ["alert", "fill", "stop", "limit", "target", "expiry", "near"];
/**
 * Defaults before a trader chooses: service messages about things the trader
 * asked for or must know (alerts they set, loss limits, the target) are on;
 * routine trade messages are off.
 */
export const DEFAULT_NOTICES: NoticePrefs = { alert: true, fill: false, stop: false, limit: true, target: true, expiry: false, near: false };

/**
 * "Near a loss limit" warning distance used until the trader picks one: warn
 * when 25% or less of a limit's allowance is left (e.g. $125 of a $500 daily
 * allowance). The warning itself is off until the trader (or the owner, by
 * changing DEFAULT_NOTICES.near) switches it on.
 */
export const DEFAULT_NEAR_LIMIT_PERCENT = 25;
export const NEAR_LIMIT_MIN_PERCENT = 5;
export const NEAR_LIMIT_MAX_PERCENT = 90;
/** "Near a loss limit" warnings kept on the account, newest first. */
export const NEAR_WARNINGS_KEPT = 20;

/** The account's warning distance (share of the allowance left, whole percent). */
export function nearLimitPercent(state: Pick<AccountState, "nearLimitPercent">): number {
  const v = state.nearLimitPercent;
  return typeof v === "number" && Number.isInteger(v) && v >= NEAR_LIMIT_MIN_PERCENT && v <= NEAR_LIMIT_MAX_PERCENT ? v : DEFAULT_NEAR_LIMIT_PERCENT;
}

/**
 * The "close to a loss limit" warning to write after a priced equity check,
 * or null. Pure; used by `tick`. Each limit warns at most once per trading
 * day; when both are within the distance, the closer one (less room) goes
 * first and the other follows on the next check.
 */
export function nearLimitCheck(state: AccountState, m: Pick<AccountMetrics, "equity" | "dailyLossFloor" | "maxLossFloor">, rules: Pick<RuleSet, "startingBalance">, now: number): NearLimitWarning | null {
  if (state.status !== "active" || !noticePrefs(state).near || !Number.isFinite(m.equity)) return null;
  const threshold = nearLimitPercent(state);
  const warned = new Set((state.nearWarnings ?? []).filter(w => w.tradingDay === state.tradingDay).map(w => w.limit));
  const candidates = ([
    { limit: "daily" as const, floor: m.dailyLossFloor, allowance: cash(new Decimal(state.dayStartBalance).minus(m.dailyLossFloor)) },
    { limit: "maximum" as const, floor: m.maxLossFloor, allowance: cash(new Decimal(rules.startingBalance).minus(m.maxLossFloor)) },
  ]).filter(c => !warned.has(c.limit) && c.allowance > 0)
    .map(c => ({ ...c, room: cash(new Decimal(m.equity).minus(c.floor)) }))
    .map(c => ({ ...c, roomPercent: new Decimal(c.room).div(c.allowance).times(100).toDecimalPlaces(1).toNumber() }))
    .filter(c => c.room > 0 && c.roomPercent <= threshold)
    .sort((a, b) => a.room - b.room);
  const c = candidates[0];
  return c ? { tradingDay: state.tradingDay, limit: c.limit, at: now, equity: m.equity, floor: c.floor, room: c.room, allowance: c.allowance, roomPercent: c.roomPercent, thresholdPercent: threshold } : null;
}

/** The account's notice choices with the defaults filled in. */
export function noticePrefs(state: Pick<AccountState, "notices">): NoticePrefs {
  const out = { ...DEFAULT_NOTICES };
  for (const k of NOTICE_KINDS) if (typeof state.notices?.[k] === "boolean") out[k] = state.notices[k]!;
  return out;
}

/**
 * Changes which notices the trader receives. Only the given kinds change. It
 * never trades, so it works on any account status (also after a loss limit).
 */
export function setNotices(state: AccountState, change: NoticeChange): Step {
  if (typeof change !== "object" || change === null || Array.isArray(change)) throw new EngineError("bad_notices", "Send the notices to change, e.g. { alert: true }.");
  const { nearPercent, ...kinds } = change;
  const keys = Object.keys(kinds);
  if (!keys.length && nearPercent === undefined) throw new EngineError("bad_notices", "Nothing to change.");
  const unknown = keys.filter(k => !(NOTICE_KINDS as readonly string[]).includes(k));
  if (unknown.length) throw new EngineError("bad_notices", `Unknown notice: ${unknown.join(", ")}.`);
  if (keys.some(k => typeof kinds[k as NoticeKind] !== "boolean")) throw new EngineError("bad_notices", "Each notice is on (true) or off (false).");
  if (nearPercent !== undefined && !(typeof nearPercent === "number" && Number.isInteger(nearPercent) && nearPercent >= NEAR_LIMIT_MIN_PERCENT && nearPercent <= NEAR_LIMIT_MAX_PERCENT)) {
    throw new EngineError("bad_notices", `The warning distance is a whole percent from ${NEAR_LIMIT_MIN_PERCENT} to ${NEAR_LIMIT_MAX_PERCENT} (share of the loss allowance still left).`);
  }
  const notices = { ...noticePrefs(state), ...kinds };
  const next: AccountState = { ...state, notices, ...(nearPercent !== undefined ? { nearLimitPercent: nearPercent } : {}), sequence: state.sequence + 1 };
  return { state: next, events: [{ type: "notices_changed", notices, ...(nearPercent !== undefined ? { nearLimitPercent: nearPercent } : {}) }] };
}

/** Deletes a waiting price alert. Works on any account status (it only removes). */
export function removeAlert(state: AccountState, alertId: string): Step {
  if (!(state.alerts ?? []).some(a => a.id === alertId)) throw new EngineError("no_alert", "That alert is not waiting any more.");
  return { state: { ...state, alerts: state.alerts!.filter(a => a.id !== alertId), sequence: state.sequence + 1 }, events: [{ type: "alert_removed", alertId }] };
}

export function cancelOrder(state: AccountState, orderId: string): Step {
  if (!state.orders.some(o => o.id === orderId)) throw new EngineError("no_order", "That order is not pending.");
  // A linked (OCO) partner stays pending on its own.
  const { orders, changed } = unlinkPartners(state.orders.filter(o => o.id !== orderId), new Set([orderId]));
  return { state: { ...state, orders, sequence: state.sequence + 1 }, events: [{ type: "order_cancelled", orderId }, ...changed.map(order => ({ type: "order_modified" as const, order }))] };
}

/**
 * Runs on every price update and on a timer: rolls the trading day, removes
 * pending orders past their expiry (order_expired), fills pending orders, closes positions at stop loss / take profit, enforces the
 * daily and maximum loss limits (closing everything on a breach) and marks a
 * reached profit target once the minimum trading days are met.
 */
export function tick(state: AccountState, ctx: EngineContext): Step {
  let current = state;
  const events: EngineEvent[] = [];
  const apply = (step: Step) => { current = step.state; events.push(...step.events); };
  const day = tradingDayKey(ctx.now, ctx.rules.resetHourUtc);
  if (day !== current.tradingDay) {
    const swaps = applySwaps(current, ctx, day);
    const closing = dayCloseRecord(current, ctx, swaps.events);
    current = { ...swaps.state, tradingDay: day, dayStartBalance: current.balance, dayCloses: [closing, ...(current.dayCloses ?? [])].slice(0, DAY_CLOSES_KEPT), sequence: current.sequence + 1 };
    events.push(...swaps.events, { type: "day_reset", tradingDay: day, dayStartBalance: current.balance });
  }
  if (current.status !== "active") return { state: current, events };
  // Expiry is by time only: an order past its expiry is removed before it can
  // fill, also while its market is closed or without a fresh price.
  const expired: ExpiredOrder[] = current.orders.filter(o => o.expiresAt !== undefined && o.expiresAt <= ctx.now).map(o => ({ ...o, expiresAt: o.expiresAt!, expiredAt: ctx.now }));
  if (expired.length) {
    const gone = new Set(expired.map(o => o.id));
    const unlinked = unlinkPartners(current.orders.filter(o => !gone.has(o.id)), gone);
    current = { ...current, orders: unlinked.orders, expiredOrders: [...[...expired].reverse(), ...(current.expiredOrders ?? [])].slice(0, EXPIRED_ORDERS_KEPT), sequence: current.sequence + 1 };
    events.push(...expired.map(order => ({ type: "order_expired" as const, order })), ...unlinked.changed.map(order => ({ type: "order_modified" as const, order })));
  }
  // Price alerts fire once on the first fresh bid at or beyond their level.
  if (current.alerts?.length) {
    const fired: TriggeredAlert[] = [];
    for (const a of current.alerts) {
      const q = ctx.quotes[a.symbol];
      if (q && ctx.now - q.time <= ctx.maxQuoteAgeMs && alertHit(a, q.bid)) fired.push({ ...a, triggeredAt: ctx.now, triggerPrice: q.bid });
    }
    if (fired.length) {
      const gone = new Set(fired.map(a => a.id));
      current = { ...current, alerts: current.alerts.filter(a => !gone.has(a.id)), triggeredAlerts: [...[...fired].reverse(), ...(current.triggeredAlerts ?? [])].slice(0, TRIGGERED_ALERTS_KEPT), sequence: current.sequence + 1 };
      events.push(...fired.map(alert => ({ type: "alert_triggered" as const, alert })));
    }
  }
  // Closed markets do not fill or stop out. When they reopen, the first fresh
  // price decides: a stop or stop order beyond a weekend gap fills at that
  // price (not at the level), a limit fills at its price or better.
  const tradable = (symbol: string) => { const s = ctx.specs[symbol]; return !s || isMarketOpen(s.hours, ctx.now); };

  for (const o of current.orders) {
    // Skip an order its linked (OCO) partner cancelled earlier in this step.
    if (!current.orders.some(x => x.id === o.id)) continue;
    const q = ctx.quotes[o.symbol];
    if (!q || ctx.now - q.time > ctx.maxQuoteAgeMs || !tradable(o.symbol)) continue;
    // The owner's pause or a news window can hold waiting orders (see pendingFillHold).
    if (pendingFillHold(o.symbol, ctx)) continue;
    // No weekend holding: a waiting order does not fill in the last minutes before the weekend close.
    if (weekendFlat(o.symbol, ctx)) continue;
    // No hedging: a waiting order does not fill while a trade in the other direction is open on its pair.
    if (hedgeHoldsFill(ctx.rules, current.positions, o)) continue;
    const market = openingPrice(o.side, q);
    const hit = o.type === "limit" ? (o.side === "buy" ? market <= o.price : market >= o.price) : (o.side === "buy" ? market >= o.price : market <= o.price);
    if (!hit) continue;
    current = { ...current, orders: current.orders.filter(x => x.id !== o.id) };
    // Limits fill at their price or better; stops fill at the market (slippage is real).
    const price = o.type === "limit" ? (o.side === "buy" ? Math.min(o.price, market) : Math.max(o.price, market)) : market;
    const step = open(current, ctx, o, price);
    apply(step);
    const opened = step.events[0];
    if (opened.type === "position_opened") {
      events.push({ type: "order_triggered", orderId: o.id, positionId: opened.position.id });
      // One cancels the other: the linked order goes in the same step.
      const partner = o.ocoWith !== undefined ? current.orders.find(x => x.id === o.ocoWith) : undefined;
      if (partner) {
        const order: OcoCancelledOrder = { ...partner, ocoWith: o.id, cancelledAt: ctx.now, positionId: opened.position.id };
        current = { ...current, orders: current.orders.filter(x => x.id !== partner.id), ocoCancelled: [order, ...(current.ocoCancelled ?? [])].slice(0, OCO_CANCELLED_KEPT), sequence: current.sequence + 1 };
        events.push({ type: "order_cancelled", orderId: partner.id, reason: "oco", order });
      }
    }
  }

  for (const p of current.positions) {
    const q = ctx.quotes[p.symbol];
    if (!q || ctx.now - q.time > ctx.maxQuoteAgeMs || !tradable(p.symbol)) continue;
    const price = closingPrice(p.side, q);
    const stopHit = p.stopLoss !== undefined && (p.side === "buy" ? price <= p.stopLoss : price >= p.stopLoss);
    const targetHit = p.takeProfit !== undefined && (p.side === "buy" ? price >= p.takeProfit : price <= p.takeProfit);
    if (stopHit) apply(closeAt(current, ctx, p.id, p.lots, price, "stop_loss"));
    else if (targetHit) apply(closeAt(current, ctx, p.id, p.lots, price, "take_profit"));
    // No weekend holding: from the cutoff the position closes at the market,
    // on a fresh price (with no fresh price it is tried again every step).
    else if (weekendFlat(p.symbol, ctx)) apply(closeAt(current, ctx, p.id, p.lots, price, "weekend_close"));
    // Partial take profit: close that part at the market price (a gap fills
    // beyond the level, like a take profit), keep the rest, optionally with
    // the stop moved to the entry price.
    else if (p.partialTake && partialTakeHit(p.side, p.partialTake, price)) {
      const pt = p.partialTake;
      apply(closeAt(current, ctx, p.id, pt.lots, price, "partial_take_profit"));
      const left = current.positions.find(x => x.id === p.id);
      if (!left) continue;
      const { partialTake: _done, ...rest } = left;
      const moveStop = !!pt.breakEven && (left.stopLoss === undefined || (p.side === "buy" ? left.stopLoss < left.entryPrice : left.stopLoss > left.entryPrice));
      current = { ...current, positions: current.positions.map(x => (x.id === p.id ? { ...rest, ...(moveStop ? { stopLoss: left.entryPrice } : {}) } : x)), sequence: current.sequence + 1 };
      if (moveStop) events.push({ type: "stop_to_break_even", positionId: p.id, stopLoss: left.entryPrice, ...(left.stopLoss !== undefined ? { previousStopLoss: left.stopLoss } : {}) });
    }
  }

  // Automatic break-even: once the price is the trigger distance in profit the
  // stop moves to the entry (plus the locked pips), once; the setting goes
  // either way (a stop already at or beyond that level is left alone).
  for (const p of current.positions) {
    if (!p.breakEven) continue;
    const q = ctx.quotes[p.symbol], s = ctx.specs[p.symbol];
    if (!q || !s || ctx.now - q.time > ctx.maxQuoteAgeMs || !tradable(p.symbol)) continue;
    if (!breakEvenReached(s, p, p.breakEven, closingPrice(p.side, q))) continue;
    const level = breakEvenStop(s, p, p.breakEven);
    const move = !stopAtOrBeyond(p.side, p.stopLoss, level);
    const { breakEven: _done, ...rest } = p;
    current = { ...current, positions: current.positions.map(x => (x.id === p.id ? { ...rest, ...(move ? { stopLoss: level } : {}) } : x)), sequence: current.sequence + 1 };
    if (move) events.push({ type: "stop_to_break_even", positionId: p.id, stopLoss: level, ...(p.stopLoss !== undefined ? { previousStopLoss: p.stopLoss } : {}), by: "trigger" });
  }

  // Trailing stops follow the price that was just checked; a trailed stop is
  // hit on a later price, like any stop loss.
  for (const p of current.positions) {
    if (!p.trailingStop) continue;
    const q = ctx.quotes[p.symbol], s = ctx.specs[p.symbol];
    if (!q || !s || ctx.now - q.time > ctx.maxQuoteAgeMs || !tradable(p.symbol)) continue;
    const level = trailedStop(s, p, closingPrice(p.side, q));
    if (level === null) continue;
    current = { ...current, positions: current.positions.map(x => (x.id === p.id ? { ...x, stopLoss: level } : x)), sequence: current.sequence + 1 };
    events.push({ type: "stop_trailed", positionId: p.id, stopLoss: level, ...(p.stopLoss !== undefined ? { previousStopLoss: p.stopLoss } : {}) });
  }

  // Loss limits are checked on tradable prices only: while an open position's
  // market is closed its last price cannot be dealt on, so the check waits for
  // the first price after the reopen (and closes at that price if breached).
  if (current.positions.some(p => !tradable(p.symbol))) return { state: current, events };
  // Equity is only known once every open position can be valued in dollars;
  // until then (e.g. a conversion price not in yet after a restart) the check
  // waits for the next round instead of deciding on a partial figure.
  const m = metrics(current, ctx);
  if (m.unpriced?.length) return { state: current, events };
  const breach: CloseReason | null = m.equity <= m.maxLossFloor ? "maximum_loss_limit" : m.equity <= m.dailyLossFloor ? "daily_loss_limit" : null;
  // Lowest equity of the day, on fresh prices only, stored write-light (see DayLow).
  if (current.positions.every(p => { const q = ctx.quotes[p.symbol]; return !!q && ctx.now - q.time <= ctx.maxQuoteAgeMs; })) {
    const low = nextDayLow(current.dayLow, current.tradingDay, current.dayStartBalance, m.equity, ctx.now, current !== state || !current.positions.length || breach !== null);
    if (low) current = { ...current, dayLow: low, sequence: current.sequence === state.sequence ? current.sequence + 1 : current.sequence };
    // "Close to a loss limit" warning (only with the trader's "near" notice on; once per limit per day).
    const near = breach ? null : nearLimitCheck(current, m, ctx.rules, ctx.now);
    if (near) {
      current = { ...current, nearWarnings: [near, ...(current.nearWarnings ?? [])].slice(0, NEAR_WARNINGS_KEPT), sequence: current.sequence === state.sequence ? current.sequence + 1 : current.sequence };
      events.push({ type: "limit_near", warning: near });
    }
  }
  if (breach) {
    for (const p of current.positions) {
      const q = ctx.quotes[p.symbol];
      if (q) apply(closeAt(current, ctx, p.id, p.lots, closingPrice(p.side, q), breach));
    }
    current = { ...current, orders: [], status: "breached", breachReason: breach, sequence: current.sequence + 1 };
    events.push({ type: "account_breached", reason: breach });
    return { state: current, events };
  }

  // Margin stop out (optional rule): on fresh, fully priced figures, close the
  // trade with the largest loss at the market until the margin level is above
  // the stop-out level again. Not a breach: the account stays open.
  if (ctx.rules.stopOutPercent !== undefined) apply(stopOut(current, ctx));

  // Reaching the target is reported once; passing a phase stays an official review (KYC, trade review…).
  const report = targetReport(current, ctx.rules);
  if (!current.targetReachedAt && report.ready) {
    current = { ...current, targetReachedAt: ctx.now, sequence: current.sequence + 1 };
    events.push({ type: "target_reached" });
  }
  // Stop on target (optional rule): the phase ends on its met objectives. Never
  // closes a trade (the report is only ready with none open) or moves the balance.
  apply(targetStop(current, ctx.rules, ctx.now, report));
  return { state: current, events };
}

/**
 * Stop on target (optional rule, src/engine/target-stop.ts): when the account
 * has `rules.stopOnTarget`, is active and its target report is ready (every
 * objective met, no trade open), removes the waiting orders and sets the
 * account to `passed`. Otherwise returns the state unchanged. Run by `tick`
 * and by the venue right after a command (so the last close ends the phase at
 * once, not on the next timer round).
 */
export function targetStop(state: AccountState, rules: RuleSet, now: number, report: TargetReport = targetReport(state, rules)): Step {
  if (!report.ready || state.status !== "active" || !stopsOnTarget(rules)) return { state, events: [] };
  // Reported first when a command (not the timer) completed the objectives.
  const events: EngineEvent[] = state.targetReachedAt ? [] : [{ type: "target_reached" }];
  events.push(...state.orders.map(order => ({ type: "order_cancelled" as const, orderId: order.id, reason: "target" as const, order })));
  events.push({ type: "target_stop", removed: state.orders.length });
  return { state: { ...state, targetReachedAt: state.targetReachedAt ?? now, orders: [], status: "passed", sequence: state.sequence + 1 }, events };
}

/**
 * The margin stop out for `tick`: while the margin level is at or below
 * `rules.stopOutPercent`, closes the open trade with the largest loss (open
 * P/L plus swap; oldest first on a tie) at the market, then looks again.
 * Waits (closes nothing) unless every open trade has a fresh price on an open
 * market and the equity and margin can be fully valued.
 */
export function stopOut(state: AccountState, ctx: Pick<EngineContext, "specs" | "quotes" | "rules" | "now" | "maxQuoteAgeMs">): Step {
  let current = state;
  const events: EngineEvent[] = [];
  const level = ctx.rules.stopOutPercent;
  const fresh = (symbol: string) => { const q = ctx.quotes[symbol], s = ctx.specs[symbol]; return !!q && !!s && ctx.now - q.time <= ctx.maxQuoteAgeMs && isMarketOpen(s.hours, ctx.now); };
  // At most one close per open trade, so the loop always ends.
  for (let guard = current.positions.length; guard > 0; guard--) {
    if (!current.positions.length || !current.positions.every(p => fresh(p.symbol))) break;
    const m = metrics(current, ctx);
    if (missingPrices(m).length || !stoppedOut(m.marginLevel, level)) break;
    const worst = stopOutFirst(current.positions.map(p => ({ position: p, result: new Decimal(profitUsd(spec(ctx, p.symbol), p.side, p.lots, p.entryPrice, closingPrice(p.side, ctx.quotes[p.symbol]), ctx.quotes)).plus(p.swap ?? 0).toNumber() })));
    if (!worst) break;
    const step = closeAt(current, ctx, worst.id, worst.lots, closingPrice(worst.side, ctx.quotes[worst.symbol]), "stop_out");
    current = step.state;
    events.push(...step.events);
  }
  return { state: current, events };
}

/**
 * Daily resets (rollovers) after the trading day `fromDay` up to and including
 * the one that opened `toDay`, with how many nights of swap each one charges:
 * Saturday/Sunday resets 0, the triple weekday 3, other days 1 (weekday of the
 * reset instant in UTC).
 */
export function rollovers(fromDay: string, toDay: string, resetHourUtc: number, tripleWeekday = 3): { at: number; nights: number }[] {
  const out: { at: number; nights: number }[] = [];
  const start = Date.parse(`${fromDay}T00:00:00Z`), end = Date.parse(`${toDay}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return out;
  for (let d = start + 86_400_000; d <= end; d += 86_400_000) {
    const at = d + resetHourUtc * 3_600_000, wd = new Date(at).getUTCDay();
    out.push({ at, nights: wd === 0 || wd === 6 ? 0 : wd === tripleWeekday ? 3 : 1 });
  }
  return out;
}

/** A new daily low this far (percent of the day's starting balance) below the stored one is written at once. */
export const DAY_LOW_STEP_PERCENT = 0.1;
/** Smaller new lows are written at most this often. */
export const DAY_LOW_INTERVAL_MS = 60_000;

/**
 * The day's low to store after an equity check, or null to keep the stored
 * one (write-light rules in `DayLow`). Pure; used by `tick`.
 */
export function nextDayLow(low: DayLow | undefined, tradingDay: string, dayStartBalance: number, equity: number, now: number, force = false): DayLow | null {
  if (!Number.isFinite(equity)) return null;
  if (!low || low.tradingDay !== tradingDay) return { tradingDay, equity, at: now };
  if (equity >= low.equity) return null;
  const step = new Decimal(dayStartBalance).times(DAY_LOW_STEP_PERCENT).div(100).toNumber();
  return force || low.equity - equity >= step || now - low.at >= DAY_LOW_INTERVAL_MS ? { tradingDay, equity, at: now } : null;
}

/** End-of-day records kept on the account (about three months of trading days). */
export const DAY_CLOSES_KEPT = 66;
/** A day close written later than this after the reset is marked `late`. */
export const DAY_CLOSE_LATE_MS = 5 * 60_000;

/** Start of trading day `day` (YYYY-MM-DD key) in ms. */
export function tradingDayStart(day: string, resetHourUtc: number): number {
  return Date.parse(`${day}T00:00:00Z`) + resetHourUtc * 3_600_000;
}

/**
 * The record of how the account's stored trading day ended, taken just before
 * the reset rolls it over. Pure; used by `tick`.
 */
export function dayCloseRecord(state: AccountState, ctx: Pick<EngineContext, "specs" | "quotes" | "rules" | "now">, swapEvents: readonly EngineEvent[] = []): DayClose {
  const reset = ctx.rules.resetHourUtc;
  const r = ctx.rules;
  const m = {
    dailyLossFloor: cash(new Decimal(state.dayStartBalance).times(new Decimal(1).minus(new Decimal(r.dailyLossPercent).div(100)))),
    maxLossFloor: cash(new Decimal(r.startingBalance).times(new Decimal(1).minus(new Decimal(r.maxLossPercent).div(100)))),
  };
  let closingEquity: number | null = null, pricesAt: number | null = null;
  if (!state.positions.length) closingEquity = state.balance;
  else if (state.positions.every(p => ctx.quotes[p.symbol])) {
    try {
      const m = metrics(state, ctx);
      if (!m.unpriced?.length) {
        closingEquity = m.equity;
        pricesAt = Math.min(...state.positions.map(p => ctx.quotes[p.symbol]!.time));
      }
    } catch { closingEquity = null; }
  }
  const trades = state.history.filter(d => tradingDayKey(d.closedAt, reset) === state.tradingDay).length;
  let closedResult = 0;
  try { closedResult = dailyResults(state, reset)[state.tradingDay] ?? 0; } catch { closedResult = cash(state.history.filter(d => tradingDayKey(d.closedAt, reset) === state.tradingDay).reduce((t, d) => t.plus(d.netProfit), new Decimal(0))); }
  const swapAtRollover = cash(swapEvents.reduce((t, e) => e.type === "swap_applied" ? t.plus(e.amount) : t, new Decimal(0)));
  const end = tradingDayStart(state.tradingDay, reset) + 86_400_000;
  const stored = state.dayLow?.tradingDay === state.tradingDay ? state.dayLow : undefined;
  const low = closingEquity !== null && (!stored || closingEquity < stored.equity) ? { equity: closingEquity, at: pricesAt ?? ctx.now } : stored ?? null;
  return {
    tradingDay: state.tradingDay,
    startBalance: state.dayStartBalance,
    closingBalance: state.balance,
    closingEquity,
    pricesAt,
    closedResult,
    trades,
    dailyLossFloor: m.dailyLossFloor,
    maxLossFloor: m.maxLossFloor,
    roomAtClose: closingEquity === null ? null : cash(new Decimal(closingEquity).minus(Math.max(m.dailyLossFloor, m.maxLossFloor))),
    openPositions: state.positions.length,
    openLots: cash(state.positions.reduce((t, p) => t.plus(p.lots), new Decimal(0))),
    swapAtRollover,
    status: state.status,
    recordedAt: ctx.now,
    late: ctx.now - end > DAY_CLOSE_LATE_MS,
    lowestEquity: low ? low.equity : null,
    lowestEquityAt: low ? low.at : null,
    roomAtLow: low ? cash(new Decimal(low.equity).minus(Math.max(m.dailyLossFloor, m.maxLossFloor))) : null,
  };
}

/** Charges (or pays) overnight swap on positions held through each reset between the stored trading day and `day`. */
function applySwaps(state: AccountState, ctx: Pick<EngineContext, "specs" | "rules">, day: string): Step {
  const events: EngineEvent[] = [];
  const positions = state.positions.map(p => {
    const s = ctx.specs[p.symbol];
    if (!s?.swap) return p;
    const rate = p.side === "buy" ? s.swap.longPerLot : s.swap.shortPerLot;
    if (!Number.isFinite(rate) || rate === 0) return p;
    let total = new Decimal(0), nights = 0, last = 0;
    for (const r of rollovers(state.tradingDay, day, ctx.rules.resetHourUtc, s.swap.tripleWeekday ?? 3)) {
      if (r.at <= p.openedAt || r.nights === 0) continue;
      total = total.plus(new Decimal(rate).times(p.lots).times(r.nights)); nights += r.nights; last = r.at;
    }
    const amount = cash(total);
    if (!nights || amount === 0) return p;
    events.push({ type: "swap_applied", positionId: p.id, amount, nights, at: last });
    return { ...p, swap: cash(new Decimal(p.swap ?? 0).plus(amount)) };
  });
  return { state: events.length ? { ...state, positions } : state, events };
}

/**
 * Closed results per trading day (22:00 UTC days by default), from the account's
 * deals, including the daily results of deals already moved to the archive.
 */
export function dailyResults(state: Pick<AccountState, "history" | "archived">, resetHourUtc: number): Record<string, number> {
  const days: Record<string, Decimal> = {};
  const a = state.archived;
  if (a) {
    if (a.resetHourUtc !== resetHourUtc) throw new EngineError("bad_state", "Archived daily results use a different reset hour than the account rules.");
    for (const [k, v] of Object.entries(a.dailyResults)) days[k] = new Decimal(v);
  }
  for (const d of state.history) {
    const key = tradingDayKey(d.closedAt, resetHourUtc);
    days[key] = (days[key] ?? new Decimal(0)).plus(d.netProfit);
  }
  return Object.fromEntries(Object.entries(days).map(([k, v]) => [k, cash(v)]));
}

export interface ArchiveOptions {
  /** Most recent deals kept in `history`. */
  keep: number;
  /** The account's daily reset hour (UTC), used to key the archived daily results. */
  resetHourUtc: number;
  /** Deals per archive chunk. Default 250. */
  chunkSize?: number;
  /** How many recent client order ids of moved deals are remembered. Default 1000. */
  maxClientIds?: number;
}

/**
 * Moves the oldest deals out of `history`, keeping the newest `keep`, and folds
 * them into `archived` (count, net profit, daily results, client ids) so the
 * best-day rule, idempotent replays and deal numbering keep working. Returns the
 * moved deals as numbered chunks for the store to write elsewhere. Balance,
 * trading days, positions, orders and `sequence` are untouched: this is storage
 * housekeeping, not a trading change.
 */
export function archiveHistory(state: AccountState, opts: ArchiveOptions): { state: AccountState; chunks: { index: number; deals: Deal[] }[] } {
  const keep = Math.max(0, Math.floor(opts.keep));
  const size = Math.max(1, Math.floor(opts.chunkSize ?? 250));
  const maxIds = Math.max(0, Math.floor(opts.maxClientIds ?? 1000));
  if (state.history.length <= keep) return { state, chunks: [] };
  const cut = state.history.length - keep;
  const moved = state.history.slice(0, cut);
  const prev = state.archived;
  const days = dailyResults({ history: moved, archived: prev }, opts.resetHourUtc);
  const first = prev?.chunks ?? 0;
  const chunks = Array.from({ length: Math.ceil(moved.length / size) }, (_, i) => ({ index: first + i, deals: moved.slice(i * size, (i + 1) * size) }));
  const ids = [...(prev?.clientIds ?? []), ...moved.flatMap(d => (d.clientId ? [d.clientId] : []))];
  const archived = {
    deals: (prev?.deals ?? 0) + moved.length,
    chunks: first + chunks.length,
    netProfit: cash(moved.reduce((t, d) => t.plus(d.netProfit), new Decimal(prev?.netProfit ?? 0))),
    dailyResults: days,
    resetHourUtc: opts.resetHourUtc,
    clientIds: maxIds ? ids.slice(-maxIds) : [],
    firstClosedAt: prev ? Math.min(prev.firstClosedAt, moved[0].closedAt) : moved[0].closedAt,
    lastClosedAt: moved.reduce((m, d) => Math.max(m, d.closedAt), prev?.lastClosedAt ?? 0),
  };
  return { state: { ...state, history: state.history.slice(cut), archived }, chunks };
}

/**
 * Where the account stands against its target, minimum days and consistency
 * rule. Same arithmetic as the server rule engine: best day = the largest
 * positive closed day, share = best day ÷ (balance − starting balance).
 */
export function targetReport(state: AccountState, rules: RuleSet): TargetReport {
  const profit = cash(new Decimal(state.balance).minus(rules.startingBalance));
  const targetProfit = rules.profitTargetPercent === null ? null : cash(new Decimal(rules.startingBalance).times(rules.profitTargetPercent).div(100));
  const targetMet = targetProfit !== null && profit >= targetProfit;
  const daysMet = state.tradingDays.length >= rules.minTradingDays;
  let bestDay: TargetReport["bestDay"] = null;
  for (const [day, result] of Object.entries(dailyResults(state, rules.resetHourUtc)).sort(([a], [b]) => a.localeCompare(b))) {
    if (!bestDay || result > bestDay.profit) bestDay = { day, profit: result };
  }
  const best = bestDay && bestDay.profit > 0 ? bestDay.profit : 0;
  const bestDayShare = profit > 0 ? cash(new Decimal(best).div(profit).times(100)) : null;
  const limit = rules.consistencyPercent ?? null;
  const consistencyMet = limit === null || (bestDayShare !== null && new Decimal(best).div(profit).times(100).lte(limit));
  const profitForConsistency = limit === null || limit <= 0 || best <= 0 ? null : cash(new Decimal(best).times(100).div(limit).toDecimalPlaces(2, Decimal.ROUND_UP));
  const missing: string[] = [];
  if (state.status === "breached") missing.push("A loss limit was broken; this account cannot pass.");
  if (targetProfit === null) missing.push("Funded accounts have no profit target.");
  else if (!targetMet) missing.push(`${cash(new Decimal(targetProfit).minus(profit)).toFixed(2)} USD more closed profit for the target.`);
  if (!daysMet) missing.push(`${rules.minTradingDays - state.tradingDays.length} more trading day${rules.minTradingDays - state.tradingDays.length === 1 ? "" : "s"}.`);
  if (!consistencyMet && limit !== null) missing.push(profit > 0 && profitForConsistency !== null
    ? `Best day is ${bestDayShare}% of the profit (limit ${limit}%): total profit needs to reach ${profitForConsistency.toFixed(2)} USD.`
    : `Total profit must be positive for the ${limit}% best-day rule.`);
  if (state.positions.length) missing.push(`Close ${state.positions.length} open position${state.positions.length === 1 ? "" : "s"}.`);
  return {
    profit, targetProfit, profitToGo: targetProfit === null ? null : Math.max(0, cash(new Decimal(targetProfit).minus(profit))), targetMet,
    tradingDays: state.tradingDays.length, minTradingDays: rules.minTradingDays, daysMet,
    bestDay, bestDayShare, consistencyLimit: limit, consistencyMet, profitForConsistency,
    openPositions: state.positions.length,
    ready: state.status !== "breached" && targetMet && daysMet && consistencyMet && state.positions.length === 0,
    missing,
  };
}

export function newAccount(accountId: string, rules: RuleSet, now: number): AccountState {
  return { accountId, currency: "USD", status: "active", balance: rules.startingBalance, dayStartBalance: rules.startingBalance, tradingDay: tradingDayKey(now, rules.resetHourUtc), tradingDays: [], positions: [], orders: [], history: [], sequence: 0 };
}

