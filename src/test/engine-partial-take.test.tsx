import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePosition, modifyPosition, newAccount, placeOrder, tick, type EngineContext } from "@/engine/core";
import type { AccountState, Quote, RuleSet } from "@/engine/types";
import { buildSpecs, LocalVenue, MemoryStore, StaticQuoteFeed } from "@/engine/venue";
import { HttpGateway, LocalGatewayAdapter } from "@/engine/gateway";
import { handleEngineRequest, type HostOptions } from "@/engine/host";
import { FOREX_HOURS } from "@/engine/hours";
import { journalFor } from "@/engine/journal";
import { noticesFor } from "@/engine/notifier";
import { FOREX_PAIRS } from "@/trade-access/instruments";
import { partialTakeChange, partialTakeErrors } from "@/trade-access/protection";
import { reasonLabel } from "@/trade-access/statement";
import { CLOSE_REASON_LABELS } from "@/lib/tradingData";

const mocks = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { userId: "u1" }, signOut: vi.fn(async () => {}) }) }));
vi.mock("@/services/funded-access", () => ({ fundedAccessCall: mocks.call }));
vi.mock("@/components/ThemeToggle", () => ({ default: () => null }));
vi.mock("@/trade-access/TvWidget", () => ({ default: ({ title }: { title: string }) => <div data-testid="tv-widget">{title}</div>, readLiveConsent: () => false, saveLiveConsent: () => {} }));
import TradeAccess from "@/trade-access/TradeAccess";

const T0 = Date.parse("2026-11-04T10:00:00Z"); // a Wednesday, market open
const rules: RuleSet = { startingBalance: 10000, dailyLossPercent: 5, maxLossPercent: 10, profitTargetPercent: 8, minTradingDays: 1, resetHourUtc: 22 };
const settings = { leverage: 30, commissionPerLotPerSide: 3.5, maxLots: 50 };
const specs = buildSpecs(FOREX_PAIRS, settings);
const q = (symbol: string, bid: number, ask: number, time = T0): Quote => ({ symbol, bid, ask, time });
let n = 0;
const ctx = (quotes: Quote[], now = T0): EngineContext => ({ specs, quotes: Object.fromEntries(quotes.map(x => [x.symbol, x])), rules, now, maxQuoteAgeMs: 5000, newId: p => `${p}${++n}` });

/** A 1-lot EURUSD buy filled at 1.0801 with a stop at 1.0780 and a take profit at 1.0860. */
function buy(): AccountState {
  return placeOrder(newAccount("a", rules, T0), { symbol: "EURUSD", side: "buy", type: "market", lots: 1, stopLoss: 1.078, takeProfit: 1.086 }, ctx([q("EURUSD", 1.08, 1.0801)])).state;
}

