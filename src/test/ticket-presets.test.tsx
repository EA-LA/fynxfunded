import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Quote, RuleSet } from "@/engine/types";
import { buildSpecs, LocalVenue, MemoryStore, StaticQuoteFeed } from "@/engine/venue";
import { LocalGatewayAdapter } from "@/engine/gateway";
import { FOREX_PAIRS } from "@/trade-access/instruments";
import {
  applyPreset, loadPresets, matchingPreset, presetFromTicket, presetSummary, PRESETS_KEY, PRESETS_MAX, removePreset, savePresets, upsertPreset,
  type TicketFields, type TicketPreset,
} from "@/trade-access/ticket-presets";

const mocks = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { userId: "u1" }, signOut: vi.fn(async () => {}) }) }));
vi.mock("@/services/funded-access", () => ({ fundedAccessCall: mocks.call }));
vi.mock("@/components/ThemeToggle", () => ({ default: () => null }));
vi.mock("@/trade-access/TvWidget", () => ({ default: ({ title }: { title: string }) => <div data-testid="tv-widget">{title}</div>, readLiveConsent: () => false, saveLiveConsent: () => {} }));
import TradeAccess from "@/trade-access/TradeAccess";

const empty: TicketFields = { lots: "0.10", sl: "", tp: "", trail: "", partPips: "", partLots: "", partBreakEven: true, bePips: "", beLock: "", deviation: "" };
const swing: TicketFields = { lots: "1", sl: "25", tp: "60", trail: "", partPips: "30", partLots: "0,5", partBreakEven: true, bePips: "15", beLock: "2", deviation: "1.5" };
const memory = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m }; };
const ok = (r: ReturnType<typeof presetFromTicket>) => { if ("errors" in r) throw new Error(r.errors.join(" ")); return r.preset; };

