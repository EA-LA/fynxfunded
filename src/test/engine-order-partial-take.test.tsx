import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modifyOrder, newAccount, placeOrder, tick, type EngineContext } from "@/engine/core";
import type { AccountState, Quote, RuleSet } from "@/engine/types";
import { buildSpecs, LocalVenue, MemoryStore, StaticQuoteFeed } from "@/engine/venue";
import { HttpGateway, LocalGatewayAdapter } from "@/engine/gateway";
import { handleEngineRequest, parseOrderRequest, type HostOptions } from "@/engine/host";
import { journalFor } from "@/engine/journal";
import { FOREX_PAIRS } from "@/trade-access/instruments";
import { ticketPartialTake } from "@/trade-access/ticket";

const mocks = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { userId: "u1" }, signOut: vi.fn(async () => {}) }) }));
vi.mock("@/services/funded-access", () => ({ fundedAccessCall: mocks.call }));
vi.mock("@/components/ThemeToggle", () => ({ default: () => null }));
vi.mock("@/trade-access/TvWidget", () => ({ default: ({ title }: { title: string }) => <div data-testid="tv-widget">{title}</div>, readLiveConsent: () => false, saveLiveConsent: () => {} }));
import TradeAccess from "@/trade-access/TradeAccess";

const T0 = Date.parse("2026-11-04T10:00:00Z"); // a Wednesday, market open
const rules: RuleSet = { startingBalance: 10000, dailyLossPercent: 5, maxLossPercent: 10, profitTargetPercent: 8, minTradingDays: 1, resetHourUtc: 22 };
const specs = buildSpecs(FOREX_PAIRS, { leverage: 30, commissionPerLotPerSide: 3.5, maxLots: 50 });
const q = (symbol: string, bid: number, ask: number, time = T0): Quote => ({ symbol, bid, ask, time });
let n = 0;
const ctx = (quotes: Quote[], now = T0): EngineContext => ({ specs, quotes: Object.fromEntries(quotes.map(x => [x.symbol, x])), rules, now, maxQuoteAgeMs: 5000, newId: p => `${p}${++n}` });
const fresh = (): AccountState => newAccount("a", rules, T0);
const eur = ctx([q("EURUSD", 1.08, 1.0801)]);

