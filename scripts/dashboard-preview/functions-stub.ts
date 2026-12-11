// Local preview only: answers for the callable functions the dashboard uses. Unknown calls fail like an unavailable service.
import { accounts, FYNX_TRADE_ACCOUNT, USER_ID } from "./fixtures";
export type Functions = object;
export const getFunctions = () => ({});
export const connectFunctionsEmulator = () => undefined;
const answers: Record<string, (data: Record<string, unknown>) => unknown> = {
  fundedPrivateAccess: () => ({ authorized: true, ownerUID: USER_ID, expiresAt: Date.now() + 290_000 }),
  fundedTradingAccess: () => ({ accounts: accounts.map(({ id: _id, ...a }) => a) }),
  // The FYNX Trade terminal (/trade/access) on the simulated engine, with trading switched on for the example account.
  fundedTradeAccess: data => (data.action === "list" ? { accounts: [tradeAccount] } : tradeAccount),
};
const tradeAccount = {
  accountId: FYNX_TRADE_ACCOUNT, challengeId: "ch-trade-example", orderId: "ord-2", platform: "FYNX Trade", status: "active", activationStatus: "active",
  currentPhase: 1, startingBalance: 50000, balance: 50000, equity: 50000, tradingEnabled: true, tradingHoldReason: "",
  rules: { profit_target_percent: "8", daily_loss_percent: "4", max_loss_percent: "8", min_trading_days: 3 },
};
export function httpsCallable(_f: unknown, name: string) {
  return async (data: Record<string, unknown> = {}) => {
    const answer = answers[name];
    if (!answer) throw Object.assign(new Error(`${name} is not available in the preview`), { code: "functions/unavailable" });
    return { data: answer(data) };
  };
}
