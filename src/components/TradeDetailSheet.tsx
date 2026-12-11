import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import GlossaryTip from "@/components/GlossaryTip";
import { formatTradeTime, type TimeZoneMode } from "@/lib/tradeTiming";
import { NOT_RECORDED, signedMoney, tradeDetailSections } from "@/lib/tradeDetail";
import type { Trade } from "@/lib/tradingData";
import { Link } from "react-router-dom";
import { LifeBuoy } from "lucide-react";
import { tradeSupportLink } from "@/lib/supportTickets";

interface Props {
  trade: Trade | null;
  zone: TimeZoneMode;
  /** Bottom sheet on phones, side panel on larger screens. */
  phone: boolean;
  onClose: () => void;
}

/** Everything one closed trade record says: prices, stop loss / take profit at entry and close, costs, risk and timing. */
export default function TradeDetailSheet({ trade, zone, phone, onClose }: Props) {
  return (
    <Sheet open={trade !== null} onOpenChange={open => { if (!open) onClose(); }}>
      <SheetContent side={phone ? "bottom" : "right"} className={`focus:outline-none ${phone ? "max-h-[88vh] overflow-y-auto rounded-t-xl" : "w-full overflow-y-auto sm:max-w-md"}`} data-testid="trade-detail"
        // Focus the panel itself, not the first "?" button, so screen readers start at the title.
        onOpenAutoFocus={e => { e.preventDefault(); (e.currentTarget as HTMLElement | null)?.focus(); }}>
        {trade && <TradeDetailBody trade={trade} zone={zone} />}
      </SheetContent>
    </Sheet>
  );
}

function TradeDetailBody({ trade: t, zone }: { trade: Trade; zone: TimeZoneMode }) {
  const sections = tradeDetailSections(t);
  const timing = [
    ["Opened", formatTradeTime(t.openTime, zone)],
    ["Closed", formatTradeTime(t.closeTime, zone)],
    ["Held for", t.duration || "—"],
    ["Session", `${t.session} session`],
    ["Closed by", t.closedBy ?? NOT_RECORDED],
    ["Platform", t.platform ?? "Broker import"],
  ];
  return (
    <div className="space-y-5 text-left">
      <SheetHeader className="pr-6 text-left">
        <SheetTitle className="flex flex-wrap items-center gap-2">
          <span>{t.symbol}</span>
          <span className={`rounded px-2 py-0.5 text-xs font-medium bg-secondary ${t.type === "Sell" ? "text-muted-foreground" : ""}`}>{t.type}</span>
          <span className={`rounded px-2 py-0.5 text-xs font-medium bg-secondary ${t.result === "Win" ? "" : "text-muted-foreground"}`}>{t.result}</span>
        </SheetTitle>
        <SheetDescription>Closed trade record. Fields the record does not carry say "{NOT_RECORDED}".</SheetDescription>
      </SheetHeader>
      <div className="rounded-lg bg-secondary/50 px-4 py-3">
        <p className="text-xs text-muted-foreground">Net profit / loss</p>
        <p className={`mt-1 text-2xl font-bold tabular-nums ${t.pnl >= 0 ? "" : "text-muted-foreground"}`} data-testid="trade-detail-pnl">{signedMoney(t.pnl)}</p>
      </div>
      {sections.map(section => (
        <section key={section.title} aria-label={section.title}>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{section.title}</h3>
          <dl className="divide-y divide-border rounded-lg border border-border">
            {section.rows.map(row => (
              <div key={row.label} className="flex items-start justify-between gap-4 px-3 py-2">
                <dt className="flex items-center gap-0.5 text-sm text-muted-foreground">{row.label}{row.term && <GlossaryTip term={row.term} />}</dt>
                <dd className="text-right">
                  <span className={`block text-sm tabular-nums ${row.value === NOT_RECORDED ? "text-muted-foreground" : "font-medium"}`}>{row.value}</span>
                  {row.note && <span className="block text-[11px] text-muted-foreground">{row.note}</span>}
                </dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
      <section aria-label="Timing and references">
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Timing and references</h3>
        <dl className="divide-y divide-border rounded-lg border border-border">
          {timing.map(([label, value]) => (
            <div key={label} className="flex items-start justify-between gap-4 px-3 py-2">
              <dt className="text-sm text-muted-foreground">{label}</dt>
              <dd className={`text-right text-sm ${value === NOT_RECORDED ? "text-muted-foreground" : ""}`}>{value}</dd>
            </div>
          ))}
          <div className="flex items-start justify-between gap-4 px-3 py-2">
            <dt className="text-sm text-muted-foreground">Trade ID</dt>
            <dd className="min-w-0 break-all text-right font-mono text-xs">{t.id}</dd>
          </div>
          {t.details?.positionId && <div className="flex items-start justify-between gap-4 px-3 py-2">
            <dt className="text-sm text-muted-foreground">Position</dt>
            <dd className="min-w-0 break-all text-right font-mono text-xs">{t.details.positionId}</dd>
          </div>}
        </dl>
      </section>
      <p className="text-xs text-muted-foreground">Times in {zone === "utc" ? "UTC" : "your device's time zone"}. Figures come from the trade record; if one looks wrong, ask support with this trade's details already filled in.</p>
      <Link to={tradeSupportLink(t)} className="inline-flex w-full items-center justify-center gap-2 rounded-md border border-border py-2 text-sm font-medium hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <LifeBuoy size={14} aria-hidden="true" />Ask support about this trade
      </Link>
    </div>
  );
}
