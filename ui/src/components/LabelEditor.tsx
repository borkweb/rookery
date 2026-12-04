// A message's labels, with add and remove for the caller's own labels. The board. and waystone. prefixes are written only by
// waystone (reserved_label), so the page never offers to remove one; a reserved or malformed key that the person types is
// sent, and the server's refusal shows inline.
import { Plus, Tag, X } from 'lucide-react';
import { type FormEvent, useContext, useState } from 'react';
import { seg } from '../api';
import { WroteContext } from '../hooks';
import type { Message } from '../types';
import { useWrite } from '../write';
import { FormError, Spinner } from './ui';

export const RESERVED_PREFIXES = ['board.', 'waystone.'];
export const callerLabel = (k: string): boolean => !RESERVED_PREFIXES.some((p) => k.startsWith(p));

export function LabelEditor({ board, m, skip = [], onDone }: { board: string; m: Message; skip?: string[]; onDone: () => void }) {
  const w = useWrite();
  const wrote = useContext(WroteContext);
  const [adding, setAdding] = useState(false);
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const path = `/boards/${seg(board)}/messages/${seg(m.id)}/labels`;
  const entries = Object.entries(m.labels).filter(([k]) => !skip.includes(k)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const send = async (body: { set?: Record<string, string>; unset?: string[] }): Promise<boolean> => {
    try {
      if ((await w.send(path, body)) === undefined) return false;
    } catch { return false; }
    onDone();
    wrote();
    return true;
  };
  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (await send({ set: { [key.trim()]: value } })) { setKey(''); setValue(''); setAdding(false); }
  };

  return (
    <div className="label-editor">
      <ul className="labels" aria-label="Labels">
        {entries.map(([k, v]) => (
          <li key={k} className="label-chip mono">
            <span className="k">{k}</span>=<span className="v">{v}</span>
            {callerLabel(k) ? (
              <button type="button" className="chip-x" aria-label={`Remove the label ${k}`} title={`Remove ${k}`} disabled={w.busy} onClick={() => void send({ unset: [k] })}><X size={11} aria-hidden="true" /></button>
            ) : null}
          </li>
        ))}
        {!adding ? (
          <li><button type="button" className="chip-add" onClick={() => { setAdding(true); w.clear(); }}><Tag size={11} aria-hidden="true" />Add a label</button></li>
        ) : null}
      </ul>
      {adding ? (
        <form className="action-form inline-form" onSubmit={add} aria-label="Add a label">
          <div className="row2">
            <label className="grow">Key<input name="label-key" className="mono" value={key} onChange={(e) => setKey(e.target.value)} placeholder="review" autoComplete="off" required maxLength={64} /></label>
            <label className="grow">Value<input name="label-value" className="mono" value={value} onChange={(e) => setValue(e.target.value)} placeholder="approved" autoComplete="off" /></label>
          </div>
          <p className="form-note">A key is a-z, 0-9, dot, underscore and dash. Keys that start with board. or waystone. belong to waystone.</p>
          <div className="form-actions">
            <button type="submit" className="btn primary" disabled={w.busy || !key.trim()}>{w.busy ? <Spinner /> : <Plus size={14} aria-hidden="true" />}Add label</button>
            <button type="button" className="btn" disabled={w.busy} onClick={() => { setAdding(false); setKey(''); setValue(''); w.clear(); }}>Close</button>
          </div>
        </form>
      ) : null}
      {w.error ? <FormError error={w.error} /> : null}
    </div>
  );
}
