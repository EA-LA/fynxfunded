import { useMemo } from "react";
import GlossaryTip from "@/components/GlossaryTip";
import type { Trade } from "@/lib/tradingData";
import { STOP_MIN_TRADES, signedStopMoney, stopSummary } from "@/lib/stopManagement";

/**
 * How the trader managed stop losses: entry stop vs stop at close, per closed
 * trade (dashboard Analytics and the account Analysis tab). Counts only trades
 * whose record carries both stops; FYNX Trade records do for every trade
 * opened with a stop loss.
 */
export default function StopManagementCard({ trades }: { trades: Trade[] }) {
  const s = useMemo(() => stopSummary(trades), [trades]);
  const peak = Math.max(1, ...s.groups.map(g => g.count));
  return (
    <div className="premium-card" data-testid="stop-management-card">
      <h3 className="flex items-center gap-1 font-semibold">Stop management<GlossaryTip term="stop-loss" /></h3>
      <p className="mt-1 text-xs text-muted-foreground" data-testid="stop-coverage">
        {s.counted
          ? `${s.counted} of ${s.total} closed trade${s.total === 1 ? "" : "s"} recorded the stop loss at entry and at close. The stop at close shows whether a trailing stop, break-even or your own edits moved it.`
          : s.total
            ? "None of these trades recorded the stop loss at entry and at close, so stop moves cannot be shown. FYNX Trade records both for every trade opened with a stop loss."
            : "No closed trades in this period."}
      </p>
      {s.counted > 0 && <>
        <ul className="mt-4 space-y-2" aria-label="Trades by how the stop loss was moved">
          {s.groups.map(g => (
            <li key={g.key} className="text-xs" data-testid={`stop-group-${g.key}`}>
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-muted-foreground">{g.label}</span>
                <span className="shrink-0 tabular-nums">{g.count}{g.count ? ` · ${signedStopMoney(g.pnl)}${g.winRate === null ? "" : ` · ${g.winRate.toFixed(0)}% won`}` : ""}</span>
              </div>
              <span className="mt-1 block h-2 rounded-full bg-secondary" aria-hidden="true">
                <span className={`block h-full rounded-full ${g.key === "widened" ? "bg-muted-foreground/60" : "bg-foreground/80"}`} style={{ width: `${(g.count / peak) * 100}%` }} />
              </span>
            </li>
          ))}
        </ul>
        <p className="mt-3 text-xs text-muted-foreground" data-testid="stop-note">
          {s.note ?? `A reading appears once at least ${STOP_MIN_TRADES} trades recorded both stops.`}
        </p>
      </>}
    </div>
  );
}
