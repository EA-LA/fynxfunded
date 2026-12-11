import type { LocalVenue, Snapshot } from "./venue";
import type { AlertRequest, CloseReason, Deal, HistoryPage, NoticeChange, OrderRequest } from "./types";
import type { OrderChange, PositionChange } from "./core";
import { EngineError } from "./types";
import type { MarketState, Schedule } from "./hours";
import type { TradingConditions } from "./venue";
import { pausedMessage } from "./trading-pause";
import type { NewsState, NewsWindow } from "./news";
import type { Quote } from "./types";
import { parseDayRanges, type DayRange } from "./day-range";
import { parseStreamQuotes, QUOTE_STREAM_PATH, SseParser } from "./quote-stream";

/**
 * What the FYNX Trade terminal talks to. Three implementations:
 *  - DisconnectedGateway: nothing is plugged in yet; every action says so and no order is sent.
 *  - HttpGateway: the FYNX API (or any server) speaking the contract in docs/ENGINE-READINESS.md.
 *  - LocalGatewayAdapter: an in-process LocalVenue (tests and server hosts).
 */

export type GatewayMode = "disconnected" | "remote" | "local";

export interface GatewayStatus {
  connected: boolean;
  /** Price feed delivering quotes. */
  priceFeed: boolean;
  /** Orders can be executed. */
  execution: boolean;
  message: string;
  /**
   * Open/closed per symbol from the server's trading hours (including the
   * provider's holiday closures). Optional: without it the terminal uses the
   * standard forex week.
   */
  markets?: Record<string, MarketState>;
  /**
   * Leverage, lot limits, commission and swap per symbol from the server's
   * settings. Optional: without it the terminal does not show margin or
   * commission figures (it never guesses them).
   */
  instruments?: Record<string, TradingConditions>;
  /**
   * Open stretches and one-off closures per symbol for the next days (UTC ms),
   * from the server's trading hours. Optional: without it the terminal's
   * contract specification shows the standard forex week, labelled as such.
   */
  schedule?: Record<string, Schedule>;
  /**
   * true when the server has a notice sender connected (email or another
   * channel), so the trader's notice choices are acted on. Missing or false:
   * the terminal says notices start once the sender is connected.
   */
  notices?: boolean;
  /**
   * Present while the owner has paused new trading on the whole server
   * (src/engine/trading-pause.ts): opening or changing orders is refused,
   * closing and cancelling still work. `until` is when it ends by itself (ms)
   * or null.
   */
  paused?: PausedStatus;
  /**
   * The owner's restricted news windows for the next days (src/engine/news.ts).
   * `enforce: false` = information only; `enforce: true` = new orders on an
   * affected pair are refused inside its window. Missing: no calendar connected.
   */
  news?: NewsState;
  /**
   * true when the server streams live prices (GET /v1/quotes/stream,
   * src/engine/quote-stream.ts). Missing: the terminal refreshes prices with
   * the account every 2 s, as before.
   */
  quoteStream?: boolean;
  /**
   * Today's high, low, first and latest bid and yesterday's close per symbol
   * (src/engine/day-range.ts), from the prices the server received. Missing:
   * the terminal shows no day range or change (it never guesses them).
   */
  dayRanges?: Record<string, DayRange>;
}

/** State of a live price stream, for the terminal's "Live prices" label. */
export type QuoteStreamState = "connecting" | "live" | "retrying" | "off";

export interface QuoteStreamHandlers {
  /** New prices (only valid ones, in small batches). */
  onQuotes: (quotes: Quote[]) => void;
  onState?: (state: QuoteStreamState, message?: string) => void;
  /** Only these pairs (default: all). */
  symbols?: string[];
}

export interface PausedStatus {
  reason: string; since: number | null; until: number | null;
  /** true = pending orders already waiting do not fill during the pause either. */
  holdPending?: boolean;
}

/** Keeps a well-formed `paused` from a server answer. A pause flag whose details are unreadable still counts as paused (with a general sentence). */
export function parsePaused(raw: unknown): PausedStatus | undefined {
  if (raw === undefined || raw === null || raw === false) return undefined;
  const fallback: PausedStatus = { reason: "The trading server has paused new trading.", since: null, until: null };
  if (typeof raw !== "object" || Array.isArray(raw)) return fallback;
  const { reason, since, until, holdPending } = raw as Record<string, unknown>;
  const time = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
  // eslint-disable-next-line no-control-regex
  const text = typeof reason === "string" ? reason.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200) : "";
  return { reason: text || fallback.reason, since: time(since), until: time(until), ...(holdPending === true ? { holdPending: true } : {}) };
}

