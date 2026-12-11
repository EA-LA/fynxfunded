import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Trade, TradeDetails } from "@/lib/tradingData";
import { classifyStop, stopSummary } from "@/lib/stopManagement";
import StopManagementCard from "@/components/analytics/StopManagementCard";

afterEach(cleanup);

const details = (entry: number, slEntry: number | null, slClose: number | null): TradeDetails => ({
  entryPrice: entry, exitPrice: null, grossProfit: null, commission: null, swap: null, stopLossAtEntry: slEntry, takeProfitAtEntry: null,
  stopLossAtClose: slClose, takeProfitAtClose: null, riskAmount: null, positionId: "p",
});
let n = 0;
const trade = (type: "Buy" | "Sell", pnl: number, d?: TradeDetails, over: Partial<Trade> = {}): Trade => ({
  id: `t${n++}`, accountId: "a", challengeId: "c", symbol: "EURUSD", type, openTime: "2026-11-02T09:00:00.000Z", closeTime: "2026-11-02T10:00:00.000Z",
  lots: 1, pnl, pips: 0, duration: "1h", riskPercent: null, rr: null, session: "London", result: pnl > 0 ? "Win" : pnl < 0 ? "Loss" : "Breakeven", details: d, ...over,
});

describe("stop management", () => {
  it("classifies buy and sell stop moves against the entry", () => {
    expect(classifyStop(trade("Buy", 0, details(1.1, 1.098, 1.098)))).toBe("unchanged");
    expect(classifyStop(trade("Buy", 0, details(1.1, 1.098, 1.1)))).toBe("protected");      // break-even
    expect(classifyStop(trade("Buy", 0, details(1.1, 1.098, 1.101)))).toBe("protected");    // locked profit
    expect(classifyStop(trade("Buy", 0, details(1.1, 1.098, 1.099)))).toBe("tightened");
    expect(classifyStop(trade("Buy", 0, details(1.1, 1.098, 1.097)))).toBe("widened");
    expect(classifyStop(trade("Sell", 0, details(1.1, 1.102, 1.1)))).toBe("protected");
    expect(classifyStop(trade("Sell", 0, details(1.1, 1.102, 1.101)))).toBe("tightened");
    expect(classifyStop(trade("Sell", 0, details(1.1, 1.102, 1.103)))).toBe("widened");
    expect(classifyStop(trade("Buy", 0, details(1.1, null, 1.1)))).toBeNull();
    expect(classifyStop(trade("Buy", 0))).toBeNull();
  });

  it("totals each group and names protected stop exits and widened stops only from 5 counted trades", () => {
    const list = [
      trade("Buy", 0, details(1.1, 1.098, 1.1), { closedBy: "Stop loss" }),
      trade("Sell", 40, details(1.1, 1.102, 1.099), { closedBy: "Stop loss" }),
      trade("Buy", -150, details(1.1, 1.098, 1.096), { closedBy: "Stop loss" }),
      trade("Buy", 120, details(1.1, 1.098, 1.098), { closedBy: "Take profit" }),
      trade("Sell", -60, details(1.1, 1.102, 1.102)),
      trade("Buy", 10), // no stops recorded: not counted
    ];
    const s4 = stopSummary(list.slice(0, 4));
    expect(s4.note).toBeNull();
    const s = stopSummary(list);
    expect(s).toMatchObject({ total: 6, counted: 5, moved: 3, protectedStopExits: 2 });
    expect(s.groups.find(g => g.key === "protected")).toMatchObject({ count: 2, pnl: 40, wins: 1, winRate: 50 });
    expect(s.groups.find(g => g.key === "widened")).toMatchObject({ count: 1, pnl: -150 });
    expect(s.groups.find(g => g.key === "unchanged")).toMatchObject({ count: 2, pnl: 60 });
    expect(s.note).toContain("You moved the stop on 3 of 5 trades (60%).");
    expect(s.note).toContain("2 protected trades then closed at the moved stop");
    expect(s.note).toContain("1 trade was given a wider stop than planned (result -$150.00)");
  });

  it("card is honest when records carry no stops", () => {
    const { unmount } = render(<StopManagementCard trades={[trade("Buy", 10)]} />);
    expect(screen.getByTestId("stop-coverage")).toHaveTextContent("None of these trades recorded the stop loss at entry and at close");
    expect(screen.queryByTestId("stop-group-protected")).not.toBeInTheDocument();
    unmount();
    render(<StopManagementCard trades={[trade("Buy", 0, details(1.1, 1.098, 1.1)), trade("Buy", 5)]} />);
    expect(screen.getByTestId("stop-coverage")).toHaveTextContent("1 of 2 closed trades recorded the stop loss");
    expect(screen.getByTestId("stop-group-protected")).toHaveTextContent("1 · $0.00 · 0% won");
    expect(screen.getByTestId("stop-note")).toHaveTextContent("A reading appears once at least 5 trades recorded both stops.");
  });
});
