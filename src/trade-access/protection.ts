import { BREAK_EVEN_MAX_PIPS, BREAK_EVEN_MIN_PIPS, breakEvenStop, breakEvenTriggerPrice, checkBreakEven, DEVIATION_MAX_PIPS, profitUsd, trailedStop, TRAILING_MAX_PIPS, TRAILING_MIN_PIPS } from "@/engine/core";
import { EngineError, type BreakEvenTrigger, type InstrumentSpec, type QuoteBook, type Side } from "@/engine/types";
import { CONTRACT_SIZE, type ForexPair } from "./instruments";

/**
 * Helpers for changing the stop loss / take profit of an open position from
 * the terminal. The engine re-checks everything; these only give the trader a
 * clear answer before anything is sent.
 */

export type PriceField = { ok: true; value: number | null } | { ok: false; error: string };

/** A price typed by the trader: empty = no level; otherwise a positive price with at most `digits` decimals. */
export function parseLevel(text: string, digits: number, label: string): PriceField {
  const t = text.trim().replace(",", ".");
  if (!t) return { ok: true, value: null };
  if (!/^\d+(\.\d+)?$/.test(t)) return { ok: false, error: `${label}: type a price like ${(1).toFixed(digits)}.` };
  const decimals = t.split(".")[1]?.length ?? 0;
  if (decimals > digits) return { ok: false, error: `${label}: use at most ${digits} decimals.` };
  const value = Number(t);
  if (!(value > 0)) return { ok: false, error: `${label} must be above zero.` };
  return { ok: true, value };
}

/** The price a position closes at now: buys at the bid, sells at the ask. */
export const closeSidePrice = (side: Side, quote: { bid: number; ask: number }) => (side === "buy" ? quote.bid : quote.ask);

/** Same side checks as the engine: for buys the stop goes below and the target above the closing price; the reverse for sells. */
export function levelErrors(side: Side, closing: number | undefined, stopLoss: number | null, takeProfit: number | null, digits: number): string[] {
  if (closing === undefined) return [];
  const at = closing.toFixed(digits);
  const errors: string[] = [];
  if (stopLoss !== null && (side === "buy" ? stopLoss >= closing : stopLoss <= closing)) errors.push(`Stop loss must be ${side === "buy" ? "below" : "above"} the current ${side === "buy" ? "bid" : "ask"} ${at}, or it would close the position straight away.`);
  if (takeProfit !== null && (side === "buy" ? takeProfit <= closing : takeProfit >= closing)) errors.push(`Take profit must be ${side === "buy" ? "above" : "below"} the current ${side === "buy" ? "bid" : "ask"} ${at}.`);
  return errors;
}

export interface LevelOutcome {
  /** Pips from the entry, positive = in the position's favour. */
  pips: number;
  /** Result in dollars at that level, before commission; null when there is no conversion price. */
  dollars: number | null;
}

/** What the position would make or lose if it closed at `level`. */
export function levelOutcome(pair: ForexPair, side: Side, lots: number, entry: number, level: number, quotes: QuoteBook): LevelOutcome {
  const pips = Math.round(((level - entry) * (side === "buy" ? 1 : -1) / pair.pipSize) * 10) / 10;
  let dollars: number | null = null;
  try { dollars = profitUsd({ contractSize: CONTRACT_SIZE, quote: pair.quote } as InstrumentSpec, side, lots, entry, level, quotes); } catch { dollars = null; }
  return { pips, dollars };
}

/** Request body for the engine: a number sets the level, null removes it; unchanged levels are left out. */
export function protectionChange(current: { stopLoss?: number; takeProfit?: number }, next: { stopLoss: number | null; takeProfit: number | null }) {
  const out: { stopLoss?: number | null; takeProfit?: number | null } = {};
  if ((current.stopLoss ?? null) !== next.stopLoss) out.stopLoss = next.stopLoss;
  if ((current.takeProfit ?? null) !== next.takeProfit) out.takeProfit = next.takeProfit;
  return out;
}

