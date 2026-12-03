import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Quote, RuleSet } from "@/engine/types";
import { buildSpecs, LocalVenue, MemoryStore, StaticQuoteFeed } from "@/engine/venue";
import { HttpGateway, LocalGatewayAdapter } from "@/engine/gateway";
import { handleEngineRequest, type HostOptions } from "@/engine/host";
import { DayRangeBook, dayChange, marketDayStart, MAX_FINAL_AGE_MS, nextMarketDayStart, parseDayRanges, withLivePrice, type DayRange } from "@/engine/day-range";
import { dayHeading, pairDay, percentLabel, pipsLabel, daySentence, tradingDayName } from "@/trade-access/day-range";
import { FOREX_PAIRS } from "@/trade-access/instruments";

const mocks = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { userId: "u1" }, signOut: vi.fn(async () => {}) }) }));
vi.mock("@/services/funded-access", () => ({ fundedAccessCall: mocks.call }));
vi.mock("@/components/ThemeToggle", () => ({ default: () => null }));
vi.mock("@/trade-access/TvWidget", () => ({ default: ({ title }: { title: string }) => <div data-testid="tv-widget">{title}</div>, readLiveConsent: () => false, saveLiveConsent: () => {} }));
import TradeAccess from "@/trade-access/TradeAccess";

const T = (iso: string) => Date.parse(iso);
const NOW = T("2026-11-04T10:00:00Z"); // Wednesday, US winter time: the day began 2026-11-03 22:00 UTC
const q = (symbol: string, bid: number, time: number, spread = 0.0002): Quote => ({ symbol, bid, ask: +(bid + spread).toFixed(6), time });
const EURUSD = FOREX_PAIRS.find(p => p.symbol === "EURUSD")!;
const rules: RuleSet = { startingBalance: 10000, dailyLossPercent: 5, maxLossPercent: 10, profitTargetPercent: 8, minTradingDays: 1, resetHourUtc: 22 };
const specs = buildSpecs(FOREX_PAIRS, { leverage: 30, commissionPerLotPerSide: 3.5, maxLots: 50 });

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("market day: 17:00 New York", () => {
  it("starts at 22:00 UTC in US winter and 21:00 UTC in US summer", () => {
    expect(marketDayStart(NOW)).toBe(T("2026-11-03T22:00:00Z"));
    expect(marketDayStart(T("2026-11-03T21:59:59Z"))).toBe(T("2026-11-02T22:00:00Z"));
    expect(marketDayStart(T("2026-11-03T22:00:00Z"))).toBe(T("2026-11-03T22:00:00Z"));
    expect(marketDayStart(T("2026-07-15T10:00:00Z"))).toBe(T("2026-07-14T21:00:00Z"));
    expect(marketDayStart(T("2026-07-14T20:59:00Z"))).toBe(T("2026-07-13T21:00:00Z"));
  });

  it("handles the daylight-saving weekends (23- and 25-hour days)", () => {
    // Spring forward on Sunday 2026-03-08.
    expect(nextMarketDayStart(T("2026-03-07T22:00:00Z"))).toBe(T("2026-03-08T21:00:00Z"));
    expect(marketDayStart(T("2026-03-08T20:30:00Z"))).toBe(T("2026-03-07T22:00:00Z"));
    expect(marketDayStart(T("2026-03-08T21:30:00Z"))).toBe(T("2026-03-08T21:00:00Z"));
    // Fall back on Sunday 2026-11-01.
    expect(nextMarketDayStart(T("2026-10-31T21:00:00Z"))).toBe(T("2026-11-01T22:00:00Z"));
    expect(marketDayStart(T("2026-11-01T21:30:00Z"))).toBe(T("2026-10-31T21:00:00Z"));
    expect(nextMarketDayStart(T("2026-11-03T22:00:00Z"))).toBe(T("2026-11-04T22:00:00Z"));
  });
});

