import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { filterAccounts, stageCounts, stageOf } from "@/lib/accountList";

const mocks = vi.hoisted(() => ({ challenges: [] as unknown[], accounts: [] as unknown[] }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { userId: "u1" } }) }));
vi.mock("@/services/database", () => ({ dataService: { getChallenges: async () => mocks.challenges, getAccounts: async () => mocks.accounts } }));
import MyAccounts from "@/pages/dashboard/MyAccounts";

afterEach(() => { cleanup(); mocks.challenges = []; mocks.accounts = []; });

const C = (id: string, status: string, size: number, start: string, extra: Record<string, unknown> = {}) => ({
  challengeId: id, userId: "u1", orderId: "o", name: `$${size / 1000}K Challenge`, phase: "2-phase", accountSize: size, style: "standard", status, startDate: start,
  accountReference: `FX-${id.toUpperCase()}`, brokerAccountId: `b-${id}`, ...extra,
});
const LIST = [
  C("e1", "active", 10000, "2026-11-01T00:00:00Z"),
  C("f1", "funded", 50000, "2026-09-01T00:00:00Z"),
  C("x1", "failed", 25000, "2026-10-01T00:00:00Z"),
  C("e2", "active", 25000, "2026-11-10T00:00:00Z", { phase: "1-phase" }),
  C("p1", "passed", 100000, "2026-10-15T00:00:00Z"),
  C("x2", "expired", 5000, "2026-08-01T00:00:00Z"),
];

describe("account list stages, search and order", () => {
  it("maps statuses to stages and counts them", () => {
    expect(["funded", "active", "passed", "failed", "expired", "odd"].map(stageOf)).toEqual(["funded", "evaluation", "review", "ended", "ended", "ended"]);
    expect(stageCounts(LIST)).toEqual({ all: 6, funded: 1, evaluation: 2, review: 1, ended: 2 });
  });

  it("puts funded first, then evaluations (newest first), review, ended", () => {
    expect(filterAccounts(LIST, "all").map(c => c.challengeId)).toEqual(["f1", "e2", "e1", "p1", "x1", "x2"]);
    expect(filterAccounts(LIST, "ended").map(c => c.challengeId)).toEqual(["x1", "x2"]);
  });

  it("searches by reference, size (10k, $25,000) and plan", () => {
    expect(filterAccounts(LIST, "all", "fx-e1").map(c => c.challengeId)).toEqual(["e1"]);
    expect(filterAccounts(LIST, "all", "10k").map(c => c.challengeId)).toEqual(["e1"]);
    expect(filterAccounts(LIST, "all", "$25,000").map(c => c.challengeId)).toEqual(["e2", "x1"]);
    expect(filterAccounts(LIST, "evaluation", "1-phase").map(c => c.challengeId)).toEqual(["e2"]);
    expect(filterAccounts(LIST, "funded", "nothing")).toEqual([]);
  });
});

describe("My Accounts page", () => {
  it("shows a summary, filters by stage, searches and links each account", async () => {
    mocks.challenges = LIST;
    mocks.accounts = [{ accountId: "acc-f1", challengeId: "f1", login: "b-f1", platform: "FYNX Trade" }, { accountId: "acc-e1", challengeId: "e1", login: "b-e1", platform: "MT5" }];
    render(<MemoryRouter><MyAccounts /></MemoryRouter>);
    const summary = await screen.findByTestId("accounts-summary");
    expect(summary).toHaveTextContent("Accounts6");
    expect(summary).toHaveTextContent("Funded1");
    expect(summary).toHaveTextContent("In evaluation2");
    expect(summary).toHaveTextContent("Funded capital$50,000");
    expect(screen.getAllByTestId("account-card").map(c => c.getAttribute("data-stage"))).toEqual(["funded", "evaluation", "evaluation", "review", "ended", "ended"]);

    const funded = screen.getAllByTestId("account-card")[0];
    expect(await within(funded).findByRole("link", { name: "Open FYNX Trade" })).toHaveAttribute("href", "/trade/access?account=acc-f1");
    expect(within(funded).getByRole("link", { name: "Payouts" })).toHaveAttribute("href", "/dashboard/payouts");
    expect(funded).toHaveTextContent("FYNX Trade");
    const evalCard = screen.getAllByTestId("account-card")[2];
    expect(evalCard).toHaveTextContent("MT5");
    expect(within(evalCard).getByRole("link", { name: "Objectives" })).toBeInTheDocument();
    expect(within(evalCard).queryByRole("link", { name: "Open FYNX Trade" })).toBeNull();
    expect(screen.getAllByTestId("account-card")[3]).toHaveTextContent("Passed · in review");

    fireEvent.click(screen.getByRole("button", { name: /Ended/ }));
    expect(screen.getAllByTestId("account-card")).toHaveLength(2);
    expect(screen.getByTestId("accounts-shown")).toHaveTextContent("Showing 2 of 6 accounts");

    fireEvent.change(screen.getByRole("searchbox", { name: "Search accounts" }), { target: { value: "zzz" } });
    expect(screen.queryAllByTestId("account-card")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Show all accounts" }));
    expect(screen.getAllByTestId("account-card")).toHaveLength(6);
  });

  it("keeps the empty state without accounts", async () => {
    render(<MemoryRouter><MyAccounts /></MemoryRouter>);
    expect(await screen.findByText("No accounts yet")).toBeInTheDocument();
    expect(screen.queryByTestId("accounts-summary")).toBeNull();
  });
});
