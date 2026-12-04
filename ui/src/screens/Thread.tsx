// A thread, card or task: the root and its replies as Markdown, labels, blocks and proof, the task with its history
// (R-VIEW-2), the backlinks (R-VIEW-3) and the actions the profile allows.
import { ArrowLeft, GitFork, History as HistoryIcon, Inbox, Link as LinkIcon, ListTodo, MessageSquare } from 'lucide-react';
import { type ReactNode, useContext, useEffect, useRef, useState } from 'react';
import { api, ApiError, seg } from '../api';
import { Attachments, Blocks } from '../components/Blocks';
import { ReplyComposer } from '../components/Composer';
import { LabelEditor } from '../components/LabelEditor';
import { Markdown } from '../components/Markdown';
import { Reactions } from '../components/Reactions';
import { askOf, ResolveForm, resolvableRoot } from '../components/Resolve';
import { TaskActions } from '../components/TaskActions';
import { Actor, CardPill, Empty, ErrorBanner, Labels, Loading, Section, StatePill } from '../components/ui';
import { ago, firstLine, fullTime, shortRef } from '../format';
import { RefreshContext, useApi, useThreadRead } from '../hooks';
import { cutNote } from '../threadread';
import { permsOf, useRefusedWrites } from '../perm';
import { href, refHref } from '../router';
import type { Backlinks, Board, Event, GraphData, History, Message, Task } from '../types';
import { asApiError } from '../write';

const HIDDEN_LABELS = ['board.task'];

// The writes a message offers, when the board permits them.
type Edit = { board: string; onDone: () => void } | null;

function MessageView({ m, root, result, edit }: { m: Message; root?: boolean; result?: boolean; edit: Edit }) {
  return (
    <article className={`message${root ? ' root' : ''}${result ? ' result' : ''}`} id={m.id}>
      <header className="message-head">
        <Actor actor={m.by} />
        <span className="muted small" title={fullTime(m.createdAt)}>{ago(m.createdAt)}</span>
        {result ? <span className="pill st-completed">result</span> : null}
        {m.revision > 1 ? <span className="muted small">edited · revision {m.revision}</span> : null}
        <span className="spacer" />
        <span className="mono muted small">{m.id}</span>
      </header>
      {m.deleted ? <p className="muted">This message was deleted.</p> : <Markdown text={m.text} />}
      <Blocks blocks={m.blocks} />
      <Attachments list={m.attachments} />
      <div className="message-tools">
        {edit && !m.deleted ? <LabelEditor board={edit.board} m={m} skip={HIDDEN_LABELS} onDone={edit.onDone} /> : <Labels labels={m.labels} skip={HIDDEN_LABELS} />}
        <Reactions m={m} edit={m.deleted ? null : edit} />
      </div>
    </article>
  );
}

