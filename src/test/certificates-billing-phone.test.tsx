import { MemoryRouter } from "react-router-dom";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ subscriptions: [] as { success: (s: unknown) => void }[] }));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { userId: "trader-1", fullName: "Sam Example" } }) }));
vi.mock("@/lib/firebase", () => ({ db: {} }));
vi.mock("@/components/PaymentHold", () => ({ default: () => null }));
vi.mock("firebase/firestore", () => ({ Timestamp: class {}, collection: () => ({}), where: () => ({}), query: () => ({}),
  onSnapshot: (_: unknown, success: (s: unknown) => void) => { mocks.subscriptions.push({ success }); return () => undefined; } }));
vi.mock("@/services/certificates", () => ({
  CERTIFICATE_TYPE_GROUP: { funded_trader: "Funded" },
  getCertificateTitle: () => "Funded Trader Certificate",
  getUserCertificates: async () => [{ certificateId: "c1", publicVerificationId: "FYNX-TEST-1", type: "funded_trader", status: "issued", userId: "trader-1", traderName: "Sam Example",
    accountId: "acc-1", challengeType: "$100,000 2-phase challenge", accountSize: 100000, phase: "Funded", issuedAt: "2026-11-12T10:00:00.000Z", verificationUrl: "" }],
}));

import Certificates from "@/pages/dashboard/Certificates";
import Billing from "@/pages/dashboard/Billing";

const width = window.innerWidth;
beforeEach(() => { mocks.subscriptions = []; });
afterEach(() => { cleanup(); vi.restoreAllMocks(); Object.defineProperty(window, "innerWidth", { configurable: true, value: width }); });

describe("certificate PDF", () => {
  it("writes the certificate into the new window (window.open is not called with noopener, which returns null)", async () => {
    const written: string[] = [];
    const popup = { opener: {} as unknown, document: { write: (html: string) => written.push(html), close: vi.fn() } };
    const open = vi.spyOn(window, "open").mockImplementation(((_url?: string, _target?: string, features?: string) => features?.includes("noopener") ? null : popup) as unknown as typeof window.open);
    render(<MemoryRouter><Certificates /></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", { name: /PDF/ }));
    expect(open).toHaveBeenCalledTimes(1);
    expect(written.join("")).toContain("Sam Example");
    expect(written.join("")).toContain("FYNX-TEST-1");
    expect(popup.opener).toBeNull();
  });
});

describe("billing on phones", () => {
  it("shows one card per order with amount, status and actions instead of a wide table", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    render(<MemoryRouter><Billing /></MemoryRouter>);
    act(() => mocks.subscriptions[0].success({ docs: [
      { id: "o1", data: () => ({ status: "paid", challenge: "$50,000 1-phase challenge", amount: 279, currency: "USD", createdAt: "2026-11-01T10:00:00.000Z" }) },
      { id: "o2", data: () => ({ status: "pending", challenge: "$25,000 2-phase challenge", amount: 159, currency: "USD", createdAt: "2026-11-02T10:00:00.000Z" }) },
    ] }));
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    const cards = screen.getAllByTestId("billing-order-card");
    expect(cards).toHaveLength(2);
    expect(within(cards[0]).getByText("$25,000 2-phase challenge")).toBeInTheDocument();
    expect(within(cards[0]).getByRole("button", { name: "Pay now" })).toBeInTheDocument();
    expect(within(cards[1]).getByText("$279.00")).toBeInTheDocument();
    expect(within(cards[1]).getByRole("button", { name: "Download PDF" })).toBeInTheDocument();
  });
});
