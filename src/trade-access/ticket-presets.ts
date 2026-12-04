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

/** A saved preset: a name plus the ticket set-up. `lots` is absent when the volume is not part of it. */
export interface TicketPreset extends Omit<TicketFields, "lots"> {
  name: string;
  lots?: string;
}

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
export function presetFromTicket(name: string, fields: TicketFields, includeLots: boolean): { preset: TicketPreset } | { errors: string[] } {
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
  };
  if (!errors.length && !preset.lots && TEXT_KEYS.every(k => !preset[k])) errors.push("Nothing to save yet: set a stop loss, take profit, trailing stop, partial take profit, break-even or price protection first.");
  return errors.length ? { errors } : { preset };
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
  const out = presetFromTicket(r.name, fields, typeof r.lots === "string");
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

/** The preset the ticket currently matches exactly (to mark it as in use), or null. */
export function matchingPreset(list: TicketPreset[], fields: TicketFields): TicketPreset | null {
  const cur = readPreset({ ...fields, name: "x" });
  if (!cur) return null;
  return list.find(p => TEXT_KEYS.every(k => p[k] === cur[k]) && (!(p.partPips || p.partLots) || p.partBreakEven === cur.partBreakEven) && (p.lots === undefined || p.lots === normalizeLots(clean(fields.lots))?.toFixed(2))) ?? null;
}

/** One plain line describing a preset, e.g. "0.50 lots · SL 20p · TP 40p · trail 15p · BE +15p lock 2p". */
export function presetSummary(p: TicketPreset): string {
  const parts = [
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