describe("DayRangeBook", () => {
  it("tracks open, high, low and last bid; a new day takes yesterday's last bid as the reference", () => {
    const book = new DayRangeBook(T("2026-11-03T12:00:00Z"));
    book.update(q("EURUSD", 1.0790, T("2026-11-03T15:00:00Z")));
    book.update(q("EURUSD", 1.0800, T("2026-11-03T21:00:00Z"))); // yesterday's close
    book.update(q("EURUSD", 1.0810, T("2026-11-03T22:00:05Z")));
    book.update(q("EURUSD", 1.0850, T("2026-11-04T03:00:00Z")));
    book.update(q("EURUSD", 1.0790, T("2026-11-04T07:00:00Z")));
    book.update(q("EURUSD", 1.0832, T("2026-11-04T09:59:00Z")));
    const r = book.ranges(NOW).EURUSD;
    expect(r).toEqual({ dayStart: T("2026-11-03T22:00:00Z"), open: 1.081, high: 1.085, low: 1.079, last: 1.0832, highAt: T("2026-11-04T03:00:00Z"), lowAt: T("2026-11-04T07:00:00Z"), since: T("2026-11-03T22:00:05Z"), complete: true, prevClose: 1.08 });
    const c = dayChange(r, r.last)!;
    expect(c.change).toBeCloseTo(0.0032, 10);
    expect(c.percent).toBeCloseTo(0.2963, 3);
  });

  it("is honest about what the server did not see", () => {
    // Started mid-day: range only since then, and no change without yesterday's close.
    const book = new DayRangeBook(T("2026-11-04T06:00:00Z"));
    book.update(q("GBPUSD", 1.27, T("2026-11-04T06:00:01Z")));
    const r = book.ranges(NOW).GBPUSD;
    expect(r.complete).toBe(false);
    expect(r.prevClose).toBeUndefined();
    expect(dayChange(r, 1.28)).toBeNull();
    // Yesterday's range is never shown as today's.
    expect(book.ranges(T("2026-11-05T10:00:00Z"))).toEqual({});
  });

  it("ignores prices from an earlier day, bad prices, and other symbols when asked for some", () => {
    const book = new DayRangeBook(0);
    book.update(q("EURUSD", 1.08, NOW));
    book.update(q("EURUSD", 1.20, T("2026-11-03T12:00:00Z"))); // older day: ignored
    book.update({ symbol: "EURUSD", bid: Number.NaN, ask: 1, time: NOW });
    book.update({ symbol: "EURUSD", bid: 0, ask: 1, time: NOW });
    book.update(q("USDJPY", 150.1, NOW, 0.02));
    const all = book.ranges(NOW);
    expect(all.EURUSD).toMatchObject({ open: 1.08, high: 1.08, low: 1.08, last: 1.08 });
    expect(Object.keys(book.ranges(NOW, ["USDJPY"]))).toEqual(["USDJPY"]);
    // A late, out-of-order price inside the day widens the range but does not become "last".
    book.update(q("EURUSD", 1.07, NOW - 60_000));
    expect(book.ranges(NOW).EURUSD).toMatchObject({ low: 1.07, last: 1.08 });
  });
});