/**
 * Keeps only well-formed news windows from a server answer (at most 200, each
 * with a short title, valid times and three-letter currencies). An `enforce`
 * that is not plainly false counts as enforced, so the terminal never promises
 * an order the server would refuse.
 */
export function parseNews(raw: unknown): NewsState | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const { enforce, windows, holdPending } = raw as Record<string, unknown>;
  if (!Array.isArray(windows)) return undefined;
  const time = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0;
  const out: NewsWindow[] = [];
  for (const x of windows.slice(0, 200)) {
    if (typeof x !== "object" || x === null) continue;
    const w = x as Record<string, unknown>;
    if (typeof w.id !== "string" || !w.id || w.id.length > 100) continue;
    if (typeof w.title !== "string" || !w.title.trim() || w.title.length > 120) continue;
    if (!time(w.at) || !time(w.from) || !time(w.to) || (w.to as number) <= (w.from as number) || (w.at as number) < (w.from as number) || (w.at as number) > (w.to as number)) continue;
    if ((w.to as number) - (w.from as number) > 5 * 3_600_000) continue;
    if (!Array.isArray(w.currencies) || !w.currencies.length || w.currencies.length > 20 || !w.currencies.every(c => typeof c === "string" && /^[A-Z]{3}$/.test(c))) continue;
    // eslint-disable-next-line no-control-regex
    out.push({ id: w.id, title: w.title.replace(/[\u0000-\u001f\u007f]+/g, " ").trim(), at: w.at as number, from: w.from as number, to: w.to as number, currencies: [...(w.currencies as string[])] });
  }
  return { enforce: enforce !== false, ...(holdPending === true ? { holdPending: true } : {}), windows: out.sort((a, b) => a.from - b.from) };
}

/** Keeps only well-formed per-symbol market states from a server answer; anything else is dropped. */
export function parseMarkets(raw: unknown): Record<string, MarketState> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, MarketState> = {};
  for (const [symbol, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Z]{6}$/.test(symbol) || typeof v !== "object" || v === null) continue;
    const { open, nextChange, reason } = v as Record<string, unknown>;
    if (typeof open !== "boolean") continue;
    if (!(nextChange === null || nextChange === undefined || (typeof nextChange === "number" && Number.isFinite(nextChange) && nextChange > 0))) continue;
    if (!(reason === null || reason === undefined || (typeof reason === "string" && reason.length <= 120))) continue;
    out[symbol] = { open, nextChange: (nextChange as number | null | undefined) ?? null, reason: open ? null : ((reason as string | null | undefined) || "Outside trading hours") };
  }
  return Object.keys(out).length ? out : undefined;
}

const num = (v: unknown, min: number, max: number) => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;

/** Keeps only well-formed per-symbol trading conditions from a server answer; anything else is dropped. */
export function parseInstruments(raw: unknown): Record<string, TradingConditions> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, TradingConditions> = {};
  for (const [symbol, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Z]{6}$/.test(symbol) || typeof v !== "object" || v === null) continue;
    const c = v as Record<string, unknown>;
    if (!num(c.contractSize, 1, 10_000_000) || !num(c.minLots, 0.0001, 1000) || !num(c.lotStep, 0.0001, 1000) || !num(c.maxLots, 0.0001, 100_000)) continue;
    if ((c.maxLots as number) < (c.minLots as number)) continue;
    if (!num(c.leverage, 1, 1000) || !Number.isInteger(c.leverage)) continue;
    if (!num(c.commissionPerLotPerSide, 0, 1000)) continue;
    let swap: TradingConditions["swap"] = null;
    if (c.swap !== null && c.swap !== undefined) {
      const w = c.swap as Record<string, unknown>;
      if (typeof w !== "object" || !num(w.longPerLot, -10_000, 10_000) || !num(w.shortPerLot, -10_000, 10_000)) continue;
      const triple = w.tripleWeekday === undefined ? 3 : w.tripleWeekday;
      if (!(Number.isInteger(triple) && (triple as number) >= 0 && (triple as number) <= 6)) continue;
      swap = { longPerLot: w.longPerLot as number, shortPerLot: w.shortPerLot as number, tripleWeekday: triple as number };
    }
    // Spread setting is optional (older servers do not send it); a malformed one is dropped, never guessed.
    let spread: TradingConditions["spread"] | undefined;
    if (c.spread === null) spread = null;
    else if (c.spread !== undefined) {
      const w = c.spread as Record<string, unknown>;
      if (typeof w === "object" && num(w.markupPips, 0, 20) && num(w.minSpreadPips, 0, 50)) spread = { markupPips: w.markupPips as number, minSpreadPips: w.minSpreadPips as number };
    }
    out[symbol] = { contractSize: c.contractSize as number, minLots: c.minLots as number, lotStep: c.lotStep as number, maxLots: c.maxLots as number, leverage: c.leverage as number, commissionPerLotPerSide: c.commissionPerLotPerSide as number, swap, ...(spread !== undefined ? { spread } : {}) };
  }
  return Object.keys(out).length ? out : undefined;
}

