// Unit tests for recoverOrphanedJournals — folds orphans, skips live sessions,
// sweeps journals too old to ever be re-mapped.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-recover-journal-'));
process.env.KLURA_HOME = TMP;

const { writeJournalSnapshot, readJournalSnapshot, journalPath } =
  await import('../dist/working-dir/capture-journal.js');
const { recoverOrphanedJournals, JOURNAL_SWEEP_MAX_AGE_MS } =
  await import('../dist/working-dir/recover-journals.js');
const { loadLogbook } = await import('../dist/working-dir/logbook.js');

function snap(sid, platform) {
  return {
    v: 1,
    sessionId: sid,
    platform,
    startedAt: 900,
    events: [
      {
        at: 1000,
        session_id: sid,
        platform,
        kind: 'session_meta',
        payload: { started_at: 900, ended_at: 1000, outcome: 'no_save' },
      },
      {
        at: 1001,
        session_id: sid,
        platform,
        kind: 'dom_navigation',
        payload: { url: `https://${platform}/`, via: 'nav' },
      },
    ],
  };
}

test('folds orphans, skips a still-live session', () => {
  writeJournalSnapshot('orphan_A', snap('orphan_A', 'recov-A'));
  writeJournalSnapshot('orphan_B', snap('orphan_B', 'recov-B'));
  writeJournalSnapshot('live_C', snap('live_C', 'recov-C'));

  recoverOrphanedJournals({ activeSessionIds: new Set(['live_C']) });

  // Orphans folded + deleted.
  assert.equal(readJournalSnapshot('orphan_A'), null);
  assert.equal(readJournalSnapshot('orphan_B'), null);
  assert.ok(loadLogbook('recov-A').url_graph.nodes.length >= 1);
  assert.ok(loadLogbook('recov-B').url_graph.nodes.length >= 1);

  // Live session's journal untouched, its platform never folded.
  assert.ok(readJournalSnapshot('live_C'));
  assert.equal(loadLogbook('recov-C').url_graph.nodes.length, 0);
});

test('sweeps a journal older than maxAgeMs without folding', () => {
  writeJournalSnapshot('stale_D', snap('stale_D', 'recov-D'));
  // Backdate the file mtime well past the sweep horizon.
  const old = (Date.now() - JOURNAL_SWEEP_MAX_AGE_MS - 60_000) / 1000;
  fs.utimesSync(journalPath('stale_D'), old, old);

  recoverOrphanedJournals({ activeSessionIds: new Set(), maxAgeMs: JOURNAL_SWEEP_MAX_AGE_MS });

  // Swept (deleted) but NOT folded.
  assert.equal(readJournalSnapshot('stale_D'), null);
  assert.equal(loadLogbook('recov-D').url_graph.nodes.length, 0);
});

test('fresh journal is folded under the same sweep call', () => {
  writeJournalSnapshot('fresh_E', snap('fresh_E', 'recov-E'));
  recoverOrphanedJournals({ activeSessionIds: new Set(), maxAgeMs: JOURNAL_SWEEP_MAX_AGE_MS });
  assert.equal(readJournalSnapshot('fresh_E'), null);
  assert.ok(loadLogbook('recov-E').url_graph.nodes.length >= 1);
});

test('disposing without writer ownership preserves a recoverable snapshot', async () => {
  const { deleteActiveJournal, writeActiveJournalSnapshot } = await import('../dist/working-dir/capture-journal.js');
  const sid='dispose_F';
  writeJournalSnapshot(sid, snap(sid,'recov-F'));
  deleteActiveJournal(sid);
  assert.ok(readJournalSnapshot(sid));
  assert.ok(writeActiveJournalSnapshot(sid,snap(sid,'recov-F')));
  recoverOrphanedJournals({activeSessionIds:new Set(),maxAgeMs:-1});
  assert.ok(readJournalSnapshot(sid));
  deleteActiveJournal(sid);
  assert.equal(readJournalSnapshot(sid),null);
});

test('startup recovery preserves another live writer and recovers after that writer exits', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-journal-processes-'));
  t.after(() => fs.rmSync(home, {recursive:true, force:true}));
  const journal = fileURLToPath(new URL('../dist/working-dir/capture-journal.js', import.meta.url));
  const runtime = fileURLToPath(new URL('../dist', import.meta.url));
  const sid = 'sess_10000000000f';
  const snapshot = snap(sid, 'owner');
  const file = path.join(home, 'workdir', '_journals', sid + '.json');
  const archive = path.join(home, 'workdir', 'owner', 'sessions', sid, 'archive.json');
  const run = script => execFileSync(process.execPath, ['-e', script], {
    env: {...process.env, KLURA_HOME:home}, timeout:20000,
  });
  // A second Klura startup sees none of the writer's in-memory session IDs.
  const start = 'require(' + JSON.stringify(runtime) + ')';
  run(`
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const journal = require(${JSON.stringify(journal)});
    assert.ok(journal.writeActiveJournalSnapshot(${JSON.stringify(sid)}, ${JSON.stringify(snapshot)}));
    require('node:child_process').execFileSync(process.execPath, ['-e', ${JSON.stringify(start)}], {timeout:10000});
    assert.ok(fs.existsSync(${JSON.stringify(file)}));
    assert.ok(!fs.existsSync(${JSON.stringify(archive)}));
  `);
  run(start);
  assert.equal(fs.existsSync(file), false);
  assert.ok(fs.existsSync(archive));
});
