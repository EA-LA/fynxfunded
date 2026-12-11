import type { Ticket, TicketMessage } from "@/services/types";
import type { Trade } from "@/lib/tradingData";

/**
 * Plain helpers for the dashboard Support page (/dashboard/support): ticket
 * dates as Firestore stores them (ISO text or Timestamp), status in plain
 * words, newest activity first, and the pre-filled "question about this
 * trade" ticket opened from the Trades page detail panel.
 */

export const SUBJECT_MAX = 120;
export const MESSAGE_MAX = 4000;
export const SUPPORT_CATEGORIES = ["Account Issue", "Trade Question", "Payout Question", "Technical Problem", "Rule Clarification", "Other"] as const;

/** Milliseconds for an ISO string, a Date or a Firestore Timestamp-like value; 0 when unreadable. */
export function toMillis(value: unknown): number {
  if (!value) return 0;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : 0;
  if (typeof value === "object" && value !== null && "toDate" in value && typeof (value as { toDate: unknown }).toDate === "function") {
    const ms = (value as { toDate: () => Date }).toDate().getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof value === "string" || typeof value === "number") {
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

export const ticketMessages = (t: Ticket): TicketMessage[] =>
  (Array.isArray(t.messages) ? t.messages : []).filter(m => m && typeof m.content === "string")
    .slice().sort((a, b) => toMillis(a.timestamp) - toMillis(b.timestamp));

/** Latest moment anything happened on the ticket (last message, update or creation). */
export function ticketActivity(t: Ticket): number {
  const last = ticketMessages(t).at(-1);
  return Math.max(toMillis(t.updatedAt), toMillis(t.createdAt), last ? toMillis(last.timestamp) : 0);
}

export const sortTickets = (tickets: Ticket[]) => tickets.slice().sort((a, b) => ticketActivity(b) - ticketActivity(a));

export type TicketFilter = "all" | "active" | "closed";
export const isClosed = (t: Ticket) => t.status === "closed";
export const filterTickets = (tickets: Ticket[], filter: TicketFilter) =>
  filter === "all" ? tickets : tickets.filter(t => (filter === "closed") === isClosed(t));

export interface TicketState { label: string; tone: "open" | "reply" | "closed"; detail: string }
/** Status in plain words. "Support replied" only when the newest message really is from support. */
export function ticketState(t: Ticket): TicketState {
  if (isClosed(t)) return { label: "Closed", tone: "closed", detail: "Reply below to reopen it." };
  const last = ticketMessages(t).at(-1);
  if (last?.sender === "admin") return { label: "Support replied", tone: "reply", detail: "Read the answer and reply if you need more help." };
  if (t.status === "waiting") return { label: "Waiting", tone: "open", detail: "Your ticket is waiting in the support queue." };
  return { label: "Open", tone: "open", detail: "Support has your message." };
}

export function formatTicketTime(value: unknown): string {
  const ms = toMillis(value);
  if (!ms) return "—";
  return new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ms));
}

const REF = /^[A-Za-z0-9_.:-]{1,220}$/;
// A link-supplied summary is used only when it has exactly the shape tradeSummary() writes; anything else is dropped.
const SUMMARY = /^[A-Za-z0-9._#-]{1,24} (Buy|Sell) · \d+(\.\d+)? lots( · closed \d{4}-\d\d-\d\d \d\d:\d\d UTC)? · [+-]?\$[\d,]{1,15}\.\d\d$/;
const usd = (n: number) => `${n > 0 ? "+" : n < 0 ? "-" : ""}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const utc = (iso: string) => {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC` : "";
};

/** One line describing a trade for support: "EURUSD Buy · 0.5 lots · closed 2026-11-02 10:00 UTC · -$80.00". */
export function tradeSummary(t: Trade): string {
  return [`${t.symbol} ${t.type}`, `${t.lots} lots`, t.closeTime ? `closed ${utc(t.closeTime)}` : "", usd(t.pnl)].filter(Boolean).join(" · ");
}

/** Link from a trade's detail panel to a pre-filled Support ticket about it. */
export function tradeSupportLink(t: Trade): string {
  const params = new URLSearchParams({ trade: t.id, summary: tradeSummary(t) });
  if (t.details?.positionId) params.set("position", t.details.positionId);
  return `/dashboard/support?${params.toString()}`;
}

export interface SupportPrefill { subject: string; category: string; message: string }

/**
 * What the ticket form starts with, from the page address. Only well-formed
 * references are used and the trade summary is cleaned and shortened, so a
 * crafted link cannot put arbitrary text in front of the trader.
 */
export function supportPrefill(params: URLSearchParams): SupportPrefill | null {
  const trade = params.get("trade") || "";
  if (REF.test(trade)) {
    const position = params.get("position") || "";
    const raw = params.get("summary") || "";
    const summary = raw.length <= 160 && SUMMARY.test(raw) ? raw : "";
    const lines = [
      "I have a question about this trade:",
      summary ? `- Trade: ${summary}` : "",
      `- Trade ID: ${trade}`,
      REF.test(position) ? `- Position: ${position}` : "",
      "",
      "My question: ",
    ].filter((line, i) => line !== "" || i === 4);
    const symbol = summary ? summary.split(" ")[0] : "";
    return { subject: `Question about trade ${symbol ? `${symbol} ` : ""}(${trade.slice(0, 40)})`.slice(0, SUBJECT_MAX), category: "Trade Question", message: lines.join("\n") };
  }
  const order = params.get("orderId") || "";
  if (/^[A-Za-z0-9_-]{1,220}$/.test(order)) {
    return { subject: `Account setup: ${order}`.slice(0, SUBJECT_MAX), category: "Account Issue", message: `Please help me check account setup for order ${order}.\n\n` };
  }
  return null;
}
