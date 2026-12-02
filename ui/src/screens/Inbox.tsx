// The inbox: what waits on the person across every board, oldest first.
import { Inbox } from 'lucide-react';
import { InboxList } from '../components/InboxList';
import { Empty, ErrorBanner, Loading } from '../components/ui';
import { useApi } from '../hooks';
import type { InboxItem } from '../types';

export function InboxScreen() {
  const inbox = useApi<{ items: InboxItem[] }>('/inbox');
  return (
    <>
      <div className="page-head">
        <h1>Inbox</h1>
        <p className="sub">What waits on you, on every board, oldest first. Answer from the CLI with <span className="mono">rookery resolve</span>.</p>
      </div>
      {inbox.error ? <ErrorBanner error={inbox.error} /> : !inbox.data ? <Loading label="Loading the inbox" /> : inbox.data.items.length ? (
        <InboxList items={inbox.data.items} showBoard />
      ) : <Empty icon={<Inbox size={22} aria-hidden="true" />}>Nothing waits on you.</Empty>}
    </>
  );
}
