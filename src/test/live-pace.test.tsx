import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalVenue, MemoryStore, StaticQuoteFeed, buildSpecs } from "@/engine/venue";
import { LocalGatewayAdapter } from "@/engine/gateway";
import type { RuleSet, TargetReport } from "@/engine/types";
import { FOREX_PAIRS } from "@/trade-access/instruments";
import { livePace, MAX_PACE_DAYS } from "@/lib/livePace";
import LiveObjectivesCard from "@/components/LiveObjectivesCard";
import TargetProgress from "@/trade-access/TargetProgress";

const base: TargetReport = {
  profit: 0, targetProfit: 800, profitToGo: 800, targetMet: false, tradingDays: 0, minTradingDays: 5, daysMet: false,
  bestDay: null, bestDayShare: null, consistencyLimit: 40, consistencyMet: true, profitForConsistency: null,
  openPositions: 0, ready: false, missing: [],
};
const report = (r: Partial<TargetReport>): TargetReport => ({ ...base, ...r });

describe("live pace arithmetic", () => {
  it("is null without a report or for funded accounts", () => {
    expect(livePace(undefined)).toBeNull();
    expect(livePace(report({ targetProfit: null, profitToGo: null }))).toBeNull();
  });

  it("starts a new account at the minimum days and the best-day rule", () => {
    const p = livePace(report({}), { dailyAllowance: 500 })!;
    // 40% of $800 = $320 per day at most → 3 days; minimum days 5 → 5.
    expect(p).toMatchObject({ kind: "pace", toGo: 800, goal: 800, dayCap: 320, fewestDays: 5, reason: "minimum-days", days: 5, perDay: 160, perDayOfDailyAllowance: 32, averageSoFar: null, daysAtAverage: null, raised: false });
  });

  it("uses the real progress: profit so far, days so far and the average pace", () => {
    const p = livePace(report({ profit: 300, profitToGo: 500, tradingDays: 3, bestDay: { day: "2026-11-03", profit: 150 }, bestDayShare: 50, consistencyMet: false, profitForConsistency: 375 }), { dailyAllowance: 500 })!;
    // Best-day goal ($375) is below the target, so the target ($800) stays the goal.
    expect(p).toMatchObject({ goal: 800, raisedByBestDay: false, toGo: 500, daysLeftForMinimum: 2, dayCap: 320, fewestDays: 2, reason: "best-day", perDay: 250, averageSoFar: 100, daysAtAverage: 5 });
  });

  it("raises the goal when a big best day needs more total profit", () => {
    const p = livePace(report({ profit: 700, profitToGo: 100, tradingDays: 5, daysMet: true, bestDay: { day: "2026-11-02", profit: 500 }, bestDayShare: 71.4, consistencyMet: false, profitForConsistency: 1250 }))!;
    expect(p).toMatchObject({ goal: 1250, raisedByBestDay: true, toGo: 550, dayCap: 500, fewestDays: 2, reason: "best-day", perDay: 275 });
  });

  it("spreads over more days on request, never fewer than fit, at most the cap", () => {
    expect(livePace(report({}), { plannedDays: 10 })).toMatchObject({ days: 10, perDay: 80, raised: false });
    expect(livePace(report({}), { plannedDays: 2 })).toMatchObject({ days: 5, perDay: 160, raised: true });
    expect(livePace(report({}), { plannedDays: 9999 })!.days).toBe(MAX_PACE_DAYS);
    expect(livePace(report({}), { plannedDays: Number.NaN })).toMatchObject({ days: 5, raised: false });
  });

  it("only days left, or nothing left", () => {
    expect(livePace(report({ profit: 820, profitToGo: 0, targetMet: true, tradingDays: 3, bestDay: { day: "d", profit: 300 }, bestDayShare: 36.6 }))).toMatchObject({ kind: "days-only", fewestDays: 2, perDay: 0 });
    expect(livePace(report({ profit: 820, profitToGo: 0, targetMet: true, tradingDays: 6, daysMet: true }))).toMatchObject({ kind: "done", fewestDays: 0, days: 0 });
  });

  it("no projection while the average is not positive, and without the best-day rule", () => {
    const p = livePace(report({ profit: -120, profitToGo: 920, tradingDays: 2, consistencyLimit: null }))!;
    expect(p).toMatchObject({ dayCap: null, averageSoFar: -60, daysAtAverage: null, fewestDays: 3, reason: "minimum-days", toGo: 920 });
    expect(livePace(report({ minTradingDays: 0, consistencyLimit: null, profit: 700, profitToGo: 100, tradingDays: 4 }))).toMatchObject({ fewestDays: 1, reason: "one-day", perDay: 100, daysAtAverage: 1 });
  });
});

