// test_readme.mjs — the rule table in README.md (S-8, C8): one row for every rule of behavior.md that does not end in
// -C<n> and is not R-SHARE, in the order of behavior.md, and every row of a landed part (B1 to B6) names test files that
// exist and name the rule.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { HERE, ROOT } from './testkit.mjs';

// The parts that have landed: each of their rows must name its tests.
const LANDED = new Set(['B1', 'B2', 'B3', 'B4', 'B5', 'B6']);
const rules = [...readFileSync(join(ROOT, 'spec', 'rules', 'behavior.md'), 'utf8').matchAll(/^\*\*(R-[A-Z]+-[0-9]+)\*\*/gm)].map((m) => m[1]).filter((id) => !id.startsWith('R-SHARE-'));
const rows = [...readFileSync(join(HERE, 'README.md'), 'utf8').matchAll(/^\| (R-[A-Z]+-[0-9]+) \| ([^|]+) \| ([^\n]+) \|$/gm)].map((m) => ({ id: m[1], part: m[2].trim(), text: m[3] }));

test('S-8: the table has one row for each rule, in the order of behavior.md', () => {
  assert.equal(rules.length, 235);
  assert.deepEqual(rows.map((r) => r.id), rules);
});

test('S-8: each row names a part, and each row of a landed part names test files that name the rule', () => {
  for (const r of rows) {
    assert.match(r.part, /^(B1|B2|B3|B4|B5|B6|client|none|expected failure)$/, r.id);
    if (!LANDED.has(r.part)) continue;
    const files = [...new Set(r.text.match(/test_[a-z_]+\.mjs/g) ?? [])];
    assert.ok(files.length, `${r.id} names no test file`);
    for (const f of files) {
      assert.ok(existsSync(join(HERE, f)), `${r.id}: ${f} does not exist`);
      if (f === 'test_fixtures_smoke.mjs') continue;
      assert.ok(readFileSync(join(HERE, f), 'utf8').includes(r.id), `${r.id}: ${f} does not name the rule`);
    }
  }
});

test('S-8: every rule ID that a test name cites is a row of a landed part, or a row that names the test file', () => {
  const landed = new Set(rows.filter((r) => LANDED.has(r.part)).map((r) => r.id));
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const f of ['test_handshake.mjs', 'test_testmode.mjs', 'test_messages.mjs', 'test_idempotency.mjs', 'test_events.mjs', 'test_races.mjs', 'test_schemas.mjs', 'test_files.mjs', 'test_writes.mjs', 'test_tasks.mjs', 'test_cards.mjs', 'bounds_tasks.mjs', 'test_work.mjs', 'test_links.mjs', 'test_move.mjs', 'test_views.mjs', 'test_batch.mjs', 'test_cross_work.mjs', 'bounds_cross.mjs', 'test_mcp.mjs', 'bounds_mcp.mjs', 'test_snapshot.mjs']) {
    const names = [...readFileSync(join(HERE, f), 'utf8').matchAll(/test\('([^']*)'/g)].map((m) => m[1]);
    for (const id of names.flatMap((n) => n.match(/R-[A-Z]+-[0-9]+/g) ?? [])) {
      if (id === 'R-SHARE-1') continue; // the expected failure of S-1
      // A later part's rule that a landed part shows in part names the test file in its row.
      assert.ok(landed.has(id) || byId.get(id)?.text.includes(f), `${f} cites ${id}, which is not a row of a landed part and whose row does not name ${f}`);
    }
  }
});
