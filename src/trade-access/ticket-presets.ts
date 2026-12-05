import { normalizeLots } from "./instruments";
import { parseDeviation, parseTrailing } from "./protection";
import { parsePips, ticketBreakEven, ticketPartialTake } from "./ticket";

/**
 * Saved order-ticket set-ups ("presets"): a trader's routine stop loss, take
 * profit, trailing stop, partial take profit, automatic break-even and price
 * protection (and optionally the volume), applied with one tap. Kept in this
 * browser only; nothing is sent to a server. Applying a preset only fills the
 * ticket: every order is still reviewed and confirmed as usual, and the
 * trading server checks it again.
 */

/** The ticket fields a preset can hold, as the ticket's own text fields. */
export interface TicketFields {
  lots: string;
  sl: string;
  tp: string;
  trail: string;
  partPips: string;
  partLots: string;
  partBreakEven: boolean;
  bePips: string;
  beLock: string;
  deviation: string;
}

/**
 * A pending order set-up kept in a preset: buy or sell, limit or stop, the
 * distance in pips from the live price, and how long the order stays. The
 * entry price is worked out from the price at the moment the preset is
 * applied, so the same preset works on any day and any pair.
 */
export interface PendingSetup {
  type: "limit" | "stop";
  side: "buy" | "sell";
  /** Pips from the ask (buys) or the bid (sells), as text like the other fields. */
  distance: string;
  expiry: PendingExpiry;
  /** Hours after applying, when `expiry` is "hours". */
  hours: string;
}
export type PendingExpiry = "gtc" | "today" | "hours";

/** A saved preset: a name plus the ticket set-up. `lots` is absent when the volume is not part of it; `pending` only for pending order set-ups. */
export interface TicketPreset extends Omit<TicketFields, "lots"> {
  name: string;
  lots?: string;
  pending?: PendingSetup;
}

/** What the save form holds for a pending set-up (text fields as typed). */
export interface PendingDraft {
  type: "limit" | "stop";
  side: "buy" | "sell";
  distance: string;
  expiry: PendingExpiry;
  hours: string;
}

export const PENDING_DISTANCE_MAX = 5000;
export const PENDING_HOURS_MAX = 720;

export const PRESETS_KEY = "fynx-trade-ticket-presets";
export const PRESETS_MAX = 8;
export const PRESET_NAME_MAX = 24;

const TEXT_KEYS = ["sl", "tp", "trail", "partPips", "partLots", "bePips", "beLock", "deviation"] as const;

const clean = (v: unknown) => (typeof v === "string" ? v.trim().replace(",", ".") : "");
const fmtPips = (v: number | null) => (v === null ? "" : String(v));

/**
 * Checks a ticket set-up and turns it into a preset in canonical form, with
 * the same plain-word checks the ticket uses. With `includeLots` the volume is
 * saved too; otherwise applying the preset keeps whatever volume is typed.
 */
