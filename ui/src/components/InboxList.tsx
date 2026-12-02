// Inbox items: what waits on the person, oldest first, each with its question, its options and a link to its thread.
import { ArrowRight, HelpCircle } from 'lucide-react';
import { ago, firstLine, fullTime, shortRef } from '../format';
import { refHref } from '../router';
import type { InboxItem } from '../types';
import { Actor } from './ui';

const KIND: Record<string, string> = { card: 'card', task: 'blocked task', stuck: 'stuck task', link: 'link notice' };

export function InboxList({ items, showBoard }: { items: InboxItem[]; showBoard: boolean }) {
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
