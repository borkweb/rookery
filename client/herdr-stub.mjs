// herdr-stub.mjs — the stub herdr the tests put on PATH (not a test file). Its replies copy herdr 0.9.3's live output
// shapes. It logs argv as one JSON line to HERDR_STUB_LOG; HERDR_STUB_* variables pick its behavior.
export const HERDR_STUB = `#!/usr/bin/env node
// Stub herdr: logs argv as one JSON line; behavior comes from HERDR_STUB_* env.
const fs = require('node:fs');
const a = process.argv.slice(2);
fs.appendFileSync(process.env.HERDR_STUB_LOG, JSON.stringify(a) + '\\n');
const mode = process.env.HERDR_STUB_MODE || 'ok';
const key = a.slice(0, 2).join(' ');
const fail = (msg) => { process.stderr.write(msg + '\\n'); process.exit(1); };
if (key === 'tab create') {
  if (a.includes('--help')) {
    process.stdout.write('Usage: herdr tab create [OPTIONS]\\n  --workspace <ID>\\n  --cwd <PATH>\\n  --label <TEXT>\\n  --focus\\n' + (process.env.HERDR_STUB_HELP === 'without' ? '' : '  --no-focus\\n'));
  } else if (mode === 'fail-create') fail('herdr: workspace not found');
  else process.stdout.write('{"result":{"root_pane":{"pane_id":"w9:p7","tab_id":"w9:t7","workspace_id":"w9"},"tab":{"tab_id":"w9:t7"},"type":"tab_created"}}\\n');
} else if (key === 'pane run') {
  if (mode === 'fail-run') fail('herdr: pane w9:p7 not found');
} else if (key === 'pane current') {
  if (mode === 'fail-current') fail('herdr: no current pane');
  process.stdout.write('{"result":{"pane":{"pane_id":"wc:p1","tab_id":"wc:t1","workspace_id":"wc"},"type":"pane_current"}}\\n');
} else if (key === 'agent prompt') {
  if (process.env.HERDR_STUB_SNAP_SRC) fs.copyFileSync(process.env.HERDR_STUB_SNAP_SRC, process.env.HERDR_STUB_LOG + '.snap');
  if (mode === 'prompt-fail') fail('herdr: agent not found');
  // herdr 0.9.3 live: exit 1, JSON error body on stderr.
  if (mode === 'prompt-live-notfound') fail('{"error":{"code":"agent_not_found","message":"agent target w66:p5 not found"},"id":"cli:agent:prompt"}');
  if (mode === 'prompt-live-blocked') fail('{"error":{"code":"agent_blocked","message":"agent w66:p6 is blocked and requires interactive input"},"id":"cli:agent:prompt"}');
  if (mode === 'prompt-stderr-error') process.stderr.write('{"error":{"code":"agent_not_found","message":"no agent"},"id":"cli:agent:prompt"}\\n');
  if (mode === 'prompt-error') process.stdout.write('{"error":{"code":"agent_not_found","message":"no agent"}}\\n');
  else if (mode === 'prompt-blocked') process.stdout.write('{"result":{"status":"agent_blocked"},"type":"agent_prompt"}\\n');
  else process.stdout.write('{"result":{"type":"agent_prompt_accepted"}}\\n');
} else if (key === 'agent get' || key === 'agent list') {
  // herdr 0.9.3 live shapes. HERDR_STUB_AGENTS names the panes that hold an agent;
  // HERDR_STUB_STATUS maps pane -> agent_status (default idle). HERDR_STUB_AGENT_MODE: fail | hang | malformed | truncated.
  const am = process.env.HERDR_STUB_AGENT_MODE || 'ok';
  if (am === 'fail') fail('{"error":{"code":"internal_error","message":"boom"},"id":"cli:' + a[0] + ':' + a[1] + '"}');
  if (am === 'hang') setInterval(() => {}, 1000);
  else {
    const have = (process.env.HERDR_STUB_AGENTS || '').split(',').filter(Boolean);
    const status = JSON.parse(process.env.HERDR_STUB_STATUS || '{}');
    const info = (pane) => ({ agent: 'claude', agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: 'sess-' + pane }, agent_status: status[pane] || 'idle', completion_seq: 1, cwd: '/x', pane_id: pane, tab_id: pane.split(':')[0] + ':t1', terminal_title: process.env.HERDR_STUB_TITLE || '\\u2733 stub title' });
    if (key === 'agent list') {
      const body = JSON.stringify({ id: 'cli:agent:list', result: { agents: have.map(info) } });
      process.stdout.write(am === 'malformed' ? 'not json at all\\n' : am === 'truncated' ? body.slice(0, Math.floor(body.length / 2)) : body + '\\n');
    } else if (have.includes(a[2])) {
      process.stdout.write(am === 'malformed' ? 'not json\\n' : JSON.stringify({ id: 'cli:agent:get', result: { agent: info(a[2]), type: 'agent_info' } }) + '\\n');
    } else fail('{"error":{"code":"agent_not_found","message":"agent target ' + a[2] + ' not found"},"id":"cli:agent:get"}');
  }
}
`;
