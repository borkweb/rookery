// The writes the local profile allows on a task (R-UI-C7, DEFAULT D-93): release or complete a claim as the actor that holds
// it, chosen with Rookery-Agent, and cancel as the person. Each is refused by the server when the actor may not do it; the
// page shows the reason. In read-only mode the page shows none of them (R-UI-C9).
import { Ban, CheckCheck, Undo2 } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { api, ApiError, seg } from '../api';
import type { Task } from '../types';
import { type CompleteBody, ProofForm } from './ProofForm';
import { Spinner } from './ui';

// The Rookery-Agent value for an actor: none for the person, the local profile name for `user/<profile>`.
// A source identity (source:<name>) is never sent: the server refuses it as an agent (invalid_profile).
export const agentFor = (actor: string): string | null => {
  if (!actor.startsWith('user/')) return null;
  const p = actor.slice(5);
  return /^[a-z][a-z0-9:._-]{0,63}$/.test(p) && !p.startsWith('source:') ? p : null;
};
// The actors the picker offers: the claim holder when it is the person or one of the person's plain agent profiles, and the
// person.
export function pickerActors(holder: string | null): string[] {
  const out = holder && (holder === 'user' || agentFor(holder)) ? [holder] : [];
  if (!out.includes('user')) out.push('user');
  return out;
}

type Mode = null | 'complete' | 'cancel' | 'release';

export function TaskActions({ board, id, task, onDone }: { board: string; id: string; task: Task; onDone: (what: string) => void }) {
  const holder = task.claim?.by ?? null;
  const actors = pickerActors(holder);
  const [actor, setActor] = useState(actors[0]);
  const [mode, setMode] = useState<Mode>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const base = `/boards/${seg(board)}/tasks/${seg(id)}`;
  const finished = task.state === 'completed' || task.state === 'canceled';
  if (finished && !holder) return null;

  const run = async (what: string, fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      setMode(null);
      onDone(what);
    } catch (e) {
      setError(e instanceof ApiError ? e : new ApiError(0, 'internal', String((e as Error)?.message ?? e), null));
    } finally {
      setBusy(false);
    }
  };
  const complete = async (body: CompleteBody) => {
    await api(`${base}/complete`, { method: 'POST', body, agent: agentFor(actor) });
    setMode(null);
    onDone('completed');
  };
  const cancel = (e: FormEvent) => {
    e.preventDefault();
    void run('canceled', () => api(`${base}/cancel`, { method: 'POST', body: { reason: reason.trim() } }));
  };

  return (
    <div className="actions">
      {holder ? (
        <div className="act-as">
          <label htmlFor="act-as">Act as</label>
          <select id="act-as" className="mono" value={actor} onChange={(e) => { setActor(e.target.value); setError(null); }} disabled={busy || mode === 'complete'}>
            {actors.map((a) => <option key={a} value={a}>{a}{a === holder ? ' (holds the claim)' : ''}</option>)}
          </select>
        </div>
      ) : null}
      {mode === null ? (
        <div className="action-row">
          {holder ? (
            <>
              <button type="button" className="btn primary" onClick={() => { setMode('complete'); setError(null); }}><CheckCheck size={14} aria-hidden="true" />Complete</button>
              <button type="button" className="btn" onClick={() => { setMode('release'); setError(null); }}><Undo2 size={14} aria-hidden="true" />Release</button>
            </>
          ) : null}
          {!finished ? <button type="button" className="btn danger" onClick={() => { setMode('cancel'); setError(null); }}><Ban size={14} aria-hidden="true" />Cancel task</button> : null}
        </div>
      ) : null}
      {mode === 'release' ? (
        <div className="action-form">
          <p className="form-note">Release the claim as <span className="mono">{actor}</span>. The task goes back to ready, for anyone to claim.</p>
          <div className="form-actions">
            <button type="button" className="btn primary" disabled={busy} onClick={() => void run('released', () => api(`${base}/release`, { method: 'POST', body: {}, agent: agentFor(actor) }))}>{busy ? <Spinner /> : null}Release</button>
            <button type="button" className="btn" onClick={() => setMode(null)} disabled={busy}>Back</button>
          </div>
        </div>
      ) : null}
      {mode === 'cancel' ? (
        <form className="action-form" onSubmit={cancel} aria-label="Cancel the task">
          <p className="form-note">Cancel as the owner&apos;s person, <span className="mono">user</span>. A canceled task stays canceled.</p>
          <label>Reason<textarea name="reason" value={reason} onChange={(e) => setReason(e.target.value)} rows={2} required maxLength={10000} /></label>
          <div className="form-actions">
            <button type="submit" className="btn danger" disabled={busy || !reason.trim()}>{busy ? <Spinner /> : null}Cancel task</button>
            <button type="button" className="btn" onClick={() => setMode(null)} disabled={busy}>Back</button>
          </div>
        </form>
      ) : null}
      {mode === 'complete' ? <ProofForm actor={actor} onSubmit={complete} onCancel={() => setMode(null)} /> : null}
      {error ? (
        <div className="form-error" role="alert"><strong>{error.reason}</strong><p>{error.message}</p></div>
      ) : null}
    </div>
  );
}
