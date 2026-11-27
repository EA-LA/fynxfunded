import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DisconnectedGateway, type TradingGateway } from "@/engine/gateway";
import type { AccountMetrics, AccountState, DayClose } from "@/engine/types";
import type { Snapshot } from "@/engine/venue";
import { newAccount } from "@/engine/core";
import { equityHistory } from "@/lib/equityHistory";
import LiveEquityHistoryCard from "@/components/LiveEquityHistoryCard";

vi.mock("recharts", () => ({ ResponsiveContainer: ({ children }: { children: unknown }) => children, LineChart: () => <div data-testid="chart" />, Line: () => null, CartesianGrid: () => null, Tooltip: () => null, XAxis: () => null, YAxis: () => null }));

const RULES = { startingBalance: 10000, dailyLossPercent: 5, maxLossPercent: 10, profitTargetPercent: 8, minTradingDays: 5, resetHourUtc: 22, consistencyPercent: 40 };
const close = (day: string, start: number, end: number, over: Partial<DayClose> = {}): DayClose => ({
  tradingDay: day, startBalance: start, closingBalance: end, closingEquity: end, pricesAt: null, closedResult: end - start, trades: 1,
  dailyLossFloor: start * 0.95, maxLossFloor: 9000, roomAtClose: end - Math.max(start * 0.95, 9000), openPositions: 0, openLots: 0, swapAtRollover: 0,
  status: "active", recordedAt: Date.parse(`${day}T22:00:00Z`) + 86_400_000, late: false, lowestEquity: end, lowestEquityAt: null, roomAtLow: null, ...over,
});
// Newest first, as the engine stores them.
const CLOSES = [
  close("2026-11-05", 10150, 10080, { lowestEquity: 9990 }),
  close("2026-11-04", 10200, 10150, { closingEquity: null, lowestEquity: null }),
  close("2026-11-03", 10000, 10200, { closingEquity: 10260, lowestEquity: 9950 }),
];
const metrics = (over: Partial<AccountMetrics> = {}): AccountMetrics => ({ balance: 10080, equity: 10040, floatingProfit: -40, margin: 100, freeMargin: 9940, marginLevel: 10040, dailyLossFloor: 9576, maxLossFloor: 9000, roomToFloor: 464, profitTargetBalance: 10800, ...over });
const state = (over: Partial<AccountState> = {}): AccountState => ({ ...newAccount("acc1", RULES, Date.parse("2026-11-03T00:00:00Z")), balance: 10080, dayStartBalance: 10080, tradingDay: "2026-11-06", dayCloses: CLOSES, dayLow: { tradingDay: "2026-11-06", equity: 10010, at: Date.parse("2026-11-06T09:00:00Z") }, ...over });

afterEach(() => cleanup());

describe("balance and equity history from the engine's end-of-day records", () => {
  it("lists the days oldest first with today so far, and finds the highest point and the deepest drop", () => {
    const h = equityHistory(CLOSES, 10000, { state: state(), metrics: metrics() });
    expect(h.points.map(p => p.day)).toEqual(["2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06"]);
    expect(h.points.at(-1)).toMatchObject({ today: true, label: "Today so far", balance: 10080, equity: 10040, low: 10010, limit: 9576 });
    expect(h.days).toBe(3);
    expect(h.latestBalance).toBe(10080);
    expect(h.change).toBe(80);
    // Equity reached 10,260 at the end of 3 Nov; the lowest equity afterwards was 9,990 on 5 Nov.
    expect(h.peak).toEqual({ value: 10260, day: "2026-11-03" });
    expect(h.deepestDrop).toEqual({ amount: 270, percent: 2.7, day: "2026-11-05", fromDay: "2026-11-03" });
    // 5 Nov: daily level 10,150 × 95% = 9,642.50; lowest 9,990 → 347.50 above it.
    expect(h.closest).toEqual({ room: 347.5, day: "2026-11-05", limit: "daily" });
    // 4 Nov had neither a closing equity nor a low: counted, balance used.
    expect(h.gaps).toBe(1);
    expect(h.points[1]).toMatchObject({ equity: null, low: null, trough: 10150 });
  });

  it("counts a drop within the first day from its starting balance", () => {
    const h = equityHistory([close("2026-11-03", 10000, 10020, { lowestEquity: 9700 })], 10000);
    expect(h.deepestDrop).toEqual({ amount: 300, percent: 3, day: "2026-11-03", fromDay: "2026-11-03" });
    expect(h.closest).toMatchObject({ room: 200, limit: "daily" });
  });

  it("never invents today's equity when an open trade has no price, and skips today once it is recorded", () => {
    const h = equityHistory(CLOSES, 10000, { state: state({ dayLow: undefined }), metrics: metrics({ unpriced: ["EURGBP"] }) });
    expect(h.points.at(-1)).toMatchObject({ today: true, equity: null, low: null, trough: 10080 });
    const recorded = equityHistory(CLOSES, 10000, { state: state({ tradingDay: "2026-11-05" }), metrics: metrics() });
    expect(recorded.points).toHaveLength(3);
    expect(recorded.points.some(p => p.today)).toBe(false);
  });

  it("follows a day filter and is empty without records", () => {
    const h = equityHistory(CLOSES, 10000, null, d => d >= "2026-11-04");
    expect(h.points.map(p => p.day)).toEqual(["2026-11-04", "2026-11-05"]);
    // The list starts at 4 Nov, so that day's starting balance is the first high.
    expect(h.deepestDrop).toMatchObject({ amount: 210, fromDay: "2026-11-04", day: "2026-11-05" });
    const none = equityHistory(undefined, 10000);
    expect(none).toMatchObject({ points: [], latestBalance: null, change: null, peak: null, deepestDrop: null, closest: null });
  });
});

