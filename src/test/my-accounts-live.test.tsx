import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalVenue, MemoryStore, StaticQuoteFeed, buildSpecs } from "@/engine/venue";
import { DisconnectedGateway, LocalGatewayAdapter, type TradingGateway } from "@/engine/gateway";
import type { RuleSet } from "@/engine/types";
import { FOREX_PAIRS } from "@/trade-access/instruments";
import { MAX_LIVE_ACCOUNTS, liveListRow, liveListTotals } from "@/lib/liveAccountList";

const mocks = vi.hoisted(() => ({ challenges: [] as unknown[], accounts: [] as unknown[] }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { userId: "u1" } }) }));
vi.mock("@/services/database", () => ({ dataService: { getChallenges: async () => mocks.challenges, getAccounts: async () => mocks.accounts } }));
import MyAccounts from "@/pages/dashboard/MyAccounts";

const EVAL: RuleSet = { startingBalance: 10000, dailyLossPercent: 5, maxLossPercent: 10, profitTargetPercent: 8, minTradingDays: 5, resetHourUtc: 22, consistencyPercent: 40 };

async function setup() {
  const venue = new LocalVenue(buildSpecs(FOREX_PAIRS, { leverage: 30, commissionPerLotPerSide: 0, maxLots: 50 }), new MemoryStore(), async () => EVAL, { maxQuoteAgeMs: 60_000 });
  const feed = new StaticQuoteFeed(); venue.connect(feed);
  const price = (bid: number) => feed.push({ symbol: "EURUSD", bid, ask: Math.round((bid + 0.0001) * 1e5) / 1e5, time: Date.now() });
  price(1.08);
  return { venue, price };
}
const C = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
  challengeId: id, userId: "u1", orderId: "o", name: "$10K Challenge", phase: "2-phase", accountSize: 10000, style: "standard", status, startDate: "2026-11-01T00:00:00Z",
  accountReference: `FX-${id.toUpperCase()}`, brokerAccountId: `b-${id}`, ...extra,
});
const A = (id: string, platform = "FYNX Trade") => ({ accountId: `acc-${id}`, challengeId: id, login: `b-${id}`, platform });

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-04T12:00:00Z")); });
afterEach(() => { cleanup(); vi.useRealTimers(); mocks.challenges = []; mocks.accounts = []; });

describe("live account rows and totals", () => {
  it("reads balance, equity, open P/L and the nearer limit from one snapshot", async () => {
    const { venue, price } = await setup();
    await venue.open("a");
    await venue.place("a", { symbol: "EURUSD", side: "buy", type: "market", lots: 1, clientId: "c1" });
    price(1.0761); // 40 pips down from the 1.0801 ask: -$400 open
    const r = liveListRow(await venue.snapshot("a"), 10000);
    expect(r).toMatchObject({ balance: 10000, equity: 9600, openProfit: -400, openTrades: 1, pending: 0, sinceStart: 0 });
    expect(r.closer).toMatchObject({ limit: "daily", left: 100, usedPercent: 80 });
    expect(r.tone).toBe("warn");
  });

  it("never totals partial figures", async () => {
    const { venue } = await setup();
    await venue.open("a"); await venue.open("b");
    const a = liveListRow(await venue.snapshot("a"), 10000);
    expect(a).toMatchObject({ openProfit: 0, openTrades: 0, tone: "neutral" });
    const unknown = { ...a, equity: null, openProfit: null };
    expect(liveListTotals([a, a])).toMatchObject({ accounts: 2, balance: 20000, equity: 20000, openProfit: 0, openTrades: 0, attention: 0 });
    expect(liveListTotals([a, unknown])).toMatchObject({ balance: 20000, equity: null, openProfit: null });
    expect(liveListRow(await venue.snapshot("b"), null).sinceStart).toBeNull();
  });
});

