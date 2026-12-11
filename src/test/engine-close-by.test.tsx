import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountState, EngineError, Quote, QuoteBook, RuleSet } from "@/engine/types";
import { buildSpecs, LocalVenue, MemoryStore, StaticQuoteFeed } from "@/engine/venue";
import { DisconnectedGateway, HttpGateway, LocalGatewayAdapter, parseHistoryPage } from "@/engine/gateway";
import { createEngineServer } from "@/engine/server";
import { closeBy, newAccount, placeOrder, type EngineContext } from "@/engine/core";
import { journalFor, refusalEntry } from "@/engine/journal";
import { requestClass } from "@/engine/rate-limit";
import { closeByCandidates, closeByPreview } from "@/trade-access/close-by";
import { reasonLabel } from "@/trade-access/statement";
import { CLOSE_REASON_LABELS } from "@/lib/tradingData";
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
const LATER = WED + 60_000;

/** A 1-lot buy at 1.08010, then a 0.40-lot sell at 1.08100 on the same pair (hedged). */
function hedged(): { s: AccountState; buy: string; sell: string } {
  const a = placeOrder(newAccount("acc_1", base, WED), { symbol: "EURUSD", side: "buy", type: "market", lots: 1, stopLoss: 1.07, takeProfit: 1.09 }, ctxAt(WED)).state;
  const b = placeOrder(a, { symbol: "EURUSD", side: "sell", type: "market", lots: 0.4 }, ctxAt(LATER, book(LATER, [1.081, 1.0811]))).state;
  return { s: b, buy: b.positions[0].id, sell: b.positions[1].id };
}

