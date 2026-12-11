import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { EXPOSURE_WAITING_KEY, MAX_ACCOUNTS, readWaitingView, saveWaitingView } from "@/trade-access/exposure-prefs";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Position, Quote, QuoteBook, RuleSet } from "@/engine/types";
import { buildSpecs, LocalVenue, MemoryStore, StaticQuoteFeed, type TradingConditions } from "@/engine/venue";
import { LocalGatewayAdapter } from "@/engine/gateway";
import { FOREX_PAIRS } from "@/trade-access/instruments";
import { concentrationNote, currencyExposure, stopCase, waitingAsTrades } from "@/trade-access/currency-exposure";

const mocks = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { userId: "u1" }, signOut: vi.fn(async () => {}) }) }));
vi.mock("@/services/funded-access", () => ({ fundedAccessCall: mocks.call }));
vi.mock("@/components/ThemeToggle", () => ({ default: () => null }));
vi.mock("@/trade-access/TvWidget", () => ({ default: ({ title }: { title: string }) => <div data-testid="tv-widget">{title}</div>, readLiveConsent: () => false, saveLiveConsent: () => {} }));
import TradeAccess from "@/trade-access/TradeAccess";

const T0 = Date.parse("2026-11-04T10:00:00Z"); // a Wednesday, market open
const q = (symbol: string, bid: number, ask: number, time = T0): Quote => ({ symbol, bid, ask, time });
const book = (...quotes: Quote[]): QuoteBook => Object.fromEntries(quotes.map(x => [x.symbol, x]));
const cond: TradingConditions = { contractSize: 100_000, minLots: 0.01, lotStep: 0.01, maxLots: 50, leverage: 30, commissionPerLotPerSide: 3.5, swap: null };
const published = (...symbols: string[]) => Object.fromEntries(symbols.map(s => [s, cond]));
const pos = (id: string, symbol: string, side: "buy" | "sell", lots: number, entryPrice: number, extra: Partial<Position> = {}): Position =>
  ({ id, symbol, side, lots, entryPrice, openedAt: T0, commission: 0, ...extra });

describe("currency exposure", () => {
  const quotes = book(q("EURUSD", 1.1, 1.1002), q("GBPUSD", 1.25, 1.2502), q("USDJPY", 150, 150.02));

  it("adds both currencies of every trade, values them in dollars and sorts by size", () => {
    const ex = currencyExposure([pos("p1", "EURUSD", "buy", 1, 1.1), pos("p2", "GBPUSD", "buy", 0.5, 1.25)], quotes, published("EURUSD", "GBPUSD"));
    expect(ex.rows.map(r => [r.currency, r.amount, r.usd])).toEqual([
      ["USD", -172_500, -172_500],
      ["EUR", 100_000, 110_010], // mid 1.1001
      ["GBP", 50_000, 62_505], // mid 1.2501
    ]);
    expect(ex.grossUsd).toBe(345_015);
    expect(ex.unpriced).toEqual([]);
    expect(ex.assumedContract).toEqual([]);
    expect(ex.rows[0].legs.map(l => l.symbol)).toEqual(["EURUSD", "GBPUSD"]);
  });

  it("nets opposite trades, converts yen through USD/JPY and flags unpublished contract sizes", () => {
    const ex = currencyExposure([pos("p1", "USDJPY", "buy", 1, 150), pos("p2", "EURUSD", "buy", 1, 1.1), pos("p3", "EURUSD", "sell", 1, 1.1)], quotes);
    const by = Object.fromEntries(ex.rows.map(r => [r.currency, r]));
    expect(by.EUR.amount).toBe(0);
    expect(by.EUR.usd).toBe(0);
    expect(by.USD.amount).toBe(100_000);
    expect(by.JPY.amount).toBe(-15_000_000);
    expect(by.JPY.usd).toBeCloseTo(-99_993.33, 2); // ÷ mid 150.01
    expect(ex.assumedContract).toEqual(["EURUSD", "USDJPY"]);
  });

  it("keeps a currency without a dollar price and says so", () => {
    const ex = currencyExposure([pos("p1", "EURGBP", "buy", 1, 0.85)], book(q("EURGBP", 0.85, 0.8502)), published("EURGBP"));
    expect(ex.unpriced).toEqual(["EUR", "GBP"]);
    expect(ex.rows.every(r => r.usd === null)).toBe(true);
    expect(ex.grossUsd).toBe(0);
  });

  it("warns when different pairs are the same bet, and not for one pair or mixed sides", () => {
    const same = currencyExposure([pos("p1", "EURUSD", "buy", 1, 1.1), pos("p2", "GBPUSD", "buy", 0.5, 1.25)], quotes, published("EURUSD", "GBPUSD"));
    expect(concentrationNote(same, c => (c === "USD" ? "US Dollar" : c))).toBe("Your EUR/USD buy and GBP/USD buy trades are both short the US Dollar: one move in the US Dollar moves them together, so they add up like one bigger trade.");
    const onePair = currencyExposure([pos("p1", "EURUSD", "buy", 1, 1.1), pos("p2", "EURUSD", "buy", 1, 1.1)], quotes, published("EURUSD"));
    expect(concentrationNote(onePair)).toBeNull();
    const hedged = currencyExposure([pos("p1", "EURUSD", "buy", 1, 1.1), pos("p2", "GBPUSD", "sell", 1, 1.25)], quotes, published("EURUSD", "GBPUSD"));
    expect(concentrationNote(hedged)).toBeNull();
    const three = currencyExposure([pos("p1", "EURUSD", "buy", 1, 1.1), pos("p2", "GBPUSD", "buy", 1, 1.25), pos("p3", "USDJPY", "sell", 1, 150)], quotes, published("EURUSD", "GBPUSD", "USDJPY"));
    expect(concentrationNote(three)).toContain("Your EUR/USD buy, GBP/USD buy and USD/JPY sell trades are all short the USD");
  });
});

