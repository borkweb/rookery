// The web UI: the top bar, then the screen of the route, or the token page after a 401 (a server started with --require-token).
import { useCallback, useEffect, useState } from 'react';
import { isLocked, onUnauthorized, unlock } from './api';
import { onNewToken } from './token';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Gate } from './components/Gate';
import { TopBar } from './components/TopBar';
import { RefreshContext, WroteContext } from './hooks';
import { useRoute } from './router';
import { BoardScreen } from './screens/Board';
import { BoardsScreen } from './screens/Boards';
import { GraphScreen } from './screens/Graph';
import { InboxScreen } from './screens/Inbox';
import { ReportsScreen } from './screens/Reports';
import { SearchScreen } from './screens/Search';
import { ThreadScreen } from './screens/Thread';
import { useTheme } from './theme';
import { Empty } from './components/ui';

export function App() {
  const route = useRoute();
  const { theme, toggle } = useTheme();
  const [locked, setLocked] = useState(isLocked);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  useEffect(() => onUnauthorized(() => setLocked(true)), []);
  useEffect(() => onNewToken(() => {
    unlock();
    setLocked(isLocked());
    setRefresh((n) => n + 1);
  }), []);
  const doRefresh = useCallback(() => {
    setRefresh((n) => n + 1);
    setBusy(true);
    window.setTimeout(() => setBusy(false), 600);
  }, []);
  const wrote = useCallback(() => setRefresh((n) => n + 1), []);
  useEffect(() => { window.scrollTo?.(0, 0); }, [route.name, route.name === 'thread' ? route.id : null]);
  return (
    <RefreshContext.Provider value={refresh}>
      <WroteContext.Provider value={wrote}>
        <TopBar route={route} theme={theme} onToggleTheme={toggle} onRefresh={doRefresh} busy={busy} locked={locked} />
        {locked ? <Gate /> : (
          <main className="main">
            <ErrorBoundary resetKey={JSON.stringify(route)}>
              {route.name === 'boards' ? <BoardsScreen /> : null}
              {route.name === 'board' ? <BoardScreen route={route} /> : null}
              {route.name === 'thread' ? <ThreadScreen board={route.board} id={route.id} onChanged={wrote} /> : null}
              {route.name === 'graph' ? <GraphScreen board={route.board} id={route.id} /> : null}
              {route.name === 'search' ? <SearchScreen q={route.q} board={route.board} /> : null}
              {route.name === 'inbox' ? <InboxScreen /> : null}
              {route.name === 'reports' ? <ReportsScreen board={route.board} repo={route.repo} /> : null}
              {route.name === 'missing' ? <Empty>No page here. <a href="#/">Show the boards</a>.</Empty> : null}
            </ErrorBoundary>
          </main>
        )}
      </WroteContext.Provider>
    </RefreshContext.Provider>
  );
}