describe("ticket presets: checks and storage", () => {
  it("saves a set-up in canonical form, with or without the volume", () => {
    const p = ok(presetFromTicket("  Swing   NY ", swing, true));
    expect(p).toEqual({ name: "Swing NY", lots: "1.00", sl: "25", tp: "60", trail: "", partPips: "30", partLots: "0.50", partBreakEven: true, bePips: "15", beLock: "2", deviation: "1.5" });
    expect(presetSummary(p)).toBe("1.00 lots · SL 25p · TP 60p · part 0.50 at +30p then BE · BE +15p lock 2p · protection 1.5p");
    const noLots = ok(presetFromTicket("Swing", swing, false));
    expect("lots" in noLots).toBe(false);
    // Volume kept from the ticket when the preset has none; every other field replaced
    expect(applyPreset(noLots, { ...empty, lots: "0.30", trail: "40" })).toEqual({ ...swing, lots: "0.30", partLots: "0.50", trail: "" });
    expect(applyPreset(p, empty).lots).toBe("1.00");
  });

  it("refuses wrong set-ups in plain words, with the ticket's own checks", () => {
    const errs = (f: Partial<TicketFields>, name = "X", lots = true) => { const r = presetFromTicket(name, { ...empty, ...f }, lots); return "errors" in r ? r.errors : []; };
    expect(errs({ sl: "20" }, " ")).toEqual(["Give the preset a name, like “Scalp” or “Swing”."]);
    expect(errs({ sl: "20" }, "A name that is far too long to fit")).toEqual(["Preset names are at most 24 characters."]);
    expect(errs({ lots: "abc", sl: "20" })[0]).toMatch(/^Volume: type the lots/);
    expect(errs({ sl: "-3" })).toEqual(["Stop loss: type a distance in pips above 0, or clear it."]);
    expect(errs({ trail: "0.2" })[0]).toMatch(/Trailing stop must be between/);
    expect(errs({ deviation: "abc" })[0]).toMatch(/^Price protection/);
    expect(errs({ partPips: "20" })).toEqual(["Partial take profit: type both the pips and the lots to close, or clear both."]);
    expect(errs({ partPips: "20", partLots: "0.105" })[0]).toMatch(/0\.01 steps/);
    expect(errs({ tp: "20", partPips: "20", partLots: "0.05" })[0]).toMatch(/closer than the take profit \(20 pips\)/);
    // Against the saved volume only when the volume is saved
    expect(errs({ partPips: "10", partLots: "0.10" })[0]).toMatch(/between 0.01 and 0.09 lots/);
    expect(errs({ partPips: "10", partLots: "0.10" }, "X", false)).toEqual([]);
    expect(errs({ bePips: "10", beLock: "10" })[0]).toMatch(/less than the trigger/);
    expect(errs({ tp: "10", bePips: "10" })[0]).toMatch(/before the take profit \(10 pips\)/);
    expect(errs({}, "X", false)).toEqual(["Nothing to save yet: set a stop loss, take profit, trailing stop, partial take profit, break-even or price protection first."]);
    expect(errs({})).toEqual([]); // the volume alone is a set-up
  });

  it("keeps up to 8, replaces by name, removes, and drops anything malformed when loading", () => {
    let list: TicketPreset[] = [];
    for (let i = 1; i <= PRESETS_MAX; i++) { const r = upsertPreset(list, ok(presetFromTicket(`P${i}`, { ...empty, sl: String(i) }, false))); if ("error" in r) throw new Error(r.error); list = r.list; }
    expect(upsertPreset(list, ok(presetFromTicket("P9", { ...empty, sl: "9" }, false)))).toEqual({ error: "You can keep up to 8 presets. Remove one first, or save under an existing name to replace it." });
    const replaced = upsertPreset(list, ok(presetFromTicket("p3", { ...empty, sl: "33" }, false)));
    expect(replaced).toMatchObject({ replaced: true });
    if ("error" in replaced) throw new Error();
    expect(replaced.list[2]).toMatchObject({ name: "p3", sl: "33" });
    expect(removePreset(replaced.list, "P3").map(p => p.name)).toEqual(["P1", "P2", "P4", "P5", "P6", "P7", "P8"]);

    const s = memory();
    expect(savePresets(replaced.list.slice(0, 2), s)).toBe(true);
    expect(loadPresets(s)).toEqual(replaced.list.slice(0, 2));
    s.setItem(PRESETS_KEY, JSON.stringify([{ name: "Good", sl: "10" }, { name: "good", sl: "11" }, { name: "Bad", trail: "0.1" }, { sl: "10" }, "x", null, { name: "Lots", lots: "0.5" }]));
    expect(loadPresets(s).map(p => [p.name, p.sl, p.lots])).toEqual([["Good", "10", undefined], ["Lots", "", "0.50"]]);
    s.setItem(PRESETS_KEY, "{not json");
    expect(loadPresets(s)).toEqual([]);
    expect(loadPresets(null)).toEqual([]);
    expect(savePresets([], { setItem: () => { throw new Error("quota"); } })).toBe(false);
  });

  it("knows which preset the ticket matches", () => {
    const a = ok(presetFromTicket("A", swing, false)), b = ok(presetFromTicket("B", swing, true));
    expect(matchingPreset([a], { ...swing, partLots: "0.5", lots: "2" })?.name).toBe("A");
    expect(matchingPreset([b], { ...swing, lots: "2" })).toBeNull();
    expect(matchingPreset([b], { ...swing, lots: "1.00" })?.name).toBe("B");
    expect(matchingPreset([a], { ...swing, partBreakEven: false })).toBeNull();
    expect(matchingPreset([a], { ...swing, tp: "61" })).toBeNull();
  });
});

const T0 = Date.parse("2026-11-04T10:00:00Z"); // a Wednesday, market open
const rules: RuleSet = { startingBalance: 10000, dailyLossPercent: 5, maxLossPercent: 10, profitTargetPercent: 8, minTradingDays: 1, resetHourUtc: 22 };
const specs = buildSpecs(FOREX_PAIRS, { leverage: 30, commissionPerLotPerSide: 3.5, maxLots: 50 });
const q = (symbol: string, bid: number, ask: number, time = T0): Quote => ({ symbol, bid, ask, time });

