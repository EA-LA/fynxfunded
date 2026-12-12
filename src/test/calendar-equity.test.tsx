import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountMetrics, AccountState, DayClose } from "@/engine/types";
import type { TradingGateway } from "@/engine/gateway";
import type { Snapshot } from "@/engine/venue";
import { newAccount } from "@/engine/core";
import type { Trade } from "@/lib/tradingData";
import { calendarDateOfEngineDay, calendarEquityDays, equityCalendarResults } from "@/lib/calendarEquity";
import { tradingDate } from "@/lib/tradingCalendar";
import TradingCalendarCard from "@/components/analytics/TradingCalendarCard";

const mocks = vi.hoisted(() => ({ trades: [] as Trade[], accounts: [] as unknown[], challengeId: "ch-1" as string | undefined, auth: { user: { userId: "u1" } } }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => mocks.auth }));
vi.mock("@/hooks/use-trading-data", async () => {
  const actual = await import("@/lib/tradingData");
  return { useTradingData: () => ({ loading: false, error: "", trades: mocks.trades, accountName: "$10K 2-Phase", brokerConnected: false, challengeId: mocks.challengeId }), computeAnalytics: actual.computeAnalytics };
});
vi.mock("@/services/database", () => ({
  dataService: {
    getChallenges: async () => [{ challengeId: "ch-1", name: "$10K 2-Phase", status: "active", phase: "2-phase", accountSize: 10000, style: "standard" }],
    getAccounts: async () => mocks.accounts,
  },
}));
vi.mock("@/components/AccountEquityHistory", () => ({ default: () => null }));
vi.mock("@/components/TradingAccess", () => ({ default: () => null }));
vi.mock("@/components/OrderProgress", () => ({ default: () => null }));
vi.mock("@/components/LiveTradeAccountCard", () => ({ default: () => null }));
vi.mock("@/components/LiveEquityHistoryCard", () => ({ default: () => null }));
vi.mock("recharts", () => ({ ResponsiveContainer: () => null, Area: () => null, AreaChart: () => null, Bar: () => null, BarChart: () => null, Cell: () => null, CartesianGrid: () => null, Tooltip: () => null, XAxis: () => null, YAxis: () => null }));
import AccountWorkspace from "@/pages/dashboard/AccountWorkspace";
import Analytics from "@/pages/dashboard/Analytics";

afterEach(cleanup);

const RULES = { startingBalance: 10000, dailyLossPercent: 5, maxLossPercent: 10, profitTargetPercent: 8, minTradingDays: 5, resetHourUtc: 22, consistencyPercent: 40 };
const close = (day: string, start: number, end: number, over: Partial<DayClose> = {}): DayClose => ({
  tradingDay: day, startBalance: start, closingBalance: end, closingEquity: end, pricesAt: null, closedResult: end - start, trades: 1,
  dailyLossFloor: start * 0.95, maxLossFloor: 9000, roomAtClose: null, openPositions: 0, openLots: 0, swapAtRollover: 0,
  status: "active", recordedAt: Date.parse(`${day}T22:00:00Z`) + 86_400_000, late: false, lowestEquity: end, lowestEquityAt: null, roomAtLow: null, ...over,
});
// Newest first, as the engine stores them. Engine keys are the date of the 22:00 UTC reset that opened the day.
const CLOSES = [
  close("2026-12-04", 10100, 10100, { closingEquity: 10200, trades: 0, closedResult: 0, openPositions: 1, openLots: 1 }), // day before (3 Dec) missing
  close("2026-12-02", 10100, 10100, { closingEquity: 10050, trades: 0, closedResult: 0, openPositions: 1, openLots: 0.5, lowestEquity: 10020, swapAtRollover: -3.5 }),
  close("2026-12-01", 10000, 10100, { trades: 2, lowestEquity: 9980 }),
];
const metrics = (over: Partial<AccountMetrics> = {}): AccountMetrics => ({ balance: 10150, equity: 10180, floatingProfit: 30, margin: 100, freeMargin: 10080, marginLevel: 10180, dailyLossFloor: 9642.5, maxLossFloor: 9000, roomToFloor: 537.5, profitTargetBalance: 10800, ...over });
const state = (over: Partial<AccountState> = {}): AccountState => ({
  ...newAccount("acc1", RULES, Date.parse("2026-12-01T23:00:00Z")), balance: 10150, dayStartBalance: 10150, tradingDay: "2026-12-05",
  tradingDays: ["2026-12-01", "2026-12-02"], dayCloses: CLOSES, dayLow: { tradingDay: "2026-12-05", equity: 10120, at: Date.parse("2026-12-06T09:00:00Z") }, ...over,
});