describe("engine: closeBy", () => {
  it("closes the overlap of both trades at the opposite entry, without the spread; the larger keeps the rest", () => {
    const { s, buy, sell } = hedged();
    const step = closeBy(s, buy, sell, ctxAt(LATER + 1000, book(LATER + 1000, [1.081, 1.0811])));
    expect(step.events.map(e => e.type)).toEqual(["position_closed", "position_closed"]);
    const [a, b] = step.state.history.slice(-2);
    // 9 pips on 0.40 lots = $36 on the buy; the sell closes at its own entry (gross 0).
    expect(a).toMatchObject({ positionId: buy, side: "buy", lots: 0.4, entryPrice: 1.0801, exitPrice: 1.081, grossProfit: 36, reason: "close_by", closedBy: sell });
    expect(b).toMatchObject({ positionId: sell, side: "sell", lots: 0.4, entryPrice: 1.081, exitPrice: 1.081, grossProfit: 0, reason: "close_by", closedBy: buy });
    expect(a.commission).toBeCloseTo(2.8, 10);
    expect(a.netProfit).toBeCloseTo(33.2, 10);
    expect(b.netProfit).toBeCloseTo(-2.8, 10);
    expect(a.id).not.toBe(b.id);
    // Events carry the same tagged deals as the history.
    expect(step.events.map(e => (e.type === "position_closed" ? e.deal.closedBy : null))).toEqual([sell, buy]);
    expect(step.state.positions).toHaveLength(1);
    expect(step.state.positions[0]).toMatchObject({ id: buy, side: "buy", lots: 0.6, stopLoss: 1.07, takeProfit: 1.09 });
    // Opening fees 3.50 + 1.40, closing fees 1.40 + 1.40, result +36.
    expect(step.state.balance).toBeCloseTo(100000 - 3.5 - 1.4 + 36 - 1.4 - 1.4, 6);
    expect(step.state.sequence).toBe(s.sequence + 1);
  });

  it("equal volumes close both in full; the result is the same whichever trade is chosen first", () => {
    const a = placeOrder(newAccount("acc_1", base, WED), { symbol: "EURUSD", side: "sell", type: "market", lots: 0.5 }, ctxAt(WED)).state;
    const s = placeOrder(a, { symbol: "EURUSD", side: "buy", type: "market", lots: 0.5 }, ctxAt(LATER, book(LATER, [1.079, 1.0791]))).state;
    const [sellId, buyId] = s.positions.map(p => p.id);
    const one = closeBy(s, sellId, buyId, ctxAt(LATER));
    const two = closeBy(s, buyId, sellId, ctxAt(LATER));
    expect(one.state.positions).toEqual([]);
    expect(two.state.positions).toEqual([]);
    // Sold at 1.08000, bought at 1.07910: +9 pips on 0.50 lots = $45 either way.
    expect(one.state.history.reduce((t, d) => t + d.grossProfit, 0)).toBeCloseTo(45, 10);
    expect(two.state.history.reduce((t, d) => t + d.grossProfit, 0)).toBeCloseTo(45, 10);
    expect(one.state.balance).toBeCloseTo(two.state.balance, 10);
    // A retry finds the trades gone and changes nothing.
    expect(code(() => closeBy(one.state, sellId, buyId, ctxAt(LATER)))).toBe("no_position");
  });

  it("refuses the wrong pair, the same side, itself, unknown trades, closed accounts and closed markets", () => {
    const { s, buy, sell } = hedged();
    const withGbp = placeOrder(s, { symbol: "GBPUSD", side: "sell", type: "market", lots: 0.1 }, ctxAt(LATER)).state;
    const gbp = withGbp.positions[2].id;
    const twoBuys = placeOrder(s, { symbol: "EURUSD", side: "buy", type: "market", lots: 0.1 }, ctxAt(LATER)).state;
    expect(code(() => closeBy(withGbp, buy, gbp, ctxAt(LATER)))).toBe("bad_close_by");
    expect(code(() => closeBy(twoBuys, buy, twoBuys.positions[2].id, ctxAt(LATER)))).toBe("bad_close_by");
    expect(code(() => closeBy(s, buy, buy, ctxAt(LATER)))).toBe("bad_close_by");
    expect(code(() => closeBy(s, buy, "pos_nope", ctxAt(LATER)))).toBe("no_position");
    expect(code(() => closeBy(s, "pos_nope", sell, ctxAt(LATER)))).toBe("no_position");
    expect(code(() => closeBy(s, buy, "", ctxAt(LATER)))).toBe("bad_request");
    expect(code(() => closeBy({ ...s, status: "breached" }, buy, sell, ctxAt(LATER)))).toBe("account_closed");
    expect(code(() => closeBy(s, buy, sell, ctxAt(SAT, book(SAT))))).toBe("market_closed");
  });

  it("is journaled in plain words, refusals too, and shows a plain close reason everywhere", () => {
    const { s, buy, sell } = hedged();
    const step = closeBy(s, buy, sell, ctxAt(LATER + 1000, book(LATER + 1000, [1.081, 1.0811])));
    const entries = journalFor(step.events, s, step.state, LATER + 1000);
    expect(entries[0].text).toMatch(new RegExp(`^Closed 0\\.40 of 1\\.00 lots of #${buy} buy EURUSD at 1\\.08100 \\(opened at 1\\.08010\\): \\+\\$33\\.20 net, closed by you against #${sell}\\.$`));
    expect(entries[1].text).toMatch(new RegExp(`^Closed #${sell} sell 0\\.40 EURUSD at 1\\.08100 .*closed by you against #${buy}\\.$`));
    const refused = refusalEntry({ type: "closeBy", positionId: buy, oppositeId: "pos_x" }, { code: "no_position", message: "Trade #pos_x is no longer open." }, s, WED);
    expect(refused!.text).toMatch(new RegExp(`^Refused closing position #${buy} .*EURUSD against #pos_x: Trade #pos_x is no longer open\\.$`));
    expect(reasonLabel("close_by")).toBe("Closed against opposite trade");
    expect(CLOSE_REASON_LABELS.close_by).toBe("Closed against opposite trade");
    // A server's deal with this reason is accepted by the terminal; a malformed closedBy is not.
    const page = (closedBy: unknown) => ({ accountId: "a", index: 0, chunks: 1, deals: [{ ...step.state.history[0], closedBy }], firstClosedAt: 1, lastClosedAt: 2 });
    expect(() => parseHistoryPage(page(sell), "a", 0)).not.toThrow();
    expect(() => parseHistoryPage(page(42), "a", 0)).toThrow();
  });
});

describe("gateways and limits", () => {
  it("counts as a risk-reducing request for the rate limits", () => {
    expect(requestClass("POST", "/v1/accounts/a/positions/p/close-by")).toBe("reduce");
    expect(requestClass("POST", "/v1/accounts/a/positions/p/close-byx")).toBe("trade");
  });

  it("HTTP gateway posts { oppositeId }; disconnected refuses", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const g = new HttpGateway("https://engine.example", async () => "tok", async (url, init) => { calls.push({ url: String(url), init: init! }); return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }); });
    await g.closeBy("acc 1", "pos/2", "pos_3");
    expect(calls[0].url).toBe("https://engine.example/v1/accounts/acc%201/positions/pos%2F2/close-by");
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.body).toBe(JSON.stringify({ oppositeId: "pos_3" }));
    await expect(new DisconnectedGateway().closeBy()).rejects.toMatchObject({ code: "not_connected" });
  });

  it("local gateway: works while new trading is paused (it only reduces risk) and is journaled", async () => {
    let now = WED;
    const v = new LocalVenue(specs, new MemoryStore(), async () => base, { maxQuoteAgeMs: 60_000 }, () => now);
    const feed = new StaticQuoteFeed(); v.connect(feed);
    feed.push(q("EURUSD", 1.08, 1.0801, now));
    await v.open("acc_1");
    await v.place("acc_1", { symbol: "EURUSD", side: "buy", type: "market", lots: 1 });
    now = LATER; feed.push(q("EURUSD", 1.081, 1.0811, now));
    const both = await v.place("acc_1", { symbol: "EURUSD", side: "sell", type: "market", lots: 1 });
    const g = new LocalGatewayAdapter(v, { pause: () => ({ reason: "Maintenance", since: WED, until: null }) });
    const [buy, sell] = both.state.positions.map(p => p.id);
    const after = await g.closeBy("acc_1", buy, sell);
    expect(after.state.positions).toEqual([]);
    expect(after.state.journal?.[0].text).toMatch(/closed by you against #/);
    await expect(g.closeBy("acc_1", buy, sell)).rejects.toMatchObject({ code: "no_position" });
    expect((await v.snapshot("acc_1")).state.journal?.[0]).toMatchObject({ kind: "refused", code: "no_position" });
  });
});