describe("live price on top of the server's range", () => {
  const base: DayRange = { dayStart: T("2026-11-03T22:00:00Z"), open: 1.081, high: 1.085, low: 1.079, last: 1.0832, highAt: T("2026-11-04T03:00:00Z"), lowAt: T("2026-11-04T07:00:00Z"), since: T("2026-11-03T22:00:05Z"), complete: true, prevClose: 1.08 };
  it("extends the high/low with a newer price and drops the range once the next day begins", () => {
    expect(withLivePrice(base, { bid: 1.0861, time: NOW })).toMatchObject({ high: 1.0861, last: 1.0861, highAt: NOW });
    expect(withLivePrice(base, { bid: 1.0780, time: NOW })).toMatchObject({ low: 1.078, last: 1.078 });
    expect(withLivePrice(base, undefined)).toBe(base);
    expect(withLivePrice(base, { bid: 1.2, time: T("2026-11-04T22:00:00Z") })).toBeNull();
  });

  it("pairDay turns it into the terminal's figures", () => {
    const d = pairDay({ connected: true, priceFeed: true, execution: true, message: "", dayRanges: { EURUSD: base } }, EURUSD, { bid: 1.0832, time: NOW })!;
    expect(d).toMatchObject({ low: 1.079, high: 1.085, complete: true, prevClose: 1.08, rangePips: 60 });
    expect(d.position).toBeCloseTo(0.7, 5);
    expect(d.change).toMatchObject({ pips: 32 });
    expect(percentLabel(d.change!.percent)).toBe("+0.30%");
    expect(pipsLabel(-3)).toBe("−3.0 pips");
    expect(percentLabel(0.001)).toBe("0.00%");
    expect(daySentence(EURUSD, d, true)).toContain("since the market day began at 22:00 UTC (17:00 New York)");
    expect(daySentence(EURUSD, d, true)).toContain("yesterday's last bid, 1.08000");
    expect(pairDay({ connected: true, priceFeed: true, execution: true, message: "" }, EURUSD, { bid: 1.08, time: NOW })).toBeNull();
  });

  it("parseDayRanges keeps only well-formed ranges", () => {
    const bad = [
      { ...base, low: 1.09 }, // low above high
      { ...base, last: 1.2 }, // last outside the range
      { ...base, complete: "yes" },
      { ...base, since: base.dayStart - 1 },
      { ...base, prevClose: -1 },
      { ...base, open: Number.POSITIVE_INFINITY },
    ];
    expect(parseDayRanges({ EURUSD: base, ...Object.fromEntries(bad.map((b, i) => [`BAD${String(i).padStart(3, "0")}`, b])), eurusd: base })).toEqual({ EURUSD: base });
    expect(parseDayRanges(bad.map((b, i) => [i, b]))).toBeUndefined();
    expect(parseDayRanges(null)).toBeUndefined();
    const { prevClose: _p, ...noRef } = base;
    expect(parseDayRanges({ EURUSD: noRef })).toEqual({ EURUSD: noRef });
  });
});

describe("venue, HTTP contract and gateways", () => {
  it("/v1/status carries the day ranges (spread markup included) and HttpGateway reads them", async () => {
    let now = T("2026-11-03T20:00:00Z");
    const venue = new LocalVenue(buildSpecs(FOREX_PAIRS, { leverage: 30, commissionPerLotPerSide: 3.5, maxLots: 50, spread: { EURUSD: { markupPips: 1, minSpreadPips: 0 } } }), new MemoryStore(), async () => rules, { maxQuoteAgeMs: 60_000 }, () => now);
    const feed = new StaticQuoteFeed(); venue.connect(feed);
    feed.push(q("EURUSD", 1.0800, T("2026-11-03T21:00:00Z")));
    now = NOW;
    feed.push(q("EURUSD", 1.0830, NOW - 1000));
    const r = venue.dayRanges().EURUSD;
    expect(r.last).toBe(venue.quotes.EURUSD!.bid); // same bid as fills and the terminal
    expect(r.complete).toBe(true);
    expect(r.last).not.toBe(1.083); // the markup moved the bid
    expect(r.prevClose! - r.last).toBeCloseTo(1.08 - 1.083, 10); // yesterday's marked-up bid as the reference
    const opts: HostOptions = { venue, verifyToken: async t => (t === "good" ? "u1" : null), canAccess: async () => true, tradingEnabled: async () => false, status: () => ({ priceFeed: true, execution: true, message: "ok" }) };
    const res = await handleEngineRequest({ method: "GET", path: "/v1/status", headers: { authorization: "Bearer good" } }, opts);
    expect((res.body as { dayRanges: unknown }).dayRanges).toEqual(venue.dayRanges());
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      const out = await handleEngineRequest({ method: init?.method ?? "GET", path: new URL(url).pathname, headers: (init?.headers ?? {}) as Record<string, string> }, opts);
      return new Response(JSON.stringify(out.body), { status: out.status });
    });
    const st = await new HttpGateway("https://api.example.com", async () => "good", fetcher).status();
    expect(st.dayRanges).toEqual(venue.dayRanges());
    expect((await new LocalGatewayAdapter(venue).status()).dayRanges).toEqual(venue.dayRanges());
  });

  it("an older server without dayRanges, and a venue without prices, report none", async () => {
    const venue = new LocalVenue(specs, new MemoryStore(), async () => rules, { maxQuoteAgeMs: 60_000 }, () => NOW);
    expect(venue.dayRanges()).toEqual({});
    expect((await new LocalGatewayAdapter(venue).status()).dayRanges).toBeUndefined();
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ priceFeed: true, execution: true, message: "ok" }), { status: 200 }));
    expect((await new HttpGateway("https://api.example.com", async () => "good", fetcher).status()).dayRanges).toBeUndefined();
  });
});

