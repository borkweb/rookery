// meta.mjs — GET /meta (R-VER-1, R-VER-5, R-VER-13, R-ID-3, R-TEST-1), GET /me (R-AUTH-5), and the boards
// (R-PERM-1, R-PERM-2).
import { iso } from '../clock.mjs';
import { boardOf, boardRow } from '../model.mjs';
import { rangeBody } from '../version.mjs';

export const SOFTWARE = 'rookery-server-node';
export const SOFTWARE_VERSION = '0.1.0';

// The 0.2.0 baseline and board-snapshot (R-SNAP-5). shared-tasks is left out until the server implements R-SHARE
// (R-SHARE-1, R-VER-13): the server reports contract 0.4.0 and does not conform to it yet. See server-node/README.md.
export const CAPABILITIES = Object.freeze(['batch', 'board-snapshot', 'checkout', 'events.wait', 'files', 'links', 'mcp', 'move', 'test-mode']);
export const MCP_PROTOCOL_VERSIONS = Object.freeze(['2025-11-25', '2025-06-18', '2025-03-26']);

export function metaOf(app) {
  const s = app.state;
  return {
    contract: rangeBody(s.range),
    server: { name: s.serverName, software: SOFTWARE, softwareVersion: SOFTWARE_VERSION },
    capabilities: [...CAPABILITIES],
    limits: { ...s.limits },
    proofPolicy: { origins: [...s.proofPolicy.origins] },
    auth: { scheme: 'bearer' },
    mcp: { path: '/mcp', protocolVersions: [...MCP_PROTOCOL_VERSIONS] },
    testMode: s.testMode,
    now: iso(app.clock.now()),
  };
}

export const routes = [
  {
    name: 'getMe',
    method: 'GET',
    path: /^\/me$/,
    run(ctx) {
      const p = ctx.store.get('SELECT display_name FROM persons WHERE person = ?', ctx.person);
      const body = { person: ctx.person, agent: ctx.agent, actor: ctx.actor, step: ctx.agent ? 'Rookery-Agent header' : 'none' };
      if (p?.display_name) body.displayName = p.display_name;
      return { status: 200, body };
    },
  },
  {
    name: 'listBoards',
    method: 'GET',
    path: /^\/boards$/,
    run(ctx) {
      return ctx.store.read(() => {
        const boards = ctx.store.all('SELECT * FROM boards ORDER BY seq').map((r) => boardOf(ctx, r)).filter((b) => b.permissions.read);
        return { status: 200, body: { server: ctx.state.serverName, boards } };
      });
    },
  },
  {
    name: 'getBoard',
    method: 'GET',
    path: /^\/boards\/(?<board>[^/]+)$/,
    board: 'board',
    perm: 'read', // R-PERM-2: a board the person cannot read answers 403
    run: (ctx) => ctx.store.read(() => ({ status: 200, body: boardOf(ctx, boardRow(ctx.store, ctx.board)) })),
  },
];
