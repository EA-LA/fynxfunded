/** Dashboard Payouts: the trader's own payout requests, read from their records (nothing is calculated or invented). */
export type PayoutStage = "paid" | "approved" | "review" | "denied" | "blocked" | "unknown";
export interface PayoutHistoryInput { payoutId?: string; accountId?: string; amount?: unknown; method?: unknown; status?: unknown; requestedAt?: unknown; processedAt?: unknown }
export interface PayoutHistoryRow { id: string; accountId: string; amount: number | null; method: string; stage: PayoutStage; label: string; requestedAt: number | null; processedAt: number | null }
export interface PayoutHistorySummary { rows: PayoutHistoryRow[]; paidTotal: number; paidCount: number; inReviewTotal: number; inReviewCount: number; lastPaidAt: number | null }

const STAGES: Record<string, [PayoutStage, string]> = {
  paid: ["paid", "Paid"], approved: ["approved", "Approved"],
  requested: ["review", "In review"], pending: ["review", "In review"], processing: ["review", "In review"],
  denied: ["denied", "Denied"], rejected: ["denied", "Denied"], blocked: ["blocked", "On hold"],
};

/** Milliseconds from an ISO string, a number, a Firestore Timestamp or `{ seconds }`; null when unreadable. */
export function timeValue(value: unknown): number | null {
  if (typeof value === "string") { const t = Date.parse(value); return Number.isFinite(t) ? t : null; }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value && typeof value === "object") {
    const v = value as { toMillis?: () => number; seconds?: unknown };
    if (typeof v.toMillis === "function") { const t = v.toMillis(); return Number.isFinite(t) ? t : null; }
    if (typeof v.seconds === "number" && Number.isFinite(v.seconds)) return v.seconds * 1000;
  }
  return null;
}

export function payoutHistory(payouts: PayoutHistoryInput[]): PayoutHistorySummary {
  const rows = payouts.map((p, i): PayoutHistoryRow => {
    const [stage, label] = STAGES[String(p.status ?? "").toLowerCase()] ?? ["unknown", "Status not recorded"];
    const amount = typeof p.amount === "number" && Number.isFinite(p.amount) && p.amount >= 0 ? p.amount : null;
    return { id: String(p.payoutId || `payout-${i + 1}`), accountId: String(p.accountId ?? ""), amount, method: typeof p.method === "string" && p.method.trim() ? p.method.trim() : "—", stage, label, requestedAt: timeValue(p.requestedAt), processedAt: timeValue(p.processedAt) };
  }).sort((a, b) => (b.requestedAt ?? -Infinity) - (a.requestedAt ?? -Infinity));
  const sum = (list: PayoutHistoryRow[]) => Math.round(list.reduce((s, r) => s + (r.amount ?? 0), 0) * 100) / 100;
  const paid = rows.filter(r => r.stage === "paid"), review = rows.filter(r => r.stage === "review" || r.stage === "approved");
  const lastPaid = paid.map(r => r.processedAt ?? r.requestedAt).filter((t): t is number => t !== null).sort((a, b) => b - a)[0] ?? null;
  return { rows, paidTotal: sum(paid), paidCount: paid.length, inReviewTotal: sum(review), inReviewCount: review.length, lastPaidAt: lastPaid };
}
