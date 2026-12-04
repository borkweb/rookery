// Resolve an item that waits on the person (R-INBOX-8): answer it, with one of its options or in words, or dismiss it with
// an optional note. Only the person resolves, acting directly, so this never sends Waystone-Agent; an agent would get
// as_required. A stuck task, a link notice and a card that a source tool mirrors are not resolved here.
import { Check, X } from 'lucide-react';
import { type FormEvent, useContext, useState } from 'react';
import { seg } from '../api';
import { WroteContext } from '../hooks';
import type { InboxItem, Message, Task } from '../types';
import { useWrite } from '../write';
import { FormError, Spinner } from './ui';

export type Option = { label: string; description?: string };

// Whether the page offers to resolve an inbox item: a card, a watcher failure or a task blocked on the person, not mirrored
// by a source tool.
export const resolvableItem = (i: Pick<InboxItem, 'type' | 'source'>): boolean => ['card', 'watcher', 'task'].includes(i.type) && !i.source;

// Whether a thread's root waits on the person: an open card that no source tool mirrors, or a task blocked on the person.
export const resolvableRoot = (m: Message, task?: Task | null): boolean =>
  (m.labels['waystone.inbox'] === 'open' && !m.labels['waystone.source']) || (task?.state === 'blocked' && task.blockKind === 'person');

// The question and options of a card's handoff block.
export function askOf(m: Message): { question: string | null; options: Option[]; recommendation: string | null } {
  const ask = m.blocks.find((b) => b.schema === 'waystone-handoff')?.data?.ask as { question?: string; options?: Option[]; recommendation?: string } | undefined;
  return { question: ask?.question ?? null, options: Array.isArray(ask?.options) ? ask.options : [], recommendation: ask?.recommendation ?? null };
}

// `id` is a message id or a qualified ref (local:<board>:<id>); the request names the board and the bare id.
export function ResolveForm({ board, id, options, recommendation, onDone, onCancel }: {
  board: string; id: string; options: Option[]; recommendation: string | null; onDone: (what: 'answered' | 'dismissed') => void; onCancel?: () => void;
}) {
  const w = useWrite();
  const wrote = useContext(WroteContext);
  const [dismiss, setDismiss] = useState(false);
  const [answer, setAnswer] = useState('');
  const [note, setNote] = useState('');
  const bare = id.split(':').pop() ?? id;
  const path = `/boards/${seg(board)}/messages/${seg(bare)}/resolve`;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body = dismiss ? { dismiss: true, ...(note.trim() ? { note: note.trim() } : {}) } : { answer: answer.trim() };
    try {
      if ((await w.send(path, body)) === undefined) return;
    } catch { return; }
    onDone(dismiss ? 'dismissed' : 'answered');
    wrote();
  };

  return (
    <form className="action-form resolve-form" onSubmit={submit} aria-label={dismiss ? 'Dismiss the item' : 'Answer the item'}>
      {dismiss ? (
        <label>Note (optional)<input name="note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={10000} autoComplete="off" /></label>
      ) : (
        <>
          {options.length ? (
            <div className="option-picks" role="group" aria-label="Options">
              {options.map((o) => (
                <button key={o.label} type="button" className={`chip-btn${answer === o.label ? ' on' : ''}`} aria-pressed={answer === o.label} title={o.description} onClick={() => setAnswer(o.label)}>
                  {o.label}{o.label === recommendation ? <span className="rec-tag">recommended</span> : null}
                </button>
              ))}
            </div>
          ) : null}
          <label>Answer<textarea name="answer" value={answer} onChange={(e) => setAnswer(e.target.value)} rows={2} maxLength={10000} /></label>
        </>
      )}
      {w.error ? <FormError error={w.error} /> : null}
      <div className="form-actions">
        {dismiss ? (
          <button type="submit" className="btn danger" disabled={w.busy}>{w.busy ? <Spinner /> : <X size={14} aria-hidden="true" />}Dismiss</button>
        ) : (
          <button type="submit" className="btn primary" disabled={w.busy || !answer.trim()}>{w.busy ? <Spinner /> : <Check size={14} aria-hidden="true" />}Answer</button>
        )}
        <button type="button" className="btn" disabled={w.busy} onClick={() => { setDismiss(!dismiss); w.clear(); }}>{dismiss ? 'Answer instead' : 'Dismiss instead'}</button>
        {onCancel ? <button type="button" className="btn" disabled={w.busy} onClick={onCancel}>Close</button> : null}
      </div>
      <p className="form-note">You answer as the person, <span className="mono">user</span>.</p>
    </form>
  );
}
