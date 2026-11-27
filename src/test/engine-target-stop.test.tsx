import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountState, Deal, EngineError, Quote, QuoteBook, RuleSet } from "@/engine/types";
import { buildSpecs, LocalVenue, MemoryStore, rulesFromPurchase, StaticQuoteFeed } from "@/engine/venue";
import { LocalGatewayAdapter } from "@/engine/gateway";
import { createEngineServer } from "@/engine/server";
import { newAccount, placeOrder, targetStop, tick, type EngineContext } from "@/engine/core";
import { journalFor } from "@/engine/journal";
import { noticesFor } from "@/engine/notifier";
import { stopOnTargetField, stopsOnTarget, TARGET_STOP_RULE_TEXT, targetStopNote } from "@/engine/target-stop";
import { accountClosedSentence } from "@/trade-access/live-account";
import { FOREX_PAIRS } from "@/trade-access/instruments";

const mocks = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { userId: "u1" }, signOut: vi.fn(async () => {}) }) }));
vi.mock("@/services/funded-access", () => ({ fundedAccessCall: mocks.call }));
vi.mock("@/components/ThemeToggle", () => ({ default: () => null }));
vi.mock("@/trade-access/TvWidget", () => ({ default: ({ title }: { title: string }) => <div data-testid="tv-widget">{title}</div>, readLiveConsent: () => false, saveLiveConsent: () => {} }));
import TradeAccess from "@/trade-access/TradeAccess";

// Test values only: these prices exercise the plumbing; they are not market data.
const WED = Date.parse("2026-11-11T10:00:00Z");
const base: RuleSet = { startingBalance: 10000, dailyLossPercent: 5, maxLossPercent: 10, profitTargetPercent: 8, minTradingDays: 1, resetHourUtc: 22 };
const stopRules: RuleSet = { ...base, stopOnTarget: true };
const specs = buildSpecs(FOREX_PAIRS, { leverage: 30, commissionPerLotPerSide: 0, maxLots: 50 });
let seq = 0;
const q = (symbol: string, bid: number, ask: number, time: number): Quote => ({ symbol, bid, ask, time });
const book = (time: number): QuoteBook => ({ EURUSD: q("EURUSD", 1.08, 1.0801, time) });
const ctxAt = (now: number, r: RuleSet): EngineContext => ({ specs, quotes: book(now), rules: r, now, maxQuoteAgeMs: 60_000, newId: p => `${p}_${++seq}` });
const deal = (netProfit: number): Deal => ({ id: "d1", positionId: "p1", symbol: "EURUSD", side: "buy", lots: 1, entryPrice: 1.07, exitPrice: 1.08, openedAt: WED - 120_000, closedAt: WED - 60_000, grossProfit: netProfit, commission: 0, netProfit, reason: "manual" });
/** An account with `profit` closed today; the target (8% of 10,000) is 800. */
const withProfit = (profit: number, r: RuleSet, extra: Partial<AccountState> = {}): AccountState => ({ ...newAccount("acc_1", r, WED), balance: 10000 + profit, history: [deal(profit)], tradingDays: ["2026-11-10"], ...extra });
const code = (fn: () => unknown) => { try { fn(); } catch (e) { return (e as EngineError).code; } return "ok"; };

describe("the rule", () => {
  it("only an explicit true on an account with a target ends the phase", () => {
    expect(stopsOnTarget(null)).toBe(false);
    expect(stopsOnTarget(base)).toBe(false);
    expect(stopsOnTarget({ ...base, stopOnTarget: "true" as unknown as boolean })).toBe(false);
    expect(stopsOnTarget(stopRules)).toBe(true);
    expect(stopsOnTarget({ ...stopRules, profitTargetPercent: null })).toBe(false);
  });

  it("reads the purchase field strictly", () => {
    expect([undefined, null, "", false, "false"].map(stopOnTargetField)).toEqual([false, false, false, false, false]);
    expect([true, "true"].map(stopOnTargetField)).toEqual([true, true]);
    expect(() => stopOnTargetField("yes")).toThrow("Stop on target must be true or false.");
  });

  it("from the purchase: present only when true, never on funded accounts, unclear values go to review", () => {
    const r = { profit_target_percent: "8", daily_loss_percent: "5", max_loss_percent: "10", min_trading_days: 1 };
    expect(rulesFromPurchase(10000, r)).not.toHaveProperty("stopOnTarget");
    expect(rulesFromPurchase(10000, { ...r, stop_on_target: false })).not.toHaveProperty("stopOnTarget");
    expect(rulesFromPurchase(10000, { ...r, stop_on_target: "true" })).toMatchObject({ stopOnTarget: true });
    expect(rulesFromPurchase(10000, { ...r, profit_target_percent: null, stop_on_target: true }, { funded: true })).not.toHaveProperty("stopOnTarget");
    expect(code(() => rulesFromPurchase(10000, { ...r, stop_on_target: "maybe" }))).toBe("bad_rules");
  });
});

