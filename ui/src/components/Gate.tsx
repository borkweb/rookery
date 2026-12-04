// The page for a request refused with 401: this waystone ui was started with --require-token, and the page has no token
// or a wrong one. The token lives only in memory, so a reload, a bookmark or a new tab needs the printed URL (R-UI-C3).
import { KeyRound } from 'lucide-react';

export function Gate() {
  return (
    <div className="gate" role="main">
      <div className="gate-card">
        <KeyRound size={40} aria-hidden="true" />
        <h1>Open the URL that waystone ui printed</h1>
        <p>
          This <code>waystone ui</code> was started with <code>--require-token</code>, so this page needs the access token
          from that URL. It keeps the token in memory only, so a reload, a bookmark or a new tab cannot reuse it, and the
          token changes each time <code>waystone ui</code> starts. Without <code>--require-token</code>, no token is needed.
        </p>
        <p>
          Go back to the terminal where <code>waystone ui</code> runs and open the URL it printed, which looks like{' '}
          <code>http://127.0.0.1:&lt;port&gt;/#token=…</code>. If it has stopped, start it again.
        </p>
      </div>
    </div>
  );
}
