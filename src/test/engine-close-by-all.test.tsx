import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountState, EngineError, Quote, QuoteBook, RuleSet } from "@/engine/types";
import { buildSpecs, LocalVenue, MemoryStore, StaticQuoteFeed } from "@/engine/venue";
import { DisconnectedGateway, HttpGateway, LocalGatewayAdapter } from "@/engine/gateway";
import { createEngineServer } from "@/engine/server";
import { closeByAll, newAccount, placeOrder, type EngineContext } from "@/engine/core";
import { refusalEntry } from "@/engine/journal";
import { requestClass } from "@/engine/rate-limit";
import { closeByAllPlan, hedgedSymbols } from "@/trade-access/close-by";
import { FOREX_PAIRS, findPair } from "@/trade-access/instruments";

const mocks = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { userId: "u1" }, signOut: vi.fn(async () => {}) }) }));
vi.mock("@/services/funded-access", () => ({ fundedAccessCall: mocks.call }));
vi.mock("@/components/ThemeToggle", () => ({ default: () => null }));
vi.mock("@/trade-access/TvWidget", () => ({ default: ({ title }: { title: string }) => <div data-testid="tv-widget">{title}</div>, readLiveConsent: () => false, saveLiveConsent: () => {} }));
import TradeAccess from "@/trade-access/TradeAccess";

// Test values only: these prices exercise the plumbing; they are not market data.
const WED = Date.parse("2026-11-11T10:00:00Z");
const SAT = Date.parse("2026-11-14T10:00:00Z");
const base: RuleSet = { startingBalance: 100000, dailyLossPercent: 5, maxLossPercent: 10, profitTargetPercent: 8, minTradingDays: 1, resetHourUtc: 22 };
const specs = buildSpecs(FOREX_PAIRS, { leverage: 30, commissionPerLotPerSide: 3.5, maxLots: 50 });
let seq = 0;
const q = (symbol: string, bid: number, ask: number, time: number): Quote => ({ symbol, bid, ask, time });
const book = (time: number, eurusd: [number, number] = [1.08, 1.0801]): QuoteBook => ({ EURUSD: q("EURUSD", eurusd[0], eurusd[1], time), GBPUSD: q("GBPUSD", 1.25, 1.2501, time) });
const ctxAt = (now: number, quotes: QuoteBook = book(now), r: RuleSet = base): EngineContext => ({ specs, quotes, rules: r, now, maxQuoteAgeMs: 60_000, newId: p => `${p}_${++seq}` });
const code = (fn: () => unknown) => { try { fn(); } catch (e) { return (e as EngineError).code; } return "ok"; };
const T1 = WED, T2 = WED + 60_000, T3 = WED + 120_000, NOW = WED + 180_000;
const pair = findPair("EURUSD")!;

/**
 * EURUSD: buy 1.00 at 1.08010 (oldest), sell 0.40 at 1.08100, sell 0.80 at 1.07900;
 * plus a GBPUSD buy that must never be touched.
 */
function threeTrades(): { s: AccountState; buy: string; sellA: string; sellB: string; gbp: string } {
  let s = placeOrder(newAccount("acc_1", base, WED), { symbol: "EURUSD", side: "buy", type: "market", lots: 1, stopLoss: 1.07 }, ctxAt(T1)).state;
  s = placeOrder(s, { symbol: "EURUSD", side: "sell", type: "market", lots: 0.4 }, ctxAt(T2, book(T2, [1.081, 1.0811]))).state;
  s = placeOrder(s, { symbol: "EURUSD", side: "sell", type: "market", lots: 0.8, stopLoss: 1.09 }, ctxAt(T3, book(T3, [1.079, 1.0791]))).state;
  s = placeOrder(s, { symbol: "GBPUSD", side: "buy", type: "market", lots: 0.3 }, ctxAt(T3)).state;
  const [buy, sellA, sellB, gbp] = s.positions.map(p => p.id);
  return { s, buy, sellA, sellB, gbp };
}

