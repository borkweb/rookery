// Search (R-SEARCH-1 to R-SEARCH-3): exact, case-insensitive matches in message text, newest first, in pages. The server
// gives a token for the next page; the page keeps the tokens it has seen so it can go back.
import { ChevronLeft, ChevronRight, Search } from 'lucide-react';
import { useState } from 'react';
import { Actor, Empty, ErrorBanner, Loading } from '../components/ui';
import { ago, firstLine, fullTime } from '../format';
import { useApi } from '../hooks';
import { href } from '../router';
import type { Board, SearchPage } from '../types';

const PAGE = 25;

// The text around the first match, with the match marked.
function Snippet({ text, q }: { text: string; q: string }) {
  const at = text.toLowerCase().indexOf(q.toLowerCase());
  if (at < 0 || !q) return <span>{firstLine(text)}</span>;
  const from = Math.max(0, at - 60);
  const to = Math.min(text.length, at + q.length + 100);
  return (
    <span>
      {from > 0 ? '…' : ''}{text.slice(from, at).replace(/\s+/g, ' ')}
      <mark>{text.slice(at, at + q.length)}</mark>
      {text.slice(at + q.length, to).replace(/\s+/g, ' ')}{to < text.length ? '…' : ''}
    </span>
  );
}

export function SearchScreen({ q, board }: { q: string; board: string | null }) {
  // The page tokens seen for this query; a new query or board starts again at the first page, in the same render, so no
  // request ever sends a token with a query it was not issued for.
  const key = JSON.stringify([q, board]);
  const [stack, setStack] = useState<{ key: string; pages: (string | null)[] }>({ key, pages: [null] });
  const pages = stack.key === key ? stack.pages : [null];
  const setPages = (fn: (p: (string | null)[]) => (string | null)[]) => setStack({ key, pages: fn(pages) });
  const page = pages[pages.length - 1];
  const boards = useApi<{ boards: Board[] }>('/boards');
  const text = q.trim();
  const params = new URLSearchParams({ q: text, limit: String(PAGE) });
  if (board) params.set('boards', board);
  if (page) params.set('page', page);
  const res = useApi<SearchPage>(text ? `/search?${params}` : null);

  return (
    <>
      <div className="page-head">
        <h1>Search</h1>
        <p className="sub">Messages whose text holds <span className="mono">{text || '…'}</span>, ignoring case, newest first.</p>
      </div>
      <div className="filters">
        <div className="chips" aria-label="Boards">
          <a className={`chip-btn${board === null ? ' on' : ''}`} href={href.search(text)}>All boards</a>
          {(boards.data?.boards ?? []).map((b) => (
            <a key={b.name} className={`chip-btn mono${board === b.name ? ' on' : ''}`} href={href.search(text, b.name)}>{b.name}</a>
          ))}
        </div>
      </div>
      {!text ? <Empty icon={<Search size={22} aria-hidden="true" />}>Type in the search box above.</Empty>
        : res.error ? <ErrorBanner error={res.error} />
        : !res.data ? <Loading label="Searching" />
        : !res.data.hits.length ? <Empty icon={<Search size={22} aria-hidden="true" />}>{pages.length > 1 ? 'No more matches.' : <>No message holds <span className="mono">{text}</span>.</>}</Empty>
        : (
          <>
            <div className="grid search-grid" role="table" aria-label="Search results">
              <div className="grid-head" role="row">
                <div role="columnheader">Message</div>
                <div role="columnheader">By</div>
                <div role="columnheader" className="right">Posted</div>
              </div>
              <div className="group">
                {res.data.hits.map((h) => (
                  <a key={h.ref} role="row" className="row" href={href.thread(h.board, h.message.re ?? h.message.id)}>
                    <div role="cell" className="title-cell">
                      <span className="row-title wrap"><Snippet text={h.message.text} q={text} /></span>
                      <span className="row-meta"><span className="repo-pill">{h.board}</span><span className="mono">{h.message.channel}</span><span className="mono">{h.message.id}</span>{h.message.re ? <span>reply</span> : null}</span>
                    </div>
                    <div role="cell"><Actor actor={h.message.by} /></div>
                    <div role="cell" className="right muted small" title={fullTime(h.message.createdAt)}>{ago(h.message.createdAt)}</div>
                  </a>
                ))}
              </div>
            </div>
          </>
        )}
      {text && (pages.length > 1 || res.data?.next) ? (
        <nav className="pager" aria-label="Pages">
          <button type="button" className="btn" disabled={pages.length <= 1} onClick={() => setPages((p) => p.slice(0, -1))}><ChevronLeft size={14} aria-hidden="true" />Newer</button>
          <span className="mono muted small">page {pages.length}</span>
          <button type="button" className="btn" disabled={!res.data?.next} onClick={() => setPages((p) => [...p, res.data!.next])}>Older<ChevronRight size={14} aria-hidden="true" /></button>
        </nav>
      ) : null}
    </>
  );
}
