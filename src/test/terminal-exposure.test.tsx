import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Position, Quote, QuoteBook, RuleSet } from "@/engine/types";
import { buildSpecs, LocalVenue, MemoryStore, StaticQuoteFeed, type TradingConditions } from "@/engine/venue";
import { LocalGatewayAdapter } from "@/engine/gateway";
import { FOREX_PAIRS } from "@/trade-access/instruments";
import { concentrationNote, currencyExposure, stopCase } from "@/trade-access/currency-exposure";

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

describe("terminal: Exposure tab", () => {
  afterEach(cleanup);
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(T0)); });
  afterEach(() => { vi.useRealTimers(); });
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

  it("is honest with no open trades", async () => {
    const panel = await setup(async () => {});
    expect(panel).toHaveTextContent("No open trades, so nothing is exposed.");
  });
});
