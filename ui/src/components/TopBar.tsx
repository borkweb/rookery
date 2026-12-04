// The sticky top bar: the brand on the left; search, the inbox, refresh and the theme toggle on the right.
import { BarChart3, Inbox, LayoutGrid, Moon, RefreshCw, Search, Sun } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import { href, type Route } from '../router';
import type { Theme } from '../theme';

type Props = { route: Route; theme: Theme; onToggleTheme: () => void; onRefresh: () => void; busy: boolean; locked: boolean };

export function TopBar({ route, theme, onToggleTheme, onRefresh, busy, locked }: Props) {
  const routeQ = route.name === 'search' ? route.q : '';
  const [q, setQ] = useState(routeQ);
  useEffect(() => setQ(routeQ), [routeQ]);
  const board = route.name === 'board' || route.name === 'thread' || route.name === 'graph' || route.name === 'reports' ? route.board : null;
  // A search from a board or a thread searches that board; the search page's "All boards" widens it.
  const scope = route.name === 'search' ? route.board : board;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const text = q.trim();
    if (text) window.location.hash = href.search(text, scope);
  };
  return (
    <header className="topbar">
      <a className="brand" href={href.boards()} aria-label="waystone: all boards">
        <span className="brand-mark">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M5 21h14" />
            <path d="M7.5 21V9.5L12 3l4.5 6.5V21" />
            <path d="m12 10 2 2.5-2 2.5-2-2.5 2-2.5Z" />
          </svg>
        </span>
        <span className="brand-text">
          <span className="brand-title">waystone</span>
          <span className="brand-sub">{board ? <>board <span className="mono">{board}</span></> : 'local boards'}</span>
        </span>
      </a>
      {locked ? null : (
        <div className="controls">
          <form className="search" role="search" onSubmit={submit}>
            <Search size={15} aria-hidden="true" />
            <input type="search" name="q" value={q} onChange={(e) => setQ(e.target.value)} placeholder={scope ? `Search ${scope}` : 'Search messages'} aria-label={scope ? `Search the messages of ${scope}` : 'Search messages'} maxLength={200} autoComplete="off" />
          </form>
          <nav className="seg" aria-label="Views">
            <a href={href.boards()} aria-current={route.name === 'boards' ? 'page' : undefined}><LayoutGrid size={14} aria-hidden="true" />Boards</a>
            <a href={href.inbox()} aria-current={route.name === 'inbox' ? 'page' : undefined}><Inbox size={14} aria-hidden="true" />Inbox</a>
            <a href={href.reports(board)} aria-current={route.name === 'reports' ? 'page' : undefined}><BarChart3 size={14} aria-hidden="true" />Reports</a>
          </nav>
          <button type="button" className={`icon-btn${busy ? ' busy' : ''}`} onClick={onRefresh} title="Refresh" aria-label="Refresh">
            <RefreshCw size={16} aria-hidden="true" />
          </button>
          <button type="button" className="icon-btn" onClick={onToggleTheme} title={theme === 'dark' ? 'Switch to the light theme' : 'Switch to the dark theme'} aria-label="Toggle the theme">
            {theme === 'dark' ? <Sun size={16} aria-hidden="true" /> : <Moon size={16} aria-hidden="true" />}
          </button>
        </div>
      )}
    </header>
  );
}
