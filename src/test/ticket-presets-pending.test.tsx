import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Quote, RuleSet } from "@/engine/types";
import { buildSpecs, LocalVenue, MemoryStore, StaticQuoteFeed } from "@/engine/venue";
import { LocalGatewayAdapter } from "@/engine/gateway";
import { FOREX_PAIRS } from "@/trade-access/instruments";
import { toLocalInput } from "@/trade-access/expiry";
import {
  applyPending, checkPending, loadPresets, matchingPreset, pendingEntry, pendingPrefill, pendingSideProblem, presetFromTicket, presetSummary, PRESETS_KEY, savePresets,
  type PendingDraft, type TicketFields,
} from "@/trade-access/ticket-presets";

const mocks = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { userId: "u1" }, signOut: vi.fn(async () => {}) }) }));
vi.mock("@/services/funded-access", () => ({ fundedAccessCall: mocks.call }));
vi.mock("@/components/ThemeToggle", () => ({ default: () => null }));
vi.mock("@/trade-access/TvWidget", () => ({ default: ({ title }: { title: string }) => <div data-testid="tv-widget">{title}</div>, readLiveConsent: () => false, saveLiveConsent: () => {} }));
import TradeAccess from "@/trade-access/TradeAccess";

const empty: TicketFields = { lots: "0.10", sl: "", tp: "", trail: "", partPips: "", partLots: "", partBreakEven: true, bePips: "", beLock: "", deviation: "" };
const dip: PendingDraft = { type: "limit", side: "buy", distance: "15", expiry: "gtc", hours: "" };
const ok = (r: ReturnType<typeof presetFromTicket>) => { if ("errors" in r) throw new Error(r.errors.join(" ")); return r.preset; };
const EU = { bid: 1.08, ask: 1.0801 };

