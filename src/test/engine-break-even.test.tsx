import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { breakEvenStop, modifyPosition, newAccount, placeOrder, tick, type EngineContext } from "@/engine/core";
import type { Quote, RuleSet } from "@/engine/types";
import { buildSpecs, LocalVenue, MemoryStore, StaticQuoteFeed } from "@/engine/venue";
import { HttpGateway, LocalGatewayAdapter } from "@/engine/gateway";
import { handleEngineRequest, type HostOptions } from "@/engine/host";
import { FOREX_HOURS } from "@/engine/hours";
import { FOREX_PAIRS, findPair } from "@/trade-access/instruments";
import { breakEvenChange, breakEvenErrors, breakEvenPreview, parseBreakEven } from "@/trade-access/protection";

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

/** A 1-lot EURUSD buy filled at 1.0801 with a stop at 1.0780 and an automatic break-even at +15 pips locking 2 pips. */
function breakEvenBuy() {
  const c = ctx([q("EURUSD", 1.08, 1.0801)]);
  const placed = placeOrder(newAccount("a", rules, T0), { symbol: "EURUSD", side: "buy", type: "market", lots: 1, stopLoss: 1.078 }, c).state;
  return modifyPosition(placed, placed.positions[0].id, { breakEven: { pips: 15, lockPips: 2 } }, c);
}

