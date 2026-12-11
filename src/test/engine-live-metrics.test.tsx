import { act, cleanup, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Quote, QuoteBook, RuleSet } from "@/engine/types";
import { buildSpecs, LocalVenue, MemoryStore, StaticQuoteFeed, tradingConditions } from "@/engine/venue";
import { LocalGatewayAdapter } from "@/engine/gateway";
import { metrics } from "@/engine/core";
import { liveMetrics, livePositionProfit, valuationSpec } from "@/engine/live-metrics";
import { useEngine } from "@/trade-access/useEngine";
import { FOREX_PAIRS } from "@/trade-access/instruments";

const mocks = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { userId: "u1" }, signOut: vi.fn(async () => {}) }) }));
vi.mock("@/services/funded-access", () => ({ fundedAccessCall: mocks.call }));
vi.mock("@/components/ThemeToggle", () => ({ default: () => null }));
vi.mock("@/trade-access/TvWidget", () => ({ default: ({ title }: { title: string }) => <div data-testid="tv-widget">{title}</div>, readLiveConsent: () => false, saveLiveConsent: () => {} }));
import TradeAccess from "@/trade-access/TradeAccess";

const NOW = Date.parse("2026-11-04T10:00:00Z"); // Wednesday, market open
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

const rules: RuleSet = { startingBalance: 10000, dailyLossPercent: 5, maxLossPercent: 10, profitTargetPercent: 8, minTradingDays: 3, resetHourUtc: 22 };
const specs = buildSpecs(FOREX_PAIRS, { leverage: 30, commissionPerLotPerSide: 3.5, maxLots: 50 });
const instruments = Object.fromEntries(Object.entries(specs).map(([k, s]) => [k, tradingConditions(s)]));
const q = (symbol: string, bid: number, time = NOW, spread = 0.0002): Quote => ({ symbol, bid, ask: +(bid + spread).toFixed(6), time });

async function venueWith(positions: { symbol: string; side: "buy" | "sell"; lots: number }[], prices: Quote[]) {
  const venue = new LocalVenue(specs, new MemoryStore(), async () => rules, { maxQuoteAgeMs: 600_000 });
  const feed = new StaticQuoteFeed(); venue.connect(feed);
  prices.forEach(p => feed.push(p));
  await venue.open("acc_1");
  for (const [i, p] of positions.entries()) await venue.place("acc_1", { ...p, type: "market", clientId: `c${i}` });
  return { venue, feed };
}