describe("terminal: ticket presets", () => {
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

  it("saves the ticket's set-up, applies it in one tap and the order carries it", async () => {
    const { venue, account, ticket } = await setup();
    const presets = within(ticket).getByTestId("ticket-presets");
    // Nothing set yet: saving without the volume explains why
    fireEvent.click(within(presets).getByRole("button", { name: /Save this set-up/ }));
    fireEvent.click(within(presets).getByLabelText(/Save the volume too/));
    fireEvent.change(within(presets).getByLabelText("Preset name"), { target: { value: "Swing" } });
    fireEvent.click(within(presets).getByRole("button", { name: "Save" }));
    expect(within(presets).getByRole("alert")).toHaveTextContent("Nothing to save yet");

    fireEvent.change(within(ticket).getByLabelText("Volume (lots)"), { target: { value: "1.00" } });
    fireEvent.change(within(ticket).getByLabelText("Stop loss (pips)"), { target: { value: "20" } });
    fireEvent.change(within(ticket).getByLabelText("Take profit (pips)"), { target: { value: "60" } });
    fireEvent.click(within(ticket).getByText(/More options/));
    fireEvent.change(within(ticket).getByLabelText("Partial take profit, pips in profit"), { target: { value: "30" } });
    fireEvent.change(within(ticket).getByLabelText("Lots to close at the partial take profit"), { target: { value: "0.50" } });
    fireEvent.click(within(presets).getByLabelText(/Save the volume too/));
    fireEvent.click(within(presets).getByRole("button", { name: "Save" }));
    expect(within(presets).getByTestId("preset-note")).toHaveTextContent("Saved “Swing”: 1.00 lots · SL 20p · TP 60p · part 0.50 at +30p then BE.");
    expect(JSON.parse(localStorage.getItem(PRESETS_KEY)!)).toHaveLength(1);
    expect(within(presets).getByRole("button", { name: /Apply preset Swing/ })).toHaveAttribute("aria-pressed", "true");

    // Change the ticket, then one tap puts the set-up back (and clears anything else)
    fireEvent.change(within(ticket).getByLabelText("Volume (lots)"), { target: { value: "0.10" } });
    fireEvent.change(within(ticket).getByLabelText("Stop loss (pips)"), { target: { value: "" } });
    fireEvent.change(within(ticket).getByLabelText("Trailing stop (pips)"), { target: { value: "15" } });
    expect(within(presets).getByRole("button", { name: /Apply preset Swing/ })).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(within(presets).getByRole("button", { name: /Apply preset Swing/ }));
    expect(within(presets).getByTestId("preset-note")).toHaveTextContent("Applied “Swing”");
    expect(within(ticket).getByLabelText("Volume (lots)")).toHaveValue("1.00");
    expect(within(ticket).getByLabelText("Stop loss (pips)")).toHaveValue("20");
    expect(within(ticket).getByLabelText("Trailing stop (pips)")).toHaveValue("");

    // Applying never sends: the order still goes through the review
    expect((await venue.snapshot(account.accountId)).state.positions).toEqual([]);
    fireEvent.click(within(ticket).getByTestId("buy-button"));
    await act(async () => { fireEvent.click(within(ticket).getByTestId("confirm-order")); });
    expect(await within(ticket).findByTestId("order-sent")).toHaveTextContent("Bought 1.00 EURUSD, partial take profit 0.50 lots at 1.08310 then stop to break-even.");
    expect((await venue.snapshot(account.accountId)).state.positions[0]).toMatchObject({ lots: 1, stopLoss: 1.0781, takeProfit: 1.0861, partialTake: { price: 1.0831, lots: 0.5, breakEven: true } });
  });

  it("loads saved presets, replaces one by name and removes one", async () => {
    savePresets([ok(presetFromTicket("Scalp", { ...empty, sl: "8", tp: "12", deviation: "0.5" }, false)), ok(presetFromTicket("Runner", { ...empty, sl: "30", trail: "20" }, false))]);
    const { ticket } = await setup();
    const presets = within(ticket).getByTestId("ticket-presets");
    fireEvent.click(within(presets).getByRole("button", { name: /Apply preset Scalp/ }));
    expect(within(ticket).getByLabelText("Volume (lots)")).toHaveValue("0.10"); // no volume saved: kept
    expect(within(ticket).getByLabelText("Take profit (pips)")).toHaveValue("12");
    expect(within(ticket).getByTestId("ticket-more")).toHaveTextContent("price protection");

    fireEvent.change(within(ticket).getByLabelText("Take profit (pips)"), { target: { value: "15" } });
    fireEvent.click(within(presets).getByRole("button", { name: /^Save$/ }));
    expect(within(presets).getByLabelText("Preset name")).toHaveValue("");
    fireEvent.change(within(presets).getByLabelText("Preset name"), { target: { value: "scalp" } });
    fireEvent.click(within(presets).getByLabelText(/Save the volume too/));
    fireEvent.click(within(presets).getByRole("button", { name: "Save" }));
    expect(within(presets).getByTestId("preset-note")).toHaveTextContent("Updated “scalp”: SL 8p · TP 15p · protection 0.5p.");
    expect(loadPresets().map(p => [p.name, p.tp])).toEqual([["scalp", "15"], ["Runner", ""]]);

    fireEvent.click(within(presets).getByRole("button", { name: "Remove preset Runner" }));
    expect(within(presets).queryByRole("button", { name: /Apply preset Runner/ })).toBeNull();
    expect(loadPresets().map(p => p.name)).toEqual(["scalp"]);
  });
});