/** Trailing stop distance typed by the trader: empty = off; otherwise pips with at most one decimal, within the engine's limits. */
export function parseTrailing(text: string): PriceField {
  const t = text.trim().replace(",", ".");
  if (!t) return { ok: true, value: null };
  if (!/^\d+(\.\d)?$/.test(t)) return { ok: false, error: "Trailing stop: type a distance in pips like 20 or 12.5." };
  const value = Number(t);
  if (value < TRAILING_MIN_PIPS || value > TRAILING_MAX_PIPS) return { ok: false, error: `Trailing stop must be between ${TRAILING_MIN_PIPS} and ${TRAILING_MAX_PIPS} pips.` };
  return { ok: true, value };
}

/**
 * Reads the order ticket's "Price protection" field (market orders): the most
 * the price may move against the trader between Confirm and the fill, in pips.
 * Empty = off. 0 is allowed and means "only at this price or better".
 */
export function parseDeviation(text: string): PriceField {
  const t = text.trim().replace(",", ".");
  if (!t) return { ok: true, value: null };
  if (!/^\d+(\.\d)?$/.test(t)) return { ok: false, error: "Price protection: type a number of pips like 2 or 0.5." };
  const value = Number(t);
  if (value > DEVIATION_MAX_PIPS) return { ok: false, error: `Price protection can be at most ${DEVIATION_MAX_PIPS} pips.` };
  return { ok: true, value };
}

export interface TrailingPreview {
  /** Closing price at which the trailing stop starts (entry ± distance). */
  startsAt: number;
  /** True once the closing price has reached `startsAt`. */
  started: boolean;
  /** Where the stop would move right now, or null when it would not move. */
  movesTo: number | null;
}

/** What a trailing stop of `pips` does from the current closing price, with the engine's own rule (`trailedStop`). */
export function trailingPreview(pair: Pick<ForexPair, "pipSize" | "digits">, side: Side, entry: number, closing: number | undefined, pips: number, stopLoss: number | null): TrailingPreview {
  const tickSize = Number((10 ** -pair.digits).toFixed(pair.digits));
  const dist = pips * pair.pipSize;
  const startsAt = Number((side === "buy" ? entry + dist : entry - dist).toFixed(pair.digits));
  if (closing === undefined) return { startsAt, started: false, movesTo: null };
  const started = side === "buy" ? closing >= startsAt : closing <= startsAt;
  const movesTo = trailedStop({ pipSize: pair.pipSize, tickSize }, { side, entryPrice: entry, stopLoss: stopLoss ?? undefined, trailingStop: { pips } }, closing);
  return { startsAt, started, movesTo };
}

/** Lots for a partial close: a multiple of 0.01 that leaves something open. */
export function parseCloseLots(text: string, open: number): { ok: true; value: number } | { ok: false; error: string } {
  const t = text.trim().replace(",", ".");
  const n = Number(t);
  if (!t || !Number.isFinite(n) || n <= 0) return { ok: false, error: "Type the volume to close, e.g. 0.05." };
  if (Math.abs(Math.round(n * 100) - n * 100) > 1e-6) return { ok: false, error: "Volume goes in steps of 0.01 lots." };
  const lots = Math.round(n * 100) / 100;
  if (lots >= open) return { ok: false, error: `For the whole ${open.toFixed(2)} lots use Close position.` };
  return { ok: true, value: lots };
}

/** The price a new position opens at now: buys at the ask, sells at the bid. */
export const openSidePrice = (side: Side, quote: { bid: number; ask: number }) => (side === "buy" ? quote.ask : quote.bid);

/**
 * Same checks as the engine for a pending order: a buy limit sits below the
 * ask and a buy stop above it (the reverse for sells, against the bid), and the
 * stop loss / take profit sit on the right side of the order price.
 */
