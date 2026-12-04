// threadread.ts — one thread read, every page of it (contract 0.4.0, R-BOUND-3). A server splits a large thread into a
// first page (the root, its task and the first replies and links) and continuations read with `after=<next>`, which
// carry only `replies`, `links` and `next`. The thread screen follows `next` until it is absent and shows the thread
// once it is whole. The local profile never pages, so against `waystone ui` this is one request.
//
// The whole read, over all its pages, is held to 20 MiB, as client/lib/pull.mjs holds it. A read that stops early
// returns what it has with `cut` set, and the screen says so: it never drops later replies in silence.
import { ApiError } from './api';
import type { Thread } from './types';

export const THREAD_MAX_BYTES = 20 * 1024 * 1024;
export const MAX_THREAD_PAGES = 1000;

// too_large: the pages so far reached the byte cap. invalid: a later page was not a thread page. repeated: the server
// sent a page token it had sent before, so reading on would loop. too_many: the thread has more than MAX_THREAD_PAGES.
export type ThreadCut = 'too_large' | 'invalid' | 'repeated' | 'too_many';
export type ThreadRead = { thread: Thread; pages: number; cut: ThreadCut | null };
export type SizedGet = (path: string, signal?: AbortSignal) => Promise<{ data: unknown; bytes: number }>;

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isPage = (x: unknown): x is { replies: Thread['replies']; links: Thread['links']; next?: unknown } =>
  isObj(x) && Array.isArray(x.replies) && Array.isArray(x.links) && (x.next === undefined || typeof x.next === 'string');

export async function readThreadPages(path: string, get: SizedGet, opts: { signal?: AbortSignal; maxBytes?: number; restarted?: boolean } = {}): Promise<ThreadRead> {
  const maxBytes = opts.maxBytes ?? THREAD_MAX_BYTES;
  const first = await get(path, opts.signal);
  const d = first.data;
  if (!isObj(d) || !isObj(d.message) || !Array.isArray(d.replies) || (d.links !== undefined && !Array.isArray(d.links)) || (d.next !== undefined && typeof d.next !== 'string')) {
    throw new ApiError(0, 'invalid', 'the server sent a thread that could not be read', 'try again; if it repeats, the server has a fault');
  }
  const head = d as unknown as Thread & { next?: string };
  const { next: firstNext, ...rest } = head;
  const thread: Thread = { ...rest, replies: [...head.replies], links: [...(head.links ?? [])] };
  let total = first.bytes;
  let pages = 1;
  const seen = new Set<string>();
  let next = firstNext;
  const done = (cut: ThreadCut | null): ThreadRead => ({ thread, pages, cut });
  if (total > maxBytes) return done('too_large');
  while (next !== undefined) {
    if (seen.has(next)) return done('repeated');
    if (pages >= MAX_THREAD_PAGES) return done('too_many');
    seen.add(next);
    if (total >= maxBytes) return done('too_large');
    const sep = path.includes('?') ? '&' : '?';
    let page;
    try {
      page = await get(`${path}${sep}after=${encodeURIComponent(next)}`, opts.signal);
    } catch (e) {
      // A token the server no longer takes (400): read the thread again from its first page, once.
      if (e instanceof ApiError && e.status === 400 && !opts.restarted) return readThreadPages(path, get, { ...opts, restarted: true });
      throw e;
    }
    if (!isPage(page.data) || 'message' in page.data || 'task' in page.data) return done('invalid');
    total += page.bytes;
    if (total > maxBytes) return done('too_large');
    thread.replies.push(...page.data.replies);
    thread.links.push(...page.data.links);
    pages += 1;
    next = page.data.next as string | undefined;
  }
  return done(null);
}

export function cutNote(read: ThreadRead): string | null {
  if (!read.cut) return null;
  const count = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
  const shown = `${count(read.thread.replies.length, 'reply', 'replies')} and ${count(read.thread.links.length, 'link', 'links')}`;
  if (read.cut === 'too_large') {
    return `This thread is cut: it is over 20 MiB, so the page shows only its first ${read.pages} ${read.pages === 1 ? 'page' : 'pages'} (${shown}). Later replies and links are not shown.`;
  }
  if (read.cut === 'repeated') {
    return `This thread is cut: after page ${read.pages} the server sent a page token it had sent before, so reading on would repeat pages. The page shows ${shown}; later replies and links are not shown.`;
  }
  if (read.cut === 'too_many') {
    return `This thread is cut: it has more than ${MAX_THREAD_PAGES.toLocaleString('en-US')} pages, the most this page reads. The page shows ${shown} from the first ${read.pages.toLocaleString('en-US')}; later replies and links are not shown.`;
  }
  return `This thread is cut: the server sent a page that could not be read after page ${read.pages}, so the page shows ${shown}. Later replies and links are not shown.`;
}