describe("liveMetrics: same maths as the engine", () => {
  it("equals the server's figures at the server's own prices, and the engine's figures at newer prices", async () => {
    const { venue, feed } = await venueWith([{ symbol: "EURUSD", side: "buy", lots: 0.6 }, { symbol: "USDJPY", side: "sell", lots: 0.4 }, { symbol: "EURGBP", side: "buy", lots: 0.3 }],
      [q("EURUSD", 1.08), q("USDJPY", 150.1, NOW, 0.02), q("EURGBP", 0.855), q("GBPUSD", 1.27)]);
    const before = await venue.snapshot("acc_1");
    // No newer price: server figures unchanged.
    expect(liveMetrics(before, before.quotes, instruments)).toEqual({ metrics: before.metrics, live: false, hold: "no_newer_price" });
    // Newer prices on the stream (also a conversion price: GBPUSD values the EURGBP trade).
    const newer = { ...before.quotes, EURUSD: q("EURUSD", 1.0835, NOW + 5), USDJPY: q("USDJPY", 149.7, NOW + 5, 0.02), GBPUSD: q("GBPUSD", 1.265, NOW + 5) };
    const lm = liveMetrics(before, newer, instruments);
    expect(lm.live).toBe(true);
    [newer.EURUSD, newer.USDJPY, newer.GBPUSD].forEach(x => feed.push(x));
    const after = await venue.snapshot("acc_1");
    expect(lm.metrics).toEqual(after.metrics); // exactly what the engine reports at those prices
    expect(lm.metrics.equity).not.toBe(before.metrics.equity);
  });

  it("keeps the loss floors and profit target from the server and recomputes the room to the limit", async () => {
    const { venue } = await venueWith([{ symbol: "EURUSD", side: "buy", lots: 2 }], [q("EURUSD", 1.08)]);
    const snap = await venue.snapshot("acc_1");
    const lm = liveMetrics(snap, { EURUSD: q("EURUSD", 1.07, NOW + 1) }, instruments);
    expect(lm.metrics.dailyLossFloor).toBe(snap.metrics.dailyLossFloor);
    expect(lm.metrics.maxLossFloor).toBe(snap.metrics.maxLossFloor);
    expect(lm.metrics.profitTargetBalance).toBe(10800);
    expect(lm.metrics.floatingProfit).toBe(-2040); // 2 lots × 100,000 × (1.07 − 1.0802)
    expect(lm.metrics.roomToFloor).toBe(+(lm.metrics.equity - Math.max(snap.metrics.dailyLossFloor, snap.metrics.maxLossFloor)).toFixed(2));
  });

  it("never guesses: missing conditions, a missing price or an incomplete server snapshot keep the server's figures", async () => {
    const { venue } = await venueWith([{ symbol: "EURJPY", side: "buy", lots: 1 }], [q("EURJPY", 162.1, NOW, 0.02), q("USDJPY", 150.1, NOW, 0.02), q("EURUSD", 1.08)]);
    const snap = await venue.snapshot("acc_1");
    const newer: QuoteBook = { ...snap.quotes, EURJPY: q("EURJPY", 162.5, NOW + 1, 0.02) };
    expect(liveMetrics(snap, newer, undefined)).toMatchObject({ live: false, hold: "no_conditions", metrics: snap.metrics });
    const { EURJPY: _e, ...noEurJpy } = instruments;
    expect(liveMetrics(snap, newer, noEurJpy).hold).toBe("no_conditions");
    const { USDJPY: _u, ...noConversion } = newer;
    expect(liveMetrics(snap, noConversion, instruments)).toMatchObject({ live: false, hold: "missing_price" });
    const incomplete = { ...snap, metrics: { ...snap.metrics, unpriced: ["EURJPY"] } };
    expect(liveMetrics(incomplete, newer, instruments)).toMatchObject({ live: false, hold: "server_incomplete", metrics: incomplete.metrics });
    const flat = { ...snap, state: { ...snap.state, positions: [] } };
    expect(liveMetrics(flat, newer, instruments).hold).toBe("no_positions");
  });

  it("an older streamed price never replaces the snapshot's figures", async () => {
    const { venue } = await venueWith([{ symbol: "EURUSD", side: "sell", lots: 1 }], [q("EURUSD", 1.08)]);
    const snap = await venue.snapshot("acc_1");
    expect(liveMetrics(snap, { ...snap.quotes, EURUSD: q("EURUSD", 1.05, NOW - 1000) }, instruments).live).toBe(false);
  });

  it("uses the server's published contract size, not an assumed one", async () => {
    const { venue } = await venueWith([{ symbol: "EURUSD", side: "buy", lots: 1 }], [q("EURUSD", 1.08)]);
    const snap = await venue.snapshot("acc_1");
    const p = snap.state.positions[0];
    const book = { EURUSD: q("EURUSD", 1.0812, NOW + 1) };
    expect(livePositionProfit(p, book, instruments)).toBe(100); // (1.0812 − 1.0802) × 100,000
    const mini = { ...instruments, EURUSD: { ...instruments.EURUSD, contractSize: 10_000 } };
    expect(livePositionProfit(p, book, mini)).toBe(10);
    expect(livePositionProfit(p, book, undefined)).toBeNaN();
    expect(valuationSpec("EURUSD", instruments)).toMatchObject({ base: "EUR", quote: "USD", contractSize: 100_000, leverage: 30 });
    expect(valuationSpec("XAUUSD", instruments)).toBeNull();
    // Margin matches the engine's for the same spec.
    const m = metrics(snap.state, { specs, quotes: book, rules });
    expect(liveMetrics(snap, book, instruments).metrics.margin).toBe(m.margin);
  });
});

