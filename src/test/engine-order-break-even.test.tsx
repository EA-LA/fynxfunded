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
import { ticketBreakEven } from "@/trade-access/ticket";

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

describe("engine: automatic break-even set in the order", () => {
  it("market orders open with it, checked against the fill and the stop loss", () => {
    const step = placeOrder(fresh(), { symbol: "EURUSD", side: "buy", type: "market", lots: 1, stopLoss: 1.078, breakEven: { pips: 15, lockPips: 2 } }, eur);
    expect(step.state.positions[0]).toMatchObject({ entryPrice: 1.0801, stopLoss: 1.078, breakEven: { pips: 15, lockPips: 2 } });
    // lockPips 0 is not stored; unknown fields are dropped
    const plain = placeOrder(fresh(), { symbol: "EURUSD", side: "sell", type: "market", lots: 1, breakEven: { pips: 10, lockPips: 0, extra: 1 } as never }, eur);
    expect(plain.state.positions[0].breakEven).toEqual({ pips: 10 });
    // Without it nothing is added
    expect("breakEven" in placeOrder(fresh(), { symbol: "EURUSD", side: "buy", type: "market", lots: 1 }, eur).state.positions[0]).toBe(false);
    const refuse = (be: { pips: number; lockPips?: number }) => () => placeOrder(fresh(), { symbol: "EURUSD", side: "buy", type: "market", lots: 1, breakEven: be }, eur);
    expect(refuse({ pips: 0.5 })).toThrow(/between 1 and 5000 pips/);
    expect(refuse({ pips: 12.25 })).toThrow(/0.1 pips/);
    expect(refuse({ pips: 10, lockPips: 10 })).toThrow(/less than the trigger/);
    expect(refuse({ pips: 10, lockPips: -1 })).toThrow(/0 or more/);
    try { refuse({ pips: 0 })(); } catch (e) { expect(e).toMatchObject({ code: "bad_break_even" }); }
    // Nothing is opened when it is refused
    const before = fresh();
    expect(() => placeOrder(before, { symbol: "EURUSD", side: "buy", type: "market", lots: 1, breakEven: { pips: 5, lockPips: 6 } }, eur)).toThrow();
    expect(before.positions).toEqual([]);
  });

  it("pending orders carry it, the position gets it on the fill and the server moves the stop later", () => {
    let state = placeOrder(fresh(), { symbol: "EURUSD", side: "buy", type: "limit", lots: 1, price: 1.079, stopLoss: 1.077, breakEven: { pips: 10, lockPips: 1 } }, eur).state;
    const order = state.orders[0];
    expect(order.breakEven).toEqual({ pips: 10, lockPips: 1 });
    const at = (bid: number, t: number) => { const s = tick(state, ctx([q("EURUSD", bid, bid + 0.0001, T0 + t)], T0 + t)); state = s.state; return s.events; };
    at(1.0789, 1000); // ask 1.0790: the limit fills
    const pos = state.positions[0];
    expect(pos).toMatchObject({ entryPrice: 1.079, stopLoss: 1.077, breakEven: { pips: 10, lockPips: 1 } });
    expect(at(1.0799, 2000)).toEqual([]); // 9 pips
    expect(at(1.08, 3000)).toEqual([{ type: "stop_to_break_even", positionId: pos.id, stopLoss: 1.0791, previousStopLoss: 1.077, by: "trigger" }]);
    expect(state.positions[0].stopLoss).toBe(1.0791);
    expect("breakEven" in state.positions[0]).toBe(false);
  });

  it("a sell stop that fills worse than its price counts from the real fill", () => {
    let state = placeOrder(fresh(), { symbol: "EURUSD", side: "sell", type: "stop", lots: 1, price: 1.0790, breakEven: { pips: 20 } }, eur).state;
    // The price gaps through the stop: the sell fills at the bid 1.0785
    state = tick(state, ctx([q("EURUSD", 1.0785, 1.0786, T0 + 1000)], T0 + 1000)).state;
    const pos = state.positions[0];
    expect(pos).toMatchObject({ entryPrice: 1.0785, breakEven: { pips: 20 } });
    // 20 pips below the fill (ask 1.0765), not below the order price
    expect(tick(state, ctx([q("EURUSD", 1.0769, 1.077, T0 + 2000)], T0 + 2000)).events).toEqual([]);
    expect(tick(state, ctx([q("EURUSD", 1.0764, 1.0765, T0 + 2000)], T0 + 2000)).events).toEqual([{ type: "stop_to_break_even", positionId: pos.id, stopLoss: 1.0785, by: "trigger" }]);
  });

  it("is checked against the order price on placement", () => {
    const refuse = (be: { pips: number; lockPips?: number }) => () => placeOrder(fresh(), { symbol: "EURUSD", side: "sell", type: "limit", lots: 1, price: 1.082, breakEven: be }, eur);
    expect(refuse({ pips: 6000 })).toThrow(/between 1 and 5000 pips/);
    expect(refuse({ pips: 10, lockPips: 12 })).toThrow(/less than the trigger/);
    expect(placeOrder(fresh(), { symbol: "EURUSD", side: "sell", type: "limit", lots: 1, price: 1.082, breakEven: { pips: 1 } }, eur).state.orders[0].breakEven).toEqual({ pips: 1 });
  });

  it("modifyOrder sets, changes, keeps and removes it", () => {
    const placed = placeOrder(fresh(), { symbol: "EURUSD", side: "buy", type: "limit", lots: 1, price: 1.079, stopLoss: 1.077 }, eur).state;
    const id = placed.orders[0].id;
    const set = modifyOrder(placed, id, { breakEven: { pips: 15, lockPips: 2 } }, eur);
    expect(set.state.orders[0].breakEven).toEqual({ pips: 15, lockPips: 2 });
    expect(set.events[0]).toMatchObject({ type: "order_modified", order: { id, breakEven: { pips: 15, lockPips: 2 } } });
    // The same value again changes nothing
    expect(modifyOrder(set.state, id, { breakEven: { pips: 15, lockPips: 2 } }, eur).state).toBe(set.state);
    expect(modifyOrder(set.state, id, { breakEven: { pips: 20 } }, eur).state.orders[0].breakEven).toEqual({ pips: 20 });
    // Moving the price, the stop or the trailing distance keeps it
    expect(modifyOrder(set.state, id, { price: 1.0785, stopLoss: 1.0775, trailingPips: 20 }, eur).state.orders[0]).toMatchObject({ price: 1.0785, breakEven: { pips: 15, lockPips: 2 } });
    expect("breakEven" in modifyOrder(set.state, id, { breakEven: null }, eur).state.orders[0]).toBe(false);
    expect(() => modifyOrder(set.state, id, { breakEven: { pips: 5, lockPips: 5 } }, eur)).toThrow(/less than the trigger/);
  });

  it("writes it in the journal line for the order", () => {
    const before = fresh();
    const placed = placeOrder(before, { symbol: "EURUSD", side: "buy", type: "limit", lots: 1, price: 1.079, breakEven: { pips: 10, lockPips: 1.5 } }, eur);
    expect(journalFor(placed.events, before, placed.state, T0).map(l => l.text).join("\n")).toMatch(/stop to break-even at \+10 pips locking 1\.5 pips/);
  });
});

