// One board: its counts, what waits on the person, and its tasks, threads or cards, filtered by channel.
import { CircleCheck, CircleDot, Clock, FileText, Hand, Inbox, ListTodo, MessagesSquare, OctagonAlert, StickyNote, TriangleAlert, XCircle } from 'lucide-react';
import type { ReactNode } from 'react';
import { seg } from '../api';
import { InboxList } from '../components/InboxList';
import { resolvableItem } from '../components/Resolve';
import { Actor, CardPill, Empty, ErrorBanner, Loading, Section, StatePill } from '../components/ui';
import { ago, firstLine, fullTime } from '../format';
import { useApi } from '../hooks';
import { useThreadPages } from '../pages';
import { permsOf, useRefusedWrites } from '../perm';
import { href, type Route } from '../router';
import type { Board, Channel, Counts, InboxItem, TaskItem, TaskState, ThreadSummary } from '../types';

type BoardRoute = Extract<Route, { name: 'board' }>;

const TILES: { key: TaskState; label: string; tone: string; icon: ReactNode }[] = [
  { key: 'ready', label: 'Ready', tone: 'accent', icon: <CircleDot size={12} aria-hidden="true" /> },
  { key: 'claimed', label: 'Claimed', tone: 'bot', icon: <Hand size={12} aria-hidden="true" /> },
  { key: 'waiting', label: 'Waiting', tone: 'all', icon: <Clock size={12} aria-hidden="true" /> },
  { key: 'blocked', label: 'Blocked', tone: 'warn', icon: <TriangleAlert size={12} aria-hidden="true" /> },
  { key: 'completed', label: 'Done', tone: 'ok', icon: <CircleCheck size={12} aria-hidden="true" /> },
  { key: 'failed', label: 'Failed', tone: 'bad', icon: <OctagonAlert size={12} aria-hidden="true" /> },
  { key: 'canceled', label: 'Canceled', tone: 'all', icon: <XCircle size={12} aria-hidden="true" /> },
];
const TASK_LIMIT = 200;
const MAX_CHANNELS = 40;