describe("engine: partial take profit", () => {
  it("is set, changed and removed through modifyPosition, with the same checks every time", () => {
    const state = buy(), id = state.positions[0].id, c = ctx([q("EURUSD", 1.08, 1.0801)]);
    const set = modifyPosition(state, id, { partialTake: { price: 1.083, lots: 0.5, breakEven: true } }, c);
    expect(set.state.positions[0]).toMatchObject({ stopLoss: 1.078, takeProfit: 1.086, partialTake: { price: 1.083, lots: 0.5, breakEven: true } });
    expect(set.events).toEqual([{ type: "position_modified", positionId: id }]);
    // Same values again: nothing changes
    expect(modifyPosition(set.state, id, { partialTake: { price: 1.083, lots: 0.5, breakEven: true } }, c).state).toBe(set.state);
    // breakEven false is not stored
    expect(modifyPosition(set.state, id, { partialTake: { price: 1.083, lots: 0.5, breakEven: false } }, c).state.positions[0].partialTake).toEqual({ price: 1.083, lots: 0.5 });
    // Moving the stop keeps it; null removes it
    expect(modifyPosition(set.state, id, { stopLoss: 1.079 }, c).state.positions[0].partialTake).toEqual({ price: 1.083, lots: 0.5, breakEven: true });
    const off = modifyPosition(set.state, id, { partialTake: null }, c).state.positions[0];
    expect("partialTake" in off).toBe(false);
    // Checks: in profit, not reached, before the take profit, volume that leaves lots open
    expect(() => modifyPosition(state, id, { partialTake: { price: 1.08, lots: 0.5 } }, c)).toThrow(/above the entry price 1.0801/);
    expect(() => modifyPosition(state, id, { partialTake: { price: 1.0802, lots: 0.5 } }, ctx([q("EURUSD", 1.0805, 1.0806)]))).toThrow(/above the current bid 1.0805/);
    expect(() => modifyPosition(state, id, { partialTake: { price: 1.086, lots: 0.5 } }, c)).toThrow(/before the take profit 1.086/);
    expect(() => modifyPosition(state, id, { partialTake: { price: 1.083, lots: 1 } }, c)).toThrow(/between 0.01 and 0.99 lots/);
    expect(() => modifyPosition(state, id, { partialTake: { price: 1.083, lots: 0.005 } }, c)).toThrow(/between 0.01 and 0.99/);
    expect(() => modifyPosition(state, id, { partialTake: { price: 1.08305, lots: 0.5 } }, c)).toMatchObject({}); // tick-size price is fine
    expect(() => modifyPosition(state, id, { partialTake: { price: 1.083001, lots: 0.5 } }, c)).toThrow(/steps of/);
    // A kept partial: the take profit cannot move inside it
    expect(() => modifyPosition(set.state, id, { takeProfit: 1.0825 }, c)).toThrow(/beyond the partial take profit 1.083/);
    expect(modifyPosition(set.state, id, { takeProfit: 1.09 }, c).state.positions[0].takeProfit).toBe(1.09);
    // A 0.01-lot position cannot be split
    const tiny = placeOrder(newAccount("b", rules, T0), { symbol: "EURUSD", side: "buy", type: "market", lots: 0.01 }, c).state;
    expect(() => modifyPosition(tiny, tiny.positions[0].id, { partialTake: { price: 1.083, lots: 0.01 } }, c)).toThrow(/cannot be split/);
  });

  it("closes that part once when the price gets there, moves the stop to break-even and lets the rest run", () => {
    let state = buy();
    const id = state.positions[0].id;
    state = modifyPosition(state, id, { partialTake: { price: 1.083, lots: 0.4, breakEven: true } }, ctx([q("EURUSD", 1.08, 1.0801)])).state;
    const at = (bid: number, t: number) => { const before = state; const s = tick(state, ctx([q("EURUSD", bid, bid + 0.0001, T0 + t)], T0 + t)); state = s.state; return { events: s.events, before }; };
    expect(at(1.0829, 1000).events).toEqual([]);
    const { events, before } = at(1.0832, 2000); // gap past the level: fills at the market price, like a take profit
    expect(events[0]).toMatchObject({ type: "position_closed", deal: { positionId: id, lots: 0.4, exitPrice: 1.0832, reason: "partial_take_profit" } });
    expect(events[1]).toEqual({ type: "stop_to_break_even", positionId: id, stopLoss: 1.0801, previousStopLoss: 1.078 });
    expect(state.positions[0]).toMatchObject({ lots: 0.6, stopLoss: 1.0801, takeProfit: 1.086 });
    expect("partialTake" in state.positions[0]).toBe(false);
    expect(state.history[0].netProfit).toBe(state.history[0].grossProfit - state.history[0].commission);
    // 31 pips × 0.4 lots × $10 = $124 gross, entry risk scaled to the part
    expect(state.history[0].grossProfit).toBe(124);
    expect(state.history[0].entryRisk).toMatchObject({ stopLoss: 1.078, amount: 84 });
    expect(state.positions[0].entryRisk).toMatchObject({ amount: 126 });
    // Journal and email notice describe it
    const journal = journalFor(events, before, state, T0 + 2000).map(e => e.text);
    expect(journal[0]).toMatch(/Closed 0.40 of 1.00 lots of #.* buy EURUSD at 1.08320 .*partial take profit hit\./);
    expect(journal[1]).toMatch(/Partial take profit moved the stop loss of #.* to break-even 1.08010\./);
    const notices = noticesFor("a", events, T0 + 2000);
    expect(notices[0]).toMatchObject({ subject: expect.stringMatching(/^Partial take profit hit: EURUSD \+\$/), text: expect.stringContaining("The rest of the position stays open.") });
    // It fired once: going higher does nothing more until the take profit closes the rest
    expect(at(1.085, 3000).events).toEqual([]);
    const done = at(1.0861, 4000).events;
    expect(done[0]).toMatchObject({ type: "position_closed", deal: { lots: 0.6, reason: "take_profit" } });
    expect(state.positions).toEqual([]);
  });

  it("works for sells on the ask, never loosens a better stop and is dropped by a manual close that leaves too little", () => {
    const c = ctx([q("USDJPY", 150, 150.02)]);
    let state = placeOrder(newAccount("a", rules, T0), { symbol: "USDJPY", side: "sell", type: "market", lots: 2, stopLoss: 150.3 }, c).state;
    const id = state.positions[0].id;
    // The stop is already better than break-even (below the 150.00 entry)
    state = tick(state, ctx([q("USDJPY", 149.85, 149.87, T0 + 1000)], T0 + 1000)).state;
    state = modifyPosition(state, id, { partialTake: { price: 149.5, lots: 0.5, breakEven: true }, stopLoss: 149.95 }, ctx([q("USDJPY", 149.85, 149.87, T0 + 1000)], T0 + 1000)).state;
    const s = tick(state, ctx([q("USDJPY", 149.48, 149.5, T0 + 2000)], T0 + 2000));
    expect(s.events.map(e => e.type)).toEqual(["position_closed"]); // stop already beyond the entry: not moved back
    expect(s.state.positions[0]).toMatchObject({ lots: 1.5, stopLoss: 149.95 });
    // Without break-even the stop stays where it is
    let other = placeOrder(newAccount("b", rules, T0), { symbol: "EURUSD", side: "buy", type: "market", lots: 1 }, ctx([q("EURUSD", 1.08, 1.0801)])).state;
    other = modifyPosition(other, other.positions[0].id, { partialTake: { price: 1.082, lots: 0.3 } }, ctx([q("EURUSD", 1.08, 1.0801)])).state;
    const o = tick(other, ctx([q("EURUSD", 1.082, 1.0821, T0 + 1000)], T0 + 1000));
    expect(o.events.map(e => e.type)).toEqual(["position_closed"]);
    expect(o.state.positions[0].stopLoss).toBeUndefined();
    // Manual partial close leaving 0.6 lots keeps a 0.5-lot partial; leaving 0.5 drops it
    let manual = buy();
    manual = modifyPosition(manual, manual.positions[0].id, { partialTake: { price: 1.083, lots: 0.5 } }, ctx([q("EURUSD", 1.08, 1.0801)])).state;
    const kept = closePosition(manual, manual.positions[0].id, 0.4, ctx([q("EURUSD", 1.0805, 1.0806)])).state;
    expect(kept.positions[0].partialTake).toEqual({ price: 1.083, lots: 0.5 });
    const dropped = closePosition(manual, manual.positions[0].id, 0.5, ctx([q("EURUSD", 1.0805, 1.0806)])).state;
    expect(dropped.positions[0].lots).toBe(0.5);
    expect("partialTake" in dropped.positions[0]).toBe(false);
  });

  it("waits on stale prices and while the market is closed; the stop loss and take profit go first", () => {
    let state = buy();
    const id = state.positions[0].id;
    state = modifyPosition(state, id, { partialTake: { price: 1.083, lots: 0.5 } }, ctx([q("EURUSD", 1.08, 1.0801)])).state;
    expect(tick(state, ctx([q("EURUSD", 1.084, 1.0841, T0 - 60_000)])).events).toEqual([]);
    const saturday = Date.parse("2026-11-07T12:00:00Z");
    expect(tick(state, { ...ctx([q("EURUSD", 1.084, 1.0841, saturday)], saturday), specs: buildSpecs(FOREX_PAIRS, { ...settings, hours: FOREX_HOURS }) }).events.filter(e => e.type !== "day_reset")).toEqual([]);
    // A gap through both the partial level and the take profit closes everything at the take profit
    const gap = tick(state, ctx([q("EURUSD", 1.087, 1.0871, T0 + 1000)], T0 + 1000));
    expect(gap.events).toHaveLength(1);
    expect(gap.events[0]).toMatchObject({ type: "position_closed", deal: { lots: 1, reason: "take_profit" } });
  });

  it("works through the venue, the HTTP contract (strict body), HttpGateway and the local adapter", async () => {
    let now = T0;
    const venue = new LocalVenue(specs, new MemoryStore(), async () => rules, { maxQuoteAgeMs: 60_000 }, () => now);
    const feed = new StaticQuoteFeed(); venue.connect(feed);
    feed.push(q("EURUSD", 1.08, 1.0801));
    await venue.open("acc_1");
    const opts: HostOptions = { venue, verifyToken: async (t: string) => (t === "good" ? "u1" : null), canAccess: async () => true, tradingEnabled: async () => true, status: () => ({ priceFeed: true, execution: true, message: "ok" }) };
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      const r = await handleEngineRequest({ method: init?.method ?? "GET", path: new URL(url).pathname, headers: (init?.headers ?? {}) as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : undefined }, opts);
      return new Response(JSON.stringify(r.body), { status: r.status });
    });
    const gw = new HttpGateway("https://api.example.com", async () => "good", fetcher);
    const pos = (await gw.placeOrder("acc_1", { symbol: "EURUSD", side: "buy", type: "market", lots: 1, stopLoss: 1.078 })).state.positions[0];
    expect((await gw.modifyPosition("acc_1", pos.id, { partialTake: { price: 1.082, lots: 0.5, breakEven: true } })).state.positions[0].partialTake).toEqual({ price: 1.082, lots: 0.5, breakEven: true });
    await expect(gw.modifyPosition("acc_1", pos.id, { partialTake: { price: 1.079, lots: 0.5 } })).rejects.toMatchObject({ code: "bad_partial" });
    const path = `/v1/accounts/acc_1/positions/${pos.id}`, headers = { authorization: "Bearer good" };
    expect((await handleEngineRequest({ method: "PATCH", path, headers, body: { partialTake: { price: "1.082", lots: 0.5 } } }, opts)).status).toBe(400);
    expect((await handleEngineRequest({ method: "PATCH", path, headers, body: { partialTake: { price: 1.082, lots: 0.5, extra: 1 } } }, opts)).status).toBe(400);
    expect((await handleEngineRequest({ method: "PATCH", path, headers, body: { partialTake: { price: 1.082, lots: 0.5, breakEven: "yes" } } }, opts)).status).toBe(400);
    expect((await handleEngineRequest({ method: "PATCH", path, headers, body: { partialTake: { price: 1.079, lots: 0.5 } } }, opts)).status).toBe(422);
    // Timer step with a new price, nobody asking: half closes, stop to break-even, statement history carries it
    now += 1000; feed.push(q("EURUSD", 1.0822, 1.0823, now));
    const snap = await venue.snapshot("acc_1");
    expect(snap.state.positions[0]).toMatchObject({ lots: 0.5, stopLoss: 1.0801 });
    expect(snap.state.history[0]).toMatchObject({ reason: "partial_take_profit", lots: 0.5 });
    const history = await gw.snapshot("acc_1");
    expect(history.state.history[0].reason).toBe("partial_take_profit");
    // Removing over HTTP and via the local adapter
    const adapter = new LocalGatewayAdapter(venue);
    await adapter.modifyPosition("acc_1", pos.id, { partialTake: { price: 1.084, lots: 0.2 } });
    expect("partialTake" in (await gw.modifyPosition("acc_1", pos.id, { partialTake: null })).state.positions[0]).toBe(false);
  });
});

