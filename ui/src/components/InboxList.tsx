// Inbox items: what waits on the person, oldest first, each with its question, its options and a link to its thread. When
// `canResolve` allows it, an item can be answered or dismissed in place.
import { ArrowRight, HelpCircle, Reply } from 'lucide-react';
import { useState } from 'react';
import { ago, firstLine, fullTime, shortRef } from '../format';
import { refHref } from '../router';
import type { InboxItem } from '../types';
import { ResolveForm } from './Resolve';
import { Actor } from './ui';

const KIND: Record<string, string> = { card: 'card', task: 'blocked task', stuck: 'stuck task', link: 'link notice' };

export function InboxList({ items, showBoard, canResolve }: { items: InboxItem[]; showBoard: boolean; canResolve?: (i: InboxItem) => boolean }) {
  const [open, setOpen] = useState<string | null>(null);
  const [done, setDone] = useState<Record<string, string>>({});
  return (
    <ul className="inbox-list">
      {items.map((i) => {
        const to = refHref(i.id, i.board);
        return (
          <li key={i.id} className="inbox-item">
            <div className="inbox-top">
              <span className="pill st-blocked">{KIND[i.type] ?? i.type}</span>
              {showBoard ? <span className="repo-pill">{i.board}</span> : null}
              <span className="mono muted">{i.channel}</span>
              <span className="muted" title={fullTime(i.createdAt)}>{ago(i.createdAt)}</span>
              <span className="spacer" />
              {canResolve?.(i) && open !== i.id && !done[i.id] ? (
                <button type="button" className="link-btn" onClick={() => setOpen(i.id)}><Reply size={13} aria-hidden="true" />Answer or dismiss</button>
              ) : null}
              {to ? <a className="open-link" href={to}>Open <ArrowRight size={13} aria-hidden="true" /></a> : null}
            </div>
            <div className="inbox-q">
              <HelpCircle size={15} aria-hidden="true" />
              <span>{i.question ?? (i.text ? firstLine(i.text) : 'Waiting on you')}</span>
            </div>
            {i.options.length ? (
              <ul className="options">
                {i.options.map((o) => (
                  <li key={o.label} className={o.label === i.recommendation ? 'rec' : undefined}>
                    <span className="mono">{o.label}</span>
                    {o.description ? <span className="muted"> · {o.description}</span> : null}
                    {o.label === i.recommendation ? <span className="rec-tag">recommended</span> : null}
                  </li>
                ))}
              </ul>
            ) : null}
            {done[i.id] ? <div className="notice" role="status">{done[i.id]}</div> : null}
            {open === i.id && canResolve?.(i) && !done[i.id] ? (
              <ResolveForm board={i.board} id={i.id} options={i.options} recommendation={i.recommendation}
                onDone={(what) => { setOpen(null); setDone((d) => ({ ...d, [i.id]: what === 'answered' ? 'Answered.' : 'Dismissed.' })); }}
                onCancel={() => setOpen(null)} />
            ) : null}
            <div className="inbox-meta">
              <span>from <Actor actor={i.by} /></span>
              <span className="mono muted">{shortRef(i.id)}</span>
              {i.source ? <span className="muted">answer it in <span className="mono">{i.source}</span></span> : null}
              {i.needs?.length ? <span className="muted">needs {i.needs.map(shortRef).join(', ')}</span> : null}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
