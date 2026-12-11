import type { Position, QuoteBook } from '@/engine/types';
import type { ForexPair } from './instruments';
import { closeSidePrice, levelOutcome } from './protection';

type Trade = Pick<Position, 'id' | 'symbol' | 'side' | 'lots' | 'entryPrice' | 'openedAt'>;

/** Open trades this position can be closed against: same pair, other direction, oldest first. */
export function closeByCandidates<T extends Trade>(position: Trade, positions: T[]): T[] {
  return positions
    .filter(x => x.id !== position.id && x.symbol === position.symbol && x.side !== position.side)
    .sort((a, b) => a.openedAt - b.openedAt || a.id.localeCompare(b.id));
}

export interface CloseByPreview {
  /** Lots closed on each of the two trades (the smaller volume). */
  lots: number;
  /** Result of the pair in pips and dollars before commission: the distance between the two entries. */
  pips: number;
  dollars: number | null;
  /** The same lots closed one by one at today's bid/ask, before commission; null without a price. */
  atMarket: number | null;
  /** What close by saves over closing both at the market (the spread), in dollars; null without a price. */
  saved: number | null;
  /** The trade that stays open with the lots left over, or null when both close in full. */
  left: { id: string; side: Position['side']; lots: number } | null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * What closing `position` against `opposite` would do, worked out like the
 * engine (`closeBy` in src/engine/core.ts): the smaller volume closes on both
 * trades, `position` at the entry of `opposite`. The server checks again.
 */
export function closeByPreview(pair: ForexPair, position: Trade, opposite: Trade, quotes: QuoteBook): CloseByPreview {
  const lots = Math.min(position.lots, opposite.lots);
  const result = levelOutcome(pair, position.side, lots, position.entryPrice, opposite.entryPrice, quotes);
  const q = quotes[position.symbol];
  let atMarket: number | null = null;
  if (q) {
    const a = levelOutcome(pair, position.side, lots, position.entryPrice, closeSidePrice(position.side, q), quotes).dollars;
    const b = levelOutcome(pair, opposite.side, lots, opposite.entryPrice, closeSidePrice(opposite.side, q), quotes).dollars;
    atMarket = a === null || b === null ? null : round2(a + b);
  }
  const dollars = result.dollars === null ? null : round2(result.dollars);
  const bigger = position.lots > opposite.lots ? position : opposite.lots > position.lots ? opposite : null;
  return {
    lots,
    pips: result.pips,
    dollars,
    atMarket,
    saved: dollars !== null && atMarket !== null ? Math.max(0, round2(dollars - atMarket)) : null,
    left: bigger ? { id: bigger.id, side: bigger.side, lots: round2(bigger.lots - lots) } : null,
  };
}

export interface CloseByAllPlan {
  symbol: string;
  /** Each round in the order the engine runs it: the older trade `a` closes against `b`. */
  rounds: { a: string; b: string; lots: number; dollars: number | null }[];
  /** Lots closed on each side (buys and sells close the same volume). */
  lots: number;
  /** Result of every pair at the entry prices, before commission; null without a conversion price. */
  dollars: number | null;
  /** The same lots closed one by one at today's bid/ask, before commission; null without a price. */
  atMarket: number | null;
  /** Spread saved over closing all of them at the market; null without a price. */
  saved: number | null;
  /** What stays open on the pair afterwards: one direction only, or nothing. */
  left: { side: Position['side']; lots: number; trades: { id: string; lots: number }[] } | null;
}

/** Pairs with both a buy and a sell open (the pairs "Close opposite trades" can act on), sorted by name. */
export function hedgedSymbols(positions: Trade[]): string[] {
  const sides = new Map<string, Set<string>>();
  for (const p of positions) sides.set(p.symbol, (sides.get(p.symbol) ?? new Set()).add(p.side));
  return [...sides].filter(([, s]) => s.size === 2).map(([sym]) => sym).sort();
}

const oldest = (a: Trade, b: Trade) => a.openedAt - b.openedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * What "close every opposite pair on this pair" would do, worked out like the
 * engine (`closeByAll` in src/engine/core.ts): each round closes the oldest
 * buy against the oldest sell (the older of the two at the other's entry);
 * the smaller volume closes on both and the larger keeps the rest for the
 * next round, until one direction is left. Null when there is nothing to
 * pair. The server checks again.
 */
export function closeByAllPlan(pair: ForexPair, positions: Trade[], quotes: QuoteBook): CloseByAllPlan | null {
  const symbol = pair.symbol;
  const open = positions.filter(p => p.symbol === symbol).map(p => ({ ...p }));
  const rounds: CloseByAllPlan['rounds'] = [];
  let lotsTotal = 0, dollars: number | null = 0, atMarket: number | null = 0;
  const q = quotes[symbol];
  for (;;) {
    const buy = open.filter(p => p.side === 'buy' && p.lots > 0).sort(oldest)[0];
    const sell = open.filter(p => p.side === 'sell' && p.lots > 0).sort(oldest)[0];
    if (!buy || !sell) break;
    const [a, b] = oldest(buy, sell) <= 0 ? [buy, sell] : [sell, buy];
    const one = closeByPreview(pair, a, b, quotes);
    rounds.push({ a: a.id, b: b.id, lots: one.lots, dollars: one.dollars });
    lotsTotal = round2(lotsTotal + one.lots);
    dollars = dollars === null || one.dollars === null ? null : dollars + one.dollars;
    atMarket = atMarket === null || one.atMarket === null || !q ? null : atMarket + one.atMarket;
    a.lots = round2(a.lots - one.lots);
    b.lots = round2(b.lots - one.lots);
  }
  if (!rounds.length) return null;
  const rest = open.filter(p => p.lots > 0).sort(oldest);
  const total = dollars === null ? null : round2(dollars);
  const market = atMarket === null ? null : round2(atMarket);
  return {
    symbol,
    rounds,
    lots: lotsTotal,
    dollars: total,
    atMarket: market,
    saved: total !== null && market !== null ? Math.max(0, round2(total - market)) : null,
    left: rest.length ? { side: rest[0].side, lots: round2(rest.reduce((t, p) => t + p.lots, 0)), trades: rest.map(p => ({ id: p.id, lots: p.lots })) } : null,
  };
}
