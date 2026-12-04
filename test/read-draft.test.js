import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  keepReadDraft,
  readDrafts,
  rememberRecordPreview,
  clearPreview,
  draftForNote,
} from '../dist/working-dir/read-draft.js';

test('private draft recovery is scoped, bounded and never persists page values', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-read-drafts-'));
  const previous = process.env.KLURA_HOME;
  process.env.KLURA_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.KLURA_HOME;
    else process.env.KLURA_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const platform = 'shop',
    capability = 'list_offers',
    origin = 'https://store.example';
  const writing = (i) => keepReadDraft(platform, capability, origin, '[{id:' + i + '}]');
  const ids = Array.from({ length: 6 }, (_, i) => writing(i).id);
  assert.equal(writing(5).id, ids[5]);
  assert.deepEqual(
    readDrafts(platform, capability).map((d) => d.id),
    ids.slice(1).reverse(),
  );
  assert.deepEqual(readDrafts(platform, 'list_stores'), []);
  assert.throws(() => readDrafts('../private', capability));
  assert.throws(() => keepReadDraft(platform, capability, origin, '({password:"fixture"})'));
  const navigation = { url: origin + '/offers' };
  const session = {
    platform,
    status: 'active',
    graph: 'discover',
    declaredCapabilities: [{ capability }],
    domNavigations: [navigation],
  };
  const current = async () => navigation.url;
  const code = 'window.publicOffers.map(item => ({price:item.price}))';
  const remember = () =>
    rememberRecordPreview(
      session,
      code,
      { offers: [{ price: 'private page sample' }] },
      navigation,
    );
  remember();
  assert.equal(await draftForNote(session, 'get_order', current), undefined);
  assert.equal(
    await draftForNote(session, capability, async () => origin + '/elsewhere'),
    undefined,
  );
  clearPreview(session);
  assert.equal(await draftForNote(session, capability, current), undefined);
  remember();
  session.domNavigations = [{ ...navigation }];
  assert.equal(await draftForNote(session, capability, current), undefined);
  session.domNavigations = [navigation];
  session.identity = 'member';
  assert.equal(await draftForNote(session, capability, current), undefined);
  session.identity = 'default';
  const kept = await draftForNote(session, capability, current);
  assert.equal(kept.id, readDrafts(platform, capability)[0].id);
  assert.equal(await draftForNote(session, capability, current), undefined);
  const file = path.join(home, 'workdir', platform, 'read-drafts', capability + '.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!raw.includes('private page sample'));
  fs.writeFileSync(file, raw.replace('window.publicOffers', 'window.privateOffers'));
  assert.throws(() => readDrafts(platform, capability), /Invalid private read draft/);
  assert.throws(() => writing(7), /Invalid private read draft/);
});


test('the native preview exposes display bounds independently of retained source', async () => {
  const { TOOL_DEFS } = await import('../dist/tools/js-tools.js');
  const properties = TOOL_DEFS.find((tool) => tool.name === 'js_eval').inputSchema.properties;
  assert.equal(properties.result_offset.type, 'integer');
  assert.equal(properties.result_length.minimum, 1);
  assert.equal(properties.keep_read_draft.type, 'boolean');
});

test('a retained discovery note tells the author which phase comes next', async (t) => {
  const { pool } = await import('../dist/runtime-state/index.js');
  const { TOOL_DEFS } = await import('../dist/tools/discovery-artifact-tools.js');
  const addNote = TOOL_DEFS.find((tool) => tool.name === 'add_discovery_note').handler;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'klura-note-phase-'));
  const previous = process.env.KLURA_HOME;
  process.env.KLURA_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.KLURA_HOME;
    else process.env.KLURA_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const capability = 'list_offers';
  const navigation = { url: 'https://store.example/offers' };
  const session = {
    id: 'note-session', platform: 'shop', status: 'active', graph: 'discover',
    declaredCapabilities: [{ capability }], domNavigations: [navigation],
  };
  t.mock.method(pool, 'getSession', () => session);
  t.mock.method(pool, 'driverFor', () => ({ getUrl: async () => navigation.url }));
  const args = { session_id: session.id, capability, kind: 'verified_expression', body: 'The list contains prices.' };
  for (const phase of ['drive', 'triage', 'lift']) {
    session.phase = phase;
    rememberRecordPreview(session, 'window.offers', { offers: [{ price: 7 }] }, navigation);
    const reply = await addNote(args);
    assert.ok(reply.read_draft.id);
    assert.equal(reply.phase, phase);
    if (phase === 'drive') assert.match(reply.next_step, /end_drive/);
    if (phase === 'triage') assert.match(reply.next_step, /triage plan/);
    if (phase === 'lift') assert.equal(reply.next_step, undefined);
  }
  assert.deepEqual(await addNote(args), { ok: true });
});