describe("terminal: equity moves with the live prices", () => {
  it("useEngine revalues the account figures as streamed prices arrive", async () => {
    const { venue, feed } = await venueWith([{ symbol: "EURUSD", side: "buy", lots: 1 }], [q("EURUSD", 1.08)]);
    const gw = new LocalGatewayAdapter(venue);
    const { result } = renderHook(() => useEngine("acc_1", gw, { pollMs: 60_000, streamQuotes: true }));
    await waitFor(() => expect(result.current.quoteStream).toBe("live"));
    await waitFor(() => expect(result.current.snapshot?.state.positions).toHaveLength(1));
    const start = result.current.snapshot!.metrics.equity;
    act(() => { feed.push(q("EURUSD", 1.0852, Date.now() + 10)); });
    await waitFor(() => expect(result.current.liveFigures).toBe(true));
    expect(result.current.snapshot!.metrics.floatingProfit).toBe(500); // (1.0852 − 1.0802) × 100,000
    expect(result.current.snapshot!.metrics.equity).toBe(+(start + 500 + 20).toFixed(2)); // was −20 at the spread
    expect(result.current.snapshot!.metrics).toEqual((await venue.snapshot("acc_1")).metrics);
  });

  it("without the stream the figures are the server's and not marked live", async () => {
    const { venue } = await venueWith([{ symbol: "EURUSD", side: "buy", lots: 1 }], [q("EURUSD", 1.08)]);
    // One gateway for the whole hook (a new one on every render restarts the status and snapshot loads, which made this test flaky).
    const gw = new LocalGatewayAdapter(venue);
    const { result } = renderHook(() => useEngine("acc_1", gw, { pollMs: 60_000 }));
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    expect(result.current.liveFigures).toBe(false);
  });

  it("the account strip and positions row tick together and are marked live", async () => {
    const { venue, feed } = await venueWith([], [q("EURUSD", 1.08)]);
    const account = {
      accountId: "acc-1234567890", challengeId: "ch-1", orderId: "o1", platform: "FYNX Trade", status: "active", activationStatus: "active",
      currentPhase: 1, startingBalance: 10000, balance: 10000, equity: 10000, tradingEnabled: true, tradingHoldReason: "",
      rules: { profit_target_percent: "8", daily_loss_percent: "5", max_loss_percent: "10", min_trading_days: 1 },
    };
    mocks.call.mockReset().mockImplementation(async (_n: string, d: { action: string }) => d.action === "list" ? { accounts: [account] } : account);
    await venue.open(account.accountId);
    await venue.place(account.accountId, { symbol: "EURUSD", side: "buy", lots: 1, type: "market", clientId: "x1" });
    render(<MemoryRouter initialEntries={["/trade/access"]}><Routes><Route path="/trade/access" element={<TradeAccess gateway={new LocalGatewayAdapter(venue)} />} /></Routes></MemoryRouter>);
    const strip = await screen.findByLabelText("Account summary");
    await waitFor(() => expect(screen.getByTestId("quote-stream")).toHaveAttribute("data-state", "live"));
    expect(strip).toHaveAttribute("data-live", "false");
    act(() => { feed.push(q("EURUSD", 1.0852, Date.now() + 10)); });
    await waitFor(() => expect(strip).toHaveAttribute("data-live", "true"));
    expect(within(strip).getByText("$500.00")).toBeInTheDocument(); // Floating P/L
    expect(within(strip).getAllByTestId("live-figure").length).toBe(6);
    expect(screen.getByTestId("live-figures-note")).toBeInTheDocument();
  });
});