describe("worst case at the stops", () => {
  const quotes = book(q("EURUSD", 1.1, 1.1002), q("GBPUSD", 1.25, 1.2502));
  const m = { balance: 10_000, dailyLossFloor: 9_500, maxLossFloor: 9_000 };

  it("values stopped trades at the stop and others at today's price, with swap and closing commission", () => {
    const sc = stopCase([pos("p1", "EURUSD", "buy", 1, 1.1, { stopLoss: 1.097, swap: -2 }), pos("p2", "GBPUSD", "buy", 0.5, 1.25)], quotes, m, published("EURUSD", "GBPUSD"))!;
    expect(sc).toMatchObject({ withStop: 1, result: -307.25, equity: 9_692.75, floor: 9_500, floorKind: "daily", room: 192.75, unpriced: [] });
    expect(sc.withoutStop).toEqual([{ id: "p2", symbol: "GBPUSD", side: "buy" }]);
  });

  it("says when the stops together would break the limit, and uses the maximum floor when it is nearer", () => {
    const wide = stopCase([pos("p1", "EURUSD", "buy", 1, 1.1, { stopLoss: 1.094, swap: -2 }), pos("p2", "GBPUSD", "buy", 0.5, 1.25)], quotes, m, published("EURUSD", "GBPUSD"))!;
    expect(wide.room).toBe(-107.25);
    const nearMax = stopCase([pos("p1", "EURUSD", "sell", 1, 1.1, { stopLoss: 1.102 })], quotes, { balance: 9_300, dailyLossFloor: 8_900, maxLossFloor: 9_000 }, published("EURUSD"))!;
    expect(nearMax).toMatchObject({ result: -203.5, equity: 9_096.5, floor: 9_000, floorKind: "max", room: 96.5 });
    expect(stopCase([], quotes, m)).toBeNull();
  });

  it("waits instead of guessing when a price is missing", () => {
    const sc = stopCase([pos("p1", "AUDUSD", "buy", 1, 0.66)], quotes, m, published("AUDUSD"))!;
    expect(sc).toMatchObject({ result: null, equity: null, room: null, unpriced: ["AUDUSD"] });
    // With a stop the pair's own price is not needed, only the dollar conversion
    expect(stopCase([pos("p1", "AUDUSD", "buy", 1, 0.66, { stopLoss: 0.65 })], quotes, m, published("AUDUSD"))!.result).toBe(-1_003.5);
  });
});

