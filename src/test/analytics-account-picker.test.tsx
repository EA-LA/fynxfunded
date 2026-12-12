import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TradingGateway } from "@/engine/gateway";
import type { Trade } from "@/lib/tradingData";
import type { Challenge } from "@/services/types";
import { analyticsAccounts } from "@/lib/analyticsAccounts";

let n = 0;
const trade = (challengeId: string, accountId: string, closeTime: string, pnl: number): Trade => ({
  id: `t${n++}`, accountId, challengeId, symbol: "EURUSD", type: "Buy", openTime: closeTime, closeTime,
  lots: 0.5, pnl, pips: 0, duration: "1h", riskPercent: null, rr: null, session: "London", result: pnl > 0 ? "Win" : "Loss",
});
const challenge = (challengeId: string, over: Partial<Challenge>): Challenge => ({
  challengeId, userId: "u1", orderId: `o-${challengeId}`, name: "Challenge", phase: "2-phase", accountSize: 10000, style: "standard",
  status: "active", startDate: "2026-11-01T00:00:00Z", ...over,
} as Challenge);

const mocks = vi.hoisted(() => ({
  challenges: [] as Challenge[],
  accounts: [] as Array<Record<string, unknown>>,
  trades: [] as Trade[],
  asked: [] as Array<string | undefined>,
}));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { userId: "u1" } }) }));
vi.mock("@/hooks/use-trading-data", async () => {
  const actual = await import("@/lib/tradingData");
  return {
    useTradingData: (challengeId?: string) => {
      mocks.asked.push(challengeId);
      // The real selection over the same records the hook would read.
      const docs = mocks.challenges.map(c => ({ ...c, id: c.challengeId }));
      const accounts = mocks.accounts.map(a => ({ ...a, id: a.accountId }));
      return { ...actual.selectTradingData(accounts, docs, mocks.trades, challengeId), loading: false, error: "" };
    },
    computeAnalytics: actual.computeAnalytics,
  };
});
vi.mock("@/services/database", () => ({ dataService: { getChallenges: async () => mocks.challenges, getAccounts: async () => mocks.accounts } }));
vi.mock("@/components/LiveEquityHistoryCard", () => ({ default: ({ preferredChallengeId }: { preferredChallengeId?: string }) => <p data-testid="equity-card-account">{preferredChallengeId}</p> }));
vi.mock("recharts", () => ({ ResponsiveContainer: () => null, Area: () => null, AreaChart: () => null, Bar: () => null, BarChart: () => null, Cell: () => null, CartesianGrid: () => null, Tooltip: () => null, XAxis: () => null, YAxis: () => null }));
import Analytics from "@/pages/dashboard/Analytics";

afterEach(() => { cleanup(); mocks.asked = []; });

const offline = { status: async () => ({ connected: false, priceFeed: false, execution: false, message: "Not connected" }), snapshot: vi.fn() } as unknown as TradingGateway;

function Where() {
  const l = useLocation();
  return <p data-testid="where">{l.pathname}{l.search}</p>;
}
const renderAt = (url: string) => render(<MemoryRouter initialEntries={[url]}><Routes><Route path="/dashboard/analytics" element={<><Analytics gateway={offline} /><Where /></>} /></Routes></MemoryRouter>);

function seed() {
  mocks.challenges = [
    challenge("ch-old", { name: "$25K 2-Phase", status: "failed", accountSize: 25000, accountReference: "FX-OLD-25", startDate: "2026-08-01T00:00:00Z" }),
    challenge("ch-funded", { name: "$100K 2-Phase", status: "funded", accountSize: 100000, accountReference: "FX-MAIN-100", brokerAccountId: "mt5-1", startDate: "2026-09-01T00:00:00Z" }),
    challenge("ch-trade", { name: "$50K 1-Phase", status: "active", accountSize: 50000, accountReference: "FT-50", brokerAccountId: "ft-1", startDate: "2026-11-20T00:00:00Z" }),
  ];
  mocks.accounts = [
    { accountId: "mt5-1", challengeId: "ch-funded", platform: "MetaTrader 5", status: "active" },
    { accountId: "ft-1", challengeId: "ch-trade", platform: "FYNX Trade", status: "active" },
  ];
  mocks.trades = [
    trade("ch-funded", "mt5-1", "2026-12-01T10:00:00Z", 200), trade("ch-funded", "mt5-1", "2026-12-02T10:00:00Z", -50),
    trade("ch-trade", "ft-1", "2026-12-03T10:00:00Z", 75),
  ];
}

describe("analytics account list", () => {
  it("puts live accounts first (funded, in evaluation, in review) and ended ones last, with reference, size and stage", () => {
    seed();
    expect(analyticsAccounts(mocks.challenges)).toEqual([
      { id: "ch-funded", label: "FX-MAIN-100 · $100,000 · Funded" },
      { id: "ch-trade", label: "FT-50 · $50,000 · In evaluation" },
      { id: "ch-old", label: "FX-OLD-25 · $25,000 · Ended" },
    ]);
  });
});

describe("dashboard Analytics: choose the account", () => {
  it("analyses the main account by default and switches to another one, keeping it in the address", async () => {
    seed();
    renderAt("/dashboard/analytics");
    const picker = await screen.findByTestId("analytics-account");
    expect(picker).toHaveValue("ch-funded");
    expect(within(picker).getAllByRole("option").map(o => o.textContent)).toEqual(["FX-MAIN-100 · $100,000 · Funded", "FT-50 · $50,000 · In evaluation", "FX-OLD-25 · $25,000 · Ended"]);
    expect(screen.getByText(/showing 2 of 2 closed trades/)).toBeInTheDocument();

    fireEvent.change(picker, { target: { value: "ch-trade" } });
    expect(await screen.findByText(/showing 1 of 1 closed trades/)).toBeInTheDocument();
    expect(screen.getByText(/\$50K 1-Phase/)).toBeInTheDocument();
    expect(screen.getByTestId("where")).toHaveTextContent("/dashboard/analytics?account=ch-trade");
    expect(mocks.asked.at(-1)).toBe("ch-trade");
    // The balance/equity chart starts on the same account.
    expect(screen.getByTestId("equity-card-account")).toHaveTextContent("ch-trade");
  });

  it("opens straight on the account named in the link", async () => {
    seed();
    renderAt("/dashboard/analytics?account=ch-old");
    expect(await screen.findByTestId("analytics-account")).toHaveValue("ch-old");
    expect(screen.getByText(/showing 0 of 0 closed trades/)).toBeInTheDocument();
  });

  it("asks to choose when the link names an account that is not the trader's", async () => {
    seed();
    renderAt("/dashboard/analytics?account=someone-else");
    const picker = await screen.findByTestId("analytics-account");
    expect(picker).toHaveValue("");
    expect(within(picker).getAllByRole("option")[0]).toHaveTextContent("Choose an account");
    expect(screen.getByText(/showing 0 of 0 closed trades/)).toBeInTheDocument();
  });

  it("shows no picker with a single account", async () => {
    seed();
    mocks.challenges = mocks.challenges.slice(1, 2);
    renderAt("/dashboard/analytics");
    expect(await screen.findByText(/showing 2 of 2 closed trades/)).toBeInTheDocument();
    await new Promise(r => setTimeout(r, 10));
    expect(screen.queryByTestId("analytics-account")).toBeNull();
  });
});