describe("pending order presets: checks and prices", () => {
  it("checks the pending set-up in plain words", () => {
    expect(checkPending({ ...dip, distance: "15,25" })).toEqual({ value: { type: "limit", side: "buy", distance: "15.3", expiry: "gtc", hours: "" } });
    expect(checkPending({ ...dip, expiry: "hours", hours: "6" })).toMatchObject({ value: { expiry: "hours", hours: "6" } });
    const errs = (d: Partial<PendingDraft>) => { const r = checkPending({ ...dip, ...d }); return "errors" in r ? r.errors : []; };
    expect(errs({ distance: "" })[0]).toMatch(/distance from the price in pips, from 0\.1 to 5000/);
    expect(errs({ distance: "0.04" })).toHaveLength(1);
    expect(errs({ distance: "5001" })).toHaveLength(1);
    expect(errs({ distance: "abc" })).toHaveLength(1);
    expect(errs({ expiry: "hours", hours: "" })).toEqual(["Pending order expiry: type whole hours from 1 to 720."]);
    expect(errs({ expiry: "hours", hours: "1.5" })).toHaveLength(1);
    expect(errs({ expiry: "hours", hours: "721" })).toHaveLength(1);
    expect(errs({ side: "x" as never })).toEqual(["Pending order: choose buy or sell."]);
  });

  it("works out the entry from the ask for buys and the bid for sells, on the price steps", () => {
    expect(pendingEntry({ type: "limit", side: "buy", distance: "15" }, EU, 0.0001, 5)).toBe(1.0786);
    expect(pendingEntry({ type: "stop", side: "buy", distance: "15" }, EU, 0.0001, 5)).toBe(1.0816);
    expect(pendingEntry({ type: "limit", side: "sell", distance: "10.5" }, EU, 0.0001, 5)).toBe(1.08105);
    expect(pendingEntry({ type: "stop", side: "sell", distance: "20" }, EU, 0.0001, 5)).toBe(1.078);
    expect(pendingEntry({ type: "limit", side: "buy", distance: "25" }, { bid: 150.2, ask: 150.212 }, 0.01, 3)).toBe(149.962);
    expect(pendingEntry({ type: "limit", side: "buy", distance: "15" }, null, 0.0001, 5)).toBeNull();
    expect(pendingEntry({ type: "stop", side: "sell", distance: "5000" }, { bid: 0.3, ask: 0.3001 }, 0.0001, 5)).toBeNull(); // would be below zero
  });

  it("warns when a pending price is on the wrong side, like the trading server", () => {
    expect(pendingSideProblem("buy", "limit", 1.079, EU, 5)).toBeNull();
    expect(pendingSideProblem("buy", "limit", 1.0805, EU, 5)).toBe("A buy limit must be below the current ask (1.08010); the trading server would refuse 1.08050. To buy once the price rises through it, use a stop order.");
    expect(pendingSideProblem("sell", "stop", 1.081, EU, 5)).toBe("A sell stop must be below the current bid (1.08000); the trading server would refuse 1.08100. To sell once the price rises back to it, use a limit order.");
    expect(pendingSideProblem("sell", "limit", 1.081, EU, 5)).toBeNull();
    expect(pendingSideProblem("buy", "stop", 1.0801, EU, 5)).toMatch(/must be above the current ask/); // at the price is refused too
    expect(pendingSideProblem("buy", "limit", 1.2, null, 5)).toBeNull(); // no price: nothing to compare
  });

  it("prefills the side, distance and a reusable expiry from the ticket", () => {
    const now = Date.parse("2026-11-04T10:00:00Z");
    expect(pendingPrefill("limit", "1.07900", EU, 0.0001, { choice: "gtc", at: null }, now)).toEqual({ type: "limit", side: "buy", distance: "11", expiry: "gtc", hours: "" });
    expect(pendingPrefill("limit", "1.0815", EU, 0.0001, { choice: "today", at: null }, now)).toMatchObject({ side: "sell", distance: "15", expiry: "today" });
    expect(pendingPrefill("stop", "1.0830", EU, 0.0001, { choice: "date", at: now + 5.4 * 3_600_000 }, now)).toMatchObject({ side: "buy", distance: "29", expiry: "hours", hours: "5" });
    // Inside the spread or no price: side unknown, distance left for the trader
    expect(pendingPrefill("limit", "1.08005", EU, 0.0001, { choice: "gtc", at: null }, now)).toMatchObject({ side: "buy", distance: "" });
    expect(pendingPrefill("limit", "1.079", null, 0.0001, { choice: "gtc", at: null }, now)).toMatchObject({ distance: "" });
  });

  it("saves, reloads, summarises, matches and applies a pending set-up", () => {
    const p = ok(presetFromTicket("Dip buy", { ...empty, sl: "20", tp: "40" }, false, { ...dip, expiry: "hours", hours: "4" }));
    expect(p.pending).toEqual({ type: "limit", side: "buy", distance: "15", expiry: "hours", hours: "4" });
    expect(presetSummary(p)).toBe("buy limit 15p below · 4h · SL 20p · TP 40p");
    // A pending set-up alone is enough to save
    expect("preset" in presetFromTicket("Only", empty, false, dip)).toBe(true);
    expect(presetFromTicket("Bad", empty, false, { ...dip, distance: "" })).toMatchObject({ errors: [expect.stringMatching(/^Pending order: type the distance/)] });

    const s = new Map<string, string>();
    const store = { getItem: (k: string) => s.get(k) ?? null, setItem: (k: string, v: string) => void s.set(k, v) };
    savePresets([p], store);
    expect(loadPresets(store)).toEqual([p]);
    s.set(PRESETS_KEY, JSON.stringify([{ name: "Broken", sl: "10", pending: { type: "limit", side: "buy", distance: "-1", expiry: "gtc" } }, { name: "Odd", pending: "x" }, { name: "Plain", sl: "10" }]));
    expect(loadPresets(store).map(x => x.name)).toEqual(["Plain"]);

    const fields = { ...empty, sl: "20", tp: "40" };
    expect(matchingPreset([p], fields, "limit")?.name).toBe("Dip buy");
    expect(matchingPreset([p], fields, "market")).toBeNull();
    expect(matchingPreset([p], fields, "stop")).toBeNull();

    const now = Date.parse("2026-11-04T10:00:00Z");
    expect(applyPending(p.pending!, EU, 0.0001, 5, now, toLocalInput)).toEqual({ type: "limit", entry: "1.07860", expiryChoice: "date", expiryText: toLocalInput(now + 4 * 3_600_000) });
    expect(applyPending({ ...p.pending!, expiry: "today" }, null, 0.0001, 5, now, toLocalInput)).toEqual({ type: "limit", entry: "", expiryChoice: "today", expiryText: "" });
  });
});