describe("if waiting orders fill", () => {
  const quotes = book(q("EURUSD", 1.1, 1.1002), q("GBPUSD", 1.25, 1.2502));
  const m = { balance: 10_000, dailyLossFloor: 9_500, maxLossFloor: 9_000 };
  const order = (id: string, symbol: string, side: "buy" | "sell", lots: number, price: number, extra: { stopLoss?: number; ocoWith?: string } = {}) => ({ id, symbol, side, lots, price, ...extra });

  it("counts waiting orders as trades at their order price, with both commissions at the stop", () => {
    const w = waitingAsTrades([order("o1", "EURUSD", "buy", 1, 1.095, { stopLoss: 1.09 })], quotes, published("EURUSD"));
    expect(w.trades).toEqual([{ id: "o1", symbol: "EURUSD", side: "buy", lots: 1, entryPrice: 1.095, stopLoss: 1.09, pending: true }]);
    expect(w.ocoLeftOut).toEqual([]);
    const ex = currencyExposure(w.trades, quotes, published("EURUSD"));
    expect(ex.rows.find(r => r.currency === "USD")).toMatchObject({ amount: -109_500 });
    expect(ex.rows[0].legs[0].pending).toBe(true);
    // −$500 at the stop, $3.50 to open and $3.50 to close
    expect(stopCase(w.trades, quotes, m, published("EURUSD"))).toMatchObject({ result: -507, equity: 9_493, room: -7 });
  });

  it("counts a waiting order without a stop at its order price (not today's), and names it as uncapped", () => {
    const w = waitingAsTrades([order("o1", "EURUSD", "buy", 1, 1.05)], quotes, published("EURUSD"));
    const sc = stopCase([pos("p1", "GBPUSD", "buy", 1, 1.25, { stopLoss: 1.249 }), ...w.trades], quotes, m, published("EURUSD", "GBPUSD"))!;
    expect(sc.result).toBe(-110.5); // −$100 − $3.50 at the stop, −$7 fees for the order, no $5,000 "profit" from today's price
    expect(sc.withoutStop).toEqual([{ id: "o1", symbol: "EURUSD", side: "buy", pending: true }]);
  });

  it("counts only one of two linked (OCO) orders: the one that loses more at its stop", () => {
    const orders = [
      order("o1", "EURUSD", "buy", 1, 1.105, { stopLoss: 1.103, ocoWith: "o2" }), // −$200 at the stop
      order("o2", "EURUSD", "sell", 1, 1.095, { stopLoss: 1.1, ocoWith: "o1" }), // −$500 at the stop
      order("o3", "GBPUSD", "sell", 0.2, 1.26),
    ];
    const w = waitingAsTrades(orders, quotes, published("EURUSD", "GBPUSD"));
    expect(w.trades.map(t => t.id)).toEqual(["o2", "o3"]);
    expect(w.ocoLeftOut).toEqual([{ id: "o1", symbol: "EURUSD", side: "buy", keptId: "o2" }]);
    // An order without a stop is the worse one (its loss is not capped)
    const noStop = waitingAsTrades([order("a", "EURUSD", "buy", 0.1, 1.105, { stopLoss: 1.0, ocoWith: "b" }), order("b", "EURUSD", "sell", 0.1, 1.095, { ocoWith: "a" })], quotes);
    expect(noStop.trades.map(t => t.id)).toEqual(["b"]);
    // Without a dollar price, the bigger volume; a partner that is gone leaves the order counted on its own
    const unpriced = waitingAsTrades([order("x", "AUDCAD", "buy", 0.5, 0.9, { stopLoss: 0.89, ocoWith: "y" }), order("y", "AUDCAD", "sell", 1, 0.88, { stopLoss: 0.89, ocoWith: "x" })], quotes);
    expect(unpriced.trades.map(t => t.id)).toEqual(["y"]);
    expect(waitingAsTrades([order("z", "EURUSD", "buy", 1, 1.09, { ocoWith: "gone" })], quotes).trades.map(t => t.id)).toEqual(["z"]);
  });
});