describe("HTTP contract: breakEven on orders", () => {
  it("parses it strictly on a new order", () => {
    expect(parseOrderRequest({ symbol: "EURUSD", side: "buy", type: "market", lots: 1, breakEven: { pips: 15, lockPips: 2 } }).breakEven).toEqual({ pips: 15, lockPips: 2 });
    expect(parseOrderRequest({ symbol: "EURUSD", side: "buy", type: "market", lots: 1, breakEven: { pips: 15 } }).breakEven).toEqual({ pips: 15 });
    expect(() => parseOrderRequest({ symbol: "EURUSD", side: "buy", type: "market", lots: 1, breakEven: { pips: "15" } })).toThrow(/breakEven.pips must be a number/);
    expect(() => parseOrderRequest({ symbol: "EURUSD", side: "buy", type: "market", lots: 1, breakEven: { pips: 15, lock: 2 } })).toThrow(/Unknown field in breakEven: lock/);
    expect(() => parseOrderRequest({ symbol: "EURUSD", side: "buy", type: "market", lots: 1, breakEven: 15 })).toThrow(/breakEven must be an object/);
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
    const market = await gw.placeOrder("acc_1", { symbol: "EURUSD", side: "buy", type: "market", lots: 1, breakEven: { pips: 15, lockPips: 2 } });
    expect(market.state.positions[0].breakEven).toEqual({ pips: 15, lockPips: 2 });
    await expect(gw.placeOrder("acc_1", { symbol: "EURUSD", side: "buy", type: "market", lots: 1, breakEven: { pips: 5, lockPips: 5 } })).rejects.toMatchObject({ code: "bad_break_even" });
    const headers = { authorization: "Bearer good" };
    expect((await handleEngineRequest({ method: "POST", path: "/v1/accounts/acc_1/orders", headers, body: { symbol: "EURUSD", side: "buy", type: "market", lots: 1, breakEven: { lockPips: 1 } } }, opts)).status).toBe(400);
    expect((await handleEngineRequest({ method: "POST", path: "/v1/accounts/acc_1/orders", headers, body: { symbol: "EURUSD", side: "buy", type: "market", lots: 1, breakEven: { pips: 0 } } }, opts)).status).toBe(422);
    // Pending order: set at placement, changed and removed with PATCH, carried to the fill
    const pending = await gw.placeOrder("acc_1", { symbol: "EURUSD", side: "sell", type: "limit", lots: 1, price: 1.0815, breakEven: { pips: 10 } });
    const order = pending.state.orders[0];
    expect(order.breakEven).toEqual({ pips: 10 });
    expect((await gw.modifyOrder("acc_1", order.id, { breakEven: { pips: 12, lockPips: 1 } })).state.orders[0].breakEven).toEqual({ pips: 12, lockPips: 1 });
    expect((await handleEngineRequest({ method: "PATCH", path: `/v1/accounts/acc_1/orders/${order.id}`, headers, body: { breakEven: { pips: "12" } } }, opts)).status).toBe(400);
    const adapter = new LocalGatewayAdapter(venue);
    expect("breakEven" in (await adapter.modifyOrder("acc_1", order.id, { breakEven: null })).state.orders[0]).toBe(false);
    await gw.modifyOrder("acc_1", order.id, { breakEven: { pips: 12, lockPips: 1 } });
    // The market rises to the limit: the sell fills and keeps the automatic break-even
    now += 1000; feed.push(q("EURUSD", 1.0815, 1.0816, now));
    const sell = (await gw.snapshot("acc_1")).state.positions.find(p => p.side === "sell")!;
    expect(sell).toMatchObject({ entryPrice: 1.0815, breakEven: { pips: 12, lockPips: 1 } });
    // The ask falls 12 pips below the fill: the stop moves to the entry - 1 pip, with no request
    now += 1000; feed.push(q("EURUSD", 1.0802, 1.0803, now));
    expect((await venue.snapshot("acc_1")).state.positions.find(p => p.id === sell.id)).toMatchObject({ stopLoss: 1.0814 });
  });
});

