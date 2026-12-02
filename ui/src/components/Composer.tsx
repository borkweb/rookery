// The reply composer of a thread: Markdown text with a preview drawn by the same Markdown component, and so the same
// markdown.ts, that shows every message. The reply is posted as the person, with one Idempotency-Key per submit, so a
// double click posts once (write.ts).
import { Eye, PenLine, Send } from 'lucide-react';
import { type FormEvent, type KeyboardEvent, useContext, useState } from 'react';
import { seg } from '../api';
import { WroteContext } from '../hooks';
import { useWrite } from '../write';
import { Markdown } from './Markdown';
import { FormError, Spinner } from './ui';

export function ReplyComposer({ board, id, onDone }: { board: string; id: string; onDone: () => void }) {
  const w = useWrite();
  const wrote = useContext(WroteContext);
  const [text, setText] = useState('');
  const [preview, setPreview] = useState(false);
  const empty = !text.trim();

  const post = async () => {
    if (empty) return;
    try {
      if ((await w.send(`/boards/${seg(board)}/messages/${seg(id)}/replies`, { text })) === undefined) return;
    } catch { return; }
    setText('');
    setPreview(false);
    onDone();
    wrote();
  };
  const submit = (e: FormEvent) => { e.preventDefault(); void post(); };
  // Cmd+Enter or Ctrl+Enter posts.
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void post(); } };

  return (
    <form className="action-form composer" onSubmit={submit} aria-label="Reply">
      <div className="composer-head">
        <div className="seg small" role="tablist" aria-label="Reply view">
          <button type="button" role="tab" aria-selected={!preview} aria-current={!preview ? 'page' : undefined} onClick={() => setPreview(false)}><PenLine size={12} aria-hidden="true" />Write</button>
          <button type="button" role="tab" aria-selected={preview} aria-current={preview ? 'page' : undefined} onClick={() => setPreview(true)}><Eye size={12} aria-hidden="true" />Preview</button>
        </div>
        <span className="muted small">Markdown. You reply as <span className="mono">user</span>.</span>
      </div>
      {preview ? (
        <div className="composer-preview" aria-label="Preview">
          {empty ? <p className="muted">Nothing to preview.</p> : <Markdown text={text} />}
        </div>
      ) : (
        <label className="sr-label">
          <span className="sr-only">Reply text</span>
          <textarea name="reply" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} rows={4} placeholder="Write a reply" />
        </label>
      )}
      {w.error ? <FormError error={w.error} /> : null}
      <div className="form-actions">
        <button type="submit" className="btn primary" disabled={w.busy || empty}>{w.busy ? <Spinner /> : <Send size={14} aria-hidden="true" />}Post reply</button>
      </div>
    </form>
  );
}