describe("engine: closeByAll (multiple close by)", () => {
  it("pairs oldest first until one direction is left, in one step; the result is the distance between the entries", () => {
    const { s, buy, sellA, sellB, gbp } = threeTrades();
    const step = closeByAll(s, "EURUSD", ctxAt(NOW, book(NOW, [1.0805, 1.0806])));
    expect(step.events.map(e => e.type)).toEqual(["position_closed", "position_closed", "position_closed", "position_closed"]);
    const deals = step.state.history.slice(-4);
    // Round 1: the buy (older) closes 0.40 at the first sell's entry: +9 pips = +$36; the sell closes at its own entry.
    expect(deals[0]).toMatchObject({ positionId: buy, lots: 0.4, exitPrice: 1.081, grossProfit: 36, reason: "close_by", closedBy: sellA });
    expect(deals[1]).toMatchObject({ positionId: sellA, lots: 0.4, exitPrice: 1.081, grossProfit: 0, reason: "close_by", closedBy: buy });
    // Round 2: the 0.60 left of the buy closes at the second sell's entry: -11 pips = -$66.
    expect(deals[2]).toMatchObject({ positionId: buy, lots: 0.6, exitPrice: 1.079, reason: "close_by", closedBy: sellB });
    expect(deals[2].grossProfit).toBeCloseTo(-66, 8);
    expect(deals[3]).toMatchObject({ positionId: sellB, lots: 0.6, exitPrice: 1.079, grossProfit: 0, closedBy: buy });
    // Left: 0.20 of the second sell (with its stop loss) and the untouched GBPUSD buy.
    expect(step.state.positions.map(p => [p.id, p.side, p.lots])).toEqual([[sellB, "sell", 0.2], [gbp, "buy", 0.3]]);
    expect(step.state.positions[0].stopLoss).toBe(1.09);
    expect(step.state.sequence).toBe(s.sequence + 1);
    // The terminal's preview gives the same pairs, volumes and result.
    const plan = closeByAllPlan(pair, s.positions, book(NOW, [1.0805, 1.0806]))!;
    expect(plan.rounds.map(r => [r.a, r.b, r.lots])).toEqual([[buy, sellA, 0.4], [buy, sellB, 0.6]]);
    expect(plan.lots).toBe(1);
    expect(plan.dollars).toBeCloseTo(deals.reduce((t, d) => t + d.grossProfit, 0), 8);
    expect(plan.left).toEqual({ side: "sell", lots: 0.2, trades: [{ id: sellB, lots: 0.2 }] });
    // At today's prices the same lots would give less: the spread is what close by saves.
    expect(plan.saved).toBeGreaterThan(0);
  });

  it("the older trade carries the result, whichever side it is; equal volumes leave nothing open", () => {
    let s = placeOrder(newAccount("acc_1", base, WED), { symbol: "EURUSD", side: "sell", type: "market", lots: 0.5 }, ctxAt(T1)).state;
    s = placeOrder(s, { symbol: "EURUSD", side: "buy", type: "market", lots: 0.2 }, ctxAt(T2, book(T2, [1.079, 1.0791]))).state;
    s = placeOrder(s, { symbol: "EURUSD", side: "buy", type: "market", lots: 0.3 }, ctxAt(T3, book(T3, [1.079, 1.0791]))).state;
    const [sell, b1, b2] = s.positions.map(p => p.id);
    const step = closeByAll(s, "EURUSD", ctxAt(NOW));
    expect(step.state.positions).toEqual([]);
    expect(step.state.history.map(d => [d.positionId, d.closedBy, d.lots])).toEqual([[sell, b1, 0.2], [b1, sell, 0.2], [sell, b2, 0.3], [b2, sell, 0.3]]);
    // Sold at 1.08000, bought at 1.07910: +9 pips on 0.50 lots = $45.
    expect(step.state.history.reduce((t, d) => t + d.grossProfit, 0)).toBeCloseTo(45, 8);
    expect(closeByAllPlan(pair, s.positions, {})).toMatchObject({ lots: 0.5, dollars: 45, atMarket: null, saved: null, left: null });
    // A retry after a full success finds nothing to pair and changes nothing.
    expect(code(() => closeByAll(step.state, "EURUSD", ctxAt(NOW)))).toBe("bad_close_by");
  });

  it("refuses without a pair to close, a bad symbol, a closed account or a closed market, and changes nothing", () => {
    const { s } = threeTrades();
    expect(code(() => closeByAll(s, "GBPUSD", ctxAt(NOW)))).toBe("bad_close_by");
    expect(code(() => closeByAll(s, "USDJPY", ctxAt(NOW)))).toBe("bad_close_by");
    expect(code(() => closeByAll(s, "eurusd", ctxAt(NOW)))).toBe("bad_request");
    expect(code(() => closeByAll(s, "", ctxAt(NOW)))).toBe("bad_request");
    expect(code(() => closeByAll({ ...s, status: "breached" }, "EURUSD", ctxAt(NOW)))).toBe("account_closed");
    expect(code(() => closeByAll(s, "EURUSD", ctxAt(SAT, book(SAT))))).toBe("market_closed");
    expect(closeByAllPlan(findPair("GBPUSD")!, s.positions, book(NOW))).toBeNull();
  });

  it("is journaled in plain words when refused; lists only hedged pairs", () => {
    const { s } = threeTrades();
    const refused = refusalEntry({ type: "closeByAll", symbol: "GBPUSD" }, { code: "bad_close_by", message: "No buy and sell trades are open on GBPUSD at the same time, so there is nothing to close by." }, s, WED);
    expect(refused).toMatchObject({ kind: "refused", code: "bad_close_by", symbol: "GBPUSD" });
    expect(refused!.text).toBe("Refused closing all opposite GBPUSD trades against each other: No buy and sell trades are open on GBPUSD at the same time, so there is nothing to close by.");
    expect(hedgedSymbols(s.positions)).toEqual(["EURUSD"]);
    expect(hedgedSymbols([])).toEqual([]);
  });
});