describe("terminal helpers and labels for the partial take profit", () => {
  it("checks a draft like the engine", () => {
    expect(partialTakeErrors("buy", 1.0801, 1.081, 1, 1.086, { price: 1.083, lots: 0.5 }, 5)).toEqual([]);
    expect(partialTakeErrors("buy", 1.0801, 1.081, 1, 1.086, { price: 1.0805, lots: 0.5 }, 5)).toEqual(["Partial take profit must be above the current bid 1.08100, or it would close part of the position straight away."]);
    expect(partialTakeErrors("buy", 1.0801, 1.081, 1, null, { price: 1.08, lots: 1 }, 5)).toEqual(["Partial take profit closes between 0.01 and 0.99 lots; to close it all, use the take profit.", "Partial take profit must be above the entry price 1.08010 (in profit)."]);
    expect(partialTakeErrors("sell", 150, 149.9, 2, 149.6, { price: 149.5, lots: 1 }, 3)).toEqual(["Partial take profit must be before the take profit 149.600, which closes everything."]);
    expect(partialTakeErrors("buy", 1.0801, 1.081, 0.01, null, { price: 1.083, lots: 0.01 }, 5)[0]).toMatch(/cannot be split/);
  });
  it("sends only what changed", () => {
    expect(partialTakeChange(undefined, null)).toBeUndefined();
    expect(partialTakeChange({ price: 1.083, lots: 0.5 }, null)).toBeNull();
    expect(partialTakeChange({ price: 1.083, lots: 0.5 }, { price: 1.083, lots: 0.5, breakEven: false })).toBeUndefined();
    expect(partialTakeChange({ price: 1.083, lots: 0.5 }, { price: 1.083, lots: 0.5, breakEven: true })).toEqual({ price: 1.083, lots: 0.5, breakEven: true });
  });
  it("names the close reason in plain words in the statement and the dashboard", () => {
    expect(reasonLabel("partial_take_profit")).toBe("Partial take profit");
    expect(CLOSE_REASON_LABELS.partial_take_profit).toBe("Partial take profit");
  });
});