describe("exposure view preference", () => {
  const mem = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, m }; };
  it("keeps only accounts with the view on, per account", () => {
    const s = mem();
    expect(readWaitingView("a", s)).toBe(false);
    expect(saveWaitingView("a", true, s)).toBe(true);
    saveWaitingView("b", true, s);
    expect(readWaitingView("a", s) && readWaitingView("b", s)).toBe(true);
    saveWaitingView("a", false, s);
    expect(readWaitingView("a", s)).toBe(false);
    expect(JSON.parse(s.m.get(EXPOSURE_WAITING_KEY)!)).toEqual(["b"]);
    expect(readWaitingView(null, s)).toBe(false);
  });
  it("caps the list, ignores damaged values and survives storage that refuses writes", () => {
    const s = mem();
    for (let i = 0; i < MAX_ACCOUNTS + 5; i++) saveWaitingView(`acc-${i}`, true, s);
    expect(JSON.parse(s.m.get(EXPOSURE_WAITING_KEY)!)).toHaveLength(MAX_ACCOUNTS);
    expect(readWaitingView("acc-0", s)).toBe(false);
    expect(readWaitingView(`acc-${MAX_ACCOUNTS + 4}`, s)).toBe(true);
    s.m.set(EXPOSURE_WAITING_KEY, "{not json");
    expect(readWaitingView("acc-1", s)).toBe(false);
    s.m.set(EXPOSURE_WAITING_KEY, JSON.stringify([1, null, "ok"]));
    expect(readWaitingView("ok", s)).toBe(true);
    const full = { getItem: () => null, setItem: () => { throw new Error("full"); } };
    expect(saveWaitingView("a", true, full)).toBe(false);
    expect(saveWaitingView("a", true, null)).toBe(false);
  });
});

