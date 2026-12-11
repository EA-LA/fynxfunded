import { MemoryRouter } from "react-router-dom";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Ticket } from "@/services/types";
import type { Trade } from "@/lib/tradingData";

const mocks = vi.hoisted(() => ({
  tickets: [] as Ticket[],
  getUserTickets: vi.fn(),
  createTicket: vi.fn(),
  replyToTicket: vi.fn(),
  closeTicket: vi.fn(),
}));
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: { userId: "trader-1" } }) }));
vi.mock("@/services/tickets", () => ({
  getUserTickets: mocks.getUserTickets, createTicket: mocks.createTicket, replyToTicket: mocks.replyToTicket, closeTicket: mocks.closeTicket,
}));

import Support from "@/pages/dashboard/Support";
import TradeDetailSheet from "@/components/TradeDetailSheet";
import { filterTickets, sortTickets, supportPrefill, ticketState, toMillis, tradeSupportLink, tradeSummary } from "@/lib/supportTickets";

const ticket = (id: string, over: Partial<Ticket> = {}): Ticket => ({
  ticketId: id, userId: "trader-1", subject: `Subject ${id}`, category: "Account Issue", priority: "medium", status: "open",
  createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z",
  messages: [{ id: `${id}-m1`, sender: "user", content: `First message ${id}`, timestamp: "2026-12-01T10:00:00.000Z" }], ...over,
});
const trade: Trade = {
  id: "ch-1-t7", accountId: "ft_1", challengeId: "ch-1", symbol: "EURUSD", type: "Buy", openTime: "2026-11-02T09:00:00.000Z", closeTime: "2026-11-02T10:30:00.000Z",
  lots: 0.5, pnl: -80, pips: -16, duration: "1h 30m", riskPercent: null, rr: null, session: "London", result: "Loss", platform: "FYNX Trade",
  details: { entryPrice: 1.07, exitPrice: 1.0684, grossProfit: -76.5, commission: 3.5, swap: 0, stopLossAtEntry: 1.068, takeProfitAtEntry: 1.074, stopLossAtClose: 1.068, takeProfitAtClose: 1.074, riskAmount: 100, positionId: "pos_abc" },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.tickets = [];
  mocks.getUserTickets.mockImplementation(async () => mocks.tickets.map(t => ({ ...t, messages: [...t.messages] })));
  mocks.createTicket.mockImplementation(async (input: { subject: string; category: string; message: string }) => {
    const t = ticket("new", { subject: input.subject, category: input.category, createdAt: "2026-12-05T10:00:00.000Z", updatedAt: "2026-12-05T10:00:00.000Z",
      messages: [{ id: "n1", sender: "user", content: input.message, timestamp: "2026-12-05T10:00:00.000Z" }] });
    mocks.tickets.push(t);
    return t;
  });
  mocks.replyToTicket.mockImplementation(async (id: string, content: string) => {
    const t = mocks.tickets.find(x => x.ticketId === id)!;
    t.messages = [...t.messages, { id: "r", sender: "user", content, timestamp: "2026-12-06T10:00:00.000Z" }];
    t.status = "open";
  });
  mocks.closeTicket.mockImplementation(async (id: string) => { mocks.tickets.find(x => x.ticketId === id)!.status = "closed"; });
});
afterEach(cleanup);

const renderAt = (url = "/dashboard/support") => render(<MemoryRouter initialEntries={[url]}><Support /></MemoryRouter>);

describe("support ticket helpers", () => {
  it("reads ISO text and Firestore timestamps, sorts by latest activity and filters", () => {
    expect(toMillis({ toDate: () => new Date("2026-12-02T00:00:00Z") })).toBe(Date.parse("2026-12-02T00:00:00Z"));
    expect(toMillis("not a date")).toBe(0);
    const older = ticket("a"), newer = ticket("b", { createdAt: "2026-11-01T00:00:00Z", updatedAt: { toDate: () => new Date("2026-12-03T00:00:00Z") } as unknown as string });
    expect(sortTickets([older, newer]).map(t => t.ticketId)).toEqual(["b", "a"]);
    const closed = ticket("c", { status: "closed" });
    expect(filterTickets([older, closed], "active").map(t => t.ticketId)).toEqual(["a"]);
    expect(filterTickets([older, closed], "closed").map(t => t.ticketId)).toEqual(["c"]);
  });

  it("says 'Support replied' only when the newest message is from support", () => {
    expect(ticketState(ticket("a")).label).toBe("Open");
    expect(ticketState(ticket("a", { status: "waiting" })).label).toBe("Waiting");
    const answered = ticket("b", { messages: [...ticket("b").messages, { id: "x", sender: "admin", content: "Answer", timestamp: "2026-12-02T10:00:00.000Z" }] });
    expect(ticketState(answered).label).toBe("Support replied");
    expect(ticketState({ ...answered, status: "closed" }).label).toBe("Closed");
  });

  it("builds a trade question from a trade and refuses malformed links", () => {
    expect(tradeSummary(trade)).toBe("EURUSD Buy · 0.5 lots · closed 2026-11-02 10:30 UTC · -$80.00");
    const link = tradeSupportLink(trade);
    const p = supportPrefill(new URL(link, "https://x.test").searchParams)!;
    expect(p.category).toBe("Trade Question");
    expect(p.subject).toBe("Question about trade EURUSD (ch-1-t7)");
    expect(p.message).toContain("- Trade: EURUSD Buy · 0.5 lots · closed 2026-11-02 10:30 UTC · -$80.00");
    expect(p.message).toContain("- Trade ID: ch-1-t7");
    expect(p.message).toContain("- Position: pos_abc");
    expect(p.message.endsWith("My question: ")).toBe(true);
    expect(supportPrefill(new URLSearchParams("trade=<script>"))).toBeNull();
    const dirty = supportPrefill(new URLSearchParams({ trade: "t1", summary: "<b>EURUSD</b> visit http://evil.example" }))!;
    expect(dirty.message).not.toMatch(/EURUSD|evil/);
    expect(dirty.message).toContain("- Trade ID: t1");
    expect(dirty.subject).toBe("Question about trade (t1)");
    expect(supportPrefill(new URLSearchParams("orderId=ord-9"))).toMatchObject({ subject: "Account setup: ord-9", category: "Account Issue" });
  });
});