export function presetFromTicket(name: string, fields: TicketFields, includeLots: boolean, pendingDraft: PendingDraft | null = null): { preset: TicketPreset } | { errors: string[] } {
  const errors: string[] = [];
  const n = name.trim().replace(/\s+/g, " ");
  if (!n) errors.push("Give the preset a name, like “Scalp” or “Swing”.");
  else if (n.length > PRESET_NAME_MAX) errors.push(`Preset names are at most ${PRESET_NAME_MAX} characters.`);

  const lots = includeLots ? normalizeLots(clean(fields.lots)) : null;
  if (includeLots && lots === null) errors.push("Volume: type the lots to save (like 0.50) or untick “Save the volume too”.");

  const pipField = (label: string, text: string) => {
    const t = clean(text);
    if (!t) return null;
    const v = parsePips(t);
    if (v === null) errors.push(`${label}: type a distance in pips above 0, or clear it.`);
    return v;
  };
  const sl = pipField("Stop loss", fields.sl), tp = pipField("Take profit", fields.tp);

  const trail = parseTrailing(clean(fields.trail));
  if ("error" in trail) errors.push(trail.error);
  const dev = parseDeviation(clean(fields.deviation));
  if ("error" in dev) errors.push(dev.error);

  // Partial take profit: both fields or neither, checked against the take profit (and the volume when saved).
  const partPipsText = clean(fields.partPips), partLotsText = clean(fields.partLots);
  const partPips = partPipsText ? parsePips(partPipsText) : null;
  const partLotsNum = partLotsText ? Number(partLotsText) : null;
  if (partPipsText && partPips === null) errors.push("Partial take profit: pips must be a number above 0.");
  if (partLotsText && !(partLotsNum !== null && Number.isFinite(partLotsNum) && partLotsNum >= 0.01 && Math.abs(Math.round(partLotsNum * 100) - partLotsNum * 100) < 1e-6)) errors.push("Partial take profit: lots must be 0.01 or more, in 0.01 steps (like 0.50).");
  else if (partPipsText || partLotsText) {
    const check = ticketPartialTake("buy", null, lots, tp, { pips: partPips, lots: partLotsNum, breakEven: !!fields.partBreakEven }, 0.0001, 5);
    errors.push(...check.errors.filter(e => !errors.includes(e)));
  }

  const be = ticketBreakEven(clean(fields.bePips), clean(fields.beLock), tp);
  errors.push(...be.errors);

  const pending = pendingDraft ? checkPending(pendingDraft) : null;
  if (pending && "errors" in pending) errors.push(...pending.errors);

  const preset: TicketPreset = {
    name: n,
    ...(lots !== null ? { lots: lots.toFixed(2) } : {}),
    sl: fmtPips(sl),
    tp: fmtPips(tp),
    trail: fmtPips(trail.ok ? trail.value : null),
    partPips: fmtPips(partPips),
    partLots: partLotsNum !== null && Number.isFinite(partLotsNum) ? partLotsNum.toFixed(2) : "",
    partBreakEven: partPipsText || partLotsText ? !!fields.partBreakEven : true,
    bePips: be.value ? String(be.value.pips) : "",
    beLock: be.value?.lockPips ? String(be.value.lockPips) : "",
    deviation: fmtPips(dev.ok ? dev.value : null),
    ...(pending && "value" in pending ? { pending: pending.value } : {}),
  };
  if (!errors.length && !preset.lots && !preset.pending && TEXT_KEYS.every(k => !preset[k])) errors.push("Nothing to save yet: set a stop loss, take profit, trailing stop, partial take profit, break-even or price protection first.");
  return errors.length ? { errors } : { preset };
}

/** Checks a pending set-up with the engine's own direction words; distance 0.1–5000 pips, hours 1–720. */
export function checkPending(d: PendingDraft): { value: PendingSetup } | { errors: string[] } {
  const errors: string[] = [];
  if (d.type !== "limit" && d.type !== "stop") errors.push("Pending order: choose limit or stop.");
  if (d.side !== "buy" && d.side !== "sell") errors.push("Pending order: choose buy or sell.");
  const dt = clean(d.distance);
  const dist = dt ? parsePips(dt) : null;
  if (dist === null || dist < 0.1 || dist > PENDING_DISTANCE_MAX) errors.push(`Pending order: type the distance from the price in pips, from 0.1 to ${PENDING_DISTANCE_MAX}.`);
  if (d.expiry !== "gtc" && d.expiry !== "today" && d.expiry !== "hours") errors.push("Pending order: choose how long it stays.");
  const ht = clean(d.hours);
  const hours = d.expiry === "hours" ? Number(ht) : null;
  if (hours !== null && !(ht && Number.isInteger(hours) && hours >= 1 && hours <= PENDING_HOURS_MAX)) errors.push(`Pending order expiry: type whole hours from 1 to ${PENDING_HOURS_MAX}.`);
  if (errors.length) return { errors };
  return { value: { type: d.type, side: d.side, distance: String(Math.round(dist! * 10) / 10), expiry: d.expiry, hours: hours !== null ? String(hours) : "" } };
}

/** "below the ask" etc.: where a pending order of this kind sits (buy limit below, buy stop above; the reverse for sells). */
export function pendingWhere(side: "buy" | "sell", type: "limit" | "stop"): { below: boolean; ref: "ask" | "bid" } {
  return { below: (type === "limit") === (side === "buy"), ref: side === "buy" ? "ask" : "bid" };
}

/** The entry price for a pending set-up at today's price, on the pair's price steps; null without a usable price. */
export function pendingEntry(p: Pick<PendingSetup, "type" | "side" | "distance">, quote: { bid: number; ask: number } | null | undefined, pipSize: number, digits: number): number | null {
  const d = parsePips(p.distance);
  if (!quote || d === null || !(quote.bid > 0) || !(quote.ask > 0)) return null;
  const w = pendingWhere(p.side, p.type);
  const ref = w.ref === "ask" ? quote.ask : quote.bid;
  const price = Number((ref + (w.below ? -1 : 1) * d * pipSize).toFixed(digits));
  return price > 0 ? price : null;
}

