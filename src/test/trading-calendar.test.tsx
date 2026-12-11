import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import type { Trade } from "@/lib/tradingData";
import { buildCalendarMonth, compactMoney, monthTitle, shiftMonth, tradedMonths, tradesOnTradingDay, tradingCalendar, tradingDate } from "@/lib/tradingCalendar";
import { pnlByTradingDay } from "@/lib/tradeTiming";
import TradingCalendarCard from "@/components/analytics/TradingCalendarCard";

afterEach(cleanup);

let n = 0;
const trade = (closeTime: string, pnl: number, over: Partial<Trade> = {}): Trade => ({
  id: `t${n++}`, accountId: "a", challengeId: "c", symbol: "EURUSD", type: "Buy", openTime: closeTime, closeTime,
  lots: 0.5, pnl, pips: 0, duration: "1h", riskPercent: null, rr: null, session: "London", result: pnl > 0 ? "Win" : pnl < 0 ? "Loss" : "Breakeven", ...over,
});

describe("trading calendar maths", () => {
  it("places a trade on the 22:00 UTC trading day, shown on the next calendar date after the reset", () => {
    expect(tradingDate(Date.parse("2026-12-01T21:59:59Z"))).toBe("2026-12-01");
    expect(tradingDate(Date.parse("2026-12-01T22:00:00Z"))).toBe("2026-12-02");
    expect(tradingDate(Date.parse("2026-12-31T23:00:00Z"))).toBe("2027-01-01");
  });

  it("builds Monday-first weeks with day results, week totals and the month summary", () => {
    const trades = [
      trade("2026-12-01T10:00:00Z", 120), trade("2026-12-01T15:00:00Z", -20), // Tue 1 Dec: +100 from 2
      trade("2026-12-03T09:00:00Z", -250.5),                                   // Thu 3 Dec
      trade("2026-12-07T23:30:00Z", 300),                                      // after the reset: Tue 8 Dec
      trade("2026-11-30T12:00:00Z", 999),                                      // November: not in December's summary
    ];
    const days = pnlByTradingDay(trades);
    const cal = buildCalendarMonth(days, "2026-12");
    expect(cal.weeks).toHaveLength(5); // 30 Nov – 3 Jan
    expect(cal.weeks[0].cells[0]).toMatchObject({ date: "2026-11-30", inMonth: false, day: null }); // other month never shows a result
    expect(cal.weeks[0].cells[1].day).toMatchObject({ date: "2026-12-01", pnl: 100, count: 2 });
    expect(cal.weeks[0]).toMatchObject({ pnl: -150.5, trades: 3, tradingDays: 2 });
    expect(cal.weeks[1].cells[1].day?.pnl).toBe(300);
    expect(cal.weeks[4].cells[6]).toMatchObject({ date: "2027-01-03", inMonth: false });
    expect(cal.summary).toMatchObject({ net: 149.5, trades: 4, tradingDays: 3, greenDays: 2, redDays: 1, flatDays: 0, greenShare: 66.7 });
    expect(cal.summary.best?.date).toBe("2026-12-08");
    expect(cal.summary.worst?.date).toBe("2026-12-03");
  });

  it("lists every month between the first and last trade, and handles a month with no trades", () => {
    const days = pnlByTradingDay([trade("2026-10-05T10:00:00Z", 10), trade("2027-01-05T10:00:00Z", -10)]);
    expect(tradedMonths(days)).toEqual(["2026-10", "2026-11", "2026-12", "2027-01"]);
    expect(tradedMonths([])).toEqual([]);
    const empty = buildCalendarMonth(days, "2026-11");
    expect(empty.summary).toMatchObject({ net: 0, trades: 0, tradingDays: 0, best: null, worst: null, greenShare: null });
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
    expect(shiftMonth("2026-01", -1)).toBe("2025-12");
    expect(monthTitle("2026-12")).toBe("December 2026");
    expect(buildCalendarMonth(days, "nonsense").weeks).toEqual([]);
  });

  it("lists a day's trades in closing order and writes short amounts for small cells", () => {
    const list = [trade("2026-12-02T09:00:00Z", 5, { id: "late" }), trade("2026-12-01T22:30:00Z", 7, { id: "early" }), trade("2026-12-01T21:00:00Z", 1, { id: "prev" }), trade("bad", 3)];
    expect(tradesOnTradingDay(list, "2026-12-02").map(t => t.id)).toEqual(["early", "late"]);
    expect(tradingCalendar(list).days.map(d => d.date)).toEqual(["2026-12-01", "2026-12-02"]);
    expect([compactMoney(8.5), compactMoney(85.4), compactMoney(-1234), compactMoney(12500), compactMoney(2_000_000), compactMoney(0)])
      .toEqual(["+$8.50", "+$85", "-$1.2k", "+$12.5k", "+$2m", "$0.00"]);
  });
});

describe("Trading calendar card", () => {
  const renderCard = (trades: Trade[]) => render(<MemoryRouter><TradingCalendarCard trades={trades} zone="utc" /></MemoryRouter>);

  it("is honest with no closed trades", () => {
    renderCard([]);
    expect(screen.getByTestId("calendar-empty")).toHaveTextContent("fills in by itself once closed trades are recorded");
    expect(screen.queryByTestId("calendar-grid")).toBeNull();
  });

  it("opens on the newest month, moves between months and lists a day's trades", async () => {
    renderCard([
      trade("2026-11-10T10:00:00Z", -40, { symbol: "GBPUSD", type: "Sell" }),
      trade("2026-12-01T10:00:00Z", 120, { symbol: "EURUSD", closedBy: "Take profit" }),
      trade("2026-12-01T15:00:00Z", -20, { symbol: "USDJPY" }),
    ]);
    expect(screen.getByTestId("calendar-month")).toHaveTextContent("December 2026");
    expect(screen.getByTestId("calendar-next")).toBeDisabled();
    expect(screen.getByTestId("calendar-summary")).toHaveTextContent("+$100.00");
    const day = screen.getByTestId("calendar-day-2026-12-01");
    expect(day).toHaveAccessibleName("Tuesday, December 1, 2026: +$100.00 from 2 closed trades");
    expect(day).toHaveTextContent("+$100");
    await act(async () => { fireEvent.click(day); });
    const panel = screen.getByTestId("calendar-day-panel");
    expect(panel).toHaveTextContent("+$100.00 · 2 trades");
    expect(panel).toHaveTextContent("Trading day from");
    const rows = within(panel).getAllByTestId("calendar-trade");
    expect(rows.map(r => r.textContent)).toEqual([expect.stringContaining("EURUSD · Buy 0.50"), expect.stringContaining("USDJPY")]);
    expect(rows[0]).toHaveTextContent("Take profit");
    await act(async () => { fireEvent.click(rows[0]); });
    expect(await screen.findByTestId("trade-detail")).toBeInTheDocument();
    await act(async () => { fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }); });

    await act(async () => { fireEvent.click(screen.getByTestId("calendar-prev")); });
    expect(screen.getByTestId("calendar-month")).toHaveTextContent("November 2026");
    expect(screen.queryByTestId("calendar-day-panel")).toBeNull();
    expect(screen.getByTestId("calendar-prev")).toBeDisabled();
    expect(screen.getByTestId("calendar-summary")).toHaveTextContent("-$40.00");
    expect(screen.getByTestId("calendar-day-2026-11-10")).toBeInTheDocument();
  });
});
