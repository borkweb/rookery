// The board list, with each board's task and card counts (R-VIEW-1).
import { CircleCheck, CircleDot, Hand, Inbox, LayoutGrid, OctagonAlert, TriangleAlert } from 'lucide-react';
import { seg } from '../api';
import { Empty, ErrorBanner, Loading } from '../components/ui';
import { useApi, useApiAll } from '../hooks';
import { href } from '../router';
import type { Board, Counts, InboxItem, TaskState } from '../types';

const COLS: { key: TaskState; label: string }[] = [
  { key: 'ready', label: 'Ready' }, { key: 'claimed', label: 'Claimed' }, { key: 'waiting', label: 'Waiting' }, { key: 'blocked', label: 'Blocked' },
  { key: 'completed', label: 'Done' }, { key: 'failed', label: 'Failed' }, { key: 'canceled', label: 'Canceled' },
];

export function BoardsScreen() {
  const boards = useApi<{ boards: Board[] }>('/boards');
  const names = boards.data?.boards.map((b) => b.name) ?? null;
  const counts = useApiAll<Counts>(names ? names.map((n) => `/boards/${seg(n)}/counts`) : null);
  const inbox = useApi<{ items: InboxItem[] }>('/inbox');

  if (boards.error) return <ErrorBanner error={boards.error} />;
  if (!boards.data) return <Loading label="Loading the boards" />;
  if (!boards.data.boards.length) return <Empty icon={<LayoutGrid size={22} aria-hidden="true" />}>No boards yet. The first rookery command creates <span className="mono">general</span>.</Empty>;

  const byName = new Map((counts.data ?? []).map((c) => [c.board, c]));
  const total = (k: TaskState) => (counts.data ?? []).reduce((n, c) => n + c.tasks[k], 0);
  const waitingOnYou = inbox.data?.items.length;

  return (
    <>
      <div className="page-head">
        <h1>Boards</h1>
        <p className="sub">{boards.data.boards.length} board{boards.data.boards.length === 1 ? '' : 's'} in this rookery home</p>
      </div>
      <section className="tiles" aria-label="Totals">
        <a className="tile you" href={href.inbox()}>
          <span className="t-label"><i><Inbox size={12} aria-hidden="true" /></i>Needs you</span>
          <span className="t-value">{waitingOnYou ?? '–'}</span>
        </a>
        <div className="tile accent"><span className="t-label"><i><CircleDot size={12} aria-hidden="true" /></i>Ready</span><span className="t-value">{counts.data ? total('ready') : '–'}</span></div>
        <div className="tile bot"><span className="t-label"><i><Hand size={12} aria-hidden="true" /></i>Claimed</span><span className="t-value">{counts.data ? total('claimed') : '–'}</span></div>
        <div className="tile warn"><span className="t-label"><i><TriangleAlert size={12} aria-hidden="true" /></i>Blocked</span><span className="t-value">{counts.data ? total('blocked') : '–'}</span></div>
        <div className="tile bad"><span className="t-label"><i><OctagonAlert size={12} aria-hidden="true" /></i>Failed</span><span className="t-value">{counts.data ? total('failed') : '–'}</span></div>
        <div className="tile ok"><span className="t-label"><i><CircleCheck size={12} aria-hidden="true" /></i>Done</span><span className="t-value">{counts.data ? total('completed') : '–'}</span></div>
      </section>
      {counts.error ? <ErrorBanner error={counts.error} /> : null}
      <div className="grid boards-grid" role="table" aria-label="Boards">
        <div className="grid-head" role="row">
          <div role="columnheader">Board</div>
          <div role="columnheader" className="right">Open cards</div>
          {COLS.map((c) => <div role="columnheader" className="right" key={c.key}>{c.label}</div>)}
        </div>
        <div className="group">
          {boards.data.boards.map((b) => {
            const c = byName.get(b.name);
            return (
              <a className="row" role="row" key={b.name} href={href.board(b.name)}>
                <div role="cell" className="title-cell">
                  <span className="row-title">{b.title}</span>
                  <span className="row-meta mono">{b.ref}</span>
                </div>
                <div role="cell" className={`right num${c?.cards.open ? ' you-num' : ''}`}>{c ? c.cards.open : '·'}</div>
                {COLS.map((col) => <div role="cell" key={col.key} className={`right num${c?.tasks[col.key] ? ` n-${col.key}` : ' zero'}`}>{c ? c.tasks[col.key] : '·'}</div>)}
              </a>
            );
          })}
        </div>
      </div>
    </>
  );
}
