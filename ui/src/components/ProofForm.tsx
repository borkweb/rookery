// The form that completes a task. Completing needs proof (R-PROOF-1): a command that ran, a file rookery already holds, or a
// URL. A note alone is not proof. The server decides; when it answers proof_required, or refuses an item, the form says
// so plainly next to the button.
import { Plus, Trash2 } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { ApiError } from '../api';
import { Spinner } from './ui';

export type ProofKind = 'url' | 'command' | 'file';
type Draft = { kind: ProofKind; url: string; command: string; exitCode: string; fileId: string; fileKind: string; summary: string };
export type ProofItem =
  | { kind: 'url'; url: string; summary?: string }
  | { kind: 'command'; command: string; exitCode: number; summary?: string }
  | { kind: 'file'; fileId: string; fileKind?: string; summary?: string };
export type CompleteBody = { result?: string; proof: ProofItem[] };

const blank = (kind: ProofKind = 'url'): Draft => ({ kind, url: '', command: '', exitCode: '0', fileId: '', fileKind: '', summary: '' });

// The items the person filled in; an item left empty is dropped, so the server sees only what was typed.
export function proofItems(drafts: Draft[]): ProofItem[] {
  const out: ProofItem[] = [];
  for (const d of drafts) {
    const summary = d.summary.trim() ? { summary: d.summary.trim() } : {};
    if (d.kind === 'url' && d.url.trim()) out.push({ kind: 'url', url: d.url.trim(), ...summary });
    if (d.kind === 'command' && d.command.trim()) {
      const n = Number(d.exitCode);
      out.push({ kind: 'command', command: d.command.trim(), exitCode: Number.isInteger(n) ? n : Number.NaN, ...summary });
    }
    if (d.kind === 'file' && d.fileId.trim()) out.push({ kind: 'file', fileId: d.fileId.trim(), ...(d.fileKind ? { fileKind: d.fileKind } : {}), ...summary });
  }
  return out;
}

const TITLES: Record<string, string> = {
  proof_required: 'Proof is required',
  invalid_block: 'This proof is not valid',
  proof_missing_file: 'rookery holds no such file',
  proof_unverified: 'This task needs verified proof',
  claim_not_held: 'This actor holds no claim on the task',
  claim_lost: 'The claim was lost',
  task_finished: 'The task is already finished',
};

export function ProofError({ error }: { error: ApiError }) {
  return (
    <div className="form-error" role="alert">
      <strong>{TITLES[error.reason] ?? 'The task was not completed'}</strong>
      {error.reason === 'proof_required' ? (
        <p>Add at least one command, file or URL proof item. A note or a result text alone does not count.</p>
      ) : null}
      {error.reason === 'proof_missing_file' ? <p>A file proof names a file already in the rookery store, as <span className="mono">file_</span> and its SHA-256. The web UI cannot upload one.</p> : null}
      {error.reason === 'proof_unverified' ? <p>Only proof that rookery checks itself counts here. Complete it from the CLI with <span className="mono">--run</span> or <span className="mono">--proof-file</span>.</p> : null}
      <p className="mono small">{error.reason}: {error.message}</p>
    </div>
  );
}

export function ProofForm({ actor, onSubmit, onCancel }: { actor: string; onSubmit: (body: CompleteBody) => Promise<void>; onCancel: () => void }) {
  const [drafts, setDrafts] = useState<Draft[]>([blank()]);
  const [result, setResult] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const set = (i: number, patch: Partial<Draft>) => setDrafts((list) => list.map((d, j) => (j === i ? { ...d, ...patch } : d)));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onSubmit({ ...(result.trim() ? { result: result.trim() } : {}), proof: proofItems(drafts) });
    } catch (err) {
      setError(err instanceof ApiError ? err : new ApiError(0, 'internal', String((err as Error)?.message ?? err), null));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="action-form" onSubmit={submit} aria-label="Complete the task">
      <p className="form-note">Complete as <span className="mono">{actor}</span>. Give at least one proof item: a command that ran, a file rookery holds, or a URL.</p>
      {drafts.map((d, i) => (
        <fieldset key={i} className="proof-item">
          <legend className="sr-only">Proof item {i + 1}</legend>
          <div className="seg small" role="radiogroup" aria-label={`Kind of proof item ${i + 1}`}>
            {(['url', 'command', 'file'] as const).map((k) => (
              <button type="button" key={k} role="radio" aria-checked={d.kind === k} onClick={() => set(i, { kind: k })}>{k === 'url' ? 'URL' : k}</button>
            ))}
          </div>
          {d.kind === 'url' ? (
            <label>URL<input type="url" name={`url-${i}`} value={d.url} onChange={(e) => set(i, { url: e.target.value })} placeholder="https://…" /></label>
          ) : null}
          {d.kind === 'command' ? (
            <div className="row2">
              <label className="grow">Command<input className="mono" name={`command-${i}`} value={d.command} onChange={(e) => set(i, { command: e.target.value })} placeholder="npm test" /></label>
              <label className="narrow">Exit code<input className="mono" name={`exit-${i}`} inputMode="numeric" value={d.exitCode} onChange={(e) => set(i, { exitCode: e.target.value })} /></label>
            </div>
          ) : null}
          {d.kind === 'file' ? (
            <div className="row2">
              <label className="grow">Stored file<input className="mono" name={`file-${i}`} value={d.fileId} onChange={(e) => set(i, { fileId: e.target.value })} placeholder="file_<sha-256>" /></label>
              <label className="narrow">Kind
                <select name={`file-kind-${i}`} value={d.fileKind} onChange={(e) => set(i, { fileKind: e.target.value })}>
                  <option value="">file</option><option value="diff">diff</option><option value="screenshot">screenshot</option><option value="log">log</option><option value="report">report</option>
                </select>
              </label>
            </div>
          ) : null}
          <label>Summary (optional)<input name={`summary-${i}`} value={d.summary} onChange={(e) => set(i, { summary: e.target.value })} maxLength={500} /></label>
          {drafts.length > 1 ? (
            <button type="button" className="link-btn" onClick={() => setDrafts((list) => list.filter((_, j) => j !== i))}><Trash2 size={13} aria-hidden="true" />Remove this item</button>
          ) : null}
        </fieldset>
      ))}
      <button type="button" className="link-btn" onClick={() => setDrafts((list) => [...list, blank()])}><Plus size={13} aria-hidden="true" />Add a proof item</button>
      <label>Result (optional)<textarea name="result" value={result} onChange={(e) => setResult(e.target.value)} rows={3} placeholder="What was done" /></label>
      {error ? <ProofError error={error} /> : null}
      <div className="form-actions">
        <button type="submit" className="btn primary" disabled={busy}>{busy ? <Spinner /> : null}Complete</button>
        <button type="button" className="btn" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
    </form>
  );
}
