import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Challenge } from "@/services/types";
import { payoutHistory, timeValue } from "@/lib/payoutHistory";
import { readableUsd } from "@/lib/engineText";
import { checkPayoutReadiness } from "@/lib/payoutReadiness";

const mocks = vi.hoisted(() => ({ challenges: [] as unknown[], payouts: [] as unknown[], kyc: "verified" }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { userId: "u1", emailVerified: true, kycStatus: mocks.kyc } }) }));
vi.mock("@/services/database", () => ({ dataService: { getChallenges: async () => mocks.challenges, getAccounts: async () => [] } }));
vi.mock("@/services/kyc", () => ({ watchCurrentUserKyc: (_u: string, cb: (r: { kycStatus: string }) => void) => { cb({ kycStatus: mocks.kyc }); return () => {}; } }));
vi.mock("@/services/payouts", () => ({ canRequestPayout: async () => ({ allowed: mocks.kyc === "verified" }), getUserPayouts: async () => mocks.payouts, requestPayout: vi.fn() }));
vi.mock("@/hooks/use-trading-data", () => ({ useTradingData: () => ({ hasAccount: true, payout: null, trades: [] }) }));
import DashboardPayouts from "@/pages/dashboard/DashboardPayouts";

afterEach(() => { cleanup(); mocks.challenges = []; mocks.payouts = []; mocks.kyc = "verified"; });

const funded = (extra: Partial<Challenge> = {}): Challenge => ({ challengeId: "f1", userId: "u1", orderId: "o1", name: "f1", phase: "2-phase", accountSize: 100000, style: "normal", status: "funded", startDate: "2026-09-01", accountReference: "FX-100", brokerAccountId: "mt-1", ...extra });

describe("payout history from the trader's records", () => {
  it("reads dates in every stored form and refuses unreadable ones", () => {
    expect(timeValue("2026-11-02T00:00:00Z")).toBe(Date.UTC(2026, 10, 2));
    expect(timeValue({ seconds: 10 })).toBe(10_000);
    expect(timeValue({ toMillis: () => 42 })).toBe(42);
    expect(timeValue("soon")).toBeNull();
    expect(timeValue(undefined)).toBeNull();
  });

  it("sorts newest first, labels each status and adds up only paid and waiting requests", () => {
    const h = payoutHistory([
      { payoutId: "a", amount: 1000, status: "paid", requestedAt: "2026-10-02T00:00:00Z", processedAt: "2026-10-04T00:00:00Z" },
      { payoutId: "b", amount: 500.5, status: "requested", requestedAt: "2026-11-17T00:00:00Z" },
      { payoutId: "c", amount: 300, status: "denied", requestedAt: "2026-10-17T00:00:00Z" },
      { payoutId: "d", amount: 250, status: "PAID", requestedAt: { seconds: Date.UTC(2026, 10, 2) / 1000 } },
      { payoutId: "e", amount: "lots", status: "weird" },
    ]);
    expect(h.rows.map(r => r.id)).toEqual(["b", "d", "c", "a", "e"]);
    expect(h.rows.map(r => r.label)).toEqual(["In review", "Paid", "Denied", "Paid", "Status not recorded"]);
    expect(h.rows[4].amount).toBeNull();
    expect(h).toMatchObject({ paidTotal: 1250, paidCount: 2, inReviewTotal: 500.5, inReviewCount: 1, lastPaidAt: Date.UTC(2026, 10, 2) });
  });
});

describe("Dashboard Payouts page", () => {
  it("lists the trader's payouts with totals and says identity is verified (was: always 'required' and 'No payout data')", async () => {
    mocks.challenges = [funded()];
    mocks.payouts = [
      { payoutId: "p1", userId: "u1", accountId: "mt-1", amount: 1240, method: "Bank transfer", status: "paid", requestedAt: "2026-10-22T10:00:00Z", processedAt: "2026-10-24T10:00:00Z" },
      { payoutId: "p2", userId: "u1", accountId: "mt-1", amount: 800, method: "Bank transfer", status: "requested", requestedAt: "2026-11-17T10:00:00Z" },
    ];
    render(<MemoryRouter><DashboardPayouts /></MemoryRouter>);
    const card = await screen.findByTestId("payout-history");
    expect(within(card).getByTestId("payout-history-totals")).toHaveTextContent(/Paid out\$1,240\.001 payout/);
    expect(within(card).getByTestId("payout-history-totals")).toHaveTextContent(/In review or approved\$800\.001 request/);
    expect(within(card).getAllByText("FX-100").length).toBeGreaterThan(0);
    expect(within(card).getAllByText("In review").length).toBeGreaterThan(0);
    expect(screen.queryByText("No payout data")).toBeNull();
    expect(screen.getByTestId("payout-kyc")).toHaveTextContent("Identity verified");
  });

  it("keeps an honest empty state and the verification link when nothing is recorded", async () => {
    mocks.kyc = "pending"; mocks.challenges = [funded()];
    render(<MemoryRouter><DashboardPayouts /></MemoryRouter>);
    expect(await screen.findByText("No payout requests yet")).toBeInTheDocument();
    expect(screen.queryByTestId("payout-history")).toBeNull();
    const kyc = screen.getByTestId("payout-kyc");
    expect(kyc).toHaveTextContent("KYC Verification Required");
    expect(within(kyc).getByRole("link", { name: "Verify now" })).toHaveAttribute("href", "/verification");
  });
});

describe("plain money in trading-server messages", () => {
  it("writes '4037.50 USD' as '$4,037.50' and leaves other text alone", () => {
    expect(readableUsd("4037.50 USD more closed profit for the target.")).toBe("$4,037.50 more closed profit for the target.");
    expect(readableUsd("needs to reach 1200 USD. 2 more trading days.")).toBe("needs to reach $1,200.00. 2 more trading days.");
    expect(readableUsd("-25.5 USD")).toBe("-$25.50");
    expect(readableUsd("2 more trading days.")).toBe("2 more trading days.");
  });
});

describe("payout minimum with a net loss", () => {
  it("says how much more profit is needed when the trader is below zero (was: only the $50-share figure)", () => {
    const r = checkPayoutReadiness({ accountSize: 100000, program: "2-phase", netProfit: -1291.63, tradingDays: 6, noViolations: true, positionsClosed: true, kycDone: true }, new Date(Date.UTC(2026, 10, 10)));
    const min = r.checks.find(c => c.id === "minimum")!;
    expect(min.state).toBe("missing");
    expect(min.detail).toMatch(/You need about \$55\.56 net profit to reach \$50: about \$1,347\.19 more than the -\$1,291\.63 counted now\./);
  });
});
