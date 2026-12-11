// Local preview only: every page that asks for the trading server gets one simulated engine (random-walk prices).
export * from "../../src/engine/gateway";
import { DisconnectedGateway, LocalGatewayAdapter, type TradingGateway } from "../../src/engine/gateway";
import { buildSpecs, LocalVenue, MemoryStore, rulesFromPurchase, StaticQuoteFeed } from "@/engine/venue";
import { FOREX_PAIRS } from "@/trade-access/instruments";
import { FYNX_TRADE_ACCOUNT } from "./fixtures";

const off = new URLSearchParams(location.search).get("engine") === "off";
const specs = buildSpecs(FOREX_PAIRS, { leverage: 100, commissionPerLotPerSide: 3.5, maxLots: 50 });
const venue = new LocalVenue(specs, new MemoryStore(), async () => rulesFromPurchase(50000, { profit_target_percent: "8", daily_loss_percent: "4", max_loss_percent: "8", min_trading_days: 3 } as never), { maxQuoteAgeMs: 60_000 });
const feed = new StaticQuoteFeed(); venue.connect(feed);
const mids: Record<string, number> = {};
for (const p of FOREX_PAIRS) mids[p.symbol] = p.quote === "JPY" ? 150 : p.pipSize === 0.01 ? 30 : 1.1;
const push = () => { const t = Date.now(); for (const p of FOREX_PAIRS) { mids[p.symbol] += (Math.random() - 0.5) * p.pipSize * 4; const half = p.pipSize * 0.5; feed.push({ symbol: p.symbol, bid: +(mids[p.symbol] - half).toFixed(p.digits), ask: +(mids[p.symbol] + half).toFixed(p.digits), time: t }); } };
push(); setInterval(push, 1000);
export const ready = (async () => {
  await venue.open(FYNX_TRADE_ACCOUNT);
  await venue.place(FYNX_TRADE_ACCOUNT, { symbol: "EURUSD", side: "buy", type: "market", lots: 1, stopLoss: +(mids.EURUSD - 0.0025).toFixed(5) });
  await venue.place(FYNX_TRADE_ACCOUNT, { symbol: "EURUSD", side: "sell", type: "market", lots: 0.4 });
  await venue.place(FYNX_TRADE_ACCOUNT, { symbol: "EURUSD", side: "sell", type: "market", lots: 0.3 });
  const c = await venue.place(FYNX_TRADE_ACCOUNT, { symbol: "GBPUSD", side: "sell", type: "market", lots: 2 });
  await venue.close(FYNX_TRADE_ACCOUNT, c.state.positions.find(p => p.symbol === "GBPUSD")!.id);
})();
const shared = new LocalGatewayAdapter(venue);
// `?engine=off` shows the honest "not connected" states the live site shows today.
export function createGateway(): TradingGateway { return off ? new DisconnectedGateway() : shared; }
