// One board: its counts, what waits on the person, and its tasks, threads or cards, filtered by repo and channel.
import { BarChart3, CircleCheck, CircleDot, Clock, FileText, FolderGit2, Hand, Inbox, ListTodo, MessagesSquare, OctagonAlert, StickyNote, TriangleAlert, XCircle } from 'lucide-react';
import type { ReactNode } from 'react';
import { useMemo } from 'react';
import { seg } from '../api';
import { InboxList } from '../components/InboxList';
import { resolvableItem } from '../components/Resolve';
import { Actor, CardPill, Empty, ErrorBanner, Loading, Section, StatePill } from '../components/ui';
import { ago, firstLine, fullTime } from '../format';
import { useApi } from '../hooks';
import { useThreadPages } from '../pages';
import { permsOf, useRefusedWrites } from '../perm';
import { href, type Route } from '../router';
import type { Board, Channel, Counts, InboxItem, RepoCount, TaskItem, TaskState, ThreadSummary } from '../types';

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
  const rq = route.repo ? `?repo=${seg(route.repo)}` : '';
  const board = useApi<Board>(`/boards/${b}`);
  const repos = useApi<{ repos: RepoCount[] }>(board.data ? `/boards/${b}/repos` : null);
  const counts = useApi<Counts>(board.data ? `/boards/${b}/counts${rq}` : null);
  const channels = useApi<{ channels: Channel[] }>(board.data ? `/boards/${b}/channels${rq}` : null);
  const inbox = useApi<{ items: InboxItem[] }>(board.data ? `/inbox?boards=${b}${route.repo ? `&repo=${seg(route.repo)}` : ''}` : null);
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
  const link = (o: { repo?: string | null; channel?: string | null; view?: string | null; state?: string | null }) =>
    href.board(route.board, { repo: route.repo, channel: route.channel, view: route.view, state: route.state, ...o });
  const repoList = repos.data?.repos ?? [];
  const nextChannelForRepo = route.channel?.endsWith('/') ? route.channel : null;

  return (
    <>
      <div className="page-head page-head-row">
        <div>
          <h1>
            {route.repo ? (
              <><a className="crumb-board" href={link({ repo: null, channel: nextChannelForRepo })}>{board.data.title}</a><span className="crumb-sep">/</span>{route.repo}</>
            ) : board.data.title}
          </h1>
          <p className="sub mono">{board.data.ref}{route.repo ? ` · repo:${route.repo}` : ''}</p>
        </div>
        {repoList.length > 0 || route.repo ? (
          <div className="repo-switcher" role="group" aria-label="Repository filter">
            <FolderGit2 size={14} aria-hidden="true" className="muted" />
            <select
              aria-label="Filter by repository"
              className="graph-select mono repo-select"
              value={route.repo ?? ''}
              onChange={(e) => {
                const val = e.target.value || null;
                window.location.hash = link({ repo: val, channel: nextChannelForRepo });
              }}
            >
              <option value="">All repos ({repoList.length})</option>
              {repoList.map((r) => (
                <option key={r.repo} value={r.repo}>{r.repo} ({r.count})</option>
              ))}
            </select>
            {route.repo ? (
              <>
                <a className="chip-btn on mono" href={link({ repo: null, channel: nextChannelForRepo })} title="Show every repository">{route.repo} ×</a>
                <a className="chip-btn" href={href.reports(route.board, route.repo)} title={`Time reports for ${route.repo}`}>
                  <BarChart3 size={12} aria-hidden="true" />Reports
                </a>
              </>
            ) : null}
          </div>
        ) : null}
      </div>

      <section className="tiles tiles-8" aria-label="Counts">
        {TILES.map((t) => {
          const on = route.view === 'tasks' && route.state === t.key;
          return (
            <a key={t.key} className={`tile ${t.tone}`} aria-current={on ? 'true' : undefined} href={link({ view: 'tasks', state: on ? null : t.key })} title={on ? 'Show every task' : `Show the ${t.label.toLowerCase()} tasks`}>
              <span className="t-label"><i>{t.icon}</i>{t.label}</span>
              <span className="t-value">{counts.data ? counts.data.tasks[t.key] : '–'}</span>
            </a>
          );
        })}
        <a className="tile you" href={link({ view: 'cards', state: openCards ? null : 'open' })} aria-current={openCards ? 'true' : undefined} title={openCards ? 'Show every card' : 'Show what waits on you: the open cards'}>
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
        <nav className="seg" aria-label="Show">
          {(['tasks', 'threads', 'cards'] as const).map((v) => (
            <a key={v} aria-current={route.view === v ? 'page' : undefined} href={link({ view: v, state: v === 'tasks' ? route.state : null })}>
              {v === 'tasks' ? <ListTodo size={13} aria-hidden="true" /> : v === 'threads' ? <MessagesSquare size={13} aria-hidden="true" /> : <FileText size={13} aria-hidden="true" />}
              {v}
            </a>
          ))}
        </nav>
        <ChannelPicker channels={channels.data?.channels ?? []} active={route.channel} link={link} />
        {route.view === 'tasks' && route.state ? (
          <a className="chip-btn on" href={link({ state: null })} title="Show every state">state: {route.state === 'completed' ? 'done' : route.state} ×</a>
        ) : null}
        {route.view === 'cards' ? (
          <a className={`chip-btn${openCards ? ' on' : ''}`} href={link({ state: openCards ? null : 'open' })} title={openCards ? 'Show every card' : 'Show only what waits on you'}>open only{openCards ? ' ×' : ''}</a>
        ) : null}
      </section>
      {channels.error ? <ErrorBanner error={channels.error} /> : null}

      {route.view === 'tasks' ? <TaskList board={route.board} repo={route.repo} channel={route.channel} state={route.state} /> : (
        <ThreadList key={`${route.board}|${route.repo ?? ''}|${route.channel ?? ''}|${route.view}|${openCards}`} board={route.board} repo={route.repo} channel={route.channel}
          cards={route.view === 'cards'} open={openCards} channels={channels.data?.channels ?? null} />
      )}
    </>
  );
}

