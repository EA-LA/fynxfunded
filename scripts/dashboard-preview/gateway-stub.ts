// Local preview only: every page that asks for the trading server gets one simulated engine (random-walk prices).
export * from "../../src/engine/gateway";
import { DisconnectedGateway, LocalGatewayAdapter, type TradingGateway } from "../../src/engine/gateway";
import { buildSpecs, LocalVenue, MemoryStore, rulesFromPurchase, StaticQuoteFeed } from "@/engine/venue";
import { tradingDayKey } from "@/engine/core";
import type { DayClose } from "@/engine/types";
import { FOREX_PAIRS } from "@/trade-access/instruments";
import { FYNX_TRADE_ACCOUNT } from "./fixtures";

const off = new URLSearchParams(location.search).get("engine") === "off";
const specs = buildSpecs(FOREX_PAIRS, { leverage: 100, commissionPerLotPerSide: 3.5, maxLots: 50 });
const store = new MemoryStore();
const venue = new LocalVenue(specs, store, async () => rulesFromPurchase(50000, { profit_target_percent: "8", daily_loss_percent: "4", max_loss_percent: "8", min_trading_days: 3 } as never), { maxQuoteAgeMs: 60_000 });
const feed = new StaticQuoteFeed(); venue.connect(feed);
const mids: Record<string, number> = {};
for (const p of FOREX_PAIRS) mids[p.symbol] = p.quote === "JPY" ? 150 : p.pipSize === 0.01 ? 30 : 1.1;
const push = () => { const t = Date.now(); for (const p of FOREX_PAIRS) { mids[p.symbol] += (Math.random() - 0.5) * p.pipSize * 4; const half = p.pipSize * 0.5; feed.push({ symbol: p.symbol, bid: +(mids[p.symbol] - half).toFixed(p.digits), ask: +(mids[p.symbol] + half).toFixed(p.digits), time: t }); } };
push(); setInterval(push, 1000);
export const ready = (async () => {
  await venue.open(FYNX_TRADE_ACCOUNT);
  await seedDayCloses();
  await venue.place(FYNX_TRADE_ACCOUNT, { symbol: "EURUSD", side: "buy", type: "market", lots: 1, stopLoss: +(mids.EURUSD - 0.0025).toFixed(5) });
  await venue.place(FYNX_TRADE_ACCOUNT, { symbol: "EURUSD", side: "sell", type: "market", lots: 0.4 });
  await venue.place(FYNX_TRADE_ACCOUNT, { symbol: "EURUSD", side: "sell", type: "market", lots: 0.3 });
  const c = await venue.place(FYNX_TRADE_ACCOUNT, { symbol: "GBPUSD", side: "sell", type: "market", lots: 2 });
  await venue.close(FYNX_TRADE_ACCOUNT, c.state.positions.find(p => p.symbol === "GBPUSD")!.id);
})();
const shared = new LocalGatewayAdapter(venue);
// `?engine=off` shows the honest "not connected" states the live site shows today.
export function createGateway(): TradingGateway { return off ? new DisconnectedGateway() : shared; }

// Example end-of-day records (preview only) so the balance/equity chart and the calendar's equity view have days to show.
async function seedDayCloses() {
  const s = await store.load(FYNX_TRADE_ACCOUNT);
  if (!s) return;
  const today = tradingDayKey(Date.now(), 22);
  const key = (back: number) => new Date(Date.parse(`${today}T00:00:00Z`) - back * 86_400_000).toISOString().slice(0, 10);
  // [days back, closing balance, closing equity, lowest equity, trades closed, trades held]
  const rows: Array<[number, number, number, number, number, number]> = [[8, 50120, 50120, 49910, 2, 0], [7, 50120, 50310, 50050, 0, 1], [6, 50480, 50480, 50200, 1, 0], [5, 50260, 50060, 49880, 1, 1], [4, 50140, 50140, 49950, 1, 0], [3, 50140, 50140, 50140, 0, 0], [2, 49930, 49870, 49720, 2, 1], [1, 50000, 50000, 49800, 1, 0]];
  let start = 50000;
  const closes: DayClose[] = rows.map(([back, bal, eq, low, trades, held]) => {
    const d: DayClose = { tradingDay: key(back), startBalance: start, closingBalance: bal, closingEquity: eq, pricesAt: null, closedResult: bal - start, trades, dailyLossFloor: start * 0.96, maxLossFloor: 46000, roomAtClose: eq - start * 0.96, openPositions: held, openLots: held ? 0.8 : 0, swapAtRollover: held ? -4.2 : 0, status: "active", recordedAt: Date.parse(`${key(back)}T22:00:00Z`) + 86_400_000, late: false, lowestEquity: low, lowestEquityAt: null, roomAtLow: low - Math.max(start * 0.96, 46000) };
    start = bal;
    return d;
  }).reverse();
  await store.save({ ...s, dayCloses: closes, tradingDays: [...rows.filter(r => r[4] || r[5]).map(r => key(r[0])), ...s.tradingDays].sort(), sequence: s.sequence + 1 }, s.sequence);
}