describe("engine", () => {
  it("without the rule a met target is only reported and trading goes on (today's behaviour)", () => {
    const s = withProfit(900, base);
    const step = tick(s, ctxAt(WED, base));
    expect(step.events.map(e => e.type)).toEqual(["target_reached"]);
    expect(step.state.status).toBe("active");
    expect(code(() => placeOrder(step.state, { symbol: "EURUSD", side: "buy", type: "market", lots: 1 }, ctxAt(WED, base)))).toBe("ok");
  });

  it("with the rule the timer step ends the phase: waiting orders removed, account passed, new orders refused", () => {
    const order = { id: "o_1", symbol: "EURUSD", side: "buy" as const, type: "limit" as const, lots: 1, price: 1.05, createdAt: WED - 1000 };
    const s = withProfit(900, stopRules, { orders: [order] });
    const step = tick(s, ctxAt(WED, stopRules));
    expect(step.events).toEqual([{ type: "target_reached" }, { type: "order_cancelled", orderId: "o_1", reason: "target", order }, { type: "target_stop", removed: 1 }]);
    expect(step.state).toMatchObject({ status: "passed", orders: [], targetReachedAt: WED, balance: 10900 });
    expect(code(() => placeOrder(step.state, { symbol: "EURUSD", side: "buy", type: "market", lots: 1 }, ctxAt(WED, stopRules)))).toBe("account_closed");
    // Runs once: a passed account is left alone.
    expect(tick(step.state, ctxAt(WED + 1000, stopRules)).events).toEqual([]);
  });

  it("does nothing while an objective is missing or a trade is still open", () => {
    expect(targetStop(withProfit(700, stopRules), stopRules, WED).events).toEqual([]);
    const open = withProfit(900, stopRules, { positions: [{ id: "p_9", symbol: "EURUSD", side: "buy", lots: 0.1, entryPrice: 1.08, openedAt: WED, commission: 0 }] });
    const step = tick(open, ctxAt(WED, stopRules));
    expect(step.state.status).toBe("active");
    expect(step.events.some(e => e.type === "target_stop")).toBe(false);
    expect(targetStop({ ...withProfit(900, stopRules), status: "breached" }, stopRules, WED).events).toEqual([]);
  });

  it("the close that completes the objectives ends the phase at once in the venue (not on the next round)", async () => {
    const store = new MemoryStore();
    let now = WED;
    const v = new LocalVenue(specs, store, async () => ({ ...stopRules, minTradingDays: 0 }), { maxQuoteAgeMs: 60_000 }, () => now);
    const feed = new StaticQuoteFeed(); v.connect(feed);
    feed.push(q("EURUSD", 1.08, 1.0801, now));
    await v.open("acc_1");
    const opened = await v.place("acc_1", { symbol: "EURUSD", side: "buy", type: "market", lots: 2 });
    await v.place("acc_1", { symbol: "EURUSD", side: "sell", type: "limit", lots: 0.1, price: 1.2 });
    now += 60_000;
    feed.push(q("EURUSD", 1.0851, 1.0852, now)); // +50 pips on 2 lots = +1,000 test dollars, past the 800 target
    const closed = await v.close("acc_1", opened.state.positions[0].id);
    expect(closed.state.status).toBe("passed");
    expect(closed.state.orders).toEqual([]);
    expect(closed.targetStop).toEqual({ on: true });
    expect(closed.report.ready).toBe(true);
    expect(closed.state.targetReachedAt).toBe(now);
    const journal = (closed.state.journal ?? []).map(j => j.text);
    expect(journal.some(t => /removed: every objective of this phase is met\./.test(t))).toBe(true);
    expect(journal.some(t => /^Phase ended on its met objectives: trading on this account stopped and 1 waiting order was removed\./.test(t))).toBe(true);
    await expect(v.place("acc_1", { symbol: "EURUSD", side: "buy", type: "market", lots: 1 })).rejects.toMatchObject({ code: "account_closed" });
  });
});