function TaskPanel({ board, task, result }: { board: string; task: Task; result: string | null }) {
  const rows: [string, ReactNode][] = [
    ['State', <StatePill key="s" state={task.state} />],
    ['Owner', <Actor key="o" actor={task.owner} />],
    ['For', task.for ? <Actor key="f" actor={task.for} /> : <span className="muted">anyone</span>],
  ];
  if (task.claim) {
    rows.push(['Claimed by', <Actor key="c" actor={task.claim.by} />]);
    rows.push(['Lease until', <span key="u" title={fullTime(task.claim.until)}>{ago(task.claim.until)} <span className="mono muted small">epoch {task.claim.epoch}</span></span>]);
  }
  if (task.needs.length) {
    rows.push(['Needs', <span key="n" className="refs">{task.needs.map((n) => { const to = refHref(n, board); return to ? <a key={n} className="mono" href={to}>{shortRef(n)}</a> : <span key={n} className="mono">{shortRef(n)}</span>; })}</span>]);
  }
  if (task.blockKind) rows.push(['Blocked on', <span key="b">{task.blockKind === 'person' ? 'the person' : task.blockKind}</span>]);
  if (task.reason) rows.push(['Reason', <span key="r">{task.reason}</span>]);
  if (result) rows.push(['Result', <button key="res" type="button" className="link-btn mono" onClick={() => document.getElementById(result)?.scrollIntoView({ behavior: 'smooth', block: 'center' })}>{result}</button>]);
  if (task.requireVerified) rows.push(['Proof', <span key="v">must be verified by waystone</span>]);
  return <dl className="facts">{rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>;
}

function describe(e: Event): string {
  const p = e.payload;
  const by = typeof p.by === 'string' ? p.by : null;
  switch (e.type) {
    case 'task.claimed': return `claimed by ${by ?? e.actor}, epoch ${p.epoch ?? '?'}`;
    case 'task.released': return `released by ${by ?? e.actor}`;
    case 'task.expired': return `the claim of ${by ?? '?'} lapsed`;
    case 'task.completed': return 'completed';
    case 'task.failed': return `failed${typeof p.reason === 'string' ? `: ${p.reason}` : ''}`;
    case 'task.blocked': return `blocked${typeof p.reason === 'string' ? `: ${p.reason}` : ''}`;
    case 'task.canceled': return `canceled${typeof p.reason === 'string' ? `: ${p.reason}` : ''}`;
    case 'task.assigned': return `assigned to ${typeof p.for === 'string' ? p.for : 'anyone'}`;
    case 'message.posted': return e.message?.re ? 'reply posted' : 'posted';
    case 'labels.changed': return 'labels changed';
    default: return e.type.replace(/^task\./, '').replace(/^message\./, 'message ');
  }
}

function HistoryView({ board, id }: { board: string; id: string }) {
  const refresh = useContext(RefreshContext);
  const [events, setEvents] = useState<Event[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(true);
  // Aborted when the task or a refresh starts the history again, so no answer for an earlier list lands in this one.
  const current = useRef<AbortController | null>(null);
  const base = `/boards/${seg(board)}/tasks/${seg(id)}/history?limit=100`;

  useEffect(() => {
    const ac = new AbortController();
    current.current = ac;
    setEvents([]);
    setLoading(true);
    setError(null);
    api<History>(base, { signal: ac.signal }).then((h) => {
      if (ac.signal.aborted) return;
      setEvents(h.events); setNext(h.cursor); setMore(h.more); setTruncated(h.truncated); setLoading(false);
    }, (e) => { if (!ac.signal.aborted) { setError(asApiError(e)); setLoading(false); } });
    return () => ac.abort();
  }, [base, refresh]);

  const loadMore = () => {
    const ac = current.current;
    if (!next || !ac) return;
    setLoading(true);
    api<History>(`${base}&after=${encodeURIComponent(next)}`, { signal: ac.signal }).then((h) => {
      if (ac.signal.aborted) return;
      setEvents((list) => [...list, ...h.events]); setNext(h.cursor); setMore(h.more); setLoading(false);
    }, (e) => { if (!ac.signal.aborted) { setError(asApiError(e)); setLoading(false); } });
  };

  if (error) return <ErrorBanner error={error} />;
  if (loading && !events.length) return <Loading rows={3} label="Loading the history" />;
  if (!events.length) return <Empty icon={<HistoryIcon size={22} aria-hidden="true" />}>No history yet.</Empty>;
  return (
    <>
      {truncated ? <p className="more-note">Older events were deleted by the server; the history starts at the oldest event it keeps.</p> : null}
      <ol className="timeline">
        {events.map((e) => (
          <li key={e.cursor} className={`ev ev-${e.type.replace('.', '-')}`}>
            <span className="ev-dot" aria-hidden="true" />
            <div>
              <div className="ev-line"><span className="mono ev-type">{e.type}</span><span>{describe(e)}</span></div>
              <div className="ev-meta"><Actor actor={e.actor} /><span className="muted small" title={fullTime(e.createdAt)}>{ago(e.createdAt)}</span></div>
            </div>
          </li>
        ))}
      </ol>
      {more ? <button type="button" className="btn" onClick={loadMore} disabled={loading}>Show later events</button> : null}
    </>
  );
}

function BacklinksView({ board, id }: { board: string; id: string }) {
  const [page, setPage] = useState<string | null>(null);
  const data = useApi<Backlinks>(`/boards/${seg(board)}/messages/${seg(id)}/backlinks?limit=50${page ? `&page=${encodeURIComponent(page)}` : ''}`);
  if (data.error) return <ErrorBanner error={data.error} />;
  if (!data.data) return <Loading rows={2} label="Loading the backlinks" />;
  if (!data.data.backlinks.length) return <Empty icon={<LinkIcon size={22} aria-hidden="true" />}>Nothing links here.</Empty>;
  return (
    <>
      <ul className="backlinks">
        {data.data.backlinks.map(({ link, source }) => {
          const to = source.stub ? null : refHref(source.ref, board);
          return (
            <li key={`${source.ref}-${link?.id ?? ''}`}>
              {to ? <a className="mono" href={to}>{shortRef(source.ref)}</a> : <span className="mono">{shortRef(source.ref)}</span>}
              {source.stub ? <span className="pill plain">no access</span> : <span className="pill plain">{source.kind ?? 'message'} · {source.status}</span>}
              {link?.kind ? <span className="muted small">{link.kind}</span> : null}
            </li>
          );
        })}
      </ul>
      {data.data.next ? <button type="button" className="btn" onClick={() => setPage(data.data!.next)}>Next page</button> : null}
    </>
  );
}

export function ThreadScreen({ board, id, onChanged }: { board: string; id: string; onChanged: () => void }) {
  const thread = useThreadRead(`/boards/${seg(board)}/messages/${seg(id)}`);
  const boardInfo = useApi<Board>(`/boards/${seg(board)}`);
  const graph = useApi<GraphData>(`/boards/${seg(board)}/graph?root=${seg(id)}`);
  const refused = useRefusedWrites();
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => setNotice(null), [id]);

  if (thread.error) {
    return (
      <>
        <a className="back" href={href.board(board)}><ArrowLeft size={14} aria-hidden="true" />{board}</a>
        <ErrorBanner error={thread.error} />
      </>
    );
  }
  if (!thread.data) return <Loading label="Loading the thread" />;
  const t = thread.data.thread;
  const cut = cutNote(thread.data);
  const m = t.message;
  const card = m.labels['waystone.card'];
  const perms = permsOf(boardInfo.data, refused);
  const edit: Edit = perms.write ? { board, onDone: thread.reload } : null;
  const rootId = m.id;

  return (
    <>
      <a className="back" href={href.board(board, { channel: null })}><ArrowLeft size={14} aria-hidden="true" />{board}</a>
      <div className="page-head thread-head">
        <h1 className="sr-only">{firstLine(m.text) || (t.task ? 'Task' : card ? 'Card' : 'Thread')}</h1>
        <div className="thread-kind">
          {t.task ? <StatePill state={t.task.state} /> : card ? <CardPill status={m.labels['waystone.status']} /> : <span className="pill plain">message</span>}
          <a className="repo-pill" href={href.board(board, { channel: m.channel, view: t.task ? 'tasks' : 'threads' })}>{m.channel}</a>
          <span className="mono muted small">{t.ref}</span>
          <a className="chip-btn" href={href.graph(board, rootId)}>
            <GitFork size={13} aria-hidden="true" />
            Open in graph
            {graph.data ? <span className="count">{graph.data.nodes.length}</span> : null}
          </a>
        </div>
      </div>
      {notice ? <div className="notice" role="status">{notice}</div> : null}
      {cut ? <p className="read-only-note thread-cut" role="note">{cut}</p> : null}
      {perms.readOnly ? <p className="read-only-note" role="note">This board is read-only here: waystone ui runs with WAYSTONE_READONLY, so the page offers no writes.</p> : null}
      <div className="thread-layout">
        <div className="thread-main">
          <MessageView m={m} root edit={edit} />
          <Section title="Replies" icon={<MessageSquare size={15} aria-hidden="true" />} count={t.replies.length}>
            {t.replies.length ? t.replies.map((r) => <MessageView key={r.id} m={r} result={t.task?.result === r.id} edit={edit} />) : <Empty icon={<MessageSquare size={22} aria-hidden="true" />}>No replies yet.</Empty>}
            {perms.write && !m.deleted ? <ReplyComposer key={rootId} board={board} id={rootId} onDone={() => { setNotice('Reply posted.'); thread.reload(); }} /> : null}
          </Section>
        </div>
        <aside className="thread-side">
          {perms.resolve && resolvableRoot(m, t.task) ? (
            <Section title="Needs you" icon={<Inbox size={15} aria-hidden="true" />}>
              <div className="card-box needs-box">
                <p className="ask-q">{askOf(m).question ?? t.task?.reason ?? 'This waits on your answer.'}</p>
                <ResolveForm key={rootId} board={board} id={rootId} options={askOf(m).options} recommendation={askOf(m).recommendation}
                  onDone={(what) => { setNotice(what === 'answered' ? 'Answered.' : 'Dismissed.'); thread.reload(); }} />
              </div>
            </Section>
          ) : null}
          {t.task ? (
            <Section title="Task" icon={<ListTodo size={15} aria-hidden="true" />}>
              <div className="card-box">
                <TaskPanel board={board} task={t.task} result={t.task.result} />
                {perms.write ? (
                  <TaskActions key={`${rootId}-${t.task.state}-${t.task.claim?.by ?? ''}`} board={board} id={rootId} task={t.task}
                    onDone={(what) => { setNotice(`Task ${what}.`); thread.reload(); onChanged(); }} />
                ) : null}
              </div>
            </Section>
          ) : null}
          {t.task ? (
            <Section title="History" icon={<HistoryIcon size={15} aria-hidden="true" />}>
              <div className="card-box"><HistoryView board={board} id={rootId} /></div>
            </Section>
          ) : null}
          <Section title="Backlinks" icon={<LinkIcon size={15} aria-hidden="true" />}>
            <div className="card-box"><BacklinksView board={board} id={rootId} /></div>
          </Section>
          {t.links.length ? (
            <Section title="Links" icon={<LinkIcon size={15} aria-hidden="true" />} count={t.links.length}>
              <ul className="backlinks card-box">
                {t.links.map((l) => { const to = refHref(l.to, board); return <li key={l.id}>{l.kind ? <span className="muted small">{l.kind}</span> : null}{to ? <a className="mono" href={to}>{shortRef(l.to)}</a> : <span className="mono">{shortRef(l.to)}</span>}</li>; })}
              </ul>
            </Section>
          ) : null}
        </aside>
      </div>
    </>
  );
}
