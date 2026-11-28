import { useCallback, useEffect, useMemo, useState } from "react";
import { auth } from "@/lib/firebase";
import { createGateway, type GatewayStatus, type QuoteStreamState, type TradingGateway } from "@/engine/gateway";
import type { Snapshot } from "@/engine/venue";
import type { QuoteBook } from "@/engine/types";
import { mergeQuotes } from "@/engine/quote-stream";
import { liveMetrics } from "@/engine/live-metrics";

export interface EngineHandle {
  gateway: TradingGateway;
  status: GatewayStatus | null;
  snapshot: Snapshot | null;
  error: string;
  busy: boolean;
  /**
   * Live price stream: "live" while prices arrive as they change, "off" when
   * the server does not stream them (prices then refresh with the account).
   */
  quoteStream: QuoteStreamState;
  /**
   * true while the account figures (equity, open P/L, margin, free margin,
   * margin level, room to the loss limit) are revalued at streamed prices newer
   * than the last account refresh (src/engine/live-metrics.ts). false: they are
   * the trading server's figures from the last refresh.
   */
  liveFigures: boolean;
  /** Runs a gateway command and keeps the latest snapshot; returns false when it failed. */
  run: (fn: (g: TradingGateway) => Promise<Snapshot>) => Promise<boolean>;
}

/**
 * Connects the terminal to the trading engine. Without VITE_FYNX_TRADE_API_URL
 * the gateway is "disconnected" and nothing is sent anywhere.
 */
export interface EngineOptions {
  /** How often the account snapshot is refreshed while the page is visible (ms). The terminal uses 2 s. */
  pollMs?: number;
  /** false: no status or account calls at all (e.g. the account is not on FYNX Trade). */
  enabled?: boolean;
  /**
   * true: also open the server's live price stream (when it offers one) while
   * the page is visible; the snapshot's prices are then the newest of both.
   * The terminal uses it; dashboard cards don't need it.
   */
  streamQuotes?: boolean;
}

export function useEngine(accountId: string | null, gatewayOverride?: TradingGateway, options: EngineOptions = {}): EngineHandle {
  const { pollMs = 2000, enabled = true, streamQuotes = false } = options;
  const gateway = useMemo(() => gatewayOverride ?? createGateway(import.meta.env.VITE_FYNX_TRADE_API_URL, async () => (await auth?.currentUser?.getIdToken()) ?? null), [gatewayOverride]);
  const [status, setStatus] = useState<GatewayStatus | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState(""), [busy, setBusy] = useState(false);

  useEffect(() => {
    setStatus(null);
    if (!enabled) return;
    let active = true;
    const load = () => gateway.status().then(s => { if (active) setStatus(s); });
    void load();
    // Market hours and feed health come from status; refresh it so a reopen or holiday is picked up.
    const t = window.setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 60_000);
    return () => { active = false; window.clearInterval(t); };
  }, [gateway, enabled]);

  const connected = enabled && !!status?.connected;
  useEffect(() => {
    setSnapshot(null); setError("");
    if (!connected || !accountId) return;
    let active = true;
    const load = () => gateway.snapshot(accountId).then(s => { if (active) setSnapshot(s); }).catch(e => { if (active) setError(e instanceof Error ? e.message : "Could not load the account."); });
    void load();
    const t = window.setInterval(() => { if (document.visibilityState === "visible") void load(); }, pollMs);
    return () => { active = false; window.clearInterval(t); };
  }, [gateway, connected, accountId, pollMs]);

  // Live prices between snapshots, newest per pair; closed while the page is hidden.
  const [live, setLive] = useState<QuoteBook>({});
  const [quoteStream, setQuoteStream] = useState<QuoteStreamState>("off");
  const wantStream = connected && streamQuotes && status?.quoteStream === true && typeof gateway.streamQuotes === "function";
  useEffect(() => {
    // Same-value updates only, so a caller that builds a new gateway on every render never loops.
    setLive(prev => (Object.keys(prev).length ? {} : prev)); setQuoteStream("off");
    if (!wantStream) return;
    let stop: (() => void) | null = null;
    const begin = () => {
      if (stop) return;
      stop = gateway.streamQuotes!({
        onQuotes: quotes => setLive(prev => {
          const next = { ...prev };
          for (const q of quotes) { const old = next[q.symbol]; if (!old || q.time >= old.time) next[q.symbol] = q; }
          return next;
        }),
        onState: s => setQuoteStream(s),
      });
    };
    const end = () => { stop?.(); stop = null; setQuoteStream("off"); };
    const onVisibility = () => { if (document.visibilityState === "visible") begin(); else end(); };
    onVisibility();
    document.addEventListener("visibilitychange", onVisibility);
    return () => { document.removeEventListener("visibilitychange", onVisibility); end(); };
  }, [gateway, wantStream]);
  const instruments = status?.instruments;
  const { merged, liveFigures } = useMemo(() => {
    if (!snapshot || !Object.keys(live).length) return { merged: snapshot, liveFigures: false };
    const quotes = mergeQuotes(snapshot.quotes, live);
    // Equity and open P/L follow the streamed prices with the engine's own maths; the server's figures otherwise.
    const lm = liveMetrics(snapshot, quotes, instruments);
    return { merged: { ...snapshot, quotes, metrics: lm.metrics }, liveFigures: lm.live };
  }, [snapshot, live, instruments]);

  const run = useCallback(async (fn: (g: TradingGateway) => Promise<Snapshot>) => {
    setBusy(true); setError("");
    try { setSnapshot(await fn(gateway)); return true; }
    catch (e) { setError(e instanceof Error ? e.message : "The request failed."); return false; }
    finally { setBusy(false); }
  }, [gateway]);

  return { gateway, status, snapshot: merged, error, busy, quoteStream, liveFigures, run };
}

/** Short label for the engine status pill. The full sentence from the server is its tooltip. */
export function engineLabel(status: GatewayStatus | null): string {
  if (!status?.connected) return "Engine not connected";
  if (status.paused) return "Engine connected · new trading paused";
  if (status.execution) return "Trading engine live";
  return status.priceFeed ? "Engine connected · order checks paused" : "Engine connected · waiting for prices";
}