describe("terminal: today's range and change", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW); });

  const account = {
    accountId: "acc-1234567890", challengeId: "ch-1", orderId: "o1", platform: "FYNX Trade", status: "active", activationStatus: "active",
    currentPhase: 1, startingBalance: 10000, balance: 10000, equity: 10000, tradingEnabled: true, tradingHoldReason: "",
    rules: { profit_target_percent: "8", daily_loss_percent: "5", max_loss_percent: "10", min_trading_days: 1 },
  };

  it("shows low, high and change in the price bar and Market Watch, and the high moves with the live stream", async () => {
    let now = T("2026-11-03T20:00:00Z");
    const venue = new LocalVenue(specs, new MemoryStore(), async () => rules, { maxQuoteAgeMs: 600_000 }, () => now);
    const feed = new StaticQuoteFeed(); venue.connect(feed);
    feed.push(q("EURUSD", 1.0800, T("2026-11-03T21:00:00Z")));
    now = NOW;
    [q("EURUSD", 1.0810, T("2026-11-03T22:00:05Z")), q("EURUSD", 1.0850, T("2026-11-04T03:00:00Z")), q("EURUSD", 1.0790, T("2026-11-04T07:00:00Z")), q("EURUSD", 1.0832, NOW - 1000)].forEach(x => feed.push(x));
    mocks.call.mockReset().mockImplementation(async (_n: string, d: { action: string }) => d.action === "list" ? { accounts: [account] } : account);
    await venue.open(account.accountId);
    render(<MemoryRouter initialEntries={["/trade/access"]}><Routes><Route path="/trade/access" element={<TradeAccess gateway={new LocalGatewayAdapter(venue)} />} /></Routes></MemoryRouter>);
    const strip = await screen.findByTestId("day-range");
    expect(strip).toHaveAttribute("data-complete", "true");
    expect(within(strip).getByTestId("day-change")).toHaveTextContent("+32.0 pips · +0.30%");
    expect(within(strip).getByText("1.07900")).toBeInTheDocument();
    expect(within(strip).getByText("1.08500")).toBeInTheDocument();
    expect(await screen.findByTestId("watch-change-EURUSD")).toHaveTextContent("+0.30%");
    await waitFor(() => expect(screen.getByTestId("quote-stream")).toHaveAttribute("data-state", "live"));
    act(() => { feed.push(q("EURUSD", 1.0870, NOW + 10)); });
    await waitFor(() => expect(within(screen.getByTestId("day-range")).getByText("1.08700")).toBeInTheDocument());
    expect(within(screen.getByTestId("day-range")).getByTestId("day-change")).toHaveTextContent("+70.0 pips · +0.65%");
  });

  it("after a mid-day start: range marked partial, no change shown, nothing invented", async () => {
    const venue = new LocalVenue(specs, new MemoryStore(), async () => rules, { maxQuoteAgeMs: 600_000 }, () => NOW - 3_600_000);
    const feed = new StaticQuoteFeed(); venue.connect(feed);
    feed.push(q("EURUSD", 1.0832, NOW - 1000));
    mocks.call.mockReset().mockImplementation(async (_n: string, d: { action: string }) => d.action === "list" ? { accounts: [account] } : account);
    await venue.open(account.accountId);
    render(<MemoryRouter initialEntries={["/trade/access"]}><Routes><Route path="/trade/access" element={<TradeAccess gateway={new LocalGatewayAdapter(venue)} />} /></Routes></MemoryRouter>);
    const strip = await screen.findByTestId("day-range");
    expect(strip).toHaveAttribute("data-complete", "false");
    expect(within(strip).getByTestId("day-change-missing")).toBeInTheDocument();
    await screen.findByTestId("watch-price-EURUSD");
    expect(screen.queryByTestId("watch-change-EURUSD")).toBeNull();
  });

  it("without the engine there is no range at all", async () => {
    mocks.call.mockReset().mockImplementation(async (_n: string, d: { action: string }) => d.action === "list" ? { accounts: [account] } : account);
    render(<MemoryRouter initialEntries={["/trade/access"]}><Routes><Route path="/trade/access" element={<TradeAccess />} /></Routes></MemoryRouter>);
    await screen.findByTestId("quote-bar");
    expect(screen.queryByTestId("day-range")).toBeNull();
  });
});

