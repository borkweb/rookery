// The inbox: what waits on the person across every board, oldest first. An item on a board whose permissions allow it can
// be answered or dismissed here.
import { Inbox } from 'lucide-react';
import { InboxList } from '../components/InboxList';
import { resolvableItem } from '../components/Resolve';
import { Empty, ErrorBanner, Loading } from '../components/ui';
import { useApi } from '../hooks';
import { permsOf, useRefusedWrites } from '../perm';
import type { Board, InboxItem } from '../types';

export function InboxScreen() {
  const inbox = useApi<{ items: InboxItem[] }>('/inbox');
  const boards = useApi<{ boards: Board[] }>('/boards');
  const refused = useRefusedWrites();
  const canResolve = (i: InboxItem) => resolvableItem(i) && permsOf(boards.data?.boards.find((b) => b.name === i.board), refused).resolve;
  return (
    <>
      <div className="page-head">
        <h1>Inbox</h1>
        <p className="sub">What waits on you, on every board, oldest first.</p>
      </div>
      {inbox.error ? <ErrorBanner error={inbox.error} /> : !inbox.data ? <Loading label="Loading the inbox" /> : inbox.data.items.length ? (
        <InboxList items={inbox.data.items} showBoard canResolve={canResolve} />
      ) : <Empty icon={<Inbox size={22} aria-hidden="true" />}>Nothing waits on you.</Empty>}
    </>
  );
}
