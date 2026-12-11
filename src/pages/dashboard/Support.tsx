import { Link, useSearchParams } from "react-router-dom";
import { useState, useEffect, useMemo, useCallback, useId } from "react";
import { ChevronDown, Mail, MessageSquare, CheckCircle2, ArrowUpRight } from "lucide-react";
import { useAuth } from "@/contexts/AuthContext";
import { closeTicket, createTicket, getUserTickets, replyToTicket } from "@/services/tickets";
import type { Ticket, TicketPriority } from "@/services/types";
import { toast } from "@/hooks/use-toast";
import {
  MESSAGE_MAX, SUBJECT_MAX, SUPPORT_CATEGORIES, filterTickets, formatTicketTime, isClosed, sortTickets, supportPrefill,
  ticketActivity, ticketMessages, ticketState, type TicketFilter,
} from "@/lib/supportTickets";

const field = "w-full bg-background border border-border rounded-md px-3 py-2.5 text-sm focus:outline-none focus:ring-1 focus:ring-foreground/30";
const errorText = (err: unknown) => err instanceof Error ? err.message : "Please try again in a moment.";

export default function Support() {
  const { user } = useAuth();
  const [params] = useSearchParams();
  const prefill = useMemo(() => supportPrefill(params), [params]);
  const [subject, setSubject] = useState(prefill?.subject ?? "");
  const [category, setCategory] = useState(prefill?.category ?? "Account Issue");
  const [message, setMessage] = useState(prefill?.message ?? "");
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [filter, setFilter] = useState<TicketFilter>("all");
  const [openId, setOpenId] = useState<string | null>(null);
  const ids = { subject: useId(), category: useId(), message: useId() };

  const refresh = useCallback(async () => {
    if (!user?.userId) { setLoading(false); return; }
    try {
      setTickets(await getUserTickets(user.userId));
      setLoadError("");
    } catch (err) {
      console.error(err);
      setLoadError("Your tickets could not be loaded. Refresh the page, or email support if this keeps happening.");
    } finally { setLoading(false); }
  }, [user?.userId]);

  useEffect(() => { void refresh(); }, [refresh]);

  const sorted = useMemo(() => sortTickets(tickets), [tickets]);
  const visible = useMemo(() => filterTickets(sorted, filter), [sorted, filter]);
  const counts = { all: tickets.length, active: tickets.filter(t => !isClosed(t)).length, closed: tickets.filter(isClosed).length };
  const replies = sorted.filter(t => ticketState(t).tone === "reply").length;

  const handleSubmit = async () => {
    if (!user?.userId || !subject.trim() || !message.trim()) return;
    setSubmitting(true);
    try {
      const ticket = await createTicket({
        userId: user.userId,
        subject: subject.trim().slice(0, SUBJECT_MAX),
        category,
        priority: "medium" as TicketPriority,
        message: message.trim().slice(0, MESSAGE_MAX),
      });
      await refresh();
      setOpenId(ticket.ticketId);
      setSubject("");
      setMessage("");
      toast({ title: "Ticket submitted", description: "Your support request is now in the queue. Replies appear under Your tickets." });
    } catch (err: unknown) {
      toast({ title: "Ticket could not be submitted", description: errorText(err), variant: "destructive" });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-6 animate-fade-up">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Support</h1>
        <p className="text-sm text-muted-foreground mt-1">Open a ticket, follow the conversation and reply here.</p>
      </div>

      {replies > 0 && (
        <div role="status" className="rounded-lg border border-border bg-secondary/50 px-4 py-3 text-sm">
          Support replied on {replies === 1 ? "1 ticket" : `${replies} tickets`}. Open it below to read the answer.
        </div>
      )}

      <div className="premium-card">
        <h2 className="text-sm font-semibold mb-1">New ticket</h2>
        {prefill?.category === "Trade Question" && <p className="mb-3 text-xs text-muted-foreground">The trade's details are filled in for you. Add your question at the end of the message.</p>}
        <div className="space-y-4 mt-3">
          <div>
            <label htmlFor={ids.subject} className="text-xs text-muted-foreground block mb-1.5">Subject</label>
            <input id={ids.subject} type="text" value={subject} maxLength={SUBJECT_MAX} onChange={(e) => setSubject(e.target.value)}
              placeholder="Brief description of your issue" className={field} />
          </div>
          <div>
            <label htmlFor={ids.category} className="text-xs text-muted-foreground block mb-1.5">Category</label>
            <select id={ids.category} value={category} onChange={(e) => setCategory(e.target.value)} className={`${field} appearance-none`}>
              {SUPPORT_CATEGORIES.map(c => <option key={c}>{c}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor={ids.message} className="text-xs text-muted-foreground block mb-1.5">Message</label>
            <textarea id={ids.message} rows={6} value={message} maxLength={MESSAGE_MAX} onChange={(e) => setMessage(e.target.value)}
              placeholder="Describe your issue in detail. Include your account reference or trade ID if it is about a specific account or trade."
              className={`${field} resize-y`} aria-describedby={`${ids.message}-count`} />
            <p id={`${ids.message}-count`} className="mt-1 text-right text-[11px] text-muted-foreground tabular-nums">{message.length.toLocaleString()} / {MESSAGE_MAX.toLocaleString()}</p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button onClick={handleSubmit} disabled={submitting || !subject.trim() || !message.trim()}
              className="bg-primary text-primary-foreground px-6 py-2.5 rounded-md text-sm font-medium hover:bg-primary/90 transition-colors inline-flex items-center gap-2 disabled:opacity-50">
              <MessageSquare size={14} aria-hidden="true" />
              {submitting ? "Submitting..." : "Submit ticket"}
            </button>
            <Link to="/dashboard/trades" className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground">Asking about a trade? Open it on the Trades page and choose "Ask support about this trade".</Link>
          </div>
        </div>
      </div>

      <section className="premium-card" aria-labelledby="your-tickets">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <h2 id="your-tickets" className="text-sm font-semibold">Your tickets</h2>
          {tickets.length > 0 && (
            <div className="flex gap-1" role="group" aria-label="Show tickets">
              {([["all", "All"], ["active", "Open"], ["closed", "Closed"]] as const).map(([key, label]) => (
                <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}
                  className={`rounded-md px-3 py-1.5 text-xs ${filter === key ? "bg-primary text-primary-foreground" : "bg-secondary text-muted-foreground hover:text-foreground"}`}>
                  {label} <span className="opacity-70">{counts[key]}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        {loading ? <p role="status" className="text-sm text-muted-foreground">Loading your tickets…</p>
          : loadError ? <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm">{loadError}</p>
          : tickets.length === 0 ? <p className="text-sm text-muted-foreground">No tickets yet. Tickets you open appear here with every reply from support.</p>
          : visible.length === 0 ? <p className="text-sm text-muted-foreground">No {filter === "closed" ? "closed" : "open"} tickets.</p>
          : (
            <ul className="divide-y divide-border">
              {visible.map(t => (
                <TicketRow key={t.ticketId} ticket={t} open={openId === t.ticketId}
                  onToggle={() => setOpenId(id => id === t.ticketId ? null : t.ticketId)} onChanged={refresh} />
              ))}
            </ul>
          )}
      </section>

      <div className="premium-card text-center py-8">
        <p className="text-sm text-muted-foreground">
          For urgent issues, email us at <a href="mailto:support@fynxfunded.com" className="inline-flex items-center gap-1 text-foreground font-medium underline-offset-2 hover:underline"><Mail size={13} aria-hidden="true" />support@fynxfunded.com</a>
        </p>
        <p className="text-xs text-muted-foreground mt-2">Average response time: under 4 hours</p>
      </div>
    </div>
  );
}

function TicketRow({ ticket: t, open, onToggle, onChanged }: { ticket: Ticket; open: boolean; onToggle: () => void; onChanged: () => Promise<void> }) {
  const state = ticketState(t);
  const messages = ticketMessages(t);
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState<"" | "reply" | "close">("");
  const replyId = useId();
  const closed = isClosed(t);

  const send = async () => {
    if (!reply.trim()) return;
    setBusy("reply");
    try {
      await replyToTicket(t.ticketId, reply.trim().slice(0, MESSAGE_MAX), "user");
      setReply("");
      await onChanged();
      toast({ title: closed ? "Ticket reopened" : "Reply sent", description: "Support will see your message in the ticket." });
    } catch (err) {
      toast({ title: "Reply could not be sent", description: errorText(err), variant: "destructive" });
    } finally { setBusy(""); }
  };
  const resolve = async () => {
    setBusy("close");
    try {
      await closeTicket(t.ticketId);
      await onChanged();
      toast({ title: "Ticket closed", description: "Reply to it any time to reopen it." });
    } catch (err) {
      toast({ title: "Ticket could not be closed", description: errorText(err), variant: "destructive" });
    } finally { setBusy(""); }
  };

  const badge = state.tone === "reply" ? "bg-primary text-primary-foreground" : state.tone === "closed" ? "bg-secondary text-muted-foreground" : "bg-secondary text-foreground";
  return (
    <li className="py-3" data-testid="support-ticket">
      <button type="button" onClick={onToggle} aria-expanded={open} className="flex w-full items-start justify-between gap-3 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <span className="min-w-0">
          <span className="block truncate text-sm font-medium">{t.subject}</span>
          <span className="block text-xs text-muted-foreground">{t.category} · opened {formatTicketTime(t.createdAt)} · {messages.length === 1 ? "1 message" : `${messages.length} messages`}</span>
          <span className="block text-xs text-muted-foreground">Last activity {formatTicketTime(ticketActivity(t))}</span>
        </span>
        <span className="flex shrink-0 items-center gap-2">
          <span className={`rounded px-2 py-0.5 text-xs font-medium ${badge}`}>{state.label}</span>
          <ChevronDown size={16} aria-hidden="true" className={`text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`} />
        </span>
      </button>
      {open && (
        <div className="mt-3 space-y-3">
          <p className="text-xs text-muted-foreground">{state.detail}</p>
          {messages.length === 0 ? <p className="text-sm text-muted-foreground">No messages recorded on this ticket.</p> : (
            <ol className="space-y-2" aria-label="Conversation">
              {messages.map(m => (
                <li key={m.id || m.timestamp} className={`rounded-lg border px-3 py-2 ${m.sender === "admin" ? "border-primary/40 bg-primary/5" : "border-border bg-secondary/40"}`}>
                  <p className="text-[11px] font-medium text-muted-foreground">{m.sender === "admin" ? "FYNX Support" : "You"} · {formatTicketTime(m.timestamp)}</p>
                  <p className="mt-1 whitespace-pre-wrap break-words text-sm">{m.content}</p>
                </li>
              ))}
            </ol>
          )}
          <div>
            <label htmlFor={replyId} className="text-xs text-muted-foreground block mb-1.5">{closed ? "Reply to reopen this ticket" : "Your reply"}</label>
            <textarea id={replyId} rows={3} value={reply} maxLength={MESSAGE_MAX} onChange={e => setReply(e.target.value)} className={`${field} resize-y`} />
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={send} disabled={busy !== "" || !reply.trim()}
              className="inline-flex items-center gap-1.5 rounded-md bg-primary px-4 py-2 text-xs font-medium text-primary-foreground disabled:opacity-50">
              <ArrowUpRight size={13} aria-hidden="true" />{busy === "reply" ? "Sending…" : closed ? "Reopen with reply" : "Send reply"}
            </button>
            {!closed && (
              <button type="button" onClick={resolve} disabled={busy !== ""}
                className="inline-flex items-center gap-1.5 rounded-md border border-border px-4 py-2 text-xs font-medium hover:bg-secondary disabled:opacity-50">
                <CheckCircle2 size={13} aria-hidden="true" />{busy === "close" ? "Closing…" : "Mark as resolved"}
              </button>
            )}
          </div>
        </div>
      )}
    </li>
  );
}