describe("gateways and limits", () => {
  it("counts as a risk-reducing request for the rate limits", () => {
    expect(requestClass("POST", "/v1/accounts/a/close-by-all")).toBe("reduce");
    expect(requestClass("POST", "/v1/accounts/a/close-by-allx")).toBe("trade");
  });

  it("HTTP gateway posts { symbol }; disconnected refuses", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const g = new HttpGateway("https://engine.example", async () => "tok", async (url, init) => { calls.push({ url: String(url), init: init! }); return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }); });
    await g.closeByAll("acc 1", "EURUSD");
    expect(calls[0].url).toBe("https://engine.example/v1/accounts/acc%201/close-by-all");
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.body).toBe(JSON.stringify({ symbol: "EURUSD" }));
    await expect(new DisconnectedGateway().closeByAll()).rejects.toMatchObject({ code: "not_connected" });
  });

  it("local gateway: works while new trading is paused, is journaled, and a refusal is journaled too", async () => {
    let now = WED;
    const v = new LocalVenue(specs, new MemoryStore(), async () => base, { maxQuoteAgeMs: 60_000 }, () => now);
    const feed = new StaticQuoteFeed(); v.connect(feed);
    feed.push(q("EURUSD", 1.08, 1.0801, now));
    await v.open("acc_1");
    await v.place("acc_1", { symbol: "EURUSD", side: "buy", type: "market", lots: 1 });
    now = T2; feed.push(q("EURUSD", 1.081, 1.0811, now));
    await v.place("acc_1", { symbol: "EURUSD", side: "sell", type: "market", lots: 0.5 });
    await v.place("acc_1", { symbol: "EURUSD", side: "sell", type: "market", lots: 0.5 });
    const g = new LocalGatewayAdapter(v, { pause: () => ({ reason: "Maintenance", since: WED, until: null }) });
    const after = await g.closeByAll("acc_1", "EURUSD");
    expect(after.state.positions).toEqual([]);
    expect(after.state.history).toHaveLength(4);
    expect(after.state.journal?.filter(e => /closed by you against #/.test(e.text))).toHaveLength(4);
    await expect(g.closeByAll("acc_1", "EURUSD")).rejects.toMatchObject({ code: "bad_close_by" });
    expect((await v.snapshot("acc_1")).state.journal?.[0]).toMatchObject({ kind: "refused", code: "bad_close_by", symbol: "EURUSD" });
  });
});