describe("weekend and holidays: the last trading day stays on show", () => {
  // US winter: Friday's market day runs Thu 2026-11-05 22:00 UTC → Fri 2026-11-06 22:00 UTC; the week reopens Sun 2026-11-08 22:00 UTC.
  const FRI_DAY = T("2026-11-05T22:00:00Z"), SAT = T("2026-11-07T12:00:00Z"), SUN_OPEN = T("2026-11-08T22:00:00Z");
  const feedWeek = (push: (x: Quote) => void) => {
    push(q("EURUSD", 1.0800, T("2026-11-05T21:59:00Z"))); // Thursday's close
    push(q("EURUSD", 1.0810, T("2026-11-05T22:00:10Z")));
    push(q("EURUSD", 1.0860, T("2026-11-06T13:30:00Z")));
    push(q("EURUSD", 1.0780, T("2026-11-06T15:00:00Z")));
    push(q("EURUSD", 1.0840, T("2026-11-06T21:59:30Z"))); // Friday's close
  };

  it("DayRangeBook keeps the finished day only while the market is closed, and never for long", () => {
    const book = new DayRangeBook(T("2026-11-05T12:00:00Z"));
    feedWeek(x => book.update(x));
    const r = book.ranges(SAT, undefined, () => true).EURUSD;
    expect(r).toMatchObject({ dayStart: FRI_DAY, high: 1.086, low: 1.078, last: 1.084, prevClose: 1.08, complete: true, final: true });
    expect(book.ranges(SAT)).toEqual({}); // without market hours: nothing old is shown
    expect(book.ranges(SAT, undefined, () => false)).toEqual({}); // market open: never yesterday's range
    expect(book.ranges(FRI_DAY + MAX_FINAL_AGE_MS + 1, undefined, () => true)).toEqual({}); // too old
    // The first price of the new day replaces it, with Friday's close as the reference.
    book.update(q("EURUSD", 1.0850, SUN_OPEN + 5000));
    const fresh = book.ranges(SUN_OPEN + 60_000, undefined, () => false).EURUSD;
    expect(fresh.final).toBeUndefined();
    expect(fresh).toMatchObject({ dayStart: SUN_OPEN, open: 1.085, prevClose: 1.084 });
  });

  it("the venue ignores stray prices while closed, publishes final ranges on /v1/status, and HttpGateway keeps the flag", async () => {
    let now = T("2026-11-05T12:00:00Z");
    const venue = new LocalVenue(specs, new MemoryStore(), async () => rules, { maxQuoteAgeMs: 60_000 }, () => now);
    const feed = new StaticQuoteFeed(); venue.connect(feed);
    feedWeek(x => feed.push(x));
    now = SAT;
    feed.push(q("EURUSD", 1.2000, SAT - 60_000)); // a provider's stray weekend price
    const r = venue.dayRanges().EURUSD;
    expect(r).toMatchObject({ final: true, high: 1.086, last: 1.084, dayStart: FRI_DAY });
    const opts: HostOptions = { venue, verifyToken: async () => "u1", canAccess: async () => true, tradingEnabled: async () => false, status: () => ({ priceFeed: true, execution: true, message: "ok" }) };
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      const out = await handleEngineRequest({ method: init?.method ?? "GET", path: new URL(url).pathname, headers: (init?.headers ?? {}) as Record<string, string> }, opts);
      return new Response(JSON.stringify(out.body), { status: out.status });
    });
    expect((await new HttpGateway("https://api.example.com", async () => "t", fetcher).status()).dayRanges?.EURUSD).toEqual(r);
    // Reopened but no price yet: nothing shown; the first price starts the new day.
    now = SUN_OPEN + 1000;
    expect(venue.dayRanges()).toEqual({});
    feed.push(q("EURUSD", 1.0850, SUN_OPEN + 500));
    expect(venue.dayRanges().EURUSD).toMatchObject({ open: 1.085, prevClose: 1.084 });
    expect(venue.dayRanges().EURUSD.final).toBeUndefined();
  });

  it("live prices never change a finished day; the parser and terminal label it", () => {
    const fin: DayRange = { dayStart: FRI_DAY, open: 1.081, high: 1.086, low: 1.078, last: 1.084, highAt: T("2026-11-06T13:30:00Z"), lowAt: T("2026-11-06T15:00:00Z"), since: T("2026-11-05T22:00:10Z"), complete: true, prevClose: 1.08, final: true };
    expect(withLivePrice(fin, { bid: 1.2, time: SAT })).toBe(fin);
    expect(parseDayRanges({ EURUSD: fin, GBPUSD: { ...fin, final: "yes" } })).toEqual({ EURUSD: fin });
    expect(tradingDayName(FRI_DAY)).toBe("Friday");
    expect(tradingDayName(T("2026-07-16T21:00:00Z"))).toBe("Friday"); // summer: 21:00 UTC start
    const d = pairDay({ connected: true, priceFeed: true, execution: true, message: "", dayRanges: { EURUSD: fin } }, EURUSD, { bid: 1.2, time: SAT })!;
    expect(d).toMatchObject({ final: true, high: 1.086, rangePips: 80 });
    expect(d.change).toMatchObject({ pips: 40 });
    expect(dayHeading(d)).toBe("Last trading day · Friday");
    expect(daySentence(EURUSD, d, true)).toContain("The market is closed.");
    expect(daySentence(EURUSD, d, true)).toContain("last trading day (Friday, the whole day)");
    const { prevClose: _p, ...noRef } = fin;
    expect(daySentence(EURUSD, pairDay({ connected: true, priceFeed: true, execution: true, message: "", dayRanges: { EURUSD: noRef } }, EURUSD, null)!)).toContain("did not see the day before's last price");
  });

  it("terminal on Saturday: 'Last trading day · Friday' with Friday's change", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(SAT);
    let now = T("2026-11-05T12:00:00Z");
    const venue = new LocalVenue(specs, new MemoryStore(), async () => rules, { maxQuoteAgeMs: 600_000 }, () => now);
    const feed = new StaticQuoteFeed(); venue.connect(feed);
    feedWeek(x => feed.push(x));
    now = SAT;
    const account = { accountId: "acc-1234567890", challengeId: "ch-1", orderId: "o1", platform: "FYNX Trade", status: "active", activationStatus: "active", currentPhase: 1, startingBalance: 10000, balance: 10000, equity: 10000, tradingEnabled: true, tradingHoldReason: "", rules: { profit_target_percent: "8", daily_loss_percent: "5", max_loss_percent: "10", min_trading_days: 1 } };
    mocks.call.mockReset().mockImplementation(async (_n: string, d: { action: string }) => d.action === "list" ? { accounts: [account] } : account);
    await venue.open(account.accountId);
    render(<MemoryRouter initialEntries={["/trade/access"]}><Routes><Route path="/trade/access" element={<TradeAccess gateway={new LocalGatewayAdapter(venue)} />} /></Routes></MemoryRouter>);
    const strip = await screen.findByTestId("day-range");
    expect(strip).toHaveAttribute("data-final", "true");
    expect(within(strip).getByTestId("day-heading")).toHaveTextContent("Last trading day · Friday · range 80.0 pips");
    expect(within(strip).getByTestId("day-change")).toHaveTextContent("+40.0 pips · +0.37%");
    expect(strip.getAttribute("title")).toContain("The market is closed.");
    expect(await screen.findByTestId("watch-change-EURUSD")).toHaveAttribute("title", expect.stringContaining("Market closed"));
  });
});