export function BoardScreen({ route }: { route: BoardRoute }) {
  const b = seg(route.board);
  const board = useApi<Board>(`/boards/${b}`);
  const counts = useApi<Counts>(board.data ? `/boards/${b}/counts` : null);
  const channels = useApi<{ channels: Channel[] }>(board.data ? `/boards/${b}/channels` : null);
  const inbox = useApi<{ items: InboxItem[] }>(board.data ? `/inbox?boards=${b}` : null);
  const refused = useRefusedWrites();

  if (board.error) {
    return (
      <ErrorBanner error={board.error}>
        <div className="hint"><a href={href.boards()}>Show every board</a></div>
      </ErrorBanner>
    );
  }
  if (!board.data) return <Loading label="Loading the board" />;

  const openCards = route.view === 'cards' && route.state === 'open';
  const link = (o: { channel?: string | null; view?: string | null; state?: string | null }) =>
    href.board(route.board, { channel: route.channel, view: route.view, state: route.state, ...o });

  return (
    <>
      <div className="page-head">
        <h1>{board.data.title}</h1>
        <p className="sub mono">{board.data.ref}</p>
      </div>

      <section className="tiles tiles-8" aria-label="Counts">
        {TILES.map((t) => {
          const on = route.view === 'tasks' && route.state === t.key;
          return (
            <a key={t.key} className={`tile ${t.tone}`} aria-pressed={on} href={link({ view: 'tasks', state: on ? null : t.key })} title={on ? 'Show every task' : `Show the ${t.label.toLowerCase()} tasks`}>
              <span className="t-label"><i>{t.icon}</i>{t.label}</span>
              <span className="t-value">{counts.data ? counts.data.tasks[t.key] : '–'}</span>
            </a>
          );
        })}
        <a className="tile you" href={link({ view: 'cards', state: openCards ? null : 'open' })} aria-pressed={openCards} title={openCards ? 'Show every card' : 'Show what waits on you: the open cards'}>
          <span className="t-label"><i><StickyNote size={12} aria-hidden="true" /></i>Open cards</span>
          <span className="t-value">{counts.data ? counts.data.cards.open : '–'}</span>
        </a>
      </section>
      {counts.error ? <ErrorBanner error={counts.error} /> : null}

      {inbox.data?.items.length ? (
        <Section title="Needs you" icon={<Inbox size={15} aria-hidden="true" />} count={inbox.data.items.length}>
          <InboxList items={inbox.data.items} showBoard={false} canResolve={(i) => resolvableItem(i) && permsOf(board.data, refused).resolve} />
        </Section>
      ) : null}
      {inbox.error ? <ErrorBanner error={inbox.error} /> : null}

      <section className="filters" aria-label="Filters">
        <div className="seg" role="radiogroup" aria-label="Show">
          {(['tasks', 'threads', 'cards'] as const).map((v) => (
            <a key={v} role="radio" aria-checked={route.view === v} href={link({ view: v, state: v === 'tasks' ? route.state : null })}>
              {v === 'tasks' ? <ListTodo size={13} aria-hidden="true" /> : v === 'threads' ? <MessagesSquare size={13} aria-hidden="true" /> : <FileText size={13} aria-hidden="true" />}
              {v}
            </a>
          ))}
        </div>
        <div className="chips" aria-label="Channels">
          <a className={`chip-btn${route.channel === null ? ' on' : ''}`} href={link({ channel: null })}>All channels</a>
          {(channels.data?.channels ?? []).map((c) => (
            <a key={c.channel} className={`chip-btn mono${route.channel === c.channel ? ' on' : ''}`} href={link({ channel: route.channel === c.channel ? null : c.channel })}>
              {c.channel}<span className="count">{c.count}</span>
            </a>
          ))}
        </div>
        {route.view === 'tasks' && route.state ? (
          <a className="chip-btn on" href={link({ state: null })} title="Show every state">state: {route.state === 'completed' ? 'done' : route.state} ×</a>
        ) : null}
        {route.view === 'cards' ? (
          <a className={`chip-btn${openCards ? ' on' : ''}`} href={link({ state: openCards ? null : 'open' })} title={openCards ? 'Show every card' : 'Show only what waits on you'}>open only{openCards ? ' ×' : ''}</a>
        ) : null}
      </section>
      {channels.error ? <ErrorBanner error={channels.error} /> : null}

      {route.view === 'tasks' ? <TaskList board={route.board} channel={route.channel} state={route.state} /> : (
        <ThreadList key={`${route.board}|${route.channel ?? ''}|${route.view}|${openCards}`} board={route.board} channel={route.channel}
          cards={route.view === 'cards'} open={openCards} channels={channels.data?.channels ?? null} />
      )}
    </>
  );
}

function TaskList({ board, channel, state }: { board: string; channel: string | null; state: string | null }) {
  const q = new URLSearchParams({ limit: String(TASK_LIMIT) });
  if (channel) q.set('channel', channel);
  if (state) q.set('state', state);
  const tasks = useApi<{ tasks: TaskItem[]; more: boolean }>(`/boards/${seg(board)}/tasks?${q}`);
  if (tasks.error) return <ErrorBanner error={tasks.error} />;
  if (!tasks.data) return <Loading label="Loading the tasks" />;
  if (!tasks.data.tasks.length) {
    return <Empty icon={<ListTodo size={22} aria-hidden="true" />}>No {state ? `${state === 'completed' ? 'done' : state} ` : ''}tasks{channel ? <> in <span className="mono">{channel}</span></> : ''}.</Empty>;
  }
  return (
    <div className="grid tasks-grid" role="table" aria-label="Tasks">
      <div className="grid-head" role="row">
        <div role="columnheader">Task</div>
        <div role="columnheader">State</div>
        <div role="columnheader">Claim</div>
        <div role="columnheader">For</div>
        <div role="columnheader" className="right">Created</div>
      </div>
      <div className="group">
        {tasks.data.tasks.map(({ message: m, task: t }) => (
          <a key={m.id} role="row" className={`row st-row-${t.state}`} href={href.thread(board, m.id)}>
            <div role="cell" className="title-cell">
              <span className="row-title">{firstLine(m.text) || <span className="muted">(no text)</span>}</span>
              <span className="row-meta"><span className="repo-pill">{m.channel}</span><span className="mono">{m.id}</span>{t.needs.length ? <span>needs {t.needs.length}</span> : null}</span>
            </div>
            <div role="cell"><StatePill state={t.state} /></div>
            <div role="cell" className="claim-cell">{t.claim ? <><Actor actor={t.claim.by} /><span className="muted small">until {ago(t.claim.until)}</span></> : <span className="muted">·</span>}</div>
            <div role="cell">{t.for ? <Actor actor={t.for} /> : <span className="muted">anyone</span>}</div>
            <div role="cell" className="right muted small" title={fullTime(m.createdAt)}>{ago(m.createdAt)}</div>
          </a>
        ))}
      </div>
      {tasks.data.more ? <p className="more-note">Showing the first {TASK_LIMIT} tasks. Pick a channel or a state to narrow the list.</p> : null}
    </div>
  );
}