const CHALLENGES = [{ challengeId: "c1", accountReference: "FX-1001", accountSize: 10000, status: "active" }, { challengeId: "c2", accountSize: 25000, status: "funded", name: "Funded 25K" }];
const ACCOUNTS = [{ accountId: "acc1", challengeId: "c1", platform: "FYNX Trade" }, { accountId: "acc2", challengeId: "c2", platform: "FYNX Trade" }];
function gateway(snapshots: Record<string, Snapshot>): TradingGateway {
  return {
    status: async () => ({ connected: true, priceFeed: true, execution: false, message: "Prices live, trading not open" }),
    snapshot: vi.fn(async (id: string) => snapshots[id]),
  } as unknown as TradingGateway;
}
const snap = (s: AccountState, m: AccountMetrics = metrics()): Snapshot => ({ state: s, metrics: m, quotes: {} });

describe("Balance and equity by day card", () => {
  it("shows nothing for accounts that are not on FYNX Trade", () => {
    const { container } = render(<MemoryRouter><LiveEquityHistoryCard challenges={CHALLENGES} accounts={[{ ...ACCOUNTS[0], platform: "MT5" }]} gateway={new DisconnectedGateway()} /></MemoryRouter>);
    expect(container.innerHTML).toBe("");
  });

  it("says honestly that the engine is not connected", async () => {
    render(<MemoryRouter><LiveEquityHistoryCard challenges={CHALLENGES} accounts={ACCOUNTS} gateway={new DisconnectedGateway()} /></MemoryRouter>);
    expect(await screen.findByTestId("equity-history-off")).toHaveTextContent("not connected yet");
  });

  it("draws the account's days with the headline figures, the numbers table and the account switcher", async () => {
    const gw = gateway({ acc1: snap(state()), acc2: snap({ ...state(), accountId: "acc2", dayCloses: [] , dayLow: undefined, balance: 25000, dayStartBalance: 25000 }, metrics({ balance: 25000, equity: 25000, dailyLossFloor: 23750, maxLossFloor: 22500 })) });
    render(<MemoryRouter><LiveEquityHistoryCard challenges={CHALLENGES} accounts={ACCOUNTS} gateway={gw} periodLabel="All recorded history" /></MemoryRouter>);
    expect(await screen.findByTestId("chart")).toBeInTheDocument();
    const stats = screen.getByTestId("equity-history-stats");
    expect(stats).toHaveTextContent("$10,080.00");
    expect(stats).toHaveTextContent("+$80.00 since the start ($10,000.00)");
    expect(stats).toHaveTextContent("$10,260.00");
    expect(screen.getByTestId("equity-history-drop")).toHaveTextContent("−$270.00");
    expect(screen.getByTestId("equity-history-drop")).toHaveTextContent("2.70% of the account");
    expect(screen.getByTestId("equity-history-closest")).toHaveTextContent("$347.50");
    expect(screen.getByText(/3 finished trading days and today so far/)).toBeInTheDocument();
    expect(screen.getByText(/1 day has no recorded equity/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Full daily statement/ })).toHaveAttribute("href", "/trade/access?account=acc1");

    fireEvent.click(screen.getByRole("button", { name: "Show the numbers" }));
    const rows = within(screen.getByTestId("equity-history-table")).getAllByTestId("equity-history-row");
    expect(rows).toHaveLength(4);
    expect(rows[1]).toHaveTextContent("No price");
    expect(rows[3]).toHaveTextContent("Today so far");

    // The funded account has no finished day yet: one point (today), table shown, no chart.
    const switcher = screen.getByRole("group", { name: /Choose an account/ });
    expect(within(switcher).getAllByRole("button")).toHaveLength(2);
    fireEvent.click(within(switcher).getAllByRole("button")[1]);
    expect(await screen.findByTestId("equity-history-one")).toHaveTextContent("One point so far (Today so far)");
    expect(screen.getAllByTestId("equity-history-row")).toHaveLength(1);
    await waitFor(() => expect(gw.snapshot).toHaveBeenCalledWith("acc2"));
  });

  it("explains an empty period", async () => {
    const gw = gateway({ acc1: snap(state()) });
    render(<MemoryRouter><LiveEquityHistoryCard challenges={CHALLENGES.slice(0, 1)} accounts={ACCOUNTS.slice(0, 1)} gateway={gw} keep={() => false} /></MemoryRouter>);
    expect(await screen.findByTestId("equity-history-empty")).toHaveTextContent("No trading day in this period yet");
  });
});