describe("HTTP contract: POST /v1/accounts/{id}/close-by-all", () => {
  it("takes { symbol }, works with trading switched off (like a close), refuses bad bodies and addresses", async () => {
    const now = WED;
    let enabled = true;
    const feed = new StaticQuoteFeed();
    const server = createEngineServer({
      pairs: FOREX_PAIRS, settings: { leverage: 30, commissionPerLotPerSide: 3.5, maxLots: 50, maxQuoteAgeMs: 60_000 }, store: new MemoryStore(),
      rulesFor: async () => base, feed, accounts: async () => ["acc_9"], verifyToken: async () => "u1", canAccess: async () => true, tradingEnabled: async () => enabled,
      clock: () => now, rateLimits: false,
    });
    server.start();
    const auth = { authorization: "Bearer t" };
    feed.push(q("EURUSD", 1.08, 1.0801, now));
    await server.handle({ method: "GET", path: "/v1/accounts/acc_9", headers: auth });
    await server.handle({ method: "POST", path: "/v1/accounts/acc_9/orders", headers: auth, body: { symbol: "EURUSD", side: "buy", type: "market", lots: 1 } });
    await server.handle({ method: "POST", path: "/v1/accounts/acc_9/orders", headers: auth, body: { symbol: "EURUSD", side: "sell", type: "market", lots: 0.25 } });
    const opened = await server.handle({ method: "POST", path: "/v1/accounts/acc_9/orders", headers: auth, body: { symbol: "EURUSD", side: "sell", type: "market", lots: 0.25 } });
    const [buy] = (opened.body as { state: AccountState }).state.positions.map(p => p.id);
    const path = "/v1/accounts/acc_9/close-by-all";
    enabled = false;
    expect((await server.handle({ method: "GET", path, headers: auth })).status).toBe(405);
    expect((await server.handle({ method: "POST", path: `${path}/x`, headers: auth, body: { symbol: "EURUSD" } })).status).toBe(404);
    for (const body of [undefined, {}, { symbol: 5 }, { symbol: "" }, { symbol: "eurusd" }, { symbol: "EURUSD", lots: 1 }]) {
      const bad = await server.handle({ method: "POST", path, headers: auth, body });
      expect(bad.status).toBe(400);
      expect((bad.body as { error: { code: string } }).error.code).toBe("bad_request");
    }
    const ok = await server.handle({ method: "POST", path, headers: auth, body: { symbol: "EURUSD" } });
    expect(ok.status).toBe(200);
    const state = (ok.body as { state: AccountState }).state;
    expect(state.positions.map(p => [p.id, p.side, p.lots])).toEqual([[buy, "buy", 0.5]]);
    expect(state.history.map(d => d.reason)).toEqual(["close_by", "close_by", "close_by", "close_by"]);
    const again = await server.handle({ method: "POST", path, headers: auth, body: { symbol: "EURUSD" } });
    expect((again.body as { error: { code: string } }).error.code).toBe("bad_close_by");
    await server.stop();
  });
});

