import { useState } from 'react';
import { Bookmark, Plus, X } from 'lucide-react';
import { applyPreset, loadPresets, matchingPreset, PRESET_NAME_MAX, presetFromTicket, presetSummary, removePreset, savePresets, upsertPreset, type TicketFields, type TicketPreset } from './ticket-presets';

/**
 * Saved ticket set-ups: one tap fills the stop loss, take profit, trailing
 * stop, partial take profit, automatic break-even and price protection (and
 * the volume when saved with it). Kept in this browser; applying never sends.
 */
export default function TicketPresets({ fields, onApply }: { fields: TicketFields; onApply: (next: TicketFields, preset: TicketPreset) => void }) {
  const [presets, setPresets] = useState<TicketPreset[]>(() => loadPresets());
  const [saving, setSaving] = useState(false), [name, setName] = useState(''), [withLots, setWithLots] = useState(true);
  const [errors, setErrors] = useState<string[]>([]), [note, setNote] = useState('');
  const active = matchingPreset(presets, fields);
  const store = (list: TicketPreset[]) => { setPresets(list); return savePresets(list); };
  const save = () => {
    const out = presetFromTicket(name, fields, withLots);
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
        <button type="button" onClick={() => { onApply(applyPreset(p, fields), p); setNote(`Applied “${p.name}”: ${presetSummary(p)}. Review the order before you confirm.`); setErrors([]); }} title={presetSummary(p)} aria-label={`Apply preset ${p.name}: ${presetSummary(p)}`} aria-pressed={active?.name === p.name} className="px-2 py-1 text-xs font-medium hover:bg-secondary">{p.name}</button>
        <button type="button" onClick={() => { store(removePreset(presets, p.name)); setNote(`Removed “${p.name}”.`); }} aria-label={`Remove preset ${p.name}`} className="border-l px-1.5 text-muted-foreground hover:bg-secondary hover:text-foreground"><X size={11} /></button>
      </span>)}
      {!saving && <button type="button" onClick={() => { setSaving(true); setErrors([]); setNote(''); setName(active?.name ?? ''); }} className={`${chip} inline-flex items-center gap-1 border-dashed text-muted-foreground hover:bg-secondary hover:text-foreground`}><Plus size={11} aria-hidden="true" />{presets.length ? 'Save' : 'Save this set-up'}</button>}
    </div>
    {saving && <div className="mt-2 rounded-md border p-2" data-testid="preset-form">
      <div className="flex gap-1.5">
        <label htmlFor="preset-name" className="sr-only">Preset name</label>
        <input id="preset-name" value={name} maxLength={PRESET_NAME_MAX + 8} onChange={e => setName(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); save(); } }} placeholder="Name, e.g. Scalp" aria-invalid={errors.length > 0} aria-describedby="preset-help" className="min-w-0 flex-1 rounded-md border bg-background px-2 py-1.5 text-sm outline-none focus:ring-2 focus:ring-ring" />
        <button type="button" onClick={save} className="rounded-md bg-primary px-3 text-xs font-semibold text-primary-foreground">Save</button>
        <button type="button" onClick={() => { setSaving(false); setErrors([]); }} className="rounded-md border px-2 text-xs hover:bg-secondary">Cancel</button>
      </div>
      <label className="mt-1.5 flex items-center gap-1.5 text-[11px] text-muted-foreground"><input type="checkbox" checked={withLots} onChange={e => setWithLots(e.target.checked)} /> Save the volume too{fields.lots.trim() ? ` (${fields.lots.trim()} lots)` : ''}</label>
      <p id="preset-help" className={`mt-1 text-[11px] ${errors.length ? 'text-red-500' : 'text-muted-foreground'}`} role={errors.length ? 'alert' : undefined}>
        {errors.length ? errors.join(' ') : `Saves the stop loss, take profit, trailing stop, partial take profit, break-even and price protection as typed now, in this browser only. Same name replaces it.`}
      </p>
    </div>}
    {note && !saving && <p role="status" data-testid="preset-note" className="mt-1 text-[11px] text-muted-foreground">{note}</p>}
  </div>;
}