describe("engine: automatic break-even", () => {
  it("is set, changed and removed through modifyPosition, with plain refusals", () => {
    const step = breakEvenBuy();
    const p = step.state.positions[0];
    expect(p).toMatchObject({ stopLoss: 1.078, breakEven: { pips: 15, lockPips: 2 } });
    expect(step.events).toEqual([{ type: "position_modified", positionId: p.id }]);
    const c = ctx([q("EURUSD", 1.08, 1.0801)]);
    expect(modifyPosition(step.state, p.id, { breakEven: { pips: 15, lockPips: 2 } }, c).state).toBe(step.state); // nothing changed
    // lockPips 0 is not stored
    expect(modifyPosition(step.state, p.id, { breakEven: { pips: 10, lockPips: 0 } }, c).state.positions[0].breakEven).toEqual({ pips: 10 });
    const off = modifyPosition(step.state, p.id, { breakEven: null }, c).state.positions[0];
    expect("breakEven" in off).toBe(false);
    expect(off.stopLoss).toBe(1.078);
    // Moving the stop keeps the setting
    expect(modifyPosition(step.state, p.id, { stopLoss: 1.079 }, c).state.positions[0]).toMatchObject({ stopLoss: 1.079, breakEven: { pips: 15, lockPips: 2 } });
    expect(() => modifyPosition(step.state, p.id, { breakEven: { pips: 0.5 } }, c)).toThrow(/between 1 and 5000 pips/);
    expect(() => modifyPosition(step.state, p.id, { breakEven: { pips: 5001 } }, c)).toThrow(/between 1 and 5000 pips/);
    expect(() => modifyPosition(step.state, p.id, { breakEven: { pips: 12.25 } }, c)).toThrow(/0.1 pips/);
    expect(() => modifyPosition(step.state, p.id, { breakEven: { pips: 15, lockPips: 15 } }, c)).toThrow(/less than the trigger/);
    expect(() => modifyPosition(step.state, p.id, { breakEven: { pips: 15, lockPips: -1 } }, c)).toThrow(/0 or more/);
    expect(() => modifyPosition(step.state, p.id, { breakEven: { pips: Number.NaN } }, c)).toThrow(/between/);
    // Already that far in profit: move the stop now instead
    const up = ctx([q("EURUSD", 1.0817, 1.0818)]);
    expect(() => modifyPosition(step.state, p.id, { breakEven: { pips: 15 } }, up)).toThrow(/already 15 pips or more in profit/);
    // A stop already at or beyond the level would never move
    const later = ctx([q("EURUSD", 1.0811, 1.0812)]);
    expect(() => modifyPosition(step.state, p.id, { stopLoss: 1.0805, breakEven: { pips: 20, lockPips: 2 } }, later)).toThrow(/already locks in at least that/);
    try { modifyPosition(step.state, p.id, { breakEven: { pips: 0 } }, c); } catch (e) { expect(e).toMatchObject({ code: "bad_break_even" }); }
  });

  it("moves the stop once when the price is far enough in profit, then the stop protects the trade", () => {
    let state = breakEvenBuy().state;
    const id = state.positions[0].id;
    const at = (bid: number, t: number) => { const s = tick(state, ctx([q("EURUSD", bid, bid + 0.0001, T0 + t)], T0 + t)); state = s.state; return s.events; };
    expect(at(1.0815, 1000)).toEqual([]); // 14 pips: not yet
    expect(state.positions[0].stopLoss).toBe(1.078);
    expect(at(1.0816, 2000)).toEqual([{ type: "stop_to_break_even", positionId: id, stopLoss: 1.0803, previousStopLoss: 1.078, by: "trigger" }]);
    expect(state.positions[0].stopLoss).toBe(1.0803);
    expect("breakEven" in state.positions[0]).toBe(false); // once only
    expect(at(1.083, 3000)).toEqual([]);
    expect(state.positions[0].stopLoss).toBe(1.0803); // does not follow (that is the trailing stop's job)
    const events = at(1.0802, 4000);
    expect(state.positions).toEqual([]);
    expect(events[0]).toMatchObject({ type: "position_closed", deal: { reason: "stop_loss", exitPrice: 1.0802 } });
    expect(state.history[0].entryRisk).toMatchObject({ stopLoss: 1.078 }); // risk at entry is kept
  });

  it("works for sells on the ask, without a stop, and leaves a better stop alone", () => {
    const c = ctx([q("USDJPY", 150, 150.02)]);
    const placed = placeOrder(newAccount("a", rules, T0), { symbol: "USDJPY", side: "sell", type: "market", lots: 0.5 }, c).state;
    const id = placed.positions[0].id;
    const state = modifyPosition(placed, id, { breakEven: { pips: 20, lockPips: 0.5 } }, c).state;
    expect(breakEvenStop(specs.USDJPY, state.positions[0], { pips: 20, lockPips: 0.5 })).toBe(149.995);
    expect(tick(state, ctx([q("USDJPY", 149.79, 149.805, T0 + 1000)], T0 + 1000)).events).toEqual([]); // ask 149.805: 19.5 pips
    const step = tick(state, ctx([q("USDJPY", 149.78, 149.8, T0 + 2000)], T0 + 2000));
    expect(step.events).toEqual([{ type: "stop_to_break_even", positionId: id, stopLoss: 149.995, by: "trigger" }]);
    // The trader moved the stop beyond the level in the meantime: no move, setting removed
    const moved = modifyPosition(state, id, { stopLoss: 149.9 }, ctx([q("USDJPY", 149.85, 149.87, T0 + 500)], T0 + 500)).state;
    const kept = tick(moved, ctx([q("USDJPY", 149.7, 149.72, T0 + 3000)], T0 + 3000));
    expect(kept.events).toEqual([]);
    expect(kept.state.positions[0].stopLoss).toBe(149.9);
    expect("breakEven" in kept.state.positions[0]).toBe(false);
  });

  it("does not fire on stale prices or while the market is closed", () => {
    const state = breakEvenBuy().state;
    expect(tick(state, ctx([q("EURUSD", 1.09, 1.0901, T0 - 60_000)])).state.positions[0].stopLoss).toBe(1.078);
    const hoursSpecs = buildSpecs(FOREX_PAIRS, { ...settings, hours: FOREX_HOURS });
    const saturday = Date.parse("2026-11-07T12:00:00Z");
    const closed = tick(state, { ...ctx([q("EURUSD", 1.09, 1.0901, saturday)], saturday), specs: hoursSpecs });
    expect(closed.events.some(e => e.type === "stop_to_break_even")).toBe(false);
    expect(closed.state.positions[0].breakEven).toEqual({ pips: 15, lockPips: 2 });
  });

  it("works through the venue, the HTTP contract and HttpGateway, writes the journal and fires with no request", async () => {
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
    const pos = (await gw.placeOrder("acc_1", { symbol: "EURUSD", side: "buy", type: "market", lots: 1 })).state.positions[0];
    const set = await gw.modifyPosition("acc_1", pos.id, { breakEven: { pips: 10 } });
    expect(set.state.positions[0].breakEven).toEqual({ pips: 10 });
    expect(set.state.journal?.[0].text).toMatch(/stop to break-even at \+10 pips/);
    await expect(gw.modifyPosition("acc_1", pos.id, { breakEven: { pips: 10, lockPips: 10 } })).rejects.toMatchObject({ code: "bad_break_even" });
    const patch = (body: unknown) => handleEngineRequest({ method: "PATCH", path: `/v1/accounts/acc_1/positions/${pos.id}`, headers: { authorization: "Bearer good" }, body }, opts);
    expect((await patch({ breakEven: { pips: "10" } })).status).toBe(400);
    expect((await patch({ breakEven: { pips: 10, extra: 1 } })).status).toBe(400);
    expect((await patch({ breakEven: 10 })).status).toBe(400);
    // Pending orders take it too (see engine-order-break-even.test.tsx): the body is accepted and an unknown order is not found
    expect((await handleEngineRequest({ method: "PATCH", path: "/v1/accounts/acc_1/orders/x", headers: { authorization: "Bearer good" }, body: { breakEven: { pips: 10 } } }, opts)).status).toBe(404);
    // Timer step (snapshot) with a new price, nobody sending anything: the stop moves to the entry
    now += 1000; feed.push(q("EURUSD", 1.0811, 1.0812, now));
    const after = await venue.snapshot("acc_1");
    expect(after.state.positions[0].stopLoss).toBe(1.0801);
    expect(after.state.journal?.[0].text).toBe(`Automatic break-even moved the stop loss of #${pos.id} buy 1.00 EURUSD to break-even 1.08010.`);
    // Removing over HTTP and through the local adapter
    const again = await new LocalGatewayAdapter(venue).modifyPosition("acc_1", pos.id, { breakEven: { pips: 30, lockPips: 5 } });
    expect(again.state.positions[0].breakEven).toEqual({ pips: 30, lockPips: 5 });
    expect((await gw.modifyPosition("acc_1", pos.id, { breakEven: null })).state.positions[0].breakEven).toBeUndefined();
  });
});