describe("open-trade equity per calendar day from the engine's end-of-day records", () => {
  it("shows an engine day on the calendar date it mostly falls on, like closed trades", () => {
    expect(calendarDateOfEngineDay("2026-12-01")).toBe("2026-12-02");
    expect(calendarDateOfEngineDay("2026-12-31")).toBe("2027-01-01");
    // Same date as a trade closed inside that engine day.
    expect(calendarDateOfEngineDay("2026-12-01")).toBe(tradingDate(Date.parse("2026-12-02T10:00:00Z")));
    expect(calendarDateOfEngineDay("2026-12-01", 0)).toBe("2026-12-01");
  });

  it("measures each day from the equity it started with, never guessing a missing start", () => {
    const s = state();
    const days = calendarEquityDays(CLOSES, { live: { state: s, metrics: metrics() } });
    expect(days.map(d => [d.engineDay, d.date])).toEqual([["2026-12-01", "2026-12-02"], ["2026-12-02", "2026-12-03"], ["2026-12-04", "2026-12-05"], ["2026-12-05", "2026-12-06"]]);
    // First day: no trade opened on an earlier day, so it started with equity = balance.
    expect(days[0]).toMatchObject({ startEquity: 10000, equity: 10100, change: 100, openResult: 0, low: 9980, trades: 2 });
    // Next day: starts from the previous day's closing equity; a held trade is 50 down.
    expect(days[1]).toMatchObject({ startEquity: 10100, equity: 10050, change: -50, openResult: -50, openPositions: 1, openLots: 0.5, swap: -3.5, today: false });
    // 3 Dec was not recorded and trades were opened earlier: the start is unknown.
    expect(days[2]).toMatchObject({ startEquity: null, change: null, equity: 10200, openResult: 100 });
    // Today so far, from the live snapshot; low never above the equity now.
    expect(days[3]).toMatchObject({ today: true, startEquity: 10200, equity: 10180, change: -20, closedResult: 0, low: 10120, trades: null, openPositions: null });
    const { results, unknown } = equityCalendarResults(days, () => 4);
    expect(unknown).toBe(1);
    expect(results.map(r => [r.date, r.pnl, r.count])).toEqual([["2026-12-02", 100, 2], ["2026-12-03", -50, 0], ["2026-12-06", -20, 4]]);
  });

  it("leaves a day out when an open trade had no price, and skips today once recorded", () => {
    const unpriced = calendarEquityDays(CLOSES, { live: { state: state(), metrics: metrics({ unpriced: ["EURGBP"] }) } });
    expect(unpriced.at(-1)).toMatchObject({ today: true, equity: null, change: null, low: 10120 });
    const recorded = calendarEquityDays(CLOSES, { live: { state: state({ tradingDay: "2026-12-04" }), metrics: metrics() } });
    expect(recorded.some(d => d.today)).toBe(false);
    // A day after a record without closing equity has no known start.
    const gap = calendarEquityDays([close("2026-12-02", 10100, 10100), close("2026-12-01", 10000, 10100, { closingEquity: null })], { tradingDays: ["2026-12-01"] });
    expect(gap.map(d => d.change)).toEqual([null, null]);
    expect(calendarEquityDays(undefined)).toEqual([]);
  });
});

let n = 0;
const trade = (closeTime: string, pnl: number, over: Partial<Trade> = {}): Trade => ({
  id: `t${n++}`, accountId: "acc1", challengeId: "ch-1", symbol: "EURUSD", type: "Buy", openTime: closeTime, closeTime,
  lots: 0.5, pnl, pips: 0, duration: "1h", riskPercent: null, rr: null, session: "London", result: pnl > 0 ? "Win" : "Loss", ...over,
});