export function groupChannels(channels: Channel[]) {
  const map = new Map<string, { prefix: string; count: number; items: Channel[] }>();
  for (const c of channels) {
    const slash = c.channel.indexOf('/');
    const prefix = slash > 0 ? c.channel.slice(0, slash + 1) : c.channel;
    let g = map.get(prefix);
    if (!g) { g = { prefix, count: 0, items: [] }; map.set(prefix, g); }
    g.count += c.count;
    g.items.push(c);
  }
  return [...map.values()].sort((a, b) => a.prefix.localeCompare(b.prefix));
}

function ChannelPicker({ channels, active, link }: {
  channels: Channel[];
  active: string | null;
  link: (o: { channel?: string | null; view?: string | null; state?: string | null }) => string;
}) {
  const groups = useMemo(() => groupChannels(channels), [channels]);
  const activePrefix = useMemo(() => {
    if (!active) return null;
    const slash = active.indexOf('/');
    return slash > 0 ? active.slice(0, slash + 1) : active;
  }, [active]);
  const subChannels = useMemo(() => {
    if (!activePrefix) return channels;
    return groups.find((g) => g.prefix === activePrefix)?.items ?? [];
  }, [channels, groups, activePrefix]);
  const exactActive = active && !active.endsWith('/') && subChannels.some((c) => c.channel === active) ? active : '';

  return (
    <div className="channel-bar" role="group" aria-label="Channels">
      <div className="chips">
        <a className={`chip-btn${active === null ? ' on' : ''}`} aria-current={active === null ? 'true' : undefined} href={link({ channel: null })}>All</a>
        {groups.map((g) => {
          const isGroup = g.prefix.endsWith('/');
          const on = activePrefix === g.prefix;
          const target = isGroup ? g.prefix : g.items[0].channel;
          return (
            <a
              key={g.prefix}
              className={`chip-btn mono${on ? ' on' : ''}`}
              aria-current={on ? 'true' : undefined}
              href={link({ channel: on && active === target ? null : target })}
            >
              {g.prefix}<span className="count">{g.count}</span>
            </a>
          );
        })}
      </div>
      {subChannels.length > 1 ? (
        <select
          aria-label="Filter by channel"
          className="graph-select mono channel-select"
          value={exactActive}
          onChange={(e) => {
            const val = e.target.value;
            window.location.hash = link({ channel: val || activePrefix });
          }}
        >
          <option value="">{activePrefix ? `All ${activePrefix} (${subChannels.length})` : `Jump to channel (${subChannels.length})…`}</option>
          {subChannels.map((c) => (
            <option key={c.channel} value={c.channel}>{c.channel} ({c.count})</option>
          ))}
        </select>
      ) : null}
      {exactActive ? (
        <a className="chip-btn mono on" href={link({ channel: activePrefix && activePrefix.endsWith('/') ? activePrefix : null })} title="Clear channel filter">
          {exactActive} ×
        </a>
      ) : null}
    </div>
  );
}