// Threads, or cards, newest first, with "Older" for the rest. Cards are asked of the server by label: every handoff card,
// or with `open`, every root that waits on the person (rookery.inbox=open), the set the "Open cards" tile counts.
function ThreadList({ board, channel, cards, open, channels }: { board: string; channel: string | null; cards: boolean; open: boolean; channels: Channel[] | null }) {
  const list = channel ? [channel] : channels ? channels.slice(0, MAX_CHANNELS).map((c) => c.channel) : null;
  const labels = !cards ? [] : open ? ['rookery.inbox=open'] : ['rookery.card=handoff'];
  const pages = useThreadPages(board, list, labels);
  if (pages.error && !pages.threads.length) return <ErrorBanner error={pages.error} />;
  if (!pages.ready) return <Loading label={cards ? 'Loading the cards' : 'Loading the threads'} />;
  const when = (t: ThreadSummary) => t.lastReplyAt ?? t.message.createdAt;
  const threads = pages.threads;
  const noun = cards ? (open ? 'open cards' : 'cards') : 'threads';
  if (!threads.length) {
    return <Empty icon={cards ? <FileText size={22} aria-hidden="true" /> : <MessagesSquare size={22} aria-hidden="true" />}>No {noun}{channel ? <> in <span className="mono">{channel}</span></> : ' on this board'}.</Empty>;
  }
  return (
    <div className="grid threads-grid" role="table" aria-label={cards ? 'Cards' : 'Threads'}>
      <div className="grid-head" role="row">
        <div role="columnheader">{cards ? 'Card' : 'Thread'}</div>
        <div role="columnheader">Kind</div>
        <div role="columnheader">By</div>
        <div role="columnheader" className="right">Replies</div>
        <div role="columnheader" className="right">Active</div>
      </div>
      <div className="group">
        {threads.map((t) => {
          const m = t.message;
          const card = m.labels['rookery.card'];
          const open = m.labels['rookery.inbox'] === 'open';
          return (
            <a key={m.id} role="row" className={`row${open ? ' needs-you' : ''}`} href={href.thread(board, m.id)}>
              <div role="cell" className="title-cell">
                <span className="row-title">{firstLine(m.text) || <span className="muted">(no text)</span>}</span>
                <span className="row-meta"><span className="repo-pill">{m.channel}</span><span className="mono">{m.id}</span>{open ? <span className="you-tag">needs you</span> : null}</span>
              </div>
              <div role="cell">{t.task ? <StatePill state={t.task.state} /> : card ? <CardPill status={m.labels['rookery.status']} /> : <span className="pill plain">message</span>}</div>
              <div role="cell"><Actor actor={m.by} /></div>
              <div role="cell" className="right num">{t.replyCount}</div>
              <div role="cell" className="right muted small" title={fullTime(when(t))}>{ago(when(t))}</div>
            </a>
          );
        })}
      </div>
      {pages.error ? <ErrorBanner error={pages.error} /> : null}
      {pages.more ? (
        <div className="pager">
          <button type="button" className="btn" onClick={() => void pages.older()} disabled={pages.loading}>Older {noun}</button>
        </div>
      ) : <p className="more-note">That is every {cards ? (open ? 'open card' : 'card') : 'thread'}{channel ? ' in this channel' : ''}, newest first.</p>}
      {!channel && channels && channels.length > MAX_CHANNELS ? <p className="more-note">Showing the first {MAX_CHANNELS} channels. Pick a channel to see the rest.</p> : null}
    </div>
  );
}
