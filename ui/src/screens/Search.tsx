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

// A code point folded as the server folds it for search (simple case folding, one code point to one): lower case when
// that is a single code point, else the code point itself. So a match found here lines up with the original text.
const fold = (c: string): string => { const l = c.toLowerCase(); return Array.from(l).length === 1 ? l : c; };

// Where q first matches text, in code points, or null.
export function matchAt(text: string, q: string): { start: number; end: number } | null {
  const t = Array.from(text, fold);
  const n = Array.from(q, fold);
  if (!n.length) return null;
  outer: for (let i = 0; i + n.length <= t.length; i++) {
    for (let j = 0; j < n.length; j++) if (t[i + j] !== n[j]) continue outer;
    return { start: i, end: i + n.length };
  }
  return null;
}

// The text around the first match, with the match marked; the first line when the page cannot place the match.
export function Snippet({ text, q }: { text: string; q: string }) {
  const at = matchAt(text, q);
  if (!at) return <span>{firstLine(text)}</span>;
  const cps = Array.from(text);
  const from = Math.max(0, at.start - 60);
  const to = Math.min(cps.length, at.end + 100);
  const part = (a: number, b: number) => cps.slice(a, b).join('').replace(/\s+/g, ' ');
  return (
    <span>
      {from > 0 ? '…' : ''}{part(from, at.start)}
      <mark>{cps.slice(at.start, at.end).join('')}</mark>
      {part(at.end, to)}{to < cps.length ? '…' : ''}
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
            <div className="grid search-grid" role="region" aria-label="Search results">
              <div className="grid-head" aria-hidden="true">
                <div>Message</div>
                <div>By</div>
                <div className="right">Posted</div>
              </div>
              <div className="group">
                {res.data.hits.map((h) => (
                  <a key={h.ref} className="row" href={href.thread(h.board, h.message.re ?? h.message.id)}>
                    <div className="title-cell">
                      <span className="row-title wrap"><Snippet text={h.message.text} q={text} /></span>
                      <span className="row-meta"><span className="repo-pill">{h.board}</span><span className="mono">{h.message.channel}</span><span className="mono">{h.message.id}</span>{h.message.re ? <span>reply</span> : null}</span>
                    </div>
                    <div><Actor actor={h.message.by} /></div>
                    <div className="right muted small" title={fullTime(h.message.createdAt)}>{ago(h.message.createdAt)}</div>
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
