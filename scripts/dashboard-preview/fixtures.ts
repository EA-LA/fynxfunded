// Example records for the local dashboard preview only. Clearly fictional (preview user, example references);
// never shipped and never presented as real results.
export const USER_ID = "preview-user";
const DAY = 86_400_000;
const now = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();

// Deterministic pseudo-random numbers so every preview run shows the same example trades.
let seed = 7;
const rand = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };

export const FYNX_TRADE_ACCOUNT = "ft_preview0000000000000000000000_p1";
const OTHER_ACCOUNT = "mt-example-55021";

const challenge = (id: string, extra: Record<string, unknown>) => ({ id, userId: USER_ID, currency: "USD", style: "normal", progressionMode: "manual", ...extra });
export const challenges = [
  challenge("ch-funded-example", { orderId: "ord-1", name: "$100,000 2-phase challenge", phase: "2-phase", accountSize: 100000, currentPhase: 3, status: "funded", brokerAccountId: OTHER_ACCOUNT, accountReference: "FX-EXAMPLE-100", startDate: iso(now - 75 * DAY), fundedAt: iso(now - 30 * DAY) }),
  challenge("ch-trade-example", { orderId: "ord-2", name: "$50,000 1-phase challenge", phase: "1-phase", accountSize: 50000, currentPhase: 1, status: "active", brokerAccountId: FYNX_TRADE_ACCOUNT, accountReference: "FT-EXAMPLE-50", startDate: iso(now - 12 * DAY) }),
  challenge("ch-ended-example", { orderId: "ord-3", name: "$25,000 2-phase challenge", phase: "2-phase", accountSize: 25000, currentPhase: 1, status: "failed", brokerAccountId: null, accountReference: "FX-EXAMPLE-25", startDate: iso(now - 120 * DAY), endDate: iso(now - 100 * DAY) }),
];

export const accounts = [
  { id: OTHER_ACCOUNT, accountId: OTHER_ACCOUNT, userId: USER_ID, challengeId: "ch-funded-example", platform: "MetaTrader 5", server: "Example-Server", login: OTHER_ACCOUNT, balance: 103_420.5, equity: 103_180.25, status: "active" },
  { id: FYNX_TRADE_ACCOUNT, accountId: FYNX_TRADE_ACCOUNT, userId: USER_ID, challengeId: "ch-trade-example", platform: "FYNX Trade", server: "FYNX Trade", login: FYNX_TRADE_ACCOUNT, balance: 50000, equity: 50000, status: "active" },
];

const SYMBOLS = ["EURUSD", "GBPUSD", "USDJPY", "XAUUSD", "AUDUSD", "EURJPY"];
function makeTrades(accountId: string, challengeId: string, count: number, days: number, scale: number, extra: Record<string, unknown> = {}) {
  return Array.from({ length: count }, (_, i) => {
    const close = now - Math.floor(rand() * days * DAY) - 3_600_000;
    const open = close - Math.floor((10 + rand() * 600) * 60_000);
    const win = rand() < 0.52;
    const risk = Math.round(scale * (0.4 + rand() * 0.6));
    const pnl = Math.round((win ? risk * (0.8 + rand() * 1.6) : -risk * (0.5 + rand() * 0.6)) * 100) / 100;
    const symbol = SYMBOLS[Math.floor(rand() * SYMBOLS.length)];
    const withRisk = rand() < 0.7;
    return { id: `${challengeId}-t${i}`, userId: USER_ID, accountId, challengeId, symbol, side: rand() < 0.5 ? "buy" : "sell", status: "closed",
      openTime: iso(open), closeTime: iso(close), netProfit: pnl, lots: Math.round((0.2 + rand() * 2) * 100) / 100, pips: Math.round(pnl / 10 * 10) / 10,
      ...(withRisk ? { riskAmount: risk, riskPercent: Math.round(risk / (scale * 100) * 100) / 100, rr: 2 } : {}), ...extra };
  });
}
// Example engine records carry what src/engine/ledger.ts writes (prices, costs, SL/TP at entry and close), as EURUSD-style prices.
const withEngineFields = (t: ReturnType<typeof makeTrades>[number], i: number) => {
  const entry = Math.round((1.07 + i * 0.0031) * 100000) / 100000, dir = t.side === "buy" ? 1 : -1;
  const pips = t.pips, exit = Math.round((entry + dir * pips * 0.0001) * 100000) / 100000;
  const commission = Math.round(t.lots * 7 * 100) / 100, swap = i % 3 === 0 ? -Math.round(t.lots * 0.9 * 100) / 100 : 0;
  const stop = Math.round((entry - dir * 0.002) * 100000) / 100000;
  return { ...t, symbol: "EURUSD", positionId: `pos_example${i}`, entryPrice: entry, exitPrice: exit, grossProfit: Math.round((t.netProfit + commission - swap) * 100) / 100, commission, swap, pnlBasis: "net",
    closeReason: t.netProfit > 0 ? (i % 2 ? "take_profit" : "manual") : "stop_loss", ...("riskAmount" in t ? { stopLossAtEntry: stop, takeProfitAtEntry: Math.round((entry + dir * 0.004) * 100000) / 100000, stopLossAtClose: i % 2 ? entry : stop, takeProfitAtClose: Math.round((entry + dir * 0.004) * 100000) / 100000 } : {}) };
};
export const trades = [...makeTrades(OTHER_ACCOUNT, "ch-funded-example", 64, 60, 450), ...makeTrades(FYNX_TRADE_ACCOUNT, "ch-trade-example", 9, 10, 200, { source: "fynx-trade-engine" }).map(withEngineFields)];