describe("engine: partial take profit set in the order", () => {
  it("market orders open with it, checked against the fill, the volume and the take profit", () => {
    const step = placeOrder(fresh(), { symbol: "EURUSD", side: "buy", type: "market", lots: 1, stopLoss: 1.078, takeProfit: 1.086, partialTake: { price: 1.083, lots: 0.5, breakEven: true } }, eur);
    expect(step.state.positions[0]).toMatchObject({ entryPrice: 1.0801, partialTake: { price: 1.083, lots: 0.5, breakEven: true } });
    // breakEven false is not stored
    expect(placeOrder(fresh(), { symbol: "EURUSD", side: "buy", type: "market", lots: 1, partialTake: { price: 1.083, lots: 0.5, breakEven: false } }, eur).state.positions[0].partialTake).toEqual({ price: 1.083, lots: 0.5 });
    // Refusals: not in profit from the fill, beyond the take profit, a volume that leaves nothing open, a trade too small to split
    expect(() => placeOrder(fresh(), { symbol: "EURUSD", side: "buy", type: "market", lots: 1, partialTake: { price: 1.0801, lots: 0.5 } }, eur)).toThrow(/above the entry price 1.0801/);
    expect(() => placeOrder(fresh(), { symbol: "EURUSD", side: "buy", type: "market", lots: 1, takeProfit: 1.083, partialTake: { price: 1.084, lots: 0.5 } }, eur)).toThrow(/before the take profit 1.083/);
    expect(() => placeOrder(fresh(), { symbol: "EURUSD", side: "buy", type: "market", lots: 1, partialTake: { price: 1.083, lots: 1 } }, eur)).toThrow(/between 0.01 and 0.99 lots/);
    expect(() => placeOrder(fresh(), { symbol: "EURUSD", side: "buy", type: "market", lots: 0.01, partialTake: { price: 1.083, lots: 0.01 } }, eur)).toThrow(/cannot be split/);
    // Sells: below the bid fill
    expect(placeOrder(fresh(), { symbol: "EURUSD", side: "sell", type: "market", lots: 2, partialTake: { price: 1.078, lots: 1 } }, eur).state.positions[0]).toMatchObject({ entryPrice: 1.08, partialTake: { price: 1.078, lots: 1 } });
    expect(() => placeOrder(fresh(), { symbol: "EURUSD", side: "sell", type: "market", lots: 2, partialTake: { price: 1.0805, lots: 1 } }, eur)).toThrow(/below the entry price 1.08/);
    // A refused order records nothing
    expect(() => placeOrder(fresh(), { symbol: "EURUSD", side: "buy", type: "market", lots: 1, partialTake: { price: 1.07, lots: 0.5 }, clientId: "c1" }, eur)).toThrow();
  });

  it("then closes that part on its own and moves the stop to break-even", () => {
    const opened = placeOrder(fresh(), { symbol: "EURUSD", side: "buy", type: "market", lots: 1, stopLoss: 1.078, partialTake: { price: 1.083, lots: 0.4, breakEven: true } }, eur).state;
    const hit = tick(opened, ctx([q("EURUSD", 1.0831, 1.0832, T0 + 1000)], T0 + 1000));
    expect(hit.state.positions[0]).toMatchObject({ lots: 0.6, stopLoss: 1.0801 });
    expect("partialTake" in hit.state.positions[0]).toBe(false);
    expect(hit.state.history[0]).toMatchObject({ reason: "partial_take_profit", lots: 0.4 });
  });

  it("pending orders carry it and the position gets it on the fill", () => {
    const placed = placeOrder(fresh(), { symbol: "EURUSD", side: "buy", type: "limit", lots: 1, price: 1.079, takeProfit: 1.085, partialTake: { price: 1.082, lots: 0.5, breakEven: true } }, eur);
    expect(placed.state.orders[0].partialTake).toEqual({ price: 1.082, lots: 0.5, breakEven: true });
    expect(placed.state.positions).toHaveLength(0);
    // Checked against the order price, not the market: 1.0805 is above the ask but only 15 pips above this limit
    expect(placeOrder(fresh(), { symbol: "EURUSD", side: "buy", type: "limit", lots: 1, price: 1.079, partialTake: { price: 1.0795, lots: 0.5 } }, eur).state.orders[0].partialTake).toEqual({ price: 1.0795, lots: 0.5 });
    expect(() => placeOrder(fresh(), { symbol: "EURUSD", side: "buy", type: "limit", lots: 1, price: 1.079, partialTake: { price: 1.079, lots: 0.5 } }, eur)).toThrow(/above the entry price 1.079/);
    expect(() => placeOrder(fresh(), { symbol: "EURUSD", side: "sell", type: "limit", lots: 1, price: 1.082, takeProfit: 1.08, partialTake: { price: 1.0795, lots: 0.5 } }, eur)).toThrow(/before the take profit 1.08/);
    // The fill: the position opens with it; the partial does not fire on the fill price
    const filled = tick(placed.state, ctx([q("EURUSD", 1.0789, 1.079, T0 + 1000)], T0 + 1000));
    expect(filled.events.map(e => e.type)).toEqual(["position_opened", "order_triggered"]);
    expect(filled.state.orders).toHaveLength(0);
    expect(filled.state.positions[0]).toMatchObject({ entryPrice: 1.079, lots: 1, takeProfit: 1.085, partialTake: { price: 1.082, lots: 0.5, breakEven: true } });
    // Later the part closes like one set on the position
    const part = tick(filled.state, ctx([q("EURUSD", 1.0821, 1.0822, T0 + 2000)], T0 + 2000));
    expect(part.state.positions[0]).toMatchObject({ lots: 0.5, stopLoss: 1.079 });
    expect(part.state.history[0]).toMatchObject({ reason: "partial_take_profit", lots: 0.5, exitPrice: 1.0821 });
  });

  it("a stop order that gaps past the level closes that part on the first price, like a take profit", () => {
    const placed = placeOrder(fresh(), { symbol: "EURUSD", side: "buy", type: "stop", lots: 1, price: 1.081, partialTake: { price: 1.082, lots: 0.3 } }, eur).state;
    const gap = tick(placed, ctx([q("EURUSD", 1.0825, 1.0826, T0 + 1000)], T0 + 1000));
    expect(gap.state.history[0]).toMatchObject({ reason: "partial_take_profit", lots: 0.3, entryPrice: 1.0826, exitPrice: 1.0825 });
    expect(gap.state.positions[0]).toMatchObject({ lots: 0.7 });
    expect("partialTake" in gap.state.positions[0]).toBe(false);
  });

  it("modifyOrder sets, keeps, checks against a moved price or target, and removes it", () => {
    const placed = placeOrder(fresh(), { symbol: "EURUSD", side: "buy", type: "limit", lots: 1, price: 1.079, takeProfit: 1.085 }, eur).state;
    const id = placed.orders[0].id;
    const set = modifyOrder(placed, id, { partialTake: { price: 1.082, lots: 0.25 } }, eur);
    expect(set.state.orders[0].partialTake).toEqual({ price: 1.082, lots: 0.25 });
    expect(set.events).toEqual([{ type: "order_modified", order: set.state.orders[0] }]);
    // Same values again: nothing changes
    expect(modifyOrder(set.state, id, { partialTake: { price: 1.082, lots: 0.25 } }, eur).state).toBe(set.state);
    // Moving the order price keeps it while it is still in profit from the new price
    expect(modifyOrder(set.state, id, { price: 1.0785 }, eur).state.orders[0]).toMatchObject({ price: 1.0785, partialTake: { price: 1.082, lots: 0.25 } });
    // ...but not past it, and the take profit cannot move inside it
    expect(() => modifyOrder(set.state, id, { price: 1.0795, stopLoss: 1.078 }, ctx([q("EURUSD", 1.0799, 1.08)]))).not.toThrow();
    expect(() => modifyOrder(set.state, id, { takeProfit: 1.0815 }, eur)).toThrow(/before the take profit 1.0815.*Move or remove the order's partial take profit first/);
    // A new one is fully checked; null removes it
    expect(() => modifyOrder(set.state, id, { partialTake: { price: 1.082, lots: 1 } }, eur)).toThrow(/between 0.01 and 0.99/);
    const off = modifyOrder(set.state, id, { partialTake: null }, eur).state.orders[0];
    expect("partialTake" in off).toBe(false);
    // Other changes leave it alone
    expect(modifyOrder(set.state, id, { trailingPips: 20 }, eur).state.orders[0].partialTake).toEqual({ price: 1.082, lots: 0.25 });
  });

  it("writes it in the journal line for the order", () => {
    const before = fresh();
    const placed = placeOrder(before, { symbol: "EURUSD", side: "buy", type: "limit", lots: 1, price: 1.079, partialTake: { price: 1.082, lots: 0.5, breakEven: true } }, eur);
    const lines = journalFor(placed.events, before, placed.state, T0);
    expect(lines.map(l => l.text).join("\n")).toMatch(/partial TP 1\.08200 for 0\.50 then stop to break-even/);
  });
});

describe("HTTP contract: partialTake on orders", () => {
  it("parses it strictly on a new order", () => {
    expect(parseOrderRequest({ symbol: "EURUSD", side: "buy", type: "market", lots: 1, partialTake: { price: 1.083, lots: 0.5, breakEven: true } }).partialTake).toEqual({ price: 1.083, lots: 0.5, breakEven: true });
    expect(() => parseOrderRequest({ symbol: "EURUSD", side: "buy", type: "market", lots: 1, partialTake: { price: "1.083", lots: 0.5 } })).toThrow(/partialTake.price must be a number/);
    expect(() => parseOrderRequest({ symbol: "EURUSD", side: "buy", type: "market", lots: 1, partialTake: { price: 1.083, lots: 0.5, size: 1 } })).toThrow(/Unknown field in partialTake: size/);
    expect(() => parseOrderRequest({ symbol: "EURUSD", side: "buy", type: "market", lots: 1, partialTake: null })).toThrow(/partialTake must be an object/);
  });

  it("works end to end through HttpGateway, the host and the local adapter", async () => {
    let now = T0;
    const venue = new LocalVenue(specs, new MemoryStore(), async () => rules, { maxQuoteAgeMs: 60_000 }, () => now);
    const feed = new StaticQuoteFeed(); venue.connect(feed);
    feed.push(q("EURUSD", 1.08, 1.0801));
    await venue.open("acc_1");
    const opts: HostOptions = { venue, verifyToken: async (t: string) => (t === "good" ? "u1" : null), canAccess: async () => true, tradingEnabled: async () => true, status: () => ({ priceFeed: true, execution: true, message: "ok" }) };
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      const r = await handleEngineRequest({ method: init?.method ?? "GET", path: new URL(url).pathname, headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : undefined }, opts);
      return new Response(JSON.stringify(r.body), { status: r.status });
    });
    const gw = new HttpGateway("https://api.example.com", async () => "good", fetcher);
    const market = await gw.placeOrder("acc_1", { symbol: "EURUSD", side: "buy", type: "market", lots: 1, partialTake: { price: 1.083, lots: 0.5 } });
    expect(market.state.positions[0].partialTake).toEqual({ price: 1.083, lots: 0.5 });
    await expect(gw.placeOrder("acc_1", { symbol: "EURUSD", side: "buy", type: "market", lots: 1, partialTake: { price: 1.07, lots: 0.5 } })).rejects.toMatchObject({ code: "bad_partial" });
    const headers = { authorization: "Bearer good" };
    expect((await handleEngineRequest({ method: "POST", path: "/v1/accounts/acc_1/orders", headers, body: { symbol: "EURUSD", side: "buy", type: "market", lots: 1, partialTake: { price: 1.083 } } }, opts)).status).toBe(400);
    expect((await handleEngineRequest({ method: "POST", path: "/v1/accounts/acc_1/orders", headers, body: { symbol: "EURUSD", side: "buy", type: "market", lots: 1, partialTake: { price: 1.07, lots: 0.5 } } }, opts)).status).toBe(422);
    // Pending order: set at placement, changed and removed with PATCH, carried to the fill
    const pending = await gw.placeOrder("acc_1", { symbol: "EURUSD", side: "sell", type: "limit", lots: 1, price: 1.0815, partialTake: { price: 1.0795, lots: 0.4, breakEven: true } });
    const order = pending.state.orders[0];
    expect(order.partialTake).toEqual({ price: 1.0795, lots: 0.4, breakEven: true });
    expect((await gw.modifyOrder("acc_1", order.id, { partialTake: { price: 1.079, lots: 0.6 } })).state.orders[0].partialTake).toEqual({ price: 1.079, lots: 0.6 });
    expect((await handleEngineRequest({ method: "PATCH", path: `/v1/accounts/acc_1/orders/${order.id}`, headers, body: { partialTake: { price: 1.079, lots: "0.6" } } }, opts)).status).toBe(400);
    const adapter = new LocalGatewayAdapter(venue);
    expect("partialTake" in (await adapter.modifyOrder("acc_1", order.id, { partialTake: null })).state.orders[0]).toBe(false);
    await gw.modifyOrder("acc_1", order.id, { partialTake: { price: 1.0795, lots: 0.4 } });
    // The market rises to the limit: the sell fills and keeps the partial take profit
    now += 1000; feed.push(q("EURUSD", 1.0815, 1.0816, now));
    const snap = await gw.snapshot("acc_1");
    const sell = snap.state.positions.find(p => p.side === "sell")!;
    expect(sell).toMatchObject({ entryPrice: 1.0815, partialTake: { price: 1.0795, lots: 0.4 } });
  });
});