describe("My Accounts live figures", () => {
  it("says honestly that the engine is not connected and shows no figures", async () => {
    mocks.challenges = [C("f1", "funded"), C("m1", "active")]; mocks.accounts = [A("f1"), A("m1", "MT5")];
    render(<MemoryRouter><MyAccounts gateway={new DisconnectedGateway()} /></MemoryRouter>);
    expect(await screen.findByTestId("live-accounts-off")).toHaveTextContent("You have 1 FYNX Trade account. The trading engine is not connected yet");
    expect(screen.getByTestId("live-accounts-engine")).toHaveTextContent("Engine not connected");
    expect(screen.queryByTestId("account-live")).toBeNull();
  });

  it("shows no live section without a FYNX Trade account and makes no engine calls", async () => {
    const gw = new DisconnectedGateway(); const spy = vi.spyOn(gw, "status");
    mocks.challenges = [C("m1", "active"), C("x1", "failed")]; mocks.accounts = [A("m1", "MT5"), A("x1")];
    render(<MemoryRouter><MyAccounts gateway={gw} /></MemoryRouter>);
    await screen.findAllByTestId("account-card");
    expect(screen.queryByTestId("live-accounts")).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it("fills each FYNX Trade card and the totals from the engine", async () => {
    const { venue, price } = await setup();
    await venue.open("acc-e1"); await venue.open("acc-f1");
    await venue.place("acc-e1", { symbol: "EURUSD", side: "buy", type: "market", lots: 1, clientId: "c1" });
    price(1.0761);
    mocks.challenges = [C("e1", "active"), C("f1", "funded"), C("m1", "active"), C("x1", "failed")];
    mocks.accounts = [A("e1"), A("f1"), A("m1", "MT5"), A("x1")];
    render(<MemoryRouter><MyAccounts gateway={new LocalGatewayAdapter(venue)} /></MemoryRouter>);
    const totals = await screen.findByTestId("live-accounts-totals");
    await waitFor(() => expect(totals).toHaveTextContent("Equity$19,600.00"));
    expect(totals).toHaveTextContent("Balance$20,000.00");
    expect(totals).toHaveTextContent("Open profit/loss-$400.00");
    expect(totals).toHaveTextContent("Open trades1");
    expect(screen.getByTestId("live-accounts-attention")).toHaveTextContent("Check this account: FX-E1");

    const cards = screen.getAllByTestId("account-card");
    const byRef = (ref: string) => cards.find(c => c.textContent?.includes(ref))!;
    const evalLine = within(byRef("FX-E1")).getByTestId("account-live");
    expect(evalLine).toHaveAttribute("data-tone", "warn");
    expect(evalLine).toHaveTextContent("Equity$9,600.00");
    expect(evalLine).toHaveTextContent("$100.00 left before the daily loss limit (80% of it used)");
    expect(within(byRef("FX-F1")).getByTestId("account-live")).toHaveTextContent("Trades0 open");
    // Other platforms and ended accounts are not read live.
    expect(within(byRef("FX-M1")).queryByTestId("account-live")).toBeNull();
    expect(within(byRef("FX-X1")).queryByTestId("account-live")).toBeNull();
  });

  it("reads at most the limit and keeps the last figures when a refresh fails", async () => {
    const { venue } = await setup();
    const n = MAX_LIVE_ACCOUNTS + 2;
    const ids = Array.from({ length: n }, (_, i) => `f${i}`);
    for (const id of ids) await venue.open(`acc-${id}`);
    const local = new LocalGatewayAdapter(venue);
    const asked: string[] = [];
    const gw = Object.assign(Object.create(local), { snapshot: (id: string) => { asked.push(id); return id === "acc-f0" ? Promise.reject(new Error("Server busy")) : local.snapshot(id); } }) as TradingGateway;
    mocks.challenges = ids.map(id => C(id, "funded")); mocks.accounts = ids.map(id => A(id));
    render(<MemoryRouter><MyAccounts gateway={gw} /></MemoryRouter>);
    const section = await screen.findByTestId("live-accounts");
    await waitFor(() => expect(asked.length).toBe(MAX_LIVE_ACCOUNTS));
    expect(new Set(asked).size).toBe(MAX_LIVE_ACCOUNTS);
    await waitFor(() => expect(section).toHaveTextContent("2 more not read live here"));
    expect(await screen.findByText(/Live figures could not be loaded: Server busy/)).toBeInTheDocument();
  });
});