function TaskList({ board, repo, channel, state }: { board: string; repo: string | null; channel: string | null; state: string | null }) {
  const q = new URLSearchParams({ limit: String(TASK_LIMIT) });
  if (repo) q.set('repo', repo);
  if (channel) q.set('channel', channel);
  if (state) q.set('state', state);
  const tasks = useApi<{ tasks: TaskItem[]; more: boolean }>(`/boards/${seg(board)}/tasks?${q}`);
  if (tasks.error) return <ErrorBanner error={tasks.error} />;
  if (!tasks.data) return <Loading label="Loading the tasks" />;
  if (!tasks.data.tasks.length) {
    return <Empty icon={<ListTodo size={22} aria-hidden="true" />}>No {state ? `${state === 'completed' ? 'done' : state} ` : ''}tasks{repo ? <> for <span className="mono">{repo}</span></> : ''}{channel ? <> in <span className="mono">{channel}</span></> : ''}.</Empty>;
  }
  return (
    <div className="grid tasks-grid" role="region" aria-label="Tasks">
      <div className="grid-head" aria-hidden="true">
        <div>Task</div>
        <div>State</div>
        <div>Claim</div>
        <div>For</div>
        <div className="right">Created</div>
      </div>
      <div className="group">
        {tasks.data.tasks.map(({ message: m, task: t }) => (
          <a key={m.id} className={`row st-row-${t.state}`} href={href.thread(board, m.id)}>
            <div className="title-cell">
              <span className="row-title">{firstLine(m.text) || <span className="muted">(no text)</span>}</span>
              <span className="row-meta">
                {!repo && m.labels.repo ? <span className="repo-tag mono">{m.labels.repo}</span> : null}
                <span className="repo-pill">{m.channel}</span>
                <span className="mono">{m.id}</span>
                {t.needs.length ? <span>needs {t.needs.length}</span> : null}
              </span>
            </div>
            <div><StatePill state={t.state} /></div>
            <div className="claim-cell">{t.claim ? <><Actor actor={t.claim.by} /><span className="muted small">until {ago(t.claim.until)}</span></> : <span className="muted">·</span>}</div>
            <div>{t.for ? <Actor actor={t.for} /> : <span className="muted">anyone</span>}</div>
            <div className="right muted small" title={fullTime(m.createdAt)}>{ago(m.createdAt)}</div>
          </a>
        ))}
      </div>
      {tasks.data.more ? <p className="more-note">Showing the first {TASK_LIMIT} tasks. Pick a repo, channel or state to narrow the list.</p> : null}
    </div>
  );
}

// Threads, or cards, newest first, with "Older" for the rest. Cards are asked of the server by label: every handoff card,
// or with `open`, every root that waits on the person (waystone.inbox=open), the set the "Open cards" tile counts.
function ThreadList({ board, repo, channel, cards, open, channels }: { board: string; repo: string | null; channel: string | null; cards: boolean; open: boolean; channels: Channel[] | null }) {
  const list = channel ? [channel] : channels ? channels.slice(0, MAX_CHANNELS).map((c) => c.channel) : null;
  const labels = [
    ...(!cards ? [] : open ? ['waystone.inbox=open'] : ['waystone.card=handoff']),
    ...(repo ? [`repo=${repo}`] : []),
  ];
  const pages = useThreadPages(board, list, labels);
  if (pages.error && !pages.threads.length) return <ErrorBanner error={pages.error} />;
  if (!pages.ready) return <Loading label={cards ? 'Loading the cards' : 'Loading the threads'} />;
  const when = (t: ThreadSummary) => t.lastReplyAt ?? t.message.createdAt;
  const threads = pages.threads;
  const noun = cards ? (open ? 'open cards' : 'cards') : 'threads';
  if (!threads.length) {
    return <Empty icon={cards ? <FileText size={22} aria-hidden="true" /> : <MessagesSquare size={22} aria-hidden="true" />}>No {noun}{repo ? <> for <span className="mono">{repo}</span></> : ''}{channel ? <> in <span className="mono">{channel}</span></> : repo ? '' : ' on this board'}.</Empty>;
  }
  return (
    <div className="grid threads-grid" role="region" aria-label={cards ? 'Cards' : 'Threads'}>
      <div className="grid-head" aria-hidden="true">
        <div>{cards ? 'Card' : 'Thread'}</div>
        <div>Kind</div>
        <div>By</div>
        <div className="right">Replies</div>
        <div className="right">Active</div>
      </div>
      <div className="group">
        {threads.map((t) => {
          const m = t.message;
          const card = m.labels['waystone.card'];
          const open = m.labels['waystone.inbox'] === 'open';
          return (
            <a key={m.id} className={`row${open ? ' needs-you' : ''}`} href={href.thread(board, m.id)}>
              <div className="title-cell">
                <span className="row-title">{firstLine(m.text) || <span className="muted">(no text)</span>}</span>
                <span className="row-meta">
                  {!repo && m.labels.repo ? <span className="repo-tag mono">{m.labels.repo}</span> : null}
                  <span className="repo-pill">{m.channel}</span>
                  <span className="mono">{m.id}</span>
                  {open ? <span className="you-tag">needs you</span> : null}
                </span>
              </div>
              <div>{t.task ? <StatePill state={t.task.state} /> : card ? <CardPill status={m.labels['waystone.status']} /> : <span className="pill plain">message</span>}</div>
              <div><Actor actor={m.by} /></div>
              <div className="right num">{t.replyCount}</div>
              <div className="right muted small" title={fullTime(when(t))}>{ago(when(t))}</div>
            </a>
          );
        })}
      </div>
      {pages.error ? <ErrorBanner error={pages.error} /> : null}
      {pages.more ? (
        <div className="pager">
          <button type="button" className="btn" onClick={() => void pages.older()} disabled={pages.loading}>Older {noun}</button>
        </div>
      ) : <p className="more-note">That is every {cards ? (open ? 'open card' : 'card') : 'thread'}{repo ? ` for ${repo}` : ''}{channel ? ' in this channel' : ''}, newest first.</p>}
      {!channel && channels && channels.length > MAX_CHANNELS ? <p className="more-note">Showing the first {MAX_CHANNELS} channels. Pick a repo or channel to see the rest.</p> : null}
    </div>
  );
}