describe("terminal helpers for the automatic break-even", () => {
  const eur = findPair("EURUSD")!;
  it("reads the trigger and the locked pips", () => {
    expect(parseBreakEven("", "")).toEqual({ ok: true, value: null });
    expect(parseBreakEven(" 12,5 ", "")).toEqual({ ok: true, value: { pips: 12.5, lockPips: 0 } });
    expect(parseBreakEven("15", "2")).toEqual({ ok: true, value: { pips: 15, lockPips: 2 } });
    expect(parseBreakEven("", "2")).toMatchObject({ ok: false, error: expect.stringMatching(/type the profit in pips/) });
    expect(parseBreakEven("0.5", "")).toMatchObject({ ok: false, error: expect.stringMatching(/between 1 and 5000/) });
    expect(parseBreakEven("10.25", "")).toMatchObject({ ok: false });
    expect(parseBreakEven("10", "x")).toMatchObject({ ok: false, error: expect.stringMatching(/Pips to lock in/) });
  });
  it("checks and previews with the engine's own rules", () => {
    expect(breakEvenPreview(eur, "buy", 1.0801, { pips: 15, lockPips: 2 })).toEqual({ triggerAt: 1.0816, stopAt: 1.0803 });
    expect(breakEvenPreview(findPair("USDJPY")!, "sell", 150, { pips: 20, lockPips: 0.5 })).toEqual({ triggerAt: 149.8, stopAt: 149.995 });
    expect(breakEvenErrors(eur, "buy", 1.0801, 1.081, { pips: 15, lockPips: 2 }, 1.078)).toEqual([]);
    expect(breakEvenErrors(eur, "buy", 1.0801, undefined, { pips: 15, lockPips: 2 }, null)).toEqual([]);
    expect(breakEvenErrors(eur, "buy", 1.0801, 1.0817, { pips: 15, lockPips: 0 }, null)[0]).toMatch(/already 15 pips/);
    expect(breakEvenErrors(eur, "buy", 1.0801, 1.081, { pips: 15, lockPips: 15 }, null)[0]).toMatch(/less than the trigger/);
    expect(breakEvenErrors(eur, "buy", 1.0801, 1.081, { pips: 15, lockPips: 2 }, 1.0805)[0]).toMatch(/already locks in/);
  });
  it("sends only what changed", () => {
    expect(breakEvenChange(undefined, null)).toBeUndefined();
    expect(breakEvenChange({ pips: 15 }, null)).toBeNull();
    expect(breakEvenChange({ pips: 15 }, { pips: 15, lockPips: 0 })).toBeUndefined();
    expect(breakEvenChange({ pips: 15 }, { pips: 15, lockPips: 1 })).toEqual({ pips: 15, lockPips: 1 });
    expect(breakEvenChange(undefined, { pips: 20, lockPips: 0 })).toEqual({ pips: 20 });
  });
});