describe("Trading calendar: equity view", () => {
  const equityDays = calendarEquityDays(CLOSES, { live: { state: state(), metrics: metrics() } });

  it("has no equity switch without the server's records", () => {
    render(<MemoryRouter><TradingCalendarCard trades={[trade("2026-12-02T10:00:00Z", 100)]} /></MemoryRouter>);
    expect(screen.queryByTestId("calendar-view")).toBeNull();
  });

  it("switches to each day's equity move and shows the server's end-of-day figures", () => {
    const trades = [trade("2026-12-02T10:00:00Z", 60), trade("2026-12-02T12:00:00Z", 40)];
    render(<MemoryRouter><TradingCalendarCard trades={trades} equityDays={equityDays} /></MemoryRouter>);
    // Closed view first; the server's figures already show in the day panel.
    fireEvent.click(screen.getByTestId("calendar-day-2026-12-02"));
    expect(screen.getByTestId("calendar-server-day")).toHaveTextContent("Balance at the day's end$10,100.00");
    expect(screen.getByTestId("calendar-server-day")).toHaveTextContent("Equity move+$100.00");

    fireEvent.click(within(screen.getByTestId("calendar-view")).getByRole("button", { name: "Equity with open trades" }));
    expect(screen.getByRole("button", { name: "Equity with open trades" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("calendar-summary")).toHaveTextContent("Equity move this month+$30.00over 3 recorded days");
    expect(screen.getByTestId("calendar-day-2026-12-03")).toHaveTextContent("-$50");
    expect(screen.getByTestId("calendar-day-2026-12-06")).toHaveAccessibleName(/equity -\$20\.00, open trades included \(today so far\)/);
    // 5 Dec has no known start: not drawn as a result.
    expect(screen.queryByTestId("calendar-day-2026-12-05")).toBeNull();
    expect(screen.getByText(/1 day without a known starting or closing equity/)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("calendar-day-2026-12-03"));
    const panel = screen.getByTestId("calendar-day-panel");
    expect(panel).toHaveTextContent("Equity -$50.00");
    const server = within(panel).getByTestId("calendar-server-day");
    expect(server).toHaveTextContent("Equity at the day's end$10,050.00");
    expect(server).toHaveTextContent("Equity at the start$10,100.00");
    expect(server).toHaveTextContent("Open trades at the end-$50.00");
    expect(server).toHaveTextContent("Held through the reset1 trade · 0.50 lots");
    expect(server).toHaveTextContent("Swap charged at the day's end-$3.50");
    expect(server).toHaveTextContent("Lowest equity$10,020.00");
    expect(within(panel).getByTestId("calendar-no-closed")).toHaveTextContent("No trade closed this day; the move came from trades still open");
  });

  it("says when the server counted closed trades the dashboard records do not have yet", () => {
    render(<MemoryRouter><TradingCalendarCard trades={[]} equityDays={equityDays} /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "Equity with open trades" }));
    fireEvent.click(screen.getByTestId("calendar-day-2026-12-02"));
    expect(screen.getByTestId("calendar-no-closed")).toHaveTextContent("The trading server counted 2 closed trades this day; they show here once the trade records reach your dashboard.");
  });
});

describe("account workspace: calendar equity for FYNX Trade accounts", () => {
  const gateway = (snap: Snapshot): TradingGateway => ({
    status: async () => ({ connected: true, priceFeed: true, execution: false, message: "Prices live, trading not open" }),
    snapshot: vi.fn(async () => snap),
  } as unknown as TradingGateway);

  it("passes the trading server's end-of-day records to the Trading calendar", async () => {
    mocks.trades = [trade("2026-12-02T10:00:00Z", 100)];
    mocks.accounts = [{ accountId: "acc1", challengeId: "ch-1", platform: "FYNX Trade" }];
    render(<MemoryRouter initialEntries={["/dashboard/accounts/ch-1"]}><Routes><Route path="/dashboard/accounts/:challengeId" element={<AccountWorkspace gateway={gateway({ state: state(), metrics: metrics(), quotes: {} })} />} /></Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", { name: /Analysis/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Equity with open trades" }));
    expect(screen.getByTestId("calendar-day-2026-12-03")).toHaveTextContent("-$50");
  });

  it("shows no equity switch for accounts on other platforms", async () => {
    mocks.trades = [trade("2026-12-02T10:00:00Z", 100)];
    mocks.accounts = [{ accountId: "acc1", challengeId: "ch-1", platform: "MT5" }];
    render(<MemoryRouter initialEntries={["/dashboard/accounts/ch-1"]}><Routes><Route path="/dashboard/accounts/:challengeId" element={<AccountWorkspace gateway={gateway({ state: state(), metrics: metrics(), quotes: {} })} />} /></Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", { name: /Analysis/ }));
    expect(screen.getByTestId("trading-calendar")).toBeInTheDocument();
    expect(screen.queryByTestId("calendar-view")).toBeNull();
  });
});

