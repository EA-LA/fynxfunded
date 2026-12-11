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