/**
 * Checks a typed pending price against today's price for the side, like the
 * trading server does. Returns a plain warning when it is on the wrong side
 * (the server would refuse it), otherwise null.
 */
export function pendingSideProblem(side: "buy" | "sell", type: "limit" | "stop", price: number, quote: { bid: number; ask: number } | null | undefined, digits: number): string | null {
  if (!quote || !Number.isFinite(price) || price <= 0) return null;
  const w = pendingWhere(side, type);
  const ref = w.ref === "ask" ? quote.ask : quote.bid;
  if (w.below ? price < ref : price > ref) return null;
  return `A ${side} ${type} must be ${w.below ? "below" : "above"} the current ${w.ref} (${ref.toFixed(digits)}); the trading server would refuse ${price.toFixed(digits)}.${type === "limit" ? ` To ${side} once the price ${w.below ? "rises" : "falls"} through it, use a stop order.` : ` To ${side} once the price ${w.below ? "rises" : "falls"} back to it, use a limit order.`}`;
}

/**
 * The save form's starting values from what the ticket holds: the side and
 * distance implied by the typed price (when it sits on a clear side of the
 * market), and the ticket's expiry turned into a reusable one.
 */
export function pendingPrefill(type: "limit" | "stop", entryText: string, quote: { bid: number; ask: number } | null | undefined, pipSize: number, expiry: { choice: "gtc" | "today" | "date"; at: number | null }, now: number): PendingDraft {
  const entry = Number(clean(entryText));
  let side: "buy" | "sell" = "buy", distance = "";
  if (quote && entryText.trim() && Number.isFinite(entry) && entry > 0) {
    // A limit below the ask is a buy, above the bid a sell; a stop above the ask is a buy, below the bid a sell.
    const buyFits = type === "limit" ? entry < quote.ask : entry > quote.ask;
    const sellFits = type === "limit" ? entry > quote.bid : entry < quote.bid;
    if (buyFits !== sellFits) {
      side = buyFits ? "buy" : "sell";
      const pips = Math.round((Math.abs(entry - (side === "buy" ? quote.ask : quote.bid)) / pipSize) * 10) / 10;
      if (pips >= 0.1) distance = String(pips);
    }
  }
  const hours = expiry.choice === "date" && expiry.at !== null ? Math.max(1, Math.min(PENDING_HOURS_MAX, Math.round((expiry.at - now) / 3_600_000))) : null;
  return { type, side, distance, expiry: expiry.choice === "today" ? "today" : hours !== null ? "hours" : "gtc", hours: hours !== null ? String(hours) : "" };
}

/** "Buy limit 15p below" + expiry, in plain words. */
export function pendingSummary(p: PendingSetup): string {
  const w = pendingWhere(p.side, p.type);
  return `${p.side} ${p.type} ${p.distance}p ${w.below ? "below" : "above"} · ${p.expiry === "gtc" ? "GTC" : p.expiry === "today" ? "till day end" : `${p.hours}h`}`;
}

/** Reads one stored preset, re-checking it; anything malformed is dropped. */
function readPreset(raw: unknown): TicketPreset | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.name !== "string") return null;
  const fields: TicketFields = {
    lots: typeof r.lots === "string" ? r.lots : "",
    sl: clean(r.sl), tp: clean(r.tp), trail: clean(r.trail), partPips: clean(r.partPips), partLots: clean(r.partLots),
    partBreakEven: r.partBreakEven !== false, bePips: clean(r.bePips), beLock: clean(r.beLock), deviation: clean(r.deviation),
  };
  let pending: PendingDraft | null = null;
  if (r.pending !== undefined) {
    if (!r.pending || typeof r.pending !== "object") return null;
    const pd = r.pending as Record<string, unknown>;
    pending = { type: pd.type as PendingDraft["type"], side: pd.side as PendingDraft["side"], distance: clean(pd.distance), expiry: pd.expiry as PendingExpiry, hours: clean(pd.hours) };
  }
  const out = presetFromTicket(r.name, fields, typeof r.lots === "string", pending);
  return "preset" in out ? out.preset : null;
}

export function loadPresets(storage: Pick<Storage, "getItem"> | null = typeof localStorage === "undefined" ? null : localStorage): TicketPreset[] {
  try {
    const raw = JSON.parse(storage?.getItem(PRESETS_KEY) || "[]");
    if (!Array.isArray(raw)) return [];
    const out: TicketPreset[] = [];
    for (const item of raw) {
      const p = readPreset(item);
      if (p && !out.some(o => o.name.toLowerCase() === p.name.toLowerCase())) out.push(p);
      if (out.length >= PRESETS_MAX) break;
    }
    return out;
  } catch { return []; }
}