describe("terminal: automatic break-even on the Positions tab", () => {
  afterEach(cleanup);
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(T0)); });
  afterEach(() => { vi.useRealTimers(); });

  it("sets it from the position editor, shows it in the table and the server moves the stop", async () => {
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
    await venue.place(account.accountId, { symbol: "EURUSD", side: "buy", type: "market", lots: 1, stopLoss: 1.078 });
    feed.push(q("EURUSD", 1.0811, 1.0812, Date.now()));
    render(<MemoryRouter initialEntries={["/trade"]}><Routes><Route path="/trade" element={<TradeAccess gateway={new LocalGatewayAdapter(venue)} />} /></Routes></MemoryRouter>);
    const positions = await screen.findByTestId("engine-positions");
    fireEvent.click(await within(positions).findByRole("button", { name: /Edit stop loss, take profit or volume of EURUSD/ }));
    const editor = screen.getByTestId("position-editor");
    expect(within(editor).getByTestId("break-even-outcome")).toHaveTextContent("Off. With a profit in pips, the trading server moves your stop loss to the entry");
    // Already 10 pips in profit: a 10-pip trigger is refused before sending
    fireEvent.click(within(editor).getByRole("button", { name: "At +10 pips" }));
    expect(within(editor).getByRole("alert")).toHaveTextContent("already 10 pips or more in profit");
    expect(within(editor).getByRole("button", { name: "Save levels" })).toBeDisabled();
    fireEvent.click(within(editor).getByRole("button", { name: "At +20 pips" }));
    fireEvent.change(within(editor).getByLabelText("Lock in (pips)"), { target: { value: "2" } });
    expect(within(editor).getByTestId("break-even-outcome")).toHaveTextContent("When the bid reaches 1.08210 (20 pips in profit), the stop loss moves to 1.08030 (entry + 2 pips), locking in about $20.00 before commission");
    await act(async () => { fireEvent.click(within(editor).getByRole("button", { name: "Save levels" })); });
    expect(await screen.findByTestId("position-notice")).toHaveTextContent("automatic break-even at +20 pips (stop to 1.08030)");
    const id = (await venue.snapshot(account.accountId)).state.positions[0].id;
    expect((await venue.snapshot(account.accountId)).state.positions[0].breakEven).toEqual({ pips: 20, lockPips: 2 });
    expect(within(screen.getByTestId("engine-positions")).getByTestId(`be-${id}`)).toHaveTextContent("BE +20p");
    // The price runs 20 pips: the server moves the stop on its own
    feed.push(q("EURUSD", 1.0821, 1.0822, Date.now()));
    expect((await venue.snapshot(account.accountId)).state.positions[0].stopLoss).toBe(1.0803);
  });
});
