// A message's blocks: proof items and handoff cards get their own view; any other schema shows as its JSON.
import { CircleCheck, CircleX, Download, FileText, Link2, ShieldCheck, ShieldQuestion, Terminal } from 'lucide-react';
import { useState } from 'react';
import { ApiError } from '../api';
import { downloadFile } from '../download';
import { allowedHref, LINK_SCHEMES } from '../markdown';
import type { Attachment, Block } from '../types';
import { bytes } from '../format';

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

function Proof({ data }: { data: Record<string, unknown> }) {
  const kind = str(data.kind) ?? 'proof';
  const verified = data.verified === true;
  const url = allowedHref(str(data.url), LINK_SCHEMES);
  const exit = typeof data.exitCode === 'number' ? data.exitCode : null;
  const file = data.file as Attachment | undefined;
  return (
    <div className="proof">
      <div className="proof-head">
        {kind === 'command' ? <Terminal size={14} aria-hidden="true" /> : kind === 'url' ? <Link2 size={14} aria-hidden="true" /> : kind === 'file' ? <FileText size={14} aria-hidden="true" /> : null}
        <span className="mono">{kind}</span>
        <span className={`pill ${verified ? 'st-completed' : 'plain'}`} title={verified ? 'waystone checked this itself' : 'reported by the caller; waystone did not check it'}>
          {verified ? <ShieldCheck size={11} aria-hidden="true" /> : <ShieldQuestion size={11} aria-hidden="true" />}
          {verified ? 'verified' : 'unverified'}
        </span>
        {exit !== null ? (
          <span className={`exit ${exit === 0 ? 'ok' : 'bad'}`}>{exit === 0 ? <CircleCheck size={12} aria-hidden="true" /> : <CircleX size={12} aria-hidden="true" />}exit {exit}</span>
        ) : null}
      </div>
      {str(data.summary) ? <div className="proof-summary">{str(data.summary)}</div> : null}
      {str(data.command) ? <pre className="proof-cmd"><code>{str(data.command)}</code></pre> : null}
      {url ? <a className="proof-url" href={url} target="_blank" rel="noopener noreferrer nofollow">{url}</a> : str(data.url) ? <span className="mono">{str(data.url)}</span> : null}
      {file && typeof file === 'object' ? <div className="file-line mono small muted">{file.name} · {bytes(file.size)} · {file.id}<DownloadButton id={file.id} name={file.name} /></div> : null}
      {str(data.output) ? <pre className="proof-out"><code>{str(data.output)}</code></pre> : null}
    </div>
  );
}

function Handoff({ data }: { data: Record<string, unknown> }) {
  const ask = data.ask as { kind?: string; question?: string; options?: { label: string; description?: string }[]; recommendation?: string } | undefined;
  const rows: [string, string | null][] = [['Status', str(data.status)], ['Asked', str(data.asked)], ['Did', str(data.did)], ['Next', str(data.next)], ['Repo', str(data.repo)], ['Branch', str(data.branch)]];
  return (
    <div className="handoff">
      <dl>
        {rows.filter(([, v]) => v).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
      </dl>
      {ask?.question ? (
        <div className="handoff-ask">
          <div className="inbox-q">{ask.question}</div>
          {ask.options?.length ? (
            <ul className="options">
              {ask.options.map((o) => (
                <li key={o.label} className={o.label === ask.recommendation ? 'rec' : undefined}>
                  <span className="mono">{o.label}</span>{o.description ? <span className="muted"> · {o.description}</span> : null}
                  {o.label === ask.recommendation ? <span className="rec-tag">recommended</span> : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function Blocks({ blocks }: { blocks: Block[] }) {
  if (!blocks.length) return null;
  return (
    <div className="blocks">
      {blocks.map((b, i) => (
        <div key={i} className="block">
          <div className="block-name mono">{b.schema}@{b.version}</div>
          {b.schema === 'waystone-proof' ? <Proof data={b.data} /> : b.schema === 'waystone-handoff' ? <Handoff data={b.data} /> : <pre className="block-json"><code>{JSON.stringify(b.data, null, 2)}</code></pre>}
        </div>
      ))}
    </div>
  );
}

export function Attachments({ list }: { list: Attachment[] }) {
  if (!list.length) return null;
  return (
    <ul className="attachments" aria-label="Attachments">
      {list.map((a) => <li key={a.id} className="mono small"><FileText size={12} aria-hidden="true" />{a.name} · {a.type} · {bytes(a.size)}<DownloadButton id={a.id} name={a.name} /></li>)}
    </ul>
  );
}

// Save a stored file to disk. It is never opened or shown in the page (see download.ts).
export function DownloadButton({ id, name }: { id: string; name: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await downloadFile(id, name);
    } catch (e) {
      setError(e instanceof ApiError ? `${e.reason}: ${e.message}` : String((e as Error)?.message ?? e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" className="link-btn dl" onClick={() => void save()} disabled={busy} title={`Save ${name}`} aria-label={`Save ${name}`}><Download size={12} aria-hidden="true" />Save</button>
      {error ? <span className="dl-error" role="alert">{error}</span> : null}
    </>
  );
}