describe("journal, notice and terminal words", () => {
  it("journal and email say the phase ended and that the review decides", () => {
    const before = withProfit(900, stopRules), after = { ...before, status: "passed" as const };
    const texts = journalFor([{ type: "target_reached" }, { type: "target_stop", removed: 0 }], before, after, WED, () => 5).map(j => j.text);
    expect(texts[1]).toBe("Phase ended on its met objectives: trading on this account stopped. No new trades until FYNX Funded's review, which confirms the official result.");
    const notices = noticesFor("acc_1", [{ type: "target_reached" }, { type: "target_stop", removed: 2 }], WED);
    const target = notices.find(n => n.kind === "target")!;
    expect(target.text).toMatch(/trading on this phase has now stopped and 2 waiting orders were removed\./);
    expect(target.text).toMatch(/This is not yet the official result/);
    // Without the rule the notice is unchanged.
    expect(noticesFor("acc_1", [{ type: "target_reached" }], WED).find(n => n.kind === "target")!.text).not.toMatch(/stopped/);
  });

  it("terminal note before and after, and the closed-account sentence", () => {
    const snap = (status: string, targetMet: boolean, orders = 0, on: unknown = true) => ({ targetStop: { on }, state: { status, orders: Array(orders).fill({}) }, report: { targetMet, ready: false } });
    expect(targetStopNote(null)).toBeNull();
    expect(targetStopNote(snap("active", true, 0, false))).toBeNull();
    expect(targetStopNote(snap("active", false))).toBeNull();
    expect(targetStopNote(snap("active", true, 2))).toBe("Profit target reached. On this account trading stops as soon as every objective is met and no trade is open; your 2 waiting orders are then removed.");
    expect(targetStopNote(snap("passed", true))).toMatch(/^Every objective was met, so trading on this phase has stopped/);
    expect(accountClosedSentence("active")).toBeNull();
    expect(accountClosedSentence(undefined)).toBeNull();
    expect(accountClosedSentence("passed")).toMatch(/This phase is passed/);
    expect(accountClosedSentence("breached")).toBe("This account broke a loss limit; trading is closed.");
  });
});

describe("server and terminal", () => {
  afterEach(cleanup);
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(WED)); });
  afterEach(() => { vi.useRealTimers(); });

  it("HTTP contract: snapshot carries targetStop only for accounts with the rule", async () => {
    const feed = new StaticQuoteFeed();
    const server = createEngineServer({
      pairs: FOREX_PAIRS, settings: { leverage: 30, commissionPerLotPerSide: 3.5, maxLots: 50, maxQuoteAgeMs: 60_000 }, store: new MemoryStore(),
      rulesFor: async id => (id === "acc_9" ? stopRules : base), feed, accounts: async () => ["acc_9"], verifyToken: async () => "u1", canAccess: async () => true, tradingEnabled: async () => true,
      clock: () => WED, rateLimits: false,
    });
    server.start();
    const auth = { authorization: "Bearer t" };
    feed.push(q("EURUSD", 1.08, 1.0801, WED));
    expect((await server.handle({ method: "GET", path: "/v1/accounts/acc_9", headers: auth })).body).toMatchObject({ targetStop: { on: true } });
    expect((await server.handle({ method: "GET", path: "/v1/accounts/acc_free", headers: auth })).body).not.toHaveProperty("targetStop");
    await server.stop();
  });

  it("terminal: passed account locks the order ticket, shows the note and the Account rules line", async () => {
    const account = {
      accountId: "acc-1234567890", challengeId: "ch-1", orderId: "o1", platform: "FYNX Trade", status: "active", activationStatus: "active",
      currentPhase: 1, startingBalance: 10000, balance: 10000, equity: 10000, tradingEnabled: true, tradingHoldReason: "",
      rules: { profit_target_percent: "8", daily_loss_percent: "5", max_loss_percent: "10", min_trading_days: 0 },
    };
    mocks.call.mockReset().mockImplementation(async (_n: string, d: { action: string }) => d.action === "list" ? { accounts: [account] } : account);
    let now = Date.now();
    const v = new LocalVenue(specs, new MemoryStore(), async () => ({ ...stopRules, minTradingDays: 0 }), { maxQuoteAgeMs: 60_000 }, () => now);
    const feed = new StaticQuoteFeed(); v.connect(feed);
    feed.push(q("EURUSD", 1.08, 1.0801, now));
    await v.open(account.accountId);
    const opened = await v.place(account.accountId, { symbol: "EURUSD", side: "buy", type: "market", lots: 2 });
    now += 1000;
    feed.push(q("EURUSD", 1.0851, 1.0852, now));
    await v.close(account.accountId, opened.state.positions[0].id);
    render(<MemoryRouter initialEntries={["/trade"]}><Routes><Route path="/trade" element={<TradeAccess gateway={new LocalGatewayAdapter(v)} />} /></Routes></MemoryRouter>);
    await waitFor(() => expect(screen.getByTestId("buy-button")).not.toBeDisabled());
    fireEvent.click(screen.getByTestId("buy-button"));
    const review = await screen.findByTestId("order-review");
    await waitFor(() => expect(review).toHaveTextContent("This phase is passed: every objective was met, so new trades are closed until FYNX Funded's review. This order was not sent."));
    expect(screen.queryByTestId("confirm-order")).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole("tab", { name: "Account" })); });
    await waitFor(() => expect(screen.getByTestId("trade-rules")).toHaveTextContent("When objectives are met" + TARGET_STOP_RULE_TEXT));
    expect(screen.getByTestId("target-stop-note")).toHaveTextContent(/^Every objective was met, so trading on this phase has stopped/);
  });
});