describe("dashboard Analytics: calendar equity for the FYNX Trade account the page shows", () => {
  const gateway = (snap: Snapshot) => {
    const g = { status: vi.fn(async () => ({ connected: true, priceFeed: true, execution: false, message: "Prices live, trading not open" })), snapshot: vi.fn(async () => snap) };
    return g as unknown as TradingGateway & typeof g;
  };
  const renderAnalytics = (g: TradingGateway) => render(<MemoryRouter><Analytics gateway={g} /></MemoryRouter>);

  it("offers the equity view with the trading server's end-of-day records for that account", async () => {
    mocks.trades = [trade("2026-12-02T10:00:00Z", 100)];
    mocks.accounts = [{ accountId: "acc1", challengeId: "ch-1", platform: "FYNX Trade" }];
    mocks.challengeId = "ch-1";
    const g = gateway({ state: state(), metrics: metrics(), quotes: {} });
    renderAnalytics(g);
    fireEvent.click(await screen.findByRole("button", { name: "Equity with open trades" }));
    expect(screen.getByTestId("calendar-day-2026-12-03")).toHaveTextContent("-$50");
    expect(g.snapshot).toHaveBeenCalledWith("acc1");
  });

  it("follows the page's date range", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
    try {
      mocks.trades = [trade("2026-12-02T10:00:00Z", 100), trade("2026-12-06T10:00:00Z", 10)];
      mocks.accounts = [{ accountId: "acc1", challengeId: "ch-1", platform: "FYNX Trade" }];
      mocks.challengeId = "ch-1";
      renderAnalytics(gateway({ state: state(), metrics: metrics(), quotes: {} }));
      fireEvent.click(await screen.findByRole("button", { name: "Equity with open trades" }));
      expect(screen.getByTestId("calendar-day-2026-12-03")).toBeInTheDocument();
      expect(screen.getByTestId("calendar-day-2026-12-02")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "7D" }));
      fireEvent.click(screen.getByRole("button", { name: "Equity with open trades" }));
      // Days before the last 7 drop out of the equity view too; the ones inside stay.
      expect(screen.queryByTestId("calendar-day-2026-12-02")).toBeNull();
      expect(screen.getByTestId("calendar-day-2026-12-03")).toBeInTheDocument();
      expect(screen.getByTestId("calendar-day-2026-12-06")).toBeInTheDocument();
    } finally { vi.useRealTimers(); }
  });

  it("never reads the engine when the page's account is on another platform or is a different account", async () => {
    mocks.trades = [trade("2026-12-02T10:00:00Z", 100)];
    // FYNX Trade account exists, but the page shows another challenge's records.
    mocks.accounts = [{ accountId: "acc1", challengeId: "ch-1", platform: "FYNX Trade" }];
    mocks.challengeId = "ch-2";
    const other = gateway({ state: state(), metrics: metrics(), quotes: {} });
    renderAnalytics(other);
    expect(await screen.findByTestId("trading-calendar")).toBeInTheDocument();
    await new Promise(r => setTimeout(r, 20));
    expect(screen.queryByTestId("calendar-view")).toBeNull();
    expect(other.snapshot).not.toHaveBeenCalled();
    cleanup();

    mocks.accounts = [{ accountId: "acc1", challengeId: "ch-1", platform: "MT5" }];
    mocks.challengeId = "ch-1";
    const mt5 = gateway({ state: state(), metrics: metrics(), quotes: {} });
    renderAnalytics(mt5);
    expect(await screen.findByTestId("trading-calendar")).toBeInTheDocument();
    await new Promise(r => setTimeout(r, 20));
    expect(screen.queryByTestId("calendar-view")).toBeNull();
    expect(mt5.status).not.toHaveBeenCalled();
    expect(mt5.snapshot).not.toHaveBeenCalled();
  });
});