export function pendingErrors(side: Side, type: "limit" | "stop", market: number | undefined, price: number, stopLoss: number | null, takeProfit: number | null, digits: number): string[] {
  const errors: string[] = [];
  const ref = side === "buy" ? "ask" : "bid";
  if (market !== undefined) {
    const below = price < market;
    const wantBelow = (type === "limit") === (side === "buy");
    if (below !== wantBelow) errors.push(`A ${side} ${type} must be ${wantBelow ? "below" : "above"} the current ${ref} ${market.toFixed(digits)}; otherwise use a ${type === "limit" ? "stop" : "limit"} order or a market order.`);
  }
  const at = price.toFixed(digits);
  if (stopLoss !== null && (side === "buy" ? stopLoss >= price : stopLoss <= price)) errors.push(`Stop loss must be ${side === "buy" ? "below" : "above"} the order price ${at}.`);
  if (takeProfit !== null && (side === "buy" ? takeProfit <= price : takeProfit >= price)) errors.push(`Take profit must be ${side === "buy" ? "above" : "below"} the order price ${at}.`);
  return errors;
}

/** Pips between the order price and the market, always positive. */
export const pipsAway = (price: number, market: number, pipSize: number) => Math.round((Math.abs(price - market) / pipSize) * 10) / 10;

/**
 * Request body for a pending-order change; unchanged fields are left out.
 * `trailingPips` and `expiresAt` are only compared when given (null = switch
 * the trailing stop off / make the order good till cancelled).
 */
export function orderChange(current: { price: number; stopLoss?: number; takeProfit?: number; trailingPips?: number; expiresAt?: number }, next: { price: number; stopLoss: number | null; takeProfit: number | null; trailingPips?: number | null; expiresAt?: number | null }) {
  const out: { price?: number; stopLoss?: number | null; takeProfit?: number | null; trailingPips?: number | null; expiresAt?: number | null } = protectionChange(current, next);
  if (next.price !== current.price) out.price = next.price;
  if (next.trailingPips !== undefined && (current.trailingPips ?? null) !== next.trailingPips) out.trailingPips = next.trailingPips;
  if (next.expiresAt !== undefined && (current.expiresAt ?? null) !== next.expiresAt) out.expiresAt = next.expiresAt;
  return out;
}

export interface PartialTakeDraft { price: number; lots: number; breakEven: boolean }

/**
 * Same checks as the engine for a partial take profit ("scale out") on an open
 * position: the level beyond the entry in profit and beyond the current
 * closing price, before the take profit when there is one, and a volume on
 * the 0.01 step that leaves lots open.
 */
export function partialTakeErrors(side: Side, entry: number, closing: number | undefined, openLots: number, takeProfit: number | null, draft: { price: number; lots: number }, digits: number): string[] {
  const buy = side === "buy", word = buy ? "above" : "below";
  const beyond = (a: number, b: number) => (buy ? a > b : a < b);
  const errors: string[] = [];
  if (openLots <= 0.01) errors.push(`A ${openLots.toFixed(2)}-lot position cannot be split: use the take profit.`);
  else if (!(draft.lots >= 0.01) || draft.lots >= openLots || Math.abs(Math.round(draft.lots * 100) - draft.lots * 100) > 1e-6) errors.push(`Partial take profit closes between 0.01 and ${(Math.round((openLots - 0.01) * 100) / 100).toFixed(2)} lots; to close it all, use the take profit.`);
  if (!beyond(draft.price, entry)) errors.push(`Partial take profit must be ${word} the entry price ${entry.toFixed(digits)} (in profit).`);
  else if (closing !== undefined && !beyond(draft.price, closing)) errors.push(`Partial take profit must be ${word} the current ${buy ? "bid" : "ask"} ${closing.toFixed(digits)}, or it would close part of the position straight away.`);
  if (takeProfit !== null && !beyond(takeProfit, draft.price)) errors.push(`Partial take profit must be before the take profit ${takeProfit.toFixed(digits)}, which closes everything.`);
  return errors;
}