describe("order ticket helper: ticketPartialTake", () => {
  it("is off when empty and turns pips into a price for each side", () => {
    expect(ticketPartialTake("buy", 1.0801, 1, null, { pips: null, lots: null, breakEven: true }, 0.0001, 5)).toEqual({ value: null, errors: [] });
    expect(ticketPartialTake("buy", 1.0801, 1, 60, { pips: 30, lots: 0.5, breakEven: true }, 0.0001, 5)).toEqual({ value: { price: 1.0831, lots: 0.5, breakEven: true }, errors: [] });
    expect(ticketPartialTake("sell", 150.25, 2, null, { pips: 25, lots: 1, breakEven: false }, 0.01, 3)).toEqual({ value: { price: 150, lots: 1 }, errors: [] });
    // Without a price yet (pending order with no price typed) only the checks run
    expect(ticketPartialTake("buy", null, 1, null, { pips: 30, lots: 0.5, breakEven: true }, 0.0001, 5)).toEqual({ value: null, errors: [] });
  });
  it("checks like the engine in plain words", () => {
    const e = (pips: number | null, lots: number | null, orderLots: number | null, tp: number | null) => ticketPartialTake("buy", 1.08, orderLots, tp, { pips, lots, breakEven: false }, 0.0001, 5).errors;
    expect(e(30, null, 1, null)).toEqual(["Partial take profit: type both the pips and the lots to close, or clear both."]);
    expect(e(60, 0.5, 1, 60)).toEqual(["Partial take profit must be closer than the take profit (60 pips), which closes everything."]);
    expect(e(30, 1, 1, null)).toEqual(["Partial take profit closes between 0.01 and 0.99 lots; to close it all, use the take profit."]);
    expect(e(30, 0.005, 1, null)).toEqual(["Partial take profit closes between 0.01 and 0.99 lots; to close it all, use the take profit."]);
    expect(e(30, 0.01, 0.01, null)).toEqual(["A 0.01-lot trade cannot be split: use the take profit."]);
  });
});

