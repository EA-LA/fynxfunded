import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalVenue, MemoryStore, StaticQuoteFeed, buildSpecs, type Snapshot } from "@/engine/venue";
import { DisconnectedGateway, LocalGatewayAdapter } from "@/engine/gateway";
import type { RuleSet } from "@/engine/types";
import { FOREX_PAIRS } from "@/trade-access/instruments";
import { liveObjectives } from "@/lib/liveObjectives";
import LiveObjectivesCard, { fynxTradeAccounts } from "@/components/LiveObjectivesCard";

const mocks = vi.hoisted(() => ({ challenges: [] as unknown[], accounts: [] as unknown[] }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { userId: "u1" } }) }));
vi.mock("@/services/database", () => ({ dataService: { getChallenges: async () => mocks.challenges, getAccounts: async () => mocks.accounts } }));
vi.mock("@/hooks/use-trading-data", () => ({ useTradingData: () => ({ hasAccount: true, objectives: null, loading: false, error: "", accountSize: 10000, brokerConnected: false, trades: [] }) }));
import Objectives from "@/pages/dashboard/Objectives";

const EVAL: RuleSet = { startingBalance: 10000, dailyLossPercent: 5, maxLossPercent: 10, profitTargetPercent: 8, minTradingDays: 5, resetHourUtc: 22, consistencyPercent: 40 };
const FUNDED: RuleSet = { ...EVAL, profitTargetPercent: null, minTradingDays: 0, consistencyPercent: null };

async function setup(rules: Record<string, RuleSet>) {
  const venue = new LocalVenue(buildSpecs(FOREX_PAIRS, { leverage: 30, commissionPerLotPerSide: 0, maxLots: 50 }), new MemoryStore(), async id => rules[id] ?? EVAL, { maxQuoteAgeMs: 60_000 });
  const feed = new StaticQuoteFeed(); venue.connect(feed);
  const price = (bid: number) => feed.push({ symbol: "EURUSD", bid, ask: Math.round((bid + 0.0001) * 1e5) / 1e5, time: Date.now() });
  price(1.08);
  return { venue, price };
}
const row = (snap: Snapshot, id: string, start = 10000) => liveObjectives(snap, start).rows.find(r => r.id === id)!;

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-04T12:00:00Z")); });
afterEach(() => { cleanup(); vi.useRealTimers(); mocks.challenges = []; mocks.accounts = []; });

describe("live objectives from the trading engine", () => {
  it("answers every objective for a new evaluation account with one open trade", async () => {
    const { venue } = await setup({});
    await venue.open("a1");
    const snap = await venue.place("a1", { symbol: "EURUSD", side: "buy", type: "market", lots: 0.1, stopLoss: 1.07, clientId: "c1" });
    const v = liveObjectives(snap, 10000);
    expect(v.rows.map(r => r.id)).toEqual(["target", "daily", "maximum", "days", "consistency"]);
    expect(row(snap, "target")).toMatchObject({ state: "progress", value: "$0.00 of $800.00", percent: 0 });
    expect(row(snap, "target").detail).toMatch(/\$800\.00 to go\. Only closed trades count/);
    expect(row(snap, "days")).toMatchObject({ state: "progress", value: "1 of 5", percent: 20 });
    expect(row(snap, "days").detail).toMatch(/4 more trading days needed/);
    // Bought at the ask (1.0801), valued at the bid (1.08): $1 open loss.
    expect(row(snap, "daily")).toMatchObject({ state: "progress", value: "$1.00 used of $500.00" });
    expect(row(snap, "daily").detail).toBe("$499.00 left today before equity reaches $9,500.00, where the account closes.");
    expect(row(snap, "maximum")).toMatchObject({ state: "progress", value: "$1.00 used of $1,000.00" });
    expect(row(snap, "consistency")).toMatchObject({ state: "waiting", value: "Limit 40%" });
    // Loss limits count as met while inside them; target and days not yet; best day not measured.
    expect(v.applicable).toBe(5);
    expect(v.met).toBe(2);
    expect(v.headline).toBe("2 of 5 objectives met.");
    expect(v.missing.length).toBeGreaterThan(0);
  });

  it("shows the best-day rule once there is profit, and when it fits", async () => {
    const { venue, price } = await setup({});
    await venue.open("a1");
    const opened = await venue.place("a1", { symbol: "EURUSD", side: "buy", type: "market", lots: 1, clientId: "c1" });
    price(1.0851);
    const snap = await venue.close("a1", opened.state.positions[0].id);
    expect(row(snap, "target")).toMatchObject({ state: "progress", value: "$500.00 of $800.00", percent: 62.5 });
    const c = row(snap, "consistency");
    expect(c.state).toBe("progress");
    expect(c.value).toBe("100% (limit 40%)");
    expect(c.detail).toBe("Best day $500.00 on 2026-11-03 is too large a share. It fits once total profit reaches $1,250.00.");
    expect(c.percent).toBe(100);
  });

  it("funded accounts have no target or minimum days", async () => {
    const { venue } = await setup({ f1: FUNDED });
    const snap = await venue.open("f1");
    const v = liveObjectives(snap, 10000);
    expect(row(snap, "target")).toMatchObject({ state: "none", value: "No target" });
    expect(row(snap, "days")).toMatchObject({ state: "none" });
    expect(v.applicable).toBe(2);
    expect(row(snap, "consistency")).toMatchObject({ state: "none", value: "No rule" });
  });

  it("warns near a loss limit and shows the limit reached after a breach", async () => {
    const { venue, price } = await setup({});
    await venue.open("a1");
    await venue.place("a1", { symbol: "EURUSD", side: "buy", type: "market", lots: 1, clientId: "c1" });
    price(1.0761); // $400 open loss: 80% of the $500 daily allowance
    let snap = await venue.snapshot("a1");
    expect(row(snap, "daily")).toMatchObject({ state: "close", value: "$400.00 used of $500.00", percent: 80 });
    expect(liveObjectives(snap, 10000)).toMatchObject({ tone: "warn", headline: "2 of 5 objectives met. Careful: a loss limit is close." });

    price(1.0745); // past the daily floor: the engine closes everything
    snap = await venue.snapshot("a1");
    expect(snap.state.status).toBe("breached");
    const v = liveObjectives(snap, 10000);
    expect(row(snap, "daily")).toMatchObject({ state: "broken", value: "Limit reached" });
    expect(row(snap, "maximum").state).not.toBe("broken");
    expect(v).toMatchObject({ tone: "bad", headline: "A loss limit was reached and the account is closed." });
  });

  it("waits instead of guessing while an open trade has no price, and without a target report", async () => {
    const { venue } = await setup({});
    await venue.open("a1");
    const snap = await venue.place("a1", { symbol: "EURUSD", side: "buy", type: "market", lots: 0.1, clientId: "c1" });
    const noPrice: Snapshot = { ...snap, metrics: { ...snap.metrics, unpriced: ["EURUSD"] }, report: undefined };
    expect(row(noPrice, "daily")).toMatchObject({ state: "waiting", value: "Waiting for prices", percent: null });
    expect(row(noPrice, "target")).toMatchObject({ state: "waiting", value: "Not sent yet" });
    expect(row(noPrice, "days")).toMatchObject({ state: "waiting", value: "1 so far" });
    // Maximum loss without the account size: dollars left only, no share.
    const noSize = liveObjectives(snap, null).rows.find(r => r.id === "maximum")!;
    expect(noSize.value).toBe("$999.00 left");
    expect(noSize.percent).toBeNull();
  });
});