describe("terminal: Exposure tab", () => {
  afterEach(cleanup);
  beforeEach(() => { localStorage.clear(); vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(T0)); });
  afterEach(() => { vi.useRealTimers(); localStorage.clear(); });
  const rules: RuleSet = { startingBalance: 10000, dailyLossPercent: 5, maxLossPercent: 10, profitTargetPercent: 8, minTradingDays: 5, resetHourUtc: 22 };
  const specs = buildSpecs(FOREX_PAIRS, { leverage: 30, commissionPerLotPerSide: 3.5, maxLots: 50 });
  const account = {
    accountId: "acc-1234567890", challengeId: "ch-1", orderId: "o1", platform: "FYNX Trade", status: "active", activationStatus: "active",
    currentPhase: 1, startingBalance: 10000, balance: 10000, equity: 10000, tradingEnabled: true, tradingHoldReason: "",
    rules: { profit_target_percent: "8", daily_loss_percent: "5", max_loss_percent: "10", min_trading_days: 5 },
  };
  async function setup(place: (venue: LocalVenue) => Promise<void>) {
    mocks.call.mockReset().mockImplementation(async (_n: string, d: { action: string }) => d.action === "list" ? { accounts: [account] } : account);
    const venue = new LocalVenue(specs, new MemoryStore(), async () => rules, { maxQuoteAgeMs: 60_000 });
    const feed = new StaticQuoteFeed(); venue.connect(feed);
    feed.push(q("EURUSD", 1.08, 1.0801, Date.now()));
    feed.push(q("GBPUSD", 1.25, 1.2501, Date.now()));
    await venue.open(account.accountId);
    await place(venue);
    render(<MemoryRouter initialEntries={["/trade"]}><Routes><Route path="/trade" element={<TradeAccess gateway={new LocalGatewayAdapter(venue)} />} /></Routes></MemoryRouter>);
    expect(await screen.findByText("Trading engine live")).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole("tab", { name: "Exposure" })); });
    return screen.getByTestId("engine-exposure");
  }

  it("shows the net currencies, the same-bet warning and the worst case at the stops", async () => {
    const panel = await setup(async venue => {
      await venue.place(account.accountId, { symbol: "EURUSD", side: "buy", type: "market", lots: 0.5, stopLoss: 1.075 });
      await venue.place(account.accountId, { symbol: "GBPUSD", side: "buy", type: "market", lots: 0.5 });
    });
    await waitFor(() => expect(within(panel).getByTestId("exposure-USD")).toHaveTextContent("Short"));
    expect(within(panel).getByTestId("exposure-USD")).toHaveTextContent("116,510 USD"); // 50,000 × 1.0801 + 50,000 × 1.2501
    expect(within(panel).getByTestId("exposure-EUR")).toHaveTextContent("Long");
    expect(within(panel).getByTestId("exposure-note")).toHaveTextContent("Your EUR/USD buy and GBP/USD buy trades are both short the US Dollar");
    expect(within(panel).getByTestId("stop-case-verdict")).toHaveTextContent("Even if every stop is hit, the account stays");
    expect(within(panel).getByTestId("stop-case-uncapped")).toHaveTextContent("1 of 2 trades has no stop loss (GBP/USD buy)");
  });

  it("says plainly when the stops together would break the daily loss limit", async () => {
    const panel = await setup(async venue => {
      await venue.place(account.accountId, { symbol: "EURUSD", side: "buy", type: "market", lots: 2, stopLoss: 1.0775 }); // −$520 at the stop
    });
    await waitFor(() => expect(within(panel).getByTestId("stop-case-verdict")).toHaveTextContent("the daily loss limit would be broken"));
    expect(within(panel).queryByTestId("exposure-note")).toBeNull();
    expect(within(panel).queryByTestId("stop-case-uncapped")).toBeNull();
  });

  it("adds waiting orders when the view is switched on, linked orders counted once", async () => {
    const panel = await setup(async venue => {
      await venue.place(account.accountId, { symbol: "EURUSD", side: "buy", type: "market", lots: 0.5, stopLoss: 1.075 });
      const a = await venue.place(account.accountId, { symbol: "GBPUSD", side: "buy", type: "stop", lots: 1, price: 1.26, stopLoss: 1.255 });
      await venue.place(account.accountId, { symbol: "GBPUSD", side: "sell", type: "stop", lots: 1, price: 1.24, stopLoss: 1.2425, ocoWith: a.state.orders[0].id });
    });
    await waitFor(() => expect(within(panel).getByTestId("exposure-EUR")).toBeInTheDocument());
    expect(within(panel).queryByTestId("exposure-GBP")).toBeNull();
    const toggle = within(panel).getByTestId("exposure-waiting-toggle");
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(toggle).toHaveTextContent("If waiting orders fill (2)");
    await act(async () => { fireEvent.click(toggle); });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(within(panel).getByTestId("exposure-scope")).toHaveTextContent("Your 1 open trade and 1 waiting order (as if filled at the order price) add up to:");
    expect(within(panel).getByTestId("exposure-GBP")).toHaveTextContent("GBP/USD buy (waiting) 1.00");
    expect(within(panel).getByTestId("exposure-oco")).toHaveTextContent("(GBP/USD sell left out)");
    expect(within(panel).getByTestId("stop-case")).toHaveTextContent("If waiting orders fill and every stop loss is hit");
    // EUR/USD −$250 − $1.75 at its stop; GBP/USD stop buy −$500 − $7 fees: −$758.75 breaks the $500 daily allowance
    expect(within(panel).getByTestId("stop-case-verdict")).toHaveTextContent("the daily loss limit would be broken");
    await act(async () => { fireEvent.click(toggle); });
    expect(within(panel).queryByTestId("exposure-GBP")).toBeNull();
  });

  it("offers the waiting-order view when no trade is open yet", async () => {
    const panel = await setup(async venue => {
      await venue.place(account.accountId, { symbol: "EURUSD", side: "sell", type: "limit", lots: 0.3, price: 1.09 });
    });
    await waitFor(() => expect(panel).toHaveTextContent("Your 1 waiting order count here once filled"));
    await act(async () => { fireEvent.click(within(panel).getByTestId("exposure-waiting-toggle")); });
    const now = screen.getByTestId("engine-exposure");
    expect(within(now).getByTestId("exposure-EUR")).toHaveTextContent("Short");
    expect(within(now).getByTestId("stop-case-uncapped")).toHaveTextContent("None of your trades has no stop loss (EUR/USD sell (waiting))");
  });

  it("remembers the waiting-orders view for the account on the next visit", async () => {
    const withOrder = async (venue: LocalVenue) => {
      await venue.place(account.accountId, { symbol: "EURUSD", side: "sell", type: "limit", lots: 0.3, price: 1.09 });
    };
    const panel = await setup(withOrder);
    await waitFor(() => expect(within(panel).getByTestId("exposure-waiting-toggle")).toHaveAttribute("aria-checked", "false"));
    await act(async () => { fireEvent.click(within(panel).getByTestId("exposure-waiting-toggle")); });
    expect(readWaitingView(account.accountId)).toBe(true);
    cleanup();
    await setup(withOrder);
    await waitFor(() => expect(within(screen.getByTestId("engine-exposure")).getByTestId("exposure-EUR")).toHaveTextContent("Short"));
    expect(within(screen.getByTestId("engine-exposure")).getByTestId("exposure-waiting-toggle")).toHaveAttribute("aria-checked", "true");
    await act(async () => { fireEvent.click(within(screen.getByTestId("engine-exposure")).getByTestId("exposure-waiting-toggle")); });
    expect(readWaitingView(account.accountId)).toBe(false);
  });

  it("is honest with no open trades", async () => {
    const panel = await setup(async () => {});
    expect(panel).toHaveTextContent("No open trades, so nothing is exposed.");
  });
});