const T0 = Date.parse("2026-11-04T10:00:00Z"); // a Wednesday, market open
const rules: RuleSet = { startingBalance: 10000, dailyLossPercent: 5, maxLossPercent: 10, profitTargetPercent: 8, minTradingDays: 1, resetHourUtc: 22 };
const specs = buildSpecs(FOREX_PAIRS, { leverage: 30, commissionPerLotPerSide: 3.5, maxLots: 50 });
const q = (symbol: string, bid: number, ask: number, time = T0): Quote => ({ symbol, bid, ask, time });

describe("terminal: pending order presets", () => {
  beforeEach(() => { localStorage.clear(); vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(T0)); });
  afterEach(() => { cleanup(); vi.useRealTimers(); localStorage.clear(); });

  async function setup() {
    const account = {
      accountId: "acc-1234567890", challengeId: "ch-1", orderId: "o1", platform: "FYNX Trade", status: "active", activationStatus: "active",
      currentPhase: 1, startingBalance: 10000, balance: 10000, equity: 10000, tradingEnabled: true, tradingHoldReason: "",
      rules: { profit_target_percent: "8", daily_loss_percent: "5", max_loss_percent: "10", min_trading_days: 5 },
    };
    mocks.call.mockReset().mockImplementation(async (_n: string, d: { action: string }) => d.action === "list" ? { accounts: [account] } : account);
    const venue = new LocalVenue(specs, new MemoryStore(), async () => ({ ...rules, minTradingDays: 5 }), { maxQuoteAgeMs: 60_000 });
    const feed = new StaticQuoteFeed(); venue.connect(feed);
    feed.push(q("EURUSD", 1.08, 1.0801, Date.now()));
    await venue.open(account.accountId);
    render(<MemoryRouter initialEntries={["/trade"]}><Routes><Route path="/trade" element={<TradeAccess gateway={new LocalGatewayAdapter(venue)} />} /></Routes></MemoryRouter>);
    const ticket = await screen.findByTestId("order-ticket");
    await within(ticket).findByText(/Spread 1\.0 pips/);
    return { venue, account, ticket };
  }

  it("saves a limit order as a pending set-up and places it again from the live price", async () => {
    const { venue, account, ticket } = await setup();
    const presets = within(ticket).getByTestId("ticket-presets");
    fireEvent.change(within(ticket).getByLabelText("Order type"), { target: { value: "limit" } });
    fireEvent.change(within(ticket).getByLabelText("Limit price"), { target: { value: "1.07900" } });
    fireEvent.change(within(ticket).getByLabelText("Stop loss (pips)"), { target: { value: "20" } });
    fireEvent.click(within(ticket).getByText(/More options/));
    fireEvent.change(within(ticket).getByLabelText("Expiry"), { target: { value: "today" } });

    fireEvent.click(within(presets).getByRole("button", { name: /Save this set-up/ }));
    const form = within(presets).getByTestId("preset-pending");
    // Prefilled from the typed price: a buy limit 11 pips below the ask, until the day ends
    expect(within(form).getByLabelText("Pending preset side")).toHaveValue("buy");
    expect(within(form).getByLabelText("Pending preset distance in pips")).toHaveValue("11");
    expect(within(form).getByLabelText("Pending preset expiry")).toHaveValue("today");
    fireEvent.change(within(form).getByLabelText("Pending preset distance in pips"), { target: { value: "15" } });
    fireEvent.click(within(presets).getByLabelText(/Save the volume too/));
    fireEvent.change(within(presets).getByLabelText("Preset name"), { target: { value: "Dip buy" } });
    fireEvent.click(within(presets).getByRole("button", { name: "Save" }));
    expect(within(presets).getByTestId("preset-note")).toHaveTextContent("Saved “Dip buy”: buy limit 15p below · till day end · SL 20p.");

    // Back to a market order with other values; the price moves
    fireEvent.change(within(ticket).getByLabelText("Order type"), { target: { value: "market" } });
    fireEvent.change(within(ticket).getByLabelText("Stop loss (pips)"), { target: { value: "" } });
    expect(within(presets).getByRole("button", { name: /Apply preset Dip buy/ })).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(within(presets).getByRole("button", { name: /Apply preset Dip buy/ }));
    expect(within(ticket).getByLabelText("Order type")).toHaveValue("limit");
    expect(within(ticket).getByLabelText("Limit price")).toHaveValue("1.07860");
    expect(within(ticket).getByLabelText("Stop loss (pips)")).toHaveValue("20");
    expect(within(ticket).getByLabelText("Expiry")).toHaveValue("today");
    expect(within(presets).getByTestId("preset-note")).toHaveTextContent("Applied “Dip buy”: buy limit at 1.07860, 15 pips below the ask now. Press BUY to review");
    expect(within(presets).getByRole("button", { name: /Apply preset Dip buy/ })).toHaveAttribute("aria-pressed", "true");

    // Applying never sends; the trader still reviews and confirms
    expect((await venue.snapshot(account.accountId)).state.orders).toEqual([]);
    fireEvent.click(within(ticket).getByTestId("buy-button"));
    expect(within(ticket).queryByTestId("review-pending-side")).toBeNull();
    await act(async () => { fireEvent.click(within(ticket).getByTestId("confirm-order")); });
    expect(await within(ticket).findByTestId("order-sent")).toHaveTextContent(/limit order placed, expires/);
    expect((await venue.snapshot(account.accountId)).state.orders[0]).toMatchObject({ side: "buy", type: "limit", price: 1.0786, stopLoss: 1.0766, expiresAt: Date.parse("2026-11-04T22:00:00Z") });
  });

  it("warns in the review when the pending price is on the wrong side of the market", async () => {
    const { ticket } = await setup();
    fireEvent.change(within(ticket).getByLabelText("Order type"), { target: { value: "limit" } });
    fireEvent.change(within(ticket).getByLabelText("Limit price"), { target: { value: "1.07900" } });
    fireEvent.click(within(ticket).getByTestId("sell-button"));
    expect(within(ticket).getByTestId("review-pending-side")).toHaveTextContent("A sell limit must be above the current bid (1.08000); the trading server would refuse 1.07900. To sell once the price falls through it, use a stop order.");
    fireEvent.click(within(ticket).getByTestId("buy-button"));
    expect(within(ticket).queryByTestId("review-pending-side")).toBeNull();
  });

  it("a sell stop set-up switches the order type and sets an expiry hours from now", async () => {
    savePresets([ok(presetFromTicket("Breakout", empty, false, { type: "stop", side: "sell", distance: "10", expiry: "hours", hours: "2" }))]);
    const { ticket } = await setup();
    const presets = within(ticket).getByTestId("ticket-presets");
    fireEvent.click(within(presets).getByRole("button", { name: /Apply preset Breakout/ }));
    expect(within(ticket).getByLabelText("Order type")).toHaveValue("stop");
    expect(within(ticket).getByLabelText("Stop price")).toHaveValue("1.07900");
    expect(within(ticket).getByLabelText("Expiry")).toHaveValue("date");
    expect(within(ticket).getByLabelText("Expiry date and time (your time)")).toHaveValue(toLocalInput(T0 + 2 * 3_600_000));
  });
});