describe("terminal: Close opposite trades on the Positions tab", () => {
  afterEach(cleanup);
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(WED)); });
  afterEach(() => { vi.useRealTimers(); });
  const account = {
    accountId: "acc-1234567890", challengeId: "ch-1", orderId: "o1", platform: "FYNX Trade", status: "active", activationStatus: "active",
    currentPhase: 1, startingBalance: 100000, balance: 100000, equity: 100000, tradingEnabled: true, tradingHoldReason: "",
    rules: { profit_target_percent: "8", daily_loss_percent: "5", max_loss_percent: "10", min_trading_days: 1 },
  };

  it("shows the pairs it will close and what stays open, then closes them in one step", async () => {
    mocks.call.mockReset().mockImplementation(async (_n: string, d: { action: string }) => d.action === "list" ? { accounts: [account] } : account);
    // Each trade opens a second later than the one before, so "oldest first" is the order they are placed in.
    let now = WED - 10_000, placing = true;
    const v = new LocalVenue(specs, new MemoryStore(), async () => base, { maxQuoteAgeMs: 60_000 }, () => (placing ? (now += 1000) : now));
    const feed = new StaticQuoteFeed(); v.connect(feed);
    feed.push(q("EURUSD", 1.08, 1.0801, WED - 10_000));
    feed.push(q("GBPUSD", 1.25, 1.2501, WED - 10_000));
    await v.open(account.accountId);
    await v.place(account.accountId, { symbol: "EURUSD", side: "buy", type: "market", lots: 1 });
    await v.place(account.accountId, { symbol: "GBPUSD", side: "buy", type: "market", lots: 0.1 });
    feed.push(q("EURUSD", 1.081, 1.0811, WED - 5000));
    await v.place(account.accountId, { symbol: "EURUSD", side: "sell", type: "market", lots: 0.4 });
    const placed = await v.place(account.accountId, { symbol: "EURUSD", side: "sell", type: "market", lots: 0.4 });
    const [buyId, , sell1, sell2] = placed.state.positions.map(p => p.id);
    placing = false;
    render(<MemoryRouter initialEntries={["/trade"]}><Routes><Route path="/trade" element={<TradeAccess gateway={new LocalGatewayAdapter(v)} />} /></Routes></MemoryRouter>);
    const bar = await screen.findByTestId("bulk-close");
    // Only the hedged pair gets the button.
    expect(within(bar).queryByTestId("close-by-all-GBPUSD")).toBeNull();
    fireEvent.click(await within(bar).findByTestId("close-by-all-EURUSD"));
    const review = within(bar).getByTestId("close-by-all-review");
    expect(review).toHaveTextContent("Close opposite EURUSD trades against each other: 2 pairs, 0.80 lots each way");
    const rounds = within(review).getAllByRole("listitem");
    expect(rounds[0]).toHaveTextContent(`0.40 lots: #${buyId} BUY at 1.08010 against #${sell1} SELL at 1.08100 $36.00`);
    expect(rounds[1]).toHaveTextContent(`0.40 lots: #${buyId} BUY at 1.08010 against #${sell2} SELL at 1.08100 $36.00`);
    expect(within(review).getByTestId("close-by-all-summary")).toHaveTextContent("Result of all pairs: $72.00 before commission");
    expect(within(review).getByTestId("close-by-all-summary")).toHaveTextContent("of spread saved");
    expect(within(review).getByTestId("close-by-all-left")).toHaveTextContent(`Stays open: 0.20 lots BUY (#${buyId} 0.20) with their stop loss and take profit.`);
    await act(async () => { fireEvent.click(within(review).getByTestId("close-by-all-confirm")); });
    expect(await screen.findByTestId("bulk-close-result")).toHaveTextContent("Closed 2 opposite pairs on EURUSD (0.80 lots each way) at the entry prices: $72.00 before commission. 0.20 lots BUY stay open.");
    const snap = await v.snapshot(account.accountId);
    expect(snap.state.positions.map(p => [p.symbol, p.lots])).toEqual([["EURUSD", 0.2], ["GBPUSD", 0.1]]);
    await waitFor(() => expect(within(screen.getByTestId("bulk-close")).queryByTestId("close-by-all-EURUSD")).toBeNull());
  });

  it("keeps the confirm locked while the pair's market is closed", async () => {
    vi.setSystemTime(new Date(SAT));
    mocks.call.mockReset().mockImplementation(async (_n: string, d: { action: string }) => d.action === "list" ? { accounts: [account] } : account);
    let now = WED;
    const v = new LocalVenue(specs, new MemoryStore(), async () => base, { maxQuoteAgeMs: 60_000 }, () => now);
    const feed = new StaticQuoteFeed(); v.connect(feed);
    feed.push(q("EURUSD", 1.08, 1.0801, now));
    await v.open(account.accountId);
    await v.place(account.accountId, { symbol: "EURUSD", side: "buy", type: "market", lots: 1 });
    await v.place(account.accountId, { symbol: "EURUSD", side: "sell", type: "market", lots: 1 });
    now = SAT;
    render(<MemoryRouter initialEntries={["/trade"]}><Routes><Route path="/trade" element={<TradeAccess gateway={new LocalGatewayAdapter(v)} />} /></Routes></MemoryRouter>);
    const bar = await screen.findByTestId("bulk-close");
    fireEvent.click(await within(bar).findByTestId("close-by-all-EURUSD"));
    const review = within(bar).getByTestId("close-by-all-review");
    expect(review).toHaveTextContent("The EURUSD market is closed: this unlocks when it opens.");
    expect(within(review).getByTestId("close-by-all-confirm")).toBeDisabled();
    expect(within(review).getByTestId("close-by-all-left")).toHaveTextContent("Nothing stays open on EURUSD.");
  });
});