describe("order ticket helper: ticketBreakEven", () => {
  it("is off when empty and reads the trigger and the lock", () => {
    expect(ticketBreakEven("", "", null)).toEqual({ value: null, errors: [] });
    expect(ticketBreakEven("15", "", 40)).toEqual({ value: { pips: 15 }, errors: [] });
    expect(ticketBreakEven("12,5", "2", null)).toEqual({ value: { pips: 12.5, lockPips: 2 }, errors: [] });
  });
  it("checks in plain words", () => {
    expect(ticketBreakEven("", "2", null).errors[0]).toMatch(/type the profit in pips that moves the stop/);
    expect(ticketBreakEven("abc", "", null).errors[0]).toMatch(/like 15 or 12.5/);
    expect(ticketBreakEven("0.5", "", null).errors[0]).toMatch(/between 1 and 5000 pips/);
    expect(ticketBreakEven("10", "10", null).errors).toEqual(["Pips to lock in must be less than the trigger (10 pips), or the stop would sit at or beyond the price that moves it."]);
    expect(ticketBreakEven("40", "", 40).errors).toEqual(["Automatic break-even must trigger before the take profit (40 pips), which closes the whole trade first."]);
  });
});

describe("terminal: automatic break-even in the order ticket and the Orders tab", () => {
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
    const venue = new LocalVenue(specs, new MemoryStore(), async () => ({ ...rules, minTradingDays: 5 }), { maxQuoteAgeMs: 60_000 });
    const feed = new StaticQuoteFeed(); venue.connect(feed);
    feed.push(q("EURUSD", 1.08, 1.0801, Date.now()));
    await venue.open(account.accountId);
    render(<MemoryRouter initialEntries={["/trade"]}><Routes><Route path="/trade" element={<TradeAccess gateway={new LocalGatewayAdapter(venue)} />} /></Routes></MemoryRouter>);
    const ticket = await screen.findByTestId("order-ticket");
    await within(ticket).findByText(/Spread 1\.0 pips/);
    return { venue, account, ticket };
  }

  it("sends a market order with an automatic break-even, with a preview and plain-word checks", async () => {
    const { venue, account, ticket } = await setup();
    fireEvent.change(within(ticket).getByLabelText("Volume (lots)"), { target: { value: "1.00" } });
    fireEvent.change(within(ticket).getByLabelText("Take profit (pips)"), { target: { value: "15" } });
    fireEvent.click(within(ticket).getByText(/More options/));
    const be = within(ticket).getByTestId("ticket-break-even");
    expect(within(be).getByTestId("ticket-be-help")).toHaveTextContent("Off. With a profit in pips");
    fireEvent.click(within(be).getByRole("button", { name: "Automatic break-even at 20 pips in profit" }));
    expect(within(be).getByTestId("ticket-be-help")).toHaveTextContent("must trigger before the take profit (15 pips)");
    fireEvent.click(within(ticket).getByTestId("buy-button"));
    expect(within(ticket).getByTestId("review-be-error")).toBeInTheDocument();
    expect(within(ticket).getByTestId("confirm-order")).toBeDisabled();
    fireEvent.change(within(ticket).getByLabelText("Take profit (pips)"), { target: { value: "60" } });
    fireEvent.change(within(be).getByLabelText("Pips of profit to lock in"), { target: { value: "2" } });
    expect(within(be).getByTestId("ticket-be-help")).toHaveTextContent("Once the trade is 20 pips in profit, the stop moves to the entry + 2 pips (buy: at 1.08210 the stop goes to 1.08030; sell: at 1.07800 to 1.07980, from the current price), locking in about $20.00. It happens once.");
    expect(within(ticket).getByTestId("ticket-more")).toHaveTextContent("break-even");
    expect(within(ticket).getByTestId("order-review")).toHaveTextContent("stop to break-even at +20 pips (locks 2 pips)");
    await act(async () => { fireEvent.click(within(ticket).getByTestId("confirm-order")); });
    expect(await within(ticket).findByTestId("order-sent")).toHaveTextContent("Bought 1.00 EURUSD, automatic break-even at +20 pips locking 2 pips.");
    const pos = (await venue.snapshot(account.accountId)).state.positions[0];
    expect(pos).toMatchObject({ lots: 1, takeProfit: 1.0861, breakEven: { pips: 20, lockPips: 2 } });
    expect(await screen.findByTestId(`be-${pos.id}`)).toHaveTextContent("BE +20p");
  });

  it("carries it on a limit order, shows it on the Orders tab and the order editor changes and removes it", async () => {
    const { venue, account, ticket } = await setup();
    fireEvent.change(within(ticket).getByLabelText("Volume (lots)"), { target: { value: "1.00" } });
    fireEvent.change(within(ticket).getByDisplayValue("Market execution"), { target: { value: "limit" } });
    fireEvent.change(within(ticket).getByPlaceholderText("e.g. 1.08500"), { target: { value: "1.07900" } });
    fireEvent.click(within(ticket).getByText(/More options/));
    const be = within(ticket).getByTestId("ticket-break-even");
    fireEvent.change(within(be).getByLabelText("Automatic break-even, pips in profit that move the stop"), { target: { value: "10" } });
    expect(within(be).getByTestId("ticket-be-help")).toHaveTextContent("Once the trade is 10 pips in profit, the stop moves to the entry (buy: at 1.08000 the stop goes to 1.07900; sell: at 1.07800 to 1.07900). It happens once. Applied when the order fills, counted from the fill.");
    fireEvent.click(within(ticket).getByTestId("buy-button"));
    await act(async () => { fireEvent.click(within(ticket).getByTestId("confirm-order")); });
    expect(await within(ticket).findByTestId("order-sent")).toHaveTextContent("automatic break-even at +10 pips");
    const order = (await venue.snapshot(account.accountId)).state.orders[0];
    expect(order.breakEven).toEqual({ pips: 10 });
    fireEvent.click(await screen.findByRole("tab", { name: "Pending orders" }));
    expect(await screen.findByTestId(`order-be-${order.id}`)).toHaveTextContent("BE +10p");
    fireEvent.click(screen.getByRole("button", { name: new RegExp(`Edit price.*EURUSD order ${order.id}`) }));
    const editor = screen.getByTestId("order-editor");
    expect(within(editor).getByTestId("order-be-outcome")).toHaveTextContent("once the bid reaches about 1.08000 (10 pips in profit from 1.07900), the stop loss moves to about 1.07900 (the entry). Counted from the real fill; it happens once.");
    // A lock at or above the trigger is caught before sending
    fireEvent.change(within(editor).getByLabelText("Lock in (pips)"), { target: { value: "10" } });
    expect(within(editor).getByText(/less than the trigger/)).toBeInTheDocument();
    expect(within(editor).getByRole("button", { name: "Save order" })).toBeDisabled();
    fireEvent.change(within(editor).getByLabelText("Lock in (pips)"), { target: { value: "3" } });
    fireEvent.click(within(editor).getByRole("button", { name: "At +30 pips" }));
    expect(within(editor).getByTestId("order-be-outcome")).toHaveTextContent("locking in about $30.00 before commission");
    await act(async () => { fireEvent.click(within(editor).getByRole("button", { name: "Save order" })); });
    expect((await venue.snapshot(account.accountId)).state.orders[0].breakEven).toEqual({ pips: 30, lockPips: 3 });
    // Switch it off again
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(`Edit price.*EURUSD order ${order.id}`) }));
    const again = screen.getByTestId("order-editor");
    fireEvent.click(within(again).getByRole("button", { name: "Break-even off" }));
    expect(within(again).getByTestId("order-be-outcome")).toHaveTextContent("Saving switches off the automatic break-even (+30 pips)");
    await act(async () => { fireEvent.click(within(again).getByRole("button", { name: "Save order" })); });
    expect("breakEven" in (await venue.snapshot(account.accountId)).state.orders[0]).toBe(false);
  }, 15_000); // Long UI flow (place, edit twice, remove): needs more than the 5 s default on slow CI machines.
});