const MAX_SPAN = 15 * 86_400_000;

/**
 * Keeps only well-formed per-symbol schedules from a server answer: sessions
 * in time order without overlaps, closures with a short plain reason, all
 * within about two weeks. A symbol with any bad entry is dropped as a whole.
 */
export function parseSchedule(raw: unknown): Record<string, Schedule> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, Schedule> = {};
  const time = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0;
  for (const [symbol, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Z]{6}$/.test(symbol) || typeof v !== "object" || v === null) continue;
    const { sessions, closures } = v as Record<string, unknown>;
    if (!Array.isArray(sessions) || sessions.length > 60 || !(closures === undefined || (Array.isArray(closures) && closures.length <= 60))) continue;
    const ok: Schedule = { sessions: [], closures: [] };
    let bad = false, prev = 0;
    for (const x of sessions) {
      const r = (typeof x === "object" && x !== null ? x : {}) as Record<string, unknown>;
      if (!time(r.from) || !time(r.to) || (r.to as number) <= (r.from as number) || (r.from as number) < prev || (r.to as number) - (r.from as number) > MAX_SPAN) { bad = true; break; }
      prev = r.to as number; ok.sessions.push({ from: r.from as number, to: r.to as number });
    }
    for (const x of (closures as unknown[] | undefined) ?? []) {
      if (bad) break;
      const r = (typeof x === "object" && x !== null ? x : {}) as Record<string, unknown>;
      if (!time(r.from) || !time(r.to) || (r.to as number) <= (r.from as number) || typeof r.reason !== "string" || !r.reason.trim() || r.reason.length > 120) { bad = true; break; }
      ok.closures.push({ from: r.from as number, to: r.to as number, reason: r.reason });
    }
    if (!bad) out[symbol] = ok;
  }
  return Object.keys(out).length ? out : undefined;
}

