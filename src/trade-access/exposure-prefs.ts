/**
 * Remembers the Exposure tab's "If waiting orders fill" switch per account
 * in this browser only (a light display preference: nothing is sent and the
 * trading server never sees it). Only accounts with the view switched on are
 * kept, at most MAX_ACCOUNTS, newest last.
 */
export const EXPOSURE_WAITING_KEY = "fynx.trade.exposureWaiting";
export const MAX_ACCOUNTS = 50;

type Store = Pick<Storage, "getItem" | "setItem">;
const browserStore = (): Store | null => { try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; } };

function readList(storage: Store | null): string[] {
  if (!storage) return [];
  try {
    const raw: unknown = JSON.parse(storage.getItem(EXPOSURE_WAITING_KEY) || "[]");
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string" && v.length > 0 && v.length <= 200) : [];
  } catch { return []; }
}

/** True when this browser last left the waiting-orders view on for the account. */
export function readWaitingView(accountId: string | null | undefined, storage: Store | null = browserStore()): boolean {
  return !!accountId && readList(storage).includes(accountId);
}

/** Saves the switch; returns false when the browser does not keep it (private mode, storage full). */
export function saveWaitingView(accountId: string, on: boolean, storage: Store | null = browserStore()): boolean {
  if (!storage || !accountId) return false;
  const list = readList(storage).filter(id => id !== accountId);
  if (on) list.push(accountId);
  try { storage.setItem(EXPOSURE_WAITING_KEY, JSON.stringify(list.slice(-MAX_ACCOUNTS))); return true; } catch { return false; }
}
