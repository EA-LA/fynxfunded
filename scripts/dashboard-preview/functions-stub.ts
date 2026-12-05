// Local preview only: answers for the callable functions the dashboard uses. Unknown calls fail like an unavailable service.
import { accounts, USER_ID } from "./fixtures";
export type Functions = object;
export const getFunctions = () => ({});
export const connectFunctionsEmulator = () => undefined;
const answers: Record<string, (data: Record<string, unknown>) => unknown> = {
  fundedPrivateAccess: () => ({ authorized: true, ownerUID: USER_ID, expiresAt: Date.now() + 290_000 }),
  fundedTradingAccess: () => ({ accounts: accounts.map(({ id: _id, ...a }) => a) }),
};
export function httpsCallable(_f: unknown, name: string) {
  return async (data: Record<string, unknown> = {}) => {
    const answer = answers[name];
    if (!answer) throw Object.assign(new Error(`${name} is not available in the preview`), { code: "functions/unavailable" });
    return { data: answer(data) };
  };
}
