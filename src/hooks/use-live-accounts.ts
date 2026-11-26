import { useEffect, useMemo, useState } from "react";
import { auth } from "@/lib/firebase";
import { createGateway, type GatewayStatus, type TradingGateway } from "@/engine/gateway";
import type { Snapshot } from "@/engine/venue";
import { LIVE_LIST_POLL_MS, MAX_LIVE_ACCOUNTS } from "@/lib/liveAccountList";

export interface LiveAccountEntry { snapshot?: Snapshot; error?: string; at?: number }
export interface LiveAccounts {
  status: GatewayStatus | null;
  entries: Record<string, LiveAccountEntry>;
  /** Accounts left out because of MAX_LIVE_ACCOUNTS. */
  skipped: number;
}

/**
 * Live engine figures for several FYNX Trade accounts at once (My Accounts).
 * One status call (refreshed every minute), then one snapshot per account,
 * one after another, every `pollMs` while the page is visible. Nothing is
 * called when the list is empty; nothing is sent while the engine is not
 * connected. Reads only.
 */
export function useLiveAccounts(accountIds: string[], gatewayOverride?: TradingGateway, pollMs = LIVE_LIST_POLL_MS): LiveAccounts {
  const gateway = useMemo(() => gatewayOverride ?? createGateway(import.meta.env.VITE_FYNX_TRADE_API_URL, async () => (await auth?.currentUser?.getIdToken()) ?? null), [gatewayOverride]);
  const key = accountIds.join("|");
  const ids = useMemo(() => (key ? key.split("|") : []).slice(0, MAX_LIVE_ACCOUNTS), [key]);
  const skipped = Math.max(0, (key ? key.split("|").length : 0) - MAX_LIVE_ACCOUNTS);
  const [status, setStatus] = useState<GatewayStatus | null>(null);
  const [entries, setEntries] = useState<Record<string, LiveAccountEntry>>({});
  const enabled = ids.length > 0;

  useEffect(() => {
    setStatus(null);
    if (!enabled) return;
    let active = true;
    const load = () => gateway.status().then(s => { if (active) setStatus(s); }).catch(() => { if (active) setStatus({ connected: false, priceFeed: false, execution: false, message: "The trading engine could not be reached." }); });
    void load();
    const t = window.setInterval(() => { if (document.visibilityState === "visible") void load(); }, 60_000);
    return () => { active = false; window.clearInterval(t); };
  }, [gateway, enabled]);

  const connected = enabled && !!status?.connected;
  useEffect(() => {
    setEntries({});
    if (!connected) return;
    let active = true, running = false;
    const round = async () => {
      if (running) return; running = true;
      try {
        for (const id of ids) {
          if (!active) return;
          try {
            const snapshot = await gateway.snapshot(id);
            if (active) setEntries(prev => ({ ...prev, [id]: { snapshot, at: Date.now() } }));
          } catch (e) {
            const error = e instanceof Error ? e.message : "Could not load the account.";
            // Keep the last good figures; just note the failure.
            if (active) setEntries(prev => ({ ...prev, [id]: { ...prev[id], error } }));
          }
        }
      } finally { running = false; }
    };
    void round();
    const t = window.setInterval(() => { if (document.visibilityState === "visible") void round(); }, pollMs);
    return () => { active = false; window.clearInterval(t); };
  }, [gateway, connected, ids, pollMs]);

  return { status, entries, skipped };
}