const EVAL: RuleSet = { startingBalance: 10000, dailyLossPercent: 5, maxLossPercent: 10, profitTargetPercent: 8, minTradingDays: 5, resetHourUtc: 22, consistencyPercent: 40 };

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-04T12:00:00Z")); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("Your pace from here on the live objectives card", () => {
  it("fills in from the engine and follows the chosen number of days", async () => {
    const venue = new LocalVenue(buildSpecs(FOREX_PAIRS, { leverage: 30, commissionPerLotPerSide: 0, maxLots: 50 }), new MemoryStore(), async () => EVAL, { maxQuoteAgeMs: 60_000 });
    const feed = new StaticQuoteFeed(); venue.connect(feed);
    const price = (bid: number) => feed.push({ symbol: "EURUSD", bid, ask: Math.round((bid + 0.0001) * 1e5) / 1e5, time: Date.now() });
    price(1.08);
    await venue.open("a1");
    const opened = await venue.place("a1", { symbol: "EURUSD", side: "buy", type: "market", lots: 0.4, clientId: "c1" });
    price(1.0851); // +$200 closed
    await venue.close("a1", opened.state.positions[0].id);

    render(<MemoryRouter><LiveObjectivesCard
      challenges={[{ challengeId: "ch1", accountReference: "FX-E1", brokerAccountId: "a1", accountSize: 10000, status: "active" }]}
      accounts={[{ accountId: "a1", challengeId: "ch1", platform: "FYNX Trade" }]}
      gateway={new LocalGatewayAdapter(venue)} /></MemoryRouter>);
    const pace = await screen.findByTestId("live-pace");
    expect(within(pace).getByTestId("live-pace-to-go")).toHaveTextContent("$600.00");
    expect(within(pace).getByTestId("live-pace-fewest")).toHaveTextContent("4");
    expect(within(pace).getByTestId("live-pace-per-day")).toHaveTextContent("$150.00");
    expect(within(pace).getByTestId("live-pace-sentence")).toHaveTextContent("$600.00 over 4 trading days is $150.00 a day (30% of your $500.00 daily loss allowance).");
    expect(within(pace).getByTestId("live-pace-average")).toHaveTextContent("So far: +$200.00 per trading day over 1 day. At that pace, about 4 more trading days.");

    fireEvent.change(within(pace).getByLabelText(/Spread it over/), { target: { value: "12" } });
    await waitFor(() => expect(within(pace).getByTestId("live-pace-sentence")).toHaveTextContent("$600.00 over 12 trading days is $50.00 a day"));
    expect(within(pace).getByRole("link", { name: /Plan the risk per trade/ }).getAttribute("href")).toBe("/rules?size=10000&days=12#risk-planner");

    fireEvent.change(within(pace).getByLabelText(/Spread it over/), { target: { value: "1" } });
    await waitFor(() => expect(within(pace).getByTestId("live-pace-raised")).toHaveTextContent("Raised to 4 trading days"));
  });

  it("is not shown for funded accounts", async () => {
    const venue = new LocalVenue(buildSpecs(FOREX_PAIRS, { leverage: 30, commissionPerLotPerSide: 0, maxLots: 50 }), new MemoryStore(), async () => ({ ...EVAL, profitTargetPercent: null, minTradingDays: 0, consistencyPercent: null }), { maxQuoteAgeMs: 60_000 });
    await venue.open("f1");
    render(<MemoryRouter><LiveObjectivesCard
      challenges={[{ challengeId: "ch2", brokerAccountId: "f1", accountSize: 10000, status: "funded" }]}
      accounts={[{ accountId: "f1", challengeId: "ch2", platform: "FYNX Trade" }]}
      gateway={new LocalGatewayAdapter(venue)} /></MemoryRouter>);
    await screen.findByTestId("live-objectives-headline");
    expect(screen.queryByTestId("live-pace")).toBeNull();
  });
});


describe("pace line in the terminal's target progress", () => {
  it("shows the steady pace from the real progress, or that only days are left", () => {
    const { unmount } = render(<TargetProgress report={report({ profit: 200, profitToGo: 600, tradingDays: 1 })} />);
    expect(screen.getByTestId("target-progress")).toHaveTextContent("Pace from here$150.00 a day over 4 trading days");
    unmount();
    render(<TargetProgress report={report({ profit: 820, profitToGo: 0, targetMet: true, tradingDays: 3 })} />);
    expect(screen.getByTestId("target-progress")).toHaveTextContent("Profit in place: only trading days left");
  });
  it("no pace line for funded accounts", () => {
    render(<TargetProgress report={report({ targetProfit: null, profitToGo: null })} />);
    expect(screen.getByTestId("target-progress")).not.toHaveTextContent("Pace from here");
  });
});
