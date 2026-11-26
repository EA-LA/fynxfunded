/**
 * My Accounts: stages, counts, search and order for the trader's accounts.
 * Pure, so the page and the tests share one definition.
 */

export type AccountStage = "funded" | "evaluation" | "review" | "ended";
export type StageFilter = "all" | AccountStage;

export interface ListedChallenge {
  challengeId: string;
  name?: string;
  accountReference?: string;
  brokerAccountId?: string | null;
  accountSize: number;
  phase?: string;
  status: string;
  startDate?: string;
}

export const STAGE_FILTERS: { id: StageFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "funded", label: "Funded" },
  { id: "evaluation", label: "In evaluation" },
  { id: "review", label: "Passed · in review" },
  { id: "ended", label: "Ended" },
];

export function stageOf(status: string): AccountStage {
  switch (status) {
    case "funded": return "funded";
    case "active": return "evaluation";
    case "passed": return "review";
    default: return "ended"; // failed, expired and anything unknown
  }
}

export const STAGE_LABEL: Record<AccountStage, string> = { funded: "Funded", evaluation: "In evaluation", review: "Passed · in review", ended: "Ended" };
const ORDER: Record<AccountStage, number> = { funded: 0, evaluation: 1, review: 2, ended: 3 };

export function stageCounts(list: ListedChallenge[]): Record<StageFilter, number> {
  const counts: Record<StageFilter, number> = { all: list.length, funded: 0, evaluation: 0, review: 0, ended: 0 };
  for (const c of list) counts[stageOf(c.status)]++;
  return counts;
}

const time = (v?: string) => { const t = v ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : 0; };

/**
 * Accounts for one stage filter and a search (name, reference, size or plan;
 * case-insensitive, "10k" / "10,000" match a $10,000 account), funded first,
 * then evaluations, then in review, then ended; newest start first within a stage.
 */
export function filterAccounts(list: ListedChallenge[], filter: StageFilter, search = "", reference: (c: ListedChallenge) => string = c => c.accountReference ?? ""): ListedChallenge[] {
  const q = search.trim().toLowerCase().replace(/[$,\s]/g, "");
  const matches = (c: ListedChallenge) => {
    if (!q) return true;
    const size = c.accountSize;
    const words = [c.name, reference(c), c.phase, String(size), size % 1000 === 0 ? `${size / 1000}k` : ""].filter(Boolean).map(w => String(w).toLowerCase().replace(/[$,\s]/g, ""));
    return words.some(w => w.includes(q));
  };
  return list
    .filter(c => (filter === "all" || stageOf(c.status) === filter) && matches(c))
    .sort((a, b) => ORDER[stageOf(a.status)] - ORDER[stageOf(b.status)] || time(b.startDate) - time(a.startDate));
}