const CHALLENGES = [
  { challengeId: "ch1", accountReference: "FX-E1", brokerAccountId: "a1", accountSize: 10000, status: "active" },
  { challengeId: "ch2", accountReference: "FX-F1", brokerAccountId: "f1", accountSize: 10000, status: "funded" },
  { challengeId: "ch3", accountReference: "FX-M1", brokerAccountId: "m1", accountSize: 10000, status: "active" },
  { challengeId: "ch4", accountReference: "FX-OLD", brokerAccountId: "o1", accountSize: 10000, status: "failed" },
];
const ACCOUNTS = [
  { accountId: "a1", challengeId: "ch1", platform: "FYNX Trade" },
  { accountId: "f1", challengeId: "ch2", platform: "FYNX Trade" },
  { accountId: "m1", challengeId: "ch3", platform: "MT5" },
  { accountId: "o1", challengeId: "ch4", platform: "FYNX Trade" },
];

describe("Live objectives card on dashboard Objectives", () => {
  it("lists only live FYNX Trade accounts", () => {
    expect(fynxTradeAccounts(CHALLENGES, ACCOUNTS).map(x => x.accountId)).toEqual(["a1", "f1"]);
    expect(fynxTradeAccounts(CHALLENGES.slice(2), ACCOUNTS)).toEqual([]);
  });

  it("shows nothing without a FYNX Trade account", () => {
    render(<MemoryRouter><LiveObjectivesCard challenges={[CHALLENGES[2]]} accounts={ACCOUNTS} gateway={new DisconnectedGateway()} /></MemoryRouter>);
    expect(screen.queryByTestId("live-objectives")).toBeNull();
  });

  it("says honestly that the engine is not connected", async () => {
    render(<MemoryRouter><LiveObjectivesCard challenges={CHALLENGES} accounts={ACCOUNTS} gateway={new DisconnectedGateway()} /></MemoryRouter>);
    expect(await screen.findByTestId("live-objectives-off")).toHaveTextContent("The trading engine is not connected yet");
    expect(screen.getByTestId("live-objectives-engine")).toHaveTextContent("Engine not connected");
    expect(document.querySelectorAll("[data-objective]").length).toBe(0);
  });

  it("fills in from the engine on the Objectives page and switches accounts", async () => {
    const { venue } = await setup({ f1: FUNDED });
    await venue.open("a1"); await venue.open("f1");
    await venue.place("a1", { symbol: "EURUSD", side: "buy", type: "market", lots: 0.1, clientId: "c1" });
    mocks.challenges = CHALLENGES; mocks.accounts = ACCOUNTS;
    render(<MemoryRouter><Objectives gateway={new LocalGatewayAdapter(venue)} /></MemoryRouter>);
    const card = await screen.findByTestId("live-objectives");
    await waitFor(() => expect(card.querySelector('[data-objective="target"]')).toHaveTextContent("$0.00 of $800.00"));
    expect(card.querySelector('[data-objective="days"]')).toHaveTextContent("1 of 5");
    expect(within(card).getByTestId("live-objectives-headline")).toHaveTextContent("2 of 5 objectives met.");
    expect(within(card).getByRole("link", { name: "Open FYNX Trade" }).getAttribute("href")).toBe("/trade/access?account=a1");
    expect(screen.getByText(/live objectives are shown above/)).toBeInTheDocument();

    fireEvent.click(within(card).getByRole("button", { name: /FX-F1 · Funded/ }));
    await waitFor(() => expect(card.querySelector('[data-objective="target"]')!.getAttribute("data-state")).toBe("none"));
    expect(within(card).getByTestId("live-objectives-headline")).toHaveTextContent("2 of 2 objectives met.");
    expect(within(card).getByRole("link", { name: "Account workspace" }).getAttribute("href")).toBe("/dashboard/accounts/ch2");
  });
});
