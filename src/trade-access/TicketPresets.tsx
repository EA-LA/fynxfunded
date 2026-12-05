import { useState } from 'react';
import { Bookmark, Plus, X } from 'lucide-react';
import { applyPending, applyPreset, loadPresets, matchingPreset, PENDING_HOURS_MAX, pendingPrefill, pendingWhere, PRESET_NAME_MAX, presetFromTicket, presetSummary, removePreset, savePresets, upsertPreset, type PendingDraft, type TicketFields, type TicketPreset } from './ticket-presets';
import { toLocalInput, type ExpiryChoice } from './expiry';

/** What the ticket holds besides the set-up fields: needed to save and apply pending order set-ups. */
export interface TicketContext {
  type: 'market' | 'limit' | 'stop';
  entry: string;
  quote?: { bid: number; ask: number } | null;
  pipSize: number;
  digits: number;
  expiryChoice: ExpiryChoice;
  /** The ticket's expiry time when it is a valid date, else null. */
  expiryAt: number | null;
  now: number;
}

export interface PendingApplied { type: 'limit' | 'stop'; entry: string; expiryChoice: ExpiryChoice; expiryText: string }

/**
 * Saved ticket set-ups: one tap fills the stop loss, take profit, trailing
 * stop, partial take profit, automatic break-even and price protection (and
 * the volume when saved with it). A pending order set-up (buy/sell limit or
 * stop, pips from the live price, expiry) switches the ticket to that order
 * type and fills its price from the price at that moment. Kept in this
 * browser; applying never sends.
 */