describe("terminal: partial take profit in the order ticket and the Orders tab", () => {
  afterEach(cleanup);
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(T0)); });
  afterEach(() => { vi.useRealTimers(); });

  async function setup() {
    const account = {
      accountId: "acc-1234567890", challengeId: "ch-1", orderId: "o1", platform: "FYNX Trade", status: "active", activationStatus: "active",
      currentPhase: 1, startingBalance: 10000, balance: 10000, equity: 10000, tradingEnabled: true, tradingHoldReason: "",
      rules: { profit_target_percent: "8", daily_loss_percent: "5", max_loss_percent: "10", min_trading_days: 5 },
    };
    mocks.call.mockReset().mockImplementation(async (_n: string, d: { action: string }) => d.action === "list" ? { accounts: [account] } : account);
    const venue = new LocalVenue(specs, new MemoryStore(), async () => ({ ...rules, minTradingDays: 5, consistencyPercent: 40 }), { maxQuoteAgeMs: 60_000 });
    const feed = new StaticQuoteFeed(); venue.connect(feed);
    feed.push(q("EURUSD", 1.08, 1.0801, Date.now()));
    await venue.open(account.accountId);
    render(<MemoryRouter initialEntries={["/trade"]}><Routes><Route path="/trade" element={<TradeAccess gateway={new LocalGatewayAdapter(venue)} />} /></Routes></MemoryRouter>);
    const ticket = await screen.findByTestId("order-ticket");
    await within(ticket).findByText(/Spread 1\.0 pips/);
    return { venue, feed, account, ticket };
  }

  it("sends a market order with a partial take profit, with a preview and plain-word checks", async () => {
    const { venue, account, ticket } = await setup();
    fireEvent.change(within(ticket).getByLabelText("Volume (lots)"), { target: { value: "1.00" } });
    fireEvent.change(within(ticket).getByLabelText("Take profit (pips)"), { target: { value: "60" } });
    const more = within(ticket).getByTestId("ticket-more");
    expect(within(more).getByText(/trailing stop, partial take profit, break-even, price protection/)).toBeInTheDocument();
    fireEvent.click(within(more).getByText(/More options/));
    const partial = within(ticket).getByTestId("ticket-partial");
    expect(within(partial).getByTestId("ticket-partial-help")).toHaveTextContent("Off. With pips and lots");
    fireEvent.change(within(partial).getByLabelText("Partial take profit, pips in profit"), { target: { value: "70" } });
    fireEvent.click(within(partial).getByRole("button", { name: "Half (0.50 lots)" }));
    expect(within(partial).getByTestId("ticket-partial-help")).toHaveTextContent("Partial take profit must be closer than the take profit (60 pips)");
    fireEvent.click(within(ticket).getByTestId("buy-button"));
    expect(within(ticket).getByTestId("review-partial-error")).toBeInTheDocument();
    expect(within(ticket).getByTestId("confirm-order")).toBeDisabled();
    fireEvent.change(within(partial).getByLabelText("Partial take profit, pips in profit"), { target: { value: "30" } });
    expect(within(partial).getByTestId("ticket-partial-help")).toHaveTextContent("Closes 0.50 lots 30 pips in profit (1.08310 on a buy, 1.07700 on a sell from the current price); 0.50 lots stay open with the stop moved to the entry price.");
    expect(within(ticket).getByTestId("order-review")).toHaveTextContent("partial take profit 0.50 lots at 30 pips, then stop to break-even");
    await act(async () => { fireEvent.click(within(ticket).getByTestId("confirm-order")); });
    expect(await within(ticket).findByTestId("order-sent")).toHaveTextContent("Bought 1.00 EURUSD, partial take profit 0.50 lots at 1.08310 then stop to break-even.");
    const pos = (await venue.snapshot(account.accountId)).state.positions[0];
    expect(pos).toMatchObject({ lots: 1, takeProfit: 1.0861, partialTake: { price: 1.0831, lots: 0.5, breakEven: true } });
  });

  it("carries it on a limit order, shows it on the Orders tab and lets the order editor remove it", async () => {
    const { venue, account, ticket } = await setup();
    fireEvent.change(within(ticket).getByLabelText("Volume (lots)"), { target: { value: "1.00" } });
    fireEvent.change(within(ticket).getByDisplayValue("Market execution"), { target: { value: "limit" } });
    fireEvent.change(within(ticket).getByPlaceholderText("e.g. 1.08500"), { target: { value: "1.07900" } });
    fireEvent.click(within(ticket).getByText(/More options/));
    const partial = within(ticket).getByTestId("ticket-partial");
    fireEvent.change(within(partial).getByLabelText("Partial take profit, pips in profit"), { target: { value: "20" } });
    fireEvent.change(within(partial).getByLabelText("Lots to close at the partial take profit"), { target: { value: "0.40" } });
    fireEvent.click(within(partial).getByLabelText("Then stop to break-even"));
    expect(within(partial).getByTestId("ticket-partial-help")).toHaveTextContent("Closes 0.40 lots 20 pips in profit (1.08100 on a buy, 1.07700 on a sell); 0.60 lots stay open. Applied when the order fills.");
    fireEvent.click(within(ticket).getByTestId("buy-button"));
    await act(async () => { fireEvent.click(within(ticket).getByTestId("confirm-order")); });
    expect(await within(ticket).findByTestId("order-sent")).toHaveTextContent("partial take profit 0.40 lots at 1.08100");
    const order = (await venue.snapshot(account.accountId)).state.orders[0];
    expect(order.partialTake).toEqual({ price: 1.081, lots: 0.4 });
    // Orders tab
    fireEvent.click(await screen.findByRole("tab", { name: "Pending orders" }));
    expect(await screen.findByTestId(`order-partial-${order.id}`)).toHaveTextContent("part 0.40 @ 1.08100");
    fireEvent.click(screen.getByRole("button", { name: new RegExp(`Edit price.*EURUSD order ${order.id}`) }));
    const editor = screen.getByTestId("order-editor");
    expect(within(editor).getByTestId("order-partial-outcome")).toHaveTextContent("When the order fills, the position closes 0.40 of 1.00 lots once the bid reaches 1.08100 ($80.00 before commission if it fills at 1.07900).");
    // A target inside the partial is caught before sending
    fireEvent.change(within(editor).getByLabelText("Take profit (price)"), { target: { value: "1.08050" } });
    expect(within(editor).getByText(/before the take profit 1.08050.*remove the partial take profit/)).toBeInTheDocument();
    expect(within(editor).getByRole("button", { name: "Save order" })).toBeDisabled();
    fireEvent.change(within(editor).getByLabelText("Take profit (price)"), { target: { value: "" } });
    fireEvent.click(within(editor).getByLabelText("Remove the partial take profit"));
    await act(async () => { fireEvent.click(within(editor).getByRole("button", { name: "Save order" })); });
    expect("partialTake" in (await venue.snapshot(account.accountId)).state.orders[0]).toBe(false);
  });
});