/** Request field for the engine: the new partial take profit, null to remove it, undefined when unchanged. */
export function partialTakeChange(current: { price: number; lots: number; breakEven?: boolean } | undefined, next: PartialTakeDraft | null): PartialTakeDraft | null | undefined {
  if (!current && !next) return undefined;
  if (!next) return null;
  if (current && current.price === next.price && current.lots === next.lots && !!current.breakEven === next.breakEven) return undefined;
  return next;
}

/** Automatic break-even typed in the position editor: trigger and locked pips. */
export interface BreakEvenDraft { pips: number; lockPips: number }

const PIPS_TEXT = /^\d+(\.\d)?$/;

/**
 * Reads the editor's "Automatic break-even" fields: the profit in pips that
 * moves the stop and the pips it locks in (empty = 0). Both empty = off.
 */
export function parseBreakEven(triggerText: string, lockText: string): { ok: true; value: BreakEvenDraft | null } | { ok: false; error: string } {
  const t = triggerText.trim().replace(",", "."), l = lockText.trim().replace(",", ".");
  if (!t && !l) return { ok: true, value: null };
  if (!t) return { ok: false, error: "Automatic break-even: type the profit in pips that moves the stop (e.g. 15), or clear both fields." };
  if (!PIPS_TEXT.test(t)) return { ok: false, error: "Automatic break-even: type the trigger in pips like 15 or 12.5." };
  if (l && !PIPS_TEXT.test(l)) return { ok: false, error: "Pips to lock in: type a number of pips like 2 or 0.5 (empty = exactly the entry)." };
  const pips = Number(t), lockPips = l ? Number(l) : 0;
  if (pips < BREAK_EVEN_MIN_PIPS || pips > BREAK_EVEN_MAX_PIPS) return { ok: false, error: `Automatic break-even triggers between ${BREAK_EVEN_MIN_PIPS} and ${BREAK_EVEN_MAX_PIPS} pips in profit.` };
  return { ok: true, value: { pips, lockPips } };
}

const tickOf = (pair: Pick<ForexPair, "pipSize" | "digits">) => ({ pipSize: pair.pipSize, tickSize: Number((10 ** -pair.digits).toFixed(pair.digits)) });

/**
 * The engine's own checks for a new automatic break-even (lock below the
 * trigger, not reached yet, improves the stop), as plain messages. Without a
 * price only the fixed checks run; the server checks again on save.
 */
export function breakEvenErrors(pair: Pick<ForexPair, "pipSize" | "digits">, side: Side, entry: number, closing: number | undefined, draft: BreakEvenDraft, stopLoss: number | null): string[] {
  try { checkBreakEven(tickOf(pair), { side, entryPrice: entry }, draft, closing ?? Number.NaN, stopLoss ?? undefined); return []; }
  catch (e) { if (e instanceof EngineError) return [e.message]; throw e; }
}

/** Where an automatic break-even fires (closing price) and where it puts the stop, with the engine's rounding. */
export function breakEvenPreview(pair: Pick<ForexPair, "pipSize" | "digits">, side: Side, entry: number, draft: BreakEvenTrigger): { triggerAt: number; stopAt: number } {
  const s = tickOf(pair);
  return { triggerAt: Number(breakEvenTriggerPrice(s, { side, entryPrice: entry }, draft).toFixed(pair.digits)), stopAt: Number(breakEvenStop(s, { side, entryPrice: entry }, draft).toFixed(pair.digits)) };
}

/** What to send for the automatic break-even: undefined = unchanged, null = remove, else the new setting. */
export function breakEvenChange(current: BreakEvenTrigger | undefined, next: BreakEvenDraft | null): BreakEvenTrigger | null | undefined {
  if (!next) return current ? null : undefined;
  if (current && current.pips === next.pips && (current.lockPips ?? 0) === next.lockPips) return undefined;
  return { pips: next.pips, ...(next.lockPips ? { lockPips: next.lockPips } : {}) };
}