export const payouts = [
  { id: "pay-ex-1", userId: USER_ID, accountId: OTHER_ACCOUNT, amount: 1240, method: "Bank transfer", status: "paid", requestedAt: iso(now - 20 * DAY), processedAt: iso(now - 18 * DAY) },
];
export const orders = challenges.map((c, i) => ({ id: c.orderId, userId: USER_ID, challengeId: c.id, amount: [499, 279, 159][i], currency: "USD", paymentMethod: "card", status: "paid", createdAt: c.startDate, paidAt: c.startDate, challenge: c.name, accountSize: c.accountSize, phase: c.phase, style: "normal" }));
orders.push({ id: "ord-4", userId: USER_ID, challengeId: "", amount: 159, currency: "USD", paymentMethod: "card", status: "pending", createdAt: iso(now - 2 * DAY), paidAt: "", challenge: "$25,000 2-phase challenge", accountSize: 25000, phase: "2-phase", style: "normal" } as typeof orders[number]);
export const users = [{ id: USER_ID, email: "preview@example.com", displayName: "Preview Trader", country: "", emailVerified: true, kycStatus: "verified", provider: "email", createdAt: iso(now - 90 * DAY) }];

// Example support tickets: one answered by support, one closed. Fictional wording, preview only.
export const tickets = [
  { id: "tkt-example-1", userId: USER_ID, subject: "Payout method change", category: "Payout Question", priority: "medium", status: "waiting", createdAt: iso(now - 4 * DAY), updatedAt: iso(now - 3 * DAY),
    messages: [
      { id: "m1", sender: "user", content: "Can I switch my next payout from bank transfer to another method?", timestamp: iso(now - 4 * DAY) },
      { id: "m2", sender: "admin", content: "Example reply: yes, choose the method when you send the next request. Is there anything else?", timestamp: iso(now - 3 * DAY) },
    ] },
  { id: "tkt-example-2", userId: USER_ID, subject: "Account setup: ord-2", category: "Account Issue", priority: "medium", status: "closed", createdAt: iso(now - 12 * DAY), updatedAt: iso(now - 11 * DAY),
    messages: [{ id: "m3", sender: "user", content: "Please help me check account setup for order ord-2.", timestamp: iso(now - 12 * DAY) }] },
];
// Example certificates (fictional preview trader).
export const certificates = [
  { id: "cert-example-1", publicVerificationId: "FYNX-EXAMPLE-0001", type: "funded_trader", status: "issued", userId: USER_ID, traderName: "Preview Trader", accountId: OTHER_ACCOUNT, challengeId: "ch-funded-example", challengeType: "$100,000 2-phase challenge", accountSize: 100000, phase: "Funded", issuedAt: iso(now - 30 * DAY), verificationUrl: "" },
  { id: "cert-example-2", publicVerificationId: "FYNX-EXAMPLE-0002", type: "first_payout", status: "issued", userId: USER_ID, traderName: "Preview Trader", accountId: OTHER_ACCOUNT, challengeId: "ch-funded-example", challengeType: "$100,000 2-phase challenge", accountSize: 100000, phase: "Funded", payoutAmount: 1240, issuedAt: iso(now - 18 * DAY), verificationUrl: "" },
];

export const collections: Record<string, Record<string, unknown>[]> = { challenges, accounts, trades, payouts, orders, users, tickets, certificates };