describe("HTTP contract: POST /v1/accounts/{id}/positions/{positionId}/close-by", () => {
  it("takes { oppositeId }, works with trading switched off (like a close), refuses bad bodies", async () => {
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
    const opened = await server.handle({ method: "POST", path: "/v1/accounts/acc_9/orders", headers: auth, body: { symbol: "EURUSD", side: "sell", type: "market", lots: 0.25 } });
    const [buy, sell] = (opened.body as { state: AccountState }).state.positions.map(p => p.id);
    const path = `/v1/accounts/acc_9/positions/${buy}/close-by`;
    enabled = false;
    expect((await server.handle({ method: "GET", path, headers: auth })).status).toBe(405);
    for (const body of [undefined, {}, { oppositeId: 5 }, { oppositeId: "" }, { oppositeId: sell, lots: 1 }, { oppositeId: "x".repeat(101) }]) {
      const bad = await server.handle({ method: "POST", path, headers: auth, body });
      expect(bad.status).toBe(400);
      expect((bad.body as { error: { code: string } }).error.code).toBe("bad_request");
    }
    const ok = await server.handle({ method: "POST", path, headers: auth, body: { oppositeId: sell } });
    expect(ok.status).toBe(200);
    expect((ok.body as { state: AccountState }).state.positions.map(p => [p.id, p.side, p.lots])).toEqual([[buy, "buy", 0.75]]);
    const again = await server.handle({ method: "POST", path, headers: auth, body: { oppositeId: sell } });
    expect((again.body as { error: { code: string } }).error.code).toBe("no_position");
    expect((await server.handle({ method: "POST", path: `/v1/accounts/acc_9/orders/${buy}/close-by`, headers: auth, body: { oppositeId: sell } })).status).toBe(404);
    await server.stop();
  });
});