describe("terminal: partial take profit on the Positions tab", () => {
  afterEach(cleanup);
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(T0)); });
  afterEach(() => { vi.useRealTimers(); });

  it("sets a partial take profit with a preview, shows it in the table and the server takes it", async () => {
    const account = {
      accountId: "acc-1234567890", challengeId: "ch-1", orderId: "o1", platform: "FYNX Trade", status: "active", activationStatus: "active",
      currentPhase: 1, startingBalance: 10000, balance: 10000, equity: 10000, tradingEnabled: true, tradingHoldReason: "",
      rules: { profit_target_percent: "8", daily_loss_percent: "5", max_loss_percent: "10", min_trading_days: 5 },
    };
    mocks.call.mockReset().mockImplementation(async (_n: string, d: { action: string }) => d.action === "list" ? { accounts: [account] } : account);
    const venue = new LocalVenue(specs, new MemoryStore(), async () => ({ ...rules, minTradingDays: 5, consistencyPercent: 40 }), { maxQuoteAgeMs: 60_000 });
    const feed = new StaticQuoteFeed(); venue.connect(feed);
    feed.push(q("EURUSD", 1.08, 1.0801, Date.now()));
    await venue.open(account.accountId);
    await venue.place(account.accountId, { symbol: "EURUSD", side: "buy", type: "market", lots: 1, stopLoss: 1.078, takeProfit: 1.086 });
    render(<MemoryRouter initialEntries={["/trade"]}><Routes><Route path="/trade" element={<TradeAccess gateway={new LocalGatewayAdapter(venue)} />} /></Routes></MemoryRouter>);
    const positions = await screen.findByTestId("engine-positions");
    fireEvent.click(await within(positions).findByRole("button", { name: /Edit stop loss, take profit or volume of EURUSD/ }));
    const editor = screen.getByTestId("position-editor");
    expect(within(editor).getByTestId("partial-outcome")).toHaveTextContent("Off. With a price and a volume, the trading server closes that part");
    fireEvent.change(within(editor).getByLabelText("Partial take profit price"), { target: { value: "1.07900" } });
    expect(within(editor).getByText(/type both the price and the volume/)).toBeInTheDocument();
    fireEvent.click(within(editor).getByRole("button", { name: "Half (0.50 lots)" }));
    expect(within(editor).getByText("Partial take profit must be above the entry price 1.08010 (in profit).")).toBeInTheDocument();
    expect(within(editor).getByRole("button", { name: "Save levels" })).toBeDisabled();
    fireEvent.click(within(editor).getByRole("button", { name: "Halfway to target" }));
    expect(within(editor).getByLabelText("Partial take profit price")).toHaveValue("1.08305");
    expect(within(editor).getByTestId("partial-outcome")).toHaveTextContent("When the bid reaches 1.08305: closes 0.50 lots for $147.50 (+29.5 pips) before commission; 0.50 lots stay open with the stop loss moved to the entry 1.08010 and run to the take profit 1.08600.");
    await act(async () => { fireEvent.click(within(editor).getByRole("button", { name: "Save levels" })); });
    expect(await screen.findByTestId("position-notice")).toHaveTextContent("partial take profit 0.50 lots at 1.08305 then stop to break-even");
    expect((await venue.snapshot(account.accountId)).state.positions[0].partialTake).toEqual({ price: 1.08305, lots: 0.5, breakEven: true });
    expect(within(screen.getByTestId("engine-positions")).getByText("part 0.50 @ 1.08305")).toBeInTheDocument();
    // The price gets there: the server closes half and moves the stop on its own
    feed.push(q("EURUSD", 1.0831, 1.0832, Date.now()));
    const after = (await venue.snapshot(account.accountId)).state;
    expect(after.positions[0]).toMatchObject({ lots: 0.5, stopLoss: 1.0801 });
    expect(after.history[0].reason).toBe("partial_take_profit");
  });
});
