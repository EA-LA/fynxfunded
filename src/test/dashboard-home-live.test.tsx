import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalVenue, MemoryStore, StaticQuoteFeed, buildSpecs } from "@/engine/venue";
import { DisconnectedGateway, LocalGatewayAdapter } from "@/engine/gateway";
import type { RuleSet } from "@/engine/types";
import { FOREX_PAIRS } from "@/trade-access/instruments";
import { liveSwitcherLabel } from "@/components/LiveAccountsSummary";

const mocks = vi.hoisted(() => ({ challenges: [] as unknown[], accounts: [] as unknown[] }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { userId: "u1" } }) }));
vi.mock("@/services/database", () => ({ dataService: { getChallenges: async () => mocks.challenges, getAccounts: async () => mocks.accounts } }));
import DashboardOverview from "@/pages/dashboard/Overview";

const EVAL: RuleSet = { startingBalance: 10000, dailyLossPercent: 5, maxLossPercent: 10, profitTargetPercent: 8, minTradingDays: 5, resetHourUtc: 22, consistencyPercent: 40 };

async function setup() {
  const venue = new LocalVenue(buildSpecs(FOREX_PAIRS, { leverage: 30, commissionPerLotPerSide: 0, maxLots: 50 }), new MemoryStore(), async () => EVAL, { maxQuoteAgeMs: 60_000 });
  const feed = new StaticQuoteFeed(); venue.connect(feed);
  const price = (bid: number) => feed.push({ symbol: "EURUSD", bid, ask: Math.round((bid + 0.0001) * 1e5) / 1e5, time: Date.now() });
  price(1.08);
  return { venue, price };
}
const C = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
  challengeId: id, userId: "u1", orderId: "o", name: `$10K Challenge ${id}`, phase: "2-phase", accountSize: 10000, style: "standard", status, startDate: "2026-11-01T00:00:00Z",
  accountReference: `FX-${id.toUpperCase()}`, brokerAccountId: `b-${id}`, ...extra,
});
const A = (id: string, platform = "FYNX Trade") => ({ accountId: `acc-${id}`, challengeId: id, login: `b-${id}`, platform, server: "FYNX-Live" });

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-04T12:00:00Z")); });
afterEach(() => { cleanup(); vi.useRealTimers(); mocks.challenges = []; mocks.accounts = []; });

describe("dashboard home live figures", () => {
  it("says honestly that the engine is not connected and shows no figures", async () => {
    mocks.challenges = [C("f1", "funded")]; mocks.accounts = [A("f1")];
    render(<MemoryRouter><DashboardOverview gateway={new DisconnectedGateway()} /></MemoryRouter>);
    const card = await screen.findByTestId("home-live");
    expect(await within(card).findByTestId("home-live-off")).toHaveTextContent("The trading engine is not connected yet");
    expect(within(card).getByTestId("home-live-engine")).toHaveTextContent("Engine not connected");
    expect(within(card).queryByTestId("account-live")).toBeNull();
    expect(within(card).getByRole("link", { name: "Open FYNX Trade" })).toHaveAttribute("href", "/trade/access?account=acc-f1");
    // The shortcut opens this account in the terminal, not just the terminal.
    expect(within(screen.getByTestId("account-tools")).getByRole("link", { name: /FYNX Trade terminal/ })).toHaveAttribute("href", "/trade/access?account=acc-f1");
  });

  it("shows no live card for an account on another platform and makes no engine calls", async () => {
    const gw = new DisconnectedGateway(); const spy = vi.spyOn(gw, "status");
    mocks.challenges = [C("m1", "active")]; mocks.accounts = [A("m1", "MT5")];
    render(<MemoryRouter><DashboardOverview gateway={gw} /></MemoryRouter>);
    await screen.findByTestId("account-tools");
    expect(screen.queryByTestId("home-live")).toBeNull();
    expect(within(screen.getByTestId("account-tools")).getByRole("link", { name: /FYNX Trade terminal/ })).toHaveAttribute("href", "/trade/access");
    expect(spy).not.toHaveBeenCalled();
  });

  it("fills the main card from the engine and marks the account close to a limit in the switcher", async () => {
    const { venue, price } = await setup();
    await venue.open("acc-f1"); await venue.open("acc-e1");
    await venue.place("acc-e1", { symbol: "EURUSD", side: "buy", type: "market", lots: 1, clientId: "c1" });
    price(1.0761); // 40 pips down: -$400 open, 80% of the $500 daily allowance used
    mocks.challenges = [C("e1", "active", { startDate: "2026-11-03T00:00:00Z" }), C("f1", "funded")];
    mocks.accounts = [A("e1"), A("f1")];
    render(<MemoryRouter><DashboardOverview gateway={new LocalGatewayAdapter(venue)} /></MemoryRouter>);

    // Funded first: the main card shows the funded account's live line.
    const card = await screen.findByTestId("home-live");
    await waitFor(() => expect(within(card).getByTestId("account-live")).toHaveTextContent("Equity$10,000.00"));
    expect(within(card).getByTestId("account-live")).toHaveTextContent("Trades0 open");

    const switcher = screen.getByTestId("account-switcher");
    await waitFor(() => expect(within(switcher).getAllByTestId("switcher-live")).toHaveLength(2));
    const tabs = within(switcher).getAllByRole("tab");
    expect(tabs[0]).toHaveTextContent("Equity $10,000.00");
    expect(tabs[1]).toHaveTextContent("Close to a loss limit");

    fireEvent.click(tabs[1]);
    const evalCard = await screen.findByTestId("home-live");
    await waitFor(() => expect(within(evalCard).getByTestId("account-live")).toHaveAttribute("data-tone", "warn"));
    expect(within(evalCard).getByTestId("account-live")).toHaveTextContent("$100.00 left before the daily loss limit (80% of it used)");
    expect(within(evalCard).getByRole("link", { name: "Open FYNX Trade" })).toHaveAttribute("href", "/trade/access?account=acc-e1");
  });
});

describe("switcher label", () => {
  it("is empty without figures and names a reached limit", async () => {
    expect(liveSwitcherLabel(undefined, 10000)).toBeNull();
    const { venue, price } = await setup();
    await venue.open("a");
    await venue.place("a", { symbol: "EURUSD", side: "buy", type: "market", lots: 2, clientId: "c1" });
    price(1.0740); // -$1,220 open: past the $500 daily allowance
    const label = liveSwitcherLabel({ snapshot: await venue.snapshot("a") }, 10000);
    expect(label).toEqual({ text: "Loss limit reached", tone: "bad" });
  });
});
