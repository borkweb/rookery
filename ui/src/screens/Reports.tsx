// Reports.tsx — time reports: waiting on me, rework, and time per stage.
import { BarChart3, Clock, Layers, RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { seg } from '../api';
import { Empty, ErrorBanner, Loading, Section } from '../components/ui';
import { useApi } from '../hooks';
import { href } from '../router';
import type { RepoCount, ReportsData } from '../types';

const WINDOWS = ['7d', '30d', 'all'] as const;

export function fmtMs(ms: number): string {
  if (!Number.isFinite(ms)) return '0s';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function ReportsScreen({ board, repo = null }: { board: string; repo?: string | null }) {
  const [since, setSince] = useState<(typeof WINDOWS)[number]>('30d');
  const q = new URLSearchParams();
  if (since !== 'all') q.set('since', since);
  if (repo) q.set('repo', repo);
  const repos = useApi<{ repos: RepoCount[] }>(`/boards/${seg(board)}/repos`);
  const res = useApi<ReportsData>(`/boards/${seg(board)}/reports${q.toString() ? `?${q}` : ''}`);

  if (res.error) return <ErrorBanner error={res.error} />;
  if (!res.data) return <Loading label="Loading reports" />;

  const { wait, rework, stages } = res.data;
  const stageEntries = Object.entries(stages.totalsMs);
  const maxStageMs = Math.max(1, ...stageEntries.map(([, v]) => v));
  const repoList = repos.data?.repos ?? [];

  return (
    <>
      <div className="page-head page-head-row">
        <div>
          <h1>Reports{repo ? ` · ${repo}` : ''}</h1>
          <p className="sub">Waiting on me, rework, and time per stage on <span className="mono">{board}</span>{repo ? <> · <a href={href.board(board, { repo })}>back to {repo}</a></> : null}</p>
        </div>
        <div className="repo-switcher">
          {repoList.length > 0 || repo ? (
            <select
              aria-label="Filter reports by repository"
              className="graph-select mono repo-select"
              value={repo ?? ''}
              onChange={(e) => {
                window.location.hash = href.reports(board, e.target.value || null);
              }}
            >
              <option value="">All repos</option>
              {repoList.map((r) => (
                <option key={r.repo} value={r.repo}>{r.repo} ({r.count})</option>
              ))}
            </select>
          ) : null}
          <div className="chips" role="group" aria-label="Report window">
            {WINDOWS.map((w) => (
              <button key={w} type="button" className={`chip-btn${since === w ? ' on' : ''}`} onClick={() => setSince(w)}>
                {w}
              </button>
            ))}
          </div>
        </div>
      </div>

      <section className="tiles tiles-4" aria-label="Summary metrics">
        <div className="tile you">
          <span className="t-label"><i><Clock size={12} aria-hidden="true" /></i>Waiting on me</span>
          <span className="t-value">{fmtMs(wait.totalMs)}</span>
          <span className="muted">median {fmtMs(wait.medianMs)} · p90 {fmtMs(wait.p90Ms)}</span>
        </div>
        <div className="tile warn">
          <span className="t-label"><i><Clock size={12} aria-hidden="true" /></i>Open wait now</span>
          <span className="t-value">{fmtMs(wait.openMs)}</span>
          <span className="muted">{wait.openCount} open · {wait.closedCount} closed</span>
        </div>
        <div className="tile bad">
          <span className="t-label"><i><RotateCcw size={12} aria-hidden="true" /></i>Rework rate</span>
          <span className="t-value">{(rework.reworkRate * 100).toFixed(1)}%</span>
          <span className="muted">{rework.rejectedCount} rejections / {rework.totalSlices} slices</span>
        </div>
        <div className="tile accent">
          <span className="t-label"><i><Layers size={12} aria-hidden="true" /></i>Tracked runs</span>
          <span className="t-value">{stages.runCount - stages.untrackedCount}</span>
          <span className="muted">{stages.untrackedCount} untracked of {stages.runCount}</span>
        </div>
      </section>

      <Section title="Time per stage" icon={<BarChart3 size={15} aria-hidden="true" />} count={stageEntries.length}>
        {!stageEntries.length ? (
          <Empty>No stage transitions recorded in this window.</Empty>
        ) : (
          <div className="stage-bars">
            {stageEntries.map(([stage, ms]) => (
              <div key={stage} className="stage-row">
                <span className="stage-name mono">{stage}</span>
                <div className="stage-track">
                  <div className="stage-fill" style={{ width: `${Math.max(4, Math.round((ms / maxStageMs) * 100))}%` }} />
                </div>
                <span className="stage-val mono">{fmtMs(ms)} <span className="muted">(med {fmtMs(stages.medianMs[stage] ?? 0)})</span></span>
              </div>
            ))}
          </div>
        )}
      </Section>

      <Section title="Rework by model" icon={<RotateCcw size={15} aria-hidden="true" />} count={rework.byModel.length}>
        {!rework.byModel.length ? (
          <Empty>No slice or review data in this window.</Empty>
        ) : (
          <div className="grid rework-grid">
            <div className="group">
              {rework.byModel.map((m) => (
                <div key={`${m.harness}:${m.model}`} className="row">
                  <div className="title-cell">
                    <span className="row-title mono">{m.model}</span>
                    <span className="row-meta">{m.harness}</span>
                  </div>
                  <div className="mono">{m.rejections} / {m.slices}</div>
                  <div className="mono right">{(m.rate * 100).toFixed(1)}%</div>
                </div>
              ))}
            </div>
          </div>
        )}
      </Section>

      <Section title="Slowest waiting-on-me items" icon={<Clock size={15} aria-hidden="true" />} count={wait.slowest.length}>
        {!wait.slowest.length ? (
          <Empty>No inbox items in this window.</Empty>
        ) : (
          <div className="grid wait-grid">
            <div className="group">
              {wait.slowest.map((item) => (
                <a key={item.id} className="row" href={href.thread(board, item.id)}>
                  <div className="title-cell">
                    <span className="row-title">{item.title}</span>
                    <span className="row-meta"><span className="repo-pill">{item.repo ?? item.channel}</span><span className="mono">{item.status}</span></span>
                  </div>
                  <div className="mono right">{fmtMs(item.durationMs)}</div>
                </a>
              ))}
            </div>
          </div>
        )}
      </Section>
    </>
  );
}