describe("terminal: Close by in the position editor", () => {
  afterEach(cleanup);
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(WED)); });
  afterEach(() => { vi.useRealTimers(); });

  it("lists opposite trades on the same pair and previews the result and the spread saved", () => {
    const pair = findPair("EURUSD")!;
    const buy = { id: "p1", symbol: "EURUSD", side: "buy" as const, lots: 1, entryPrice: 1.0801, openedAt: 1 };
    const sellB = { id: "p3", symbol: "EURUSD", side: "sell" as const, lots: 0.4, entryPrice: 1.081, openedAt: 3 };
    const sellA = { id: "p2", symbol: "EURUSD", side: "sell" as const, lots: 2, entryPrice: 1.079, openedAt: 2 };
    const others = [buy, sellB, sellA, { ...sellA, id: "p4", symbol: "GBPUSD" }, { ...buy, id: "p5" }];
    expect(closeByCandidates(buy, others).map(x => x.id)).toEqual(["p2", "p3"]);
    const quotes = book(WED, [1.081, 1.0811]);
    expect(closeByPreview(pair, buy, sellB, quotes)).toEqual({ lots: 0.4, pips: 9, dollars: 36, atMarket: 32, saved: 4, left: { id: "p1", side: "buy", lots: 0.6 } });
    // The larger sell keeps the rest; without a price only the result at the two entries is known.
    expect(closeByPreview(pair, buy, sellA, {})).toMatchObject({ lots: 1, pips: -11, atMarket: null, saved: null, left: { id: "p2", side: "sell", lots: 1 } });
  });

  it("confirms what will happen, then closes both on the server", async () => {
    const account = {
      accountId: "acc-1234567890", challengeId: "ch-1", orderId: "o1", platform: "FYNX Trade", status: "active", activationStatus: "active",
      currentPhase: 1, startingBalance: 100000, balance: 100000, equity: 100000, tradingEnabled: true, tradingHoldReason: "",
      rules: { profit_target_percent: "8", daily_loss_percent: "5", max_loss_percent: "10", min_trading_days: 1 },
    };
    mocks.call.mockReset().mockImplementation(async (_n: string, d: { action: string }) => d.action === "list" ? { accounts: [account] } : account);
    const v = new LocalVenue(specs, new MemoryStore(), async () => base, { maxQuoteAgeMs: 60_000 });
    const feed = new StaticQuoteFeed(); v.connect(feed);
    feed.push(q("EURUSD", 1.08, 1.0801, Date.now()));
    await v.open(account.accountId);
    await v.place(account.accountId, { symbol: "EURUSD", side: "buy", type: "market", lots: 1 });
    feed.push(q("EURUSD", 1.081, 1.0811, Date.now()));
    const placed = await v.place(account.accountId, { symbol: "EURUSD", side: "sell", type: "market", lots: 0.4 });
    const [buyId, sellId] = placed.state.positions.filter(p => p.symbol === "EURUSD").map(p => p.id);
    render(<MemoryRouter initialEntries={["/trade"]}><Routes><Route path="/trade" element={<TradeAccess gateway={new LocalGatewayAdapter(v)} />} /></Routes></MemoryRouter>);
    const positions = await screen.findByTestId("engine-positions");
    const editButtons = await within(positions).findAllByRole("button", { name: /Edit stop loss, take profit or volume of EURUSD/ });
    fireEvent.click(editButtons[0]);
    const editor = screen.getByTestId("position-editor");
    fireEvent.click(within(editor).getByRole("button", { name: "Close by opposite trade" }));
    const confirm = within(editor).getByTestId("close-by-confirm");
    expect(within(confirm).getAllByRole("radio")).toHaveLength(1);
    expect(confirm).toHaveTextContent(`#${sellId} SELL 0.40 lots at 1.08100`);
    const preview = within(confirm).getByTestId("close-by-preview");
    expect(preview).toHaveTextContent(`Closes 0.40 lots of both trades at once, without the market: this BUY at 1.08100 (the entry of #${sellId}).`);
    expect(preview).toHaveTextContent("Result of the pair: $36.00 (+9.0 pips) before commission");
    expect(preview).toHaveTextContent("close by saves about $4.00 of spread");
    expect(preview).toHaveTextContent(`#${buyId} stays open with 0.60 lots BUY and keeps its stop loss and take profit.`);
    await act(async () => { fireEvent.click(within(confirm).getByTestId("close-by-confirm-button")); });
    expect(await screen.findByTestId("position-notice")).toHaveTextContent(`Closed 0.40 lots BUY #${buyId} against 0.40 lots SELL #${sellId} on EURUSD: $36.00 before commission. #${buyId} stays open with 0.60 lots.`);
    const snap = await v.snapshot(account.accountId);
    expect(snap.state.positions.filter(p => p.symbol === "EURUSD").map(p => [p.id, p.lots])).toEqual([[buyId, 0.6]]);
    expect(snap.state.history.map(d => d.reason)).toEqual(["close_by", "close_by"]);
    await waitFor(() => expect(within(screen.getByTestId("engine-positions")).queryAllByRole("button", { name: /Edit stop loss, take profit or volume of EURUSD/ })).toHaveLength(1));
  });

  it("offers Close by only when an opposite trade is open on the pair", async () => {
    const account = {
      accountId: "acc-1234567890", challengeId: "ch-1", orderId: "o1", platform: "FYNX Trade", status: "active", activationStatus: "active",
      currentPhase: 1, startingBalance: 100000, balance: 100000, equity: 100000, tradingEnabled: true, tradingHoldReason: "",
      rules: { profit_target_percent: "8", daily_loss_percent: "5", max_loss_percent: "10", min_trading_days: 1 },
    };
    mocks.call.mockReset().mockImplementation(async (_n: string, d: { action: string }) => d.action === "list" ? { accounts: [account] } : account);
    const v = new LocalVenue(specs, new MemoryStore(), async () => base, { maxQuoteAgeMs: 60_000 });
    const feed = new StaticQuoteFeed(); v.connect(feed);
    feed.push(q("EURUSD", 1.08, 1.0801, Date.now()));
    await v.open(account.accountId);
    await v.place(account.accountId, { symbol: "EURUSD", side: "buy", type: "market", lots: 1 });
    await v.place(account.accountId, { symbol: "EURUSD", side: "buy", type: "market", lots: 0.5 });
    render(<MemoryRouter initialEntries={["/trade"]}><Routes><Route path="/trade" element={<TradeAccess gateway={new LocalGatewayAdapter(v)} />} /></Routes></MemoryRouter>);
    const positions = await screen.findByTestId("engine-positions");
    fireEvent.click((await within(positions).findAllByRole("button", { name: /Edit stop loss, take profit or volume of EURUSD/ }))[0]);
    expect(within(screen.getByTestId("position-editor")).queryByRole("button", { name: "Close by opposite trade" })).toBeNull();
  });
});
