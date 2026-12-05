import { History } from "lucide-react";
import { payoutHistory, type PayoutHistoryInput, type PayoutStage } from "@/lib/payoutHistory";
import { publicAccountReference } from "@/lib/publicReferences";

const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const day = (t: number | null) => (t === null ? "—" : new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }));
const TONE: Record<PayoutStage, string> = { paid: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400", approved: "bg-secondary text-foreground", review: "bg-amber-500/15 text-amber-700 dark:text-amber-300", denied: "bg-secondary text-muted-foreground", blocked: "bg-secondary text-muted-foreground", unknown: "bg-secondary text-muted-foreground" };

interface Ref { challengeId?: string; accountReference?: string; brokerAccountId?: string | null }

/** The trader's payout requests: totals and one line per request, newest first. Reads only. */
export default function PayoutHistoryCard({ payouts, challenges = [] }: { payouts: PayoutHistoryInput[]; challenges?: Ref[] }) {
  if (!payouts.length) return null;
  const h = payoutHistory(payouts);
  const accountLabel = (accountId: string) => {
    if (!accountId) return "—";
    const c = challenges.find(x => x.brokerAccountId === accountId);
    return publicAccountReference(c ? { ...c, accountId } : accountId);
  };
  return (
    <section className="premium-card" aria-labelledby="payout-history-title" data-testid="payout-history">
      <div className="flex items-center gap-2 mb-1">
        <History size={16} className="text-muted-foreground" aria-hidden="true" />
        <h3 id="payout-history-title" className="text-sm font-semibold">Payout history</h3>
      </div>
      <p className="text-xs text-muted-foreground mb-4">Your payout requests as recorded, newest first.</p>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 mb-4" data-testid="payout-history-totals">
        <div className="rounded-lg bg-secondary/40 p-3"><dt className="text-xs text-muted-foreground">Paid out</dt><dd className="mt-0.5 text-lg font-semibold">{usd(h.paidTotal)}</dd><dd className="text-[11px] text-muted-foreground">{h.paidCount} {h.paidCount === 1 ? "payout" : "payouts"}</dd></div>
        <div className="rounded-lg bg-secondary/40 p-3"><dt className="text-xs text-muted-foreground">In review or approved</dt><dd className="mt-0.5 text-lg font-semibold">{usd(h.inReviewTotal)}</dd><dd className="text-[11px] text-muted-foreground">{h.inReviewCount} {h.inReviewCount === 1 ? "request" : "requests"}</dd></div>
        <div className="col-span-2 rounded-lg bg-secondary/40 p-3 sm:col-span-1"><dt className="text-xs text-muted-foreground">Last paid</dt><dd className="mt-0.5 text-lg font-semibold">{h.lastPaidAt === null ? "Not yet" : day(h.lastPaidAt)}</dd></div>
      </dl>
      <ul className="divide-y divide-border sm:hidden" aria-label="Payout requests">
        {h.rows.map(r => (
          <li key={r.id} className="flex items-start justify-between gap-3 py-3 text-sm">
            <div className="min-w-0"><p className="font-medium">{r.amount === null ? "Amount not recorded" : usd(r.amount)}</p><p className="text-xs text-muted-foreground">{day(r.requestedAt)} · {accountLabel(r.accountId)} · {r.method}</p>{r.stage === "paid" && r.processedAt !== null && <p className="text-xs text-muted-foreground">Paid {day(r.processedAt)}</p>}</div>
            <span className={`shrink-0 rounded px-2 py-0.5 text-xs font-medium ${TONE[r.stage]}`}>{r.label}</span>
          </li>
        ))}
      </ul>
      <div className="hidden overflow-x-auto sm:block">
        <table className="w-full text-sm">
          <thead className="text-xs text-muted-foreground"><tr className="border-b border-border">
            <th scope="col" className="py-2 pr-3 text-left font-medium">Requested</th>
            <th scope="col" className="py-2 pr-3 text-left font-medium">Account</th>
            <th scope="col" className="py-2 pr-3 text-left font-medium">Method</th>
            <th scope="col" className="py-2 pr-3 text-right font-medium">Amount</th>
            <th scope="col" className="py-2 pr-3 text-left font-medium">Paid on</th>
            <th scope="col" className="py-2 text-right font-medium">Status</th>
          </tr></thead>
          <tbody className="divide-y divide-border">
            {h.rows.map(r => (
              <tr key={r.id}>
                <td className="py-3 pr-3">{day(r.requestedAt)}</td>
                <td className="py-3 pr-3 text-muted-foreground">{accountLabel(r.accountId)}</td>
                <td className="py-3 pr-3 text-muted-foreground">{r.method}</td>
                <td className="py-3 pr-3 text-right font-medium">{r.amount === null ? "—" : usd(r.amount)}</td>
                <td className="py-3 pr-3 text-muted-foreground">{r.stage === "paid" ? day(r.processedAt) : "—"}</td>
                <td className="py-3 text-right"><span className={`rounded px-2 py-0.5 text-xs font-medium ${TONE[r.stage]}`}>{r.label}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-3 text-xs text-muted-foreground">The amount paid is the one confirmed when a request is reviewed. Questions about a payout? Open a support ticket.</p>
    </section>
  );
}