export default function TicketPresets({ fields, ticket, onApply }: { fields: TicketFields; ticket: TicketContext; onApply: (next: TicketFields, preset: TicketPreset, pending: PendingApplied | null) => void }) {
  const [presets, setPresets] = useState<TicketPreset[]>(() => loadPresets());
  const [saving, setSaving] = useState(false), [name, setName] = useState(''), [withLots, setWithLots] = useState(true);
  const [withPending, setWithPending] = useState(true), [pending, setPending] = useState<PendingDraft | null>(null);
  const [errors, setErrors] = useState<string[]>([]), [note, setNote] = useState('');
  const active = matchingPreset(presets, fields, ticket.type);
  const store = (list: TicketPreset[]) => { setPresets(list); return savePresets(list); };
  const pendingOn = ticket.type !== 'market' && withPending && pending !== null;
  const openForm = () => {
    setSaving(true); setErrors([]); setNote(''); setName(active?.name ?? ''); setWithPending(true);
    setPending(ticket.type === 'market' ? null : pendingPrefill(ticket.type, ticket.entry, ticket.quote, ticket.pipSize, { choice: ticket.expiryChoice, at: ticket.expiryAt }, ticket.now));
  };
  const apply = (p: TicketPreset) => {
    const pend = p.pending ? applyPending(p.pending, ticket.quote, ticket.pipSize, ticket.digits, Date.now(), toLocalInput) : null;
    onApply(applyPreset(p, fields), p, pend);
    setErrors([]);
    if (!p.pending || !pend) { setNote(`Applied “${p.name}”: ${presetSummary(p)}. Review the order before you confirm.`); return; }
    const w = pendingWhere(p.pending.side, p.pending.type), side = p.pending.side === 'buy' ? 'BUY' : 'SELL';
    setNote(pend.entry
      ? `Applied “${p.name}”: ${p.pending.side} ${p.pending.type} at ${pend.entry}, ${p.pending.distance} pips ${w.below ? 'below' : 'above'} the ${w.ref} now. Press ${side} to review the order before you confirm.`
      : `Applied “${p.name}”: ${p.pending.side} ${p.pending.type} ${p.pending.distance} pips ${w.below ? 'below' : 'above'} the ${w.ref}. There is no live price yet, so type the ${p.pending.type} price yourself, then press ${side} to review.`);
  };
  const save = () => {
    const out = presetFromTicket(name, fields, withLots, pendingOn ? pending : null);
    if ('errors' in out) { setErrors(out.errors); return; }
    const up = upsertPreset(presets, out.preset);
    if ('error' in up) { setErrors([up.error]); return; }
    const kept = store(up.list);
    setErrors([]); setSaving(false); setName('');
    setNote(`${up.replaced ? 'Updated' : 'Saved'} “${out.preset.name}”: ${presetSummary(out.preset)}.${kept ? '' : ' This browser does not keep saved data, so it lasts until you leave the page.'}`);
  };
  const chip = 'rounded-md border px-2 py-1 text-xs';
  return <div data-testid="ticket-presets" className="-mt-1">
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="flex items-center gap-1 text-xs text-muted-foreground"><Bookmark size={12} aria-hidden="true" />Presets</span>
      {presets.map(p => <span key={p.name} className={`inline-flex items-stretch overflow-hidden rounded-md border ${active?.name === p.name ? 'border-primary bg-primary/10' : ''}`}>
        <button type="button" onClick={() => apply(p)} title={presetSummary(p)} aria-label={`Apply preset ${p.name}: ${presetSummary(p)}`} aria-pressed={active?.name === p.name} className="px-2 py-1 text-xs font-medium hover:bg-secondary">{p.name}</button>
        <button type="button" onClick={() => { store(removePreset(presets, p.name)); setNote(`Removed “${p.name}”.`); }} aria-label={`Remove preset ${p.name}`} className="border-l px-1.5 text-muted-foreground hover:bg-secondary hover:text-foreground"><X size={11} /></button>
      </span>)}
      {!saving && <button type="button" onClick={openForm} className={`${chip} inline-flex items-center gap-1 border-dashed text-muted-foreground hover:bg-secondary hover:text-foreground`}><Plus size={11} aria-hidden="true" />{presets.length ? 'Save' : 'Save this set-up'}</button>}
    </div>
    {saving && <div className="mt-2 rounded-md border p-2" data-testid="preset-form">
      <div className="flex gap-1.5">
        <label htmlFor="preset-name" className="sr-only">Preset name</label>
        <input id="preset-name" value={name} maxLength={PRESET_NAME_MAX + 8} onChange={e => setName(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); save(); } }} placeholder="Name, e.g. Scalp" aria-invalid={errors.length > 0} aria-describedby="preset-help" className="min-w-0 flex-1 rounded-md border bg-background px-2 py-1.5 text-sm outline-none focus:ring-2 focus:ring-ring" />
        <button type="button" onClick={save} className="rounded-md bg-primary px-3 text-xs font-semibold text-primary-foreground">Save</button>
        <button type="button" onClick={() => { setSaving(false); setErrors([]); }} className="rounded-md border px-2 text-xs hover:bg-secondary">Cancel</button>
      </div>
      <label className="mt-1.5 flex items-center gap-1.5 text-[11px] text-muted-foreground"><input type="checkbox" checked={withLots} onChange={e => setWithLots(e.target.checked)} /> Save the volume too{fields.lots.trim() ? ` (${fields.lots.trim()} lots)` : ''}</label>
      {ticket.type !== 'market' && pending && <fieldset className="mt-1.5 rounded-md bg-secondary/40 p-2" data-testid="preset-pending">
        <legend className="sr-only">Pending order set-up</legend>
        <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground"><input type="checkbox" checked={withPending} onChange={e => setWithPending(e.target.checked)} /> Save the pending {ticket.type} order too (side, distance from the price, expiry)</label>
        {withPending && <div className="mt-1.5 grid grid-cols-2 gap-1.5 text-[11px] text-muted-foreground">
          <label>Side<select aria-label="Pending preset side" value={pending.side} onChange={e => setPending({ ...pending, side: e.target.value as 'buy' | 'sell' })} className="mt-0.5 w-full rounded-md border bg-background px-1.5 py-1 text-xs text-foreground">
            <option value="buy">Buy {ticket.type}</option><option value="sell">Sell {ticket.type}</option></select></label>
          <label>Pips {pendingWhere(pending.side, ticket.type).below ? 'below' : 'above'} the {pendingWhere(pending.side, ticket.type).ref}<input aria-label="Pending preset distance in pips" inputMode="decimal" value={pending.distance} onChange={e => setPending({ ...pending, distance: e.target.value })} placeholder="e.g. 15" className="mt-0.5 w-full rounded-md border bg-background px-1.5 py-1 font-mono text-xs text-foreground" /></label>
          <label className={pending.expiry === 'hours' ? '' : 'col-span-2'}>Stays<select aria-label="Pending preset expiry" value={pending.expiry} onChange={e => setPending({ ...pending, expiry: e.target.value as PendingDraft['expiry'], hours: e.target.value === 'hours' && !pending.hours ? '4' : pending.hours })} className="mt-0.5 w-full rounded-md border bg-background px-1.5 py-1 text-xs text-foreground">
            <option value="gtc">Good till cancelled</option><option value="today">Until the trading day ends (22:00 UTC)</option><option value="hours">For a number of hours</option></select></label>
          {pending.expiry === 'hours' && <label>Hours (1–{PENDING_HOURS_MAX})<input aria-label="Pending preset hours" inputMode="numeric" value={pending.hours} onChange={e => setPending({ ...pending, hours: e.target.value })} className="mt-0.5 w-full rounded-md border bg-background px-1.5 py-1 font-mono text-xs text-foreground" /></label>}
        </div>}
      </fieldset>}
      <p id="preset-help" className={`mt-1 text-[11px] ${errors.length ? 'text-red-500' : 'text-muted-foreground'}`} role={errors.length ? 'alert' : undefined}>
        {errors.length ? errors.join(' ') : `Saves the stop loss, take profit, trailing stop, partial take profit, break-even and price protection as typed now${pendingOn ? ', plus the pending order: its price is worked out from the live price each time you apply it' : ''}, in this browser only. Same name replaces it.`}
      </p>
    </div>}
    {note && !saving && <p role="status" data-testid="preset-note" className="mt-1 text-[11px] text-muted-foreground">{note}</p>}
  </div>;
}
