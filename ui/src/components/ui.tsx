// Small shared pieces: state pills, actors, labels, the error banner, empty and loading states.
import { AlertTriangle, Bot, Inbox, Loader2, User } from 'lucide-react';
import type { ReactNode } from 'react';
import type { ApiError } from '../api';
import type { TaskState } from '../types';

// The API's `completed` reads as "done" on the page, like the other short state names.
export const STATE_LABEL: Record<TaskState, string> = {
  ready: 'ready', claimed: 'claimed', waiting: 'waiting', blocked: 'blocked', completed: 'done', failed: 'failed', canceled: 'canceled',
};

export function StatePill({ state }: { state: TaskState | string }) {
  const label = STATE_LABEL[state as TaskState] ?? state;
  return <span className={`pill st-${state}`} title={`task state: ${state}`}>{label}</span>;
}

// A card's waystone.status: done, in-progress, blocked, needs-decision or failed.
export function CardPill({ status }: { status: string | undefined }) {
  const tone = status === 'done' ? 'completed' : status === 'failed' ? 'failed' : status === 'blocked' || status === 'needs-decision' ? 'blocked' : 'ready';
  return <span className={`pill st-${tone}`} title="card status">card{status ? ` · ${status}` : ''}</span>;
}

export function Actor({ actor }: { actor: string | null | undefined }) {
  if (!actor) return <span className="muted">nobody</span>;
  const agent = actor.includes('/');
  return (
    <span className={`actor${agent ? ' agent' : ''}`} title={agent ? `agent profile ${actor.slice(actor.indexOf('/') + 1)} of ${actor.slice(0, actor.indexOf('/'))}` : 'the person'}>
      {agent ? <Bot size={12} aria-hidden="true" /> : <User size={12} aria-hidden="true" />}
      <span className="mono">{actor}</span>
    </span>
  );
}

export function Labels({ labels, skip = [] }: { labels: Record<string, string>; skip?: string[] }) {
  const entries = Object.entries(labels).filter(([k]) => !skip.includes(k)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (!entries.length) return null;
  return (
    <ul className="labels" aria-label="Labels">
      {entries.map(([k, v]) => <li key={k} className="label-chip mono"><span className="k">{k}</span>=<span className="v">{v}</span></li>)}
    </ul>
  );
}

export function ErrorBanner({ error, children }: { error: ApiError; children?: ReactNode }) {
  return (
    <div className="banner" role="alert">
      <AlertTriangle size={16} aria-hidden="true" />
      <div>
        <div><span className="mono reason">{error.reason}</span> {error.message}</div>
        {error.hint ? <div className="hint">{error.hint}</div> : null}
        {children}
      </div>
    </div>
  );
}

// The inline error of a form: the server's reason, its message and its hint.
export function FormError({ error }: { error: ApiError }) {
  return (
    <div className="form-error" role="alert">
      <strong className="mono">{error.reason}</strong>
      <p>{error.message}</p>
      {error.hint ? <p className="small">{error.hint}</p> : null}
    </div>
  );
}

export function Empty({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return <div className="empty">{icon ?? <Inbox size={22} aria-hidden="true" />}<div>{children}</div></div>;
}

export function Loading({ rows = 4, label = 'Loading' }: { rows?: number; label?: string }) {
  return (
    <div className="loading" role="status" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => (
        <div className="skel-row" key={i}><span className="skel w40" /><span className="skel w20" /><span className="skel w10" /></div>
      ))}
    </div>
  );
}

export function Spinner() {
  return <Loader2 size={14} className="spin" aria-hidden="true" />;
}

export function Section({ title, icon, count, actions, children }: { title: string; icon?: ReactNode; count?: number; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="section" aria-label={title}>
      <header className="section-head">
        <h2>{icon}{title}{count !== undefined ? <span className="count mono">{count}</span> : null}</h2>
        {actions}
      </header>
      {children}
    </section>
  );
}