describe("Support page", () => {
  it("lists tickets newest first with plain statuses, and shows the conversation", async () => {
    mocks.tickets = [
      ticket("old", { status: "closed" }),
      ticket("answered", { createdAt: "2026-12-02T10:00:00.000Z", messages: [
        { id: "1", sender: "user", content: "Can I change my payout method?", timestamp: "2026-12-02T10:00:00.000Z" },
        { id: "2", sender: "admin", content: "Yes, choose it on your next request.", timestamp: "2026-12-03T10:00:00.000Z" }] }),
    ];
    renderAt();
    const rows = await screen.findAllByTestId("support-ticket");
    expect(rows.map(r => within(r).getAllByText(/^Subject /)[0].textContent)).toEqual(["Subject answered", "Subject old"]);
    expect(screen.getByRole("status")).toHaveTextContent("Support replied on 1 ticket");
    expect(within(rows[0]).getByText("Support replied")).toBeInTheDocument();
    expect(within(rows[1]).getByText("Closed")).toBeInTheDocument();
    fireEvent.click(within(rows[0]).getByRole("button", { expanded: false }));
    const convo = within(rows[0]).getByRole("list", { name: "Conversation" });
    expect(within(convo).getByText("Yes, choose it on your next request.")).toBeInTheDocument();
    expect(within(convo).getAllByText(/^(You|FYNX Support) ·/).map(n => n.textContent?.split(" ·")[0])).toEqual(["You", "FYNX Support"]);
    fireEvent.click(screen.getByRole("button", { name: /^Closed/ }));
    expect(screen.getAllByTestId("support-ticket")).toHaveLength(1);
  });

  it("sends a reply and closes a ticket", async () => {
    mocks.tickets = [ticket("t1")];
    renderAt();
    const row = await screen.findByTestId("support-ticket");
    fireEvent.click(within(row).getByRole("button", { expanded: false }));
    fireEvent.change(within(row).getByLabelText("Your reply"), { target: { value: "  More detail here  " } });
    fireEvent.click(within(row).getByRole("button", { name: /Send reply/ }));
    await waitFor(() => expect(mocks.replyToTicket).toHaveBeenCalledWith("t1", "More detail here", "user"));
    expect(await within(row).findByText("More detail here")).toBeInTheDocument();
    fireEvent.click(within(row).getByRole("button", { name: /Mark as resolved/ }));
    await waitFor(() => expect(mocks.closeTicket).toHaveBeenCalledWith("t1"));
    expect(await within(row).findByLabelText("Reply to reopen this ticket")).toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: /Mark as resolved/ })).not.toBeInTheDocument();
  });

  it("opens pre-filled from a trade link and submits the ticket", async () => {
    renderAt(tradeSupportLink(trade));
    await screen.findByText(/No tickets yet/);
    expect(screen.getByLabelText("Subject")).toHaveValue("Question about trade EURUSD (ch-1-t7)");
    expect(screen.getByLabelText("Category")).toHaveValue("Trade Question");
    expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toContain("- Trade ID: ch-1-t7");
    fireEvent.click(screen.getByRole("button", { name: /Submit ticket/ }));
    await waitFor(() => expect(mocks.createTicket).toHaveBeenCalledWith(expect.objectContaining({ userId: "trader-1", category: "Trade Question", subject: "Question about trade EURUSD (ch-1-t7)" })));
    expect(await screen.findByTestId("support-ticket")).toHaveTextContent("Question about trade EURUSD");
    expect(screen.getByLabelText("Subject")).toHaveValue("");
  });

  it("says so when tickets cannot be loaded, and links the support email", async () => {
    mocks.getUserTickets.mockRejectedValueOnce(new Error("denied"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    renderAt();
    expect(await screen.findByRole("alert")).toHaveTextContent("could not be loaded");
    expect(screen.getByRole("link", { name: /support@fynxfunded.com/ })).toHaveAttribute("href", "mailto:support@fynxfunded.com");
  });

  it("trade detail panel links to the pre-filled ticket", () => {
    render(<MemoryRouter><TradeDetailSheet trade={trade} zone="utc" phone={false} onClose={() => undefined} /></MemoryRouter>);
    expect(screen.getByRole("link", { name: /Ask support about this trade/ })).toHaveAttribute("href", tradeSupportLink(trade));
  });
});