export interface TradingGateway {
  readonly mode: GatewayMode;
  status(): Promise<GatewayStatus>;
  snapshot(accountId: string): Promise<Snapshot>;
  placeOrder(accountId: string, order: OrderRequest): Promise<Snapshot>;
  closePosition(accountId: string, positionId: string, lots?: number): Promise<Snapshot>;
  /**
   * Closes the whole position and opens the same volume in the other direction
   * in one step (nothing changes if the new trade is refused). `clientId` is
   * sent as the Idempotency-Key so a retry never reverses twice.
   */
  reversePosition(accountId: string, positionId: string, clientId?: string): Promise<Snapshot>;
  /**
   * Closes a position against an opposite trade on the same pair ("close
   * by"): the overlapping lots of both close at once at the two entry prices,
   * without paying the spread. Reduces risk, so it works while new trading is
   * paused, like a close.
   */
  closeBy(accountId: string, positionId: string, oppositeId: string): Promise<Snapshot>;
  /**
   * "Multiple close by": closes every opposite pair of trades on `symbol`
   * against each other, oldest first, in one all-or-nothing step, until only
   * one direction (or nothing) is left. Reduces risk, so it works while new
   * trading is paused, like a close.
   */
  closeByAll(accountId: string, symbol: string): Promise<Snapshot>;
  modifyPosition(accountId: string, positionId: string, protection: PositionChange): Promise<Snapshot>;
  /** Changes the price, stop loss or take profit of a pending order (null removes a level). */
  modifyOrder(accountId: string, orderId: string, change: OrderChange): Promise<Snapshot>;
  cancelOrder(accountId: string, orderId: string): Promise<Snapshot>;
  /**
   * One page of older trades moved to the account archive (chunk 0 is the
   * oldest; the snapshot's `state.archived.chunks` says how many there are).
   */
  archivedDeals(accountId: string, index: number): Promise<HistoryPage>;
  /** Sets a price alert the server checks on every fresh bid, also with the terminal closed. Alerts never trade. */
  addAlert(accountId: string, alert: AlertRequest): Promise<Snapshot>;
  removeAlert(accountId: string, alertId: string): Promise<Snapshot>;
  /** Changes which notices the trader receives (only the given kinds). Never trades. */
  setNotices(accountId: string, change: NoticeChange): Promise<Snapshot>;
  /**
   * Live prices as they arrive (optional: only gateways whose server streams
   * them). Returns a function that stops the stream. Never trades.
   */
  streamQuotes?(handlers: QuoteStreamHandlers): () => void;
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const CLOSE_REASONS = new Set<string>(["manual", "stop_loss", "take_profit", "daily_loss_limit", "maximum_loss_limit", "target_reached", "weekend_close", "stop_out", "partial_take_profit", "close_by"] satisfies CloseReason[]);
function validDeal(d: unknown): d is Deal {
  if (typeof d !== "object" || d === null) return false;
  const x = d as Record<string, unknown>;
  return typeof x.id === "string" && typeof x.positionId === "string" && typeof x.symbol === "string" && /^[A-Z]{6}$/.test(x.symbol)
    && (x.side === "buy" || x.side === "sell") && finite(x.lots) && x.lots > 0 && finite(x.entryPrice) && finite(x.exitPrice)
    && finite(x.openedAt) && finite(x.closedAt) && finite(x.grossProfit) && finite(x.commission) && finite(x.netProfit)
    && (x.swap === undefined || finite(x.swap)) && typeof x.reason === "string" && CLOSE_REASONS.has(x.reason)
    && (x.entryRisk === undefined || validEntryRisk(x.entryRisk))
    && (x.stopLoss === undefined || (finite(x.stopLoss) && x.stopLoss > 0)) && (x.takeProfit === undefined || (finite(x.takeProfit) && x.takeProfit > 0))
    && (x.closedBy === undefined || (typeof x.closedBy === "string" && x.closedBy.length > 0 && x.closedBy.length <= 100));
}

/** Entry risk on a deal or position: stop loss, optional take profit, dollars at risk and the opening balance. */
export function validEntryRisk(r: unknown): boolean {
  if (typeof r !== "object" || r === null) return false;
  const x = r as Record<string, unknown>;
  return finite(x.stopLoss) && x.stopLoss > 0 && (x.takeProfit === undefined || (finite(x.takeProfit) && x.takeProfit > 0))
    && finite(x.amount) && x.amount > 0 && finite(x.balance) && x.balance > 0;
}

/**
 * Checks a server's archive page before the terminal shows it: right account
 * and page, every deal well-formed. Anything else is refused rather than shown.
 */
export function parseHistoryPage(raw: unknown, accountId: string, index: number): HistoryPage {
  const bad = () => new EngineError("bad_response", "The trading server sent an archive page the terminal could not read.");
  if (typeof raw !== "object" || raw === null) throw bad();
  const p = raw as Record<string, unknown>;
  if (p.accountId !== accountId || p.index !== index || !Number.isInteger(p.chunks) || (p.chunks as number) <= index) throw bad();
  if (!Array.isArray(p.deals) || !p.deals.every(validDeal) || !finite(p.firstClosedAt) || !finite(p.lastClosedAt)) throw bad();
  return { accountId, index, chunks: p.chunks as number, firstClosedAt: p.firstClosedAt, lastClosedAt: p.lastClosedAt, deals: p.deals };
}

export class GatewayNotConnectedError extends EngineError {
  constructor() { super("not_connected", "Trading isn't connected yet, so no order was sent."); this.name = "GatewayNotConnectedError"; }
}

export class DisconnectedGateway implements TradingGateway {
  readonly mode = "disconnected" as const;
  async status(): Promise<GatewayStatus> { return { connected: false, priceFeed: false, execution: false, message: "The trading engine is not connected yet." }; }
  private fail(): Promise<never> { return Promise.reject(new GatewayNotConnectedError()); }
  snapshot() { return this.fail(); }
  placeOrder() { return this.fail(); }
  closePosition() { return this.fail(); }
  reversePosition() { return this.fail(); }
  closeBy() { return this.fail(); }
  closeByAll() { return this.fail(); }
  modifyPosition() { return this.fail(); }
  modifyOrder() { return this.fail(); }
  cancelOrder() { return this.fail(); }
  archivedDeals() { return this.fail(); }
  addAlert() { return this.fail(); }
  removeAlert() { return this.fail(); }
  setNotices() { return this.fail(); }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class HttpGateway implements TradingGateway {
  readonly mode = "remote" as const;
  private base: string;
  /** Waits before reconnecting a price stream (ms by attempt: 1 s, 2 s, 5 s, 10 s, then 30 s). */
  streamRetryMs: number[] = [1000, 2000, 5000, 10_000, 30_000];
  constructor(baseUrl: string, private token: () => Promise<string | null>, private fetcher: FetchLike = (i, init) => fetch(i, init)) {
    this.base = baseUrl.replace(/\/+$/, "");
  }

  /**
   * Opens GET /v1/quotes/stream with the sign-in token in the header (so no
   * token ever appears in an address) and reads the Server-Sent Events.
   * Reconnects by itself with a fresh token when the server ends the stream
   * ("renew"), the connection drops or the server is busy; stops for good on
   * 403/404 (stream not offered) and after repeated sign-in failures.
   */
  streamQuotes(h: QuoteStreamHandlers): () => void {
    let stopped = false, attempt = 0, failedSignIns = 0;
    let controller: AbortController | null = null, timer: ReturnType<typeof setTimeout> | null = null;
    const state = (s: Parameters<NonNullable<QuoteStreamHandlers["onState"]>>[0], m?: string) => { if (!stopped) h.onState?.(s, m); };
    const retry = (message: string) => {
      if (stopped) return;
      const wait = this.streamRetryMs[Math.min(attempt, this.streamRetryMs.length - 1)];
      attempt++;
      state("retrying", message);
      timer = setTimeout(() => { timer = null; void connect(); }, wait);
    };
    const connect = async () => {
      if (stopped) return;
      state("connecting");
      controller = new AbortController();
      const headers: Record<string, string> = { Accept: "text/event-stream" };
      const token = await this.token().catch(() => null);
      if (stopped) return;
      if (token) headers.Authorization = `Bearer ${token}`;
      const q = h.symbols?.length ? `?symbols=${encodeURIComponent(h.symbols.join(","))}` : "";
      let response: Response;
      try { response = await this.fetcher(`${this.base}${QUOTE_STREAM_PATH}${q}`, { method: "GET", headers, signal: controller.signal }); }
      catch { return retry("Live prices lost the connection; reconnecting."); }
      if (stopped) return;
      if (response.status === 403 || response.status === 404 || response.status === 405) { state("off", "Live prices are not streamed by this server; prices refresh every few seconds."); return; }
      if (response.status === 401) {
        failedSignIns++;
        if (failedSignIns >= 3) { state("off", "Sign in again to see live prices."); return; }
        return retry("Signing in again for live prices.");
      }
      if (!response.ok || !response.body) return retry("The trading server is busy; prices refresh every few seconds for now.");
      failedSignIns = 0;
      const openedAt = Date.now();
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = new SseParser();
      let renew = false;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done || stopped) break;
          for (const msg of parser.push(decoder.decode(value, { stream: true }))) {
            if (msg.event === "quotes") {
              attempt = 0;
              state("live");
              const quotes = parseStreamQuotes(msg.data);
              if (quotes.length && !stopped) h.onQuotes(quotes);
            } else if (msg.event === "end") renew = true;
          }
        }
      } catch { /* dropped or stopped: handled below */ }
      if (stopped) return;
      // A normal renewal reconnects at once; a server ending streams right away is retried slowly.
      if (renew && Date.now() - openedAt >= 10_000) { attempt = 0; return void connect(); }
      retry("Live prices lost the connection; reconnecting.");
    };
    void connect();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      controller?.abort();
    };
  }

  private async call<T>(method: string, path: string, body?: unknown, idempotencyKey?: string): Promise<T> {
    const token = await this.token();
    const headers: Record<string, string> = { Accept: "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    let response: Response;
    try {
      response = await this.fetcher(`${this.base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch {
      throw new EngineError("network", "Could not reach the trading server. Check your connection; the order may not have been sent.");
    }
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const err = data && typeof data === "object" && "error" in data ? (data as { error: { code?: string; message?: string } }).error : null;
      throw new EngineError(err?.code || `http_${response.status}`, err?.message || `The trading server answered ${response.status}.`);
    }
    return data as T;
  }

  async status(): Promise<GatewayStatus> {
    try {
      const s = await this.call<Partial<GatewayStatus> & { markets?: unknown; instruments?: unknown; schedule?: unknown }>("GET", "/v1/status");
      const paused = parsePaused((s as { paused?: unknown } | null)?.paused);
      const news = parseNews((s as { news?: unknown } | null)?.news);
      const markets = parseMarkets(s?.markets), instruments = parseInstruments(s?.instruments), schedule = parseSchedule(s?.schedule);
      const dayRanges = parseDayRanges((s as { dayRanges?: unknown } | null)?.dayRanges);
      return { ...(dayRanges ? { dayRanges } : {}), connected: true, priceFeed: !!s?.priceFeed, execution: !!s?.execution, message: (typeof s?.message === "string" && s.message) || "Connected.", ...(markets ? { markets } : {}), ...(instruments ? { instruments } : {}), ...(schedule ? { schedule } : {}), ...(s?.notices === true ? { notices: true } : {}), ...(paused ? { paused } : {}), ...(news ? { news } : {}), ...((s as { quoteStream?: unknown } | null)?.quoteStream === true ? { quoteStream: true } : {}) };
    } catch (e) {
      return { connected: false, priceFeed: false, execution: false, message: e instanceof Error ? e.message : "Not connected." };
    }
  }
  snapshot(id: string) { return this.call<Snapshot>("GET", `/v1/accounts/${encodeURIComponent(id)}`); }
  placeOrder(id: string, order: OrderRequest) { return this.call<Snapshot>("POST", `/v1/accounts/${encodeURIComponent(id)}/orders`, order, order.clientId); }
  closePosition(id: string, positionId: string, lots?: number) { return this.call<Snapshot>("POST", `/v1/accounts/${encodeURIComponent(id)}/positions/${encodeURIComponent(positionId)}/close`, lots === undefined ? {} : { lots }); }
  reversePosition(id: string, positionId: string, clientId?: string) { return this.call<Snapshot>("POST", `/v1/accounts/${encodeURIComponent(id)}/positions/${encodeURIComponent(positionId)}/reverse`, {}, clientId); }
  closeBy(id: string, positionId: string, oppositeId: string) { return this.call<Snapshot>("POST", `/v1/accounts/${encodeURIComponent(id)}/positions/${encodeURIComponent(positionId)}/close-by`, { oppositeId }); }
  closeByAll(id: string, symbol: string) { return this.call<Snapshot>("POST", `/v1/accounts/${encodeURIComponent(id)}/close-by-all`, { symbol }); }
  modifyPosition(id: string, positionId: string, protection: PositionChange) { return this.call<Snapshot>("PATCH", `/v1/accounts/${encodeURIComponent(id)}/positions/${encodeURIComponent(positionId)}`, protection); }
  modifyOrder(id: string, orderId: string, change: OrderChange) { return this.call<Snapshot>("PATCH", `/v1/accounts/${encodeURIComponent(id)}/orders/${encodeURIComponent(orderId)}`, change); }
  cancelOrder(id: string, orderId: string) { return this.call<Snapshot>("DELETE", `/v1/accounts/${encodeURIComponent(id)}/orders/${encodeURIComponent(orderId)}`); }
  addAlert(id: string, alert: AlertRequest) { return this.call<Snapshot>("POST", `/v1/accounts/${encodeURIComponent(id)}/alerts`, alert); }
  removeAlert(id: string, alertId: string) { return this.call<Snapshot>("DELETE", `/v1/accounts/${encodeURIComponent(id)}/alerts/${encodeURIComponent(alertId)}`); }
  setNotices(id: string, change: NoticeChange) { return this.call<Snapshot>("PATCH", `/v1/accounts/${encodeURIComponent(id)}/notices`, change); }
  async archivedDeals(id: string, index: number) {
    if (!Number.isInteger(index) || index < 0) throw new EngineError("bad_request", "chunk must be a whole number from 0.");
    return parseHistoryPage(await this.call<unknown>("GET", `/v1/accounts/${encodeURIComponent(id)}/history?chunk=${index}`), id, index);
  }
}

export class LocalGatewayAdapter implements TradingGateway {
  readonly mode = "local" as const;
  /** `notices`: whether a notice sender is connected next to this venue (default false). `pause`: the server's pause switch. */
  constructor(private venue: LocalVenue, private options: { notices?: boolean; pause?: () => { reason: string; since: number; until: number | null; holdPending?: boolean } | null } = {}) {}
  private refuseWhilePaused() {
    const p = this.options.pause?.();
    if (p) throw new EngineError("trading_paused", pausedMessage(p));
  }
  async status(): Promise<GatewayStatus> { const live = Object.keys(this.venue.quotes).length > 0; const p = this.options.pause?.(); const news = this.venue.newsStatus(); return { ...(p ? { paused: { reason: p.reason, since: p.since, until: p.until, ...(p.holdPending ? { holdPending: true } : {}) } } : {}), connected: true, priceFeed: live, execution: live, message: live ? "Local engine running." : "Local engine waiting for prices.", markets: this.venue.markets(), instruments: this.venue.conditions(), schedule: this.venue.schedule(), ...(Object.keys(this.venue.dayRanges()).length ? { dayRanges: this.venue.dayRanges() } : {}), ...(this.options.notices ? { notices: true } : {}), ...(news ? { news } : {}), quoteStream: true }; }
  snapshot(id: string) { return this.venue.snapshot(id); }
  async placeOrder(id: string, order: OrderRequest) { this.refuseWhilePaused(); return this.venue.place(id, order); }
  closePosition(id: string, positionId: string, lots?: number) { return this.venue.close(id, positionId, lots); }
  async reversePosition(id: string, positionId: string, clientId?: string) { this.refuseWhilePaused(); return this.venue.reverse(id, positionId, clientId); }
  closeBy(id: string, positionId: string, oppositeId: string) { return this.venue.closeBy(id, positionId, oppositeId); }
  closeByAll(id: string, symbol: string) { return this.venue.closeByAll(id, symbol); }
  async modifyPosition(id: string, positionId: string, p: PositionChange) { this.refuseWhilePaused(); return this.venue.modify(id, positionId, p); }
  async modifyOrder(id: string, orderId: string, change: OrderChange) { this.refuseWhilePaused(); return this.venue.modifyOrder(id, orderId, change); }
  cancelOrder(id: string, orderId: string) { return this.venue.cancel(id, orderId); }
  archivedDeals(id: string, index: number) { return this.venue.history(id, index); }
  addAlert(id: string, alert: AlertRequest) { return this.venue.addAlert(id, alert); }
  removeAlert(id: string, alertId: string) { return this.venue.removeAlert(id, alertId); }
  setNotices(id: string, change: NoticeChange) { return this.venue.setNotices(id, change); }
  /** In-process prices for tests and server hosts: every new price, batched every `batchMs` (default 250). */
  streamQuotes(h: QuoteStreamHandlers, batchMs = 250): () => void {
    const only = h.symbols?.length ? new Set(h.symbols) : null;
    const changed = new Map<string, Quote>();
    const off = this.venue.onQuote(q => { if (!only || only.has(q.symbol)) changed.set(q.symbol, q); });
    const t = setInterval(() => {
      if (!changed.size) return;
      const quotes = [...changed.values()];
      changed.clear();
      h.onQuotes(quotes);
    }, batchMs);
    h.onState?.("live");
    return () => { off(); clearInterval(t); };
  }
}

/**
 * Picks the gateway from configuration. Set VITE_FYNX_TRADE_API_URL (an https
 * address) at build time to connect the terminal to the FYNX API.
 */
export function createGateway(apiUrl: string | undefined, token: () => Promise<string | null>): TradingGateway {
  const url = (apiUrl || "").trim();
  if (!/^https:\/\/[^\s/]+/.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(url)) return new DisconnectedGateway();
  return new HttpGateway(url, token);
}