export function savePresets(list: TicketPreset[], storage: Pick<Storage, "setItem"> | null = typeof localStorage === "undefined" ? null : localStorage): boolean {
  try { storage?.setItem(PRESETS_KEY, JSON.stringify(list.slice(0, PRESETS_MAX))); return !!storage; } catch { return false; }
}

/** Adds a preset, replacing one with the same name (any capitalisation) in place. */
export function upsertPreset(list: TicketPreset[], preset: TicketPreset): { list: TicketPreset[]; replaced: boolean } | { error: string } {
  const i = list.findIndex(p => p.name.toLowerCase() === preset.name.toLowerCase());
  if (i >= 0) return { list: list.map((p, j) => (j === i ? preset : p)), replaced: true };
  if (list.length >= PRESETS_MAX) return { error: `You can keep up to ${PRESETS_MAX} presets. Remove one first, or save under an existing name to replace it.` };
  return { list: [...list, preset], replaced: false };
}

export function removePreset(list: TicketPreset[], name: string): TicketPreset[] {
  return list.filter(p => p.name.toLowerCase() !== name.toLowerCase());
}

/**
 * The ticket fields after applying a preset: every set-up field is replaced
 * (empty when the preset has it off), so nothing from the previous set-up is
 * left behind. The volume changes only when the preset saved one.
 */
export function applyPreset(preset: TicketPreset, current: TicketFields): TicketFields {
  return {
    lots: preset.lots ?? current.lots,
    sl: preset.sl, tp: preset.tp, trail: preset.trail,
    partPips: preset.partPips, partLots: preset.partLots, partBreakEven: preset.partBreakEven,
    bePips: preset.bePips, beLock: preset.beLock, deviation: preset.deviation,
  };
}

/**
 * The ticket fields to set for a pending set-up applied now: order type, the
 * entry price from today's price (empty without one), and the expiry choice
 * with its date field for "hours" set-ups.
 */
export function applyPending(p: PendingSetup, quote: { bid: number; ask: number } | null | undefined, pipSize: number, digits: number, now: number, toLocalInput: (ms: number) => string): { type: "limit" | "stop"; entry: string; expiryChoice: "gtc" | "today" | "date"; expiryText: string } {
  const price = pendingEntry(p, quote, pipSize, digits);
  return {
    type: p.type,
    entry: price === null ? "" : price.toFixed(digits),
    expiryChoice: p.expiry === "hours" ? "date" : p.expiry,
    expiryText: p.expiry === "hours" ? toLocalInput(now + Number(p.hours) * 3_600_000) : "",
  };
}

/**
 * The preset the ticket currently matches exactly (to mark it as in use), or
 * null. A pending set-up only matches while the ticket is on that order type
 * (its price moves with the market, so the price itself is not compared).
 */
export function matchingPreset(list: TicketPreset[], fields: TicketFields, ticketType?: "market" | "limit" | "stop"): TicketPreset | null {
  const cur = readPreset({ ...fields, name: "x" });
  if (!cur) return null;
  return list.find(p => (!p.pending || ticketType === undefined || p.pending.type === ticketType) && TEXT_KEYS.every(k => p[k] === cur[k]) && (!(p.partPips || p.partLots) || p.partBreakEven === cur.partBreakEven) && (p.lots === undefined || p.lots === normalizeLots(clean(fields.lots))?.toFixed(2))) ?? null;
}

/** One plain line describing a preset, e.g. "buy limit 15p below · GTC · 0.50 lots · SL 20p · TP 40p · trail 15p · BE +15p lock 2p". */
export function presetSummary(p: TicketPreset): string {
  const parts = [
    p.pending ? pendingSummary(p.pending) : "",
    p.lots ? `${p.lots} lots` : "",
    p.sl ? `SL ${p.sl}p` : "",
    p.tp ? `TP ${p.tp}p` : "",
    p.trail ? `trail ${p.trail}p` : "",
    p.partPips ? `part ${p.partLots} at +${p.partPips}p${p.partBreakEven ? " then BE" : ""}` : "",
    p.bePips ? `BE +${p.bePips}p${p.beLock ? ` lock ${p.beLock}p` : ""}` : "",
    p.deviation ? `protection ${p.deviation}p` : "",
  ].filter(Boolean);
  return parts.join(" \u00b7 ");
}
