/**
 * Export JSON and Import JSON (Settings > Backup), on a real server and on
 * the phone's own database: the file holds everything of the account's and
 * none of its secrets, and an import adds it, linked up as it was, without
 * doubling, changing or removing anything.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { exportTables, exportedTables, planImport, IMPORT_COLUMNS, IMPORT_TABLES } from '../src/lib/data-import.js';
import { SYNC_FIELDS } from '../server/lib/sync-fields.js';
import { ENCRYPTED_SETTINGS, WRITE_ONLY_SETTINGS } from '../server/lib/secret-setting-keys.js';
import { server, skip } from './backup-server.mjs';

const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const AT = '2026-02-03 04:05:06';
const titles = plan => plan.inserts.filter(i => i.table === 'notes').map(i => i.row.title ?? '');

test('the server and the app use the same data-import.js', () => {
  assert.equal(read('server/lib/data-import.js'), read('src/lib/data-import.js'));
});

test('every field that syncs is imported too', () => {
  for (const [t, fields] of Object.entries(SYNC_FIELDS)) for (const f of fields) assert.ok(IMPORT_COLUMNS[t]?.[f], `${t}.${f} isn't in lib/data-import.js`);
});

test('no secret the server knows goes into the file, and no address in one gets a token kept here', () => {
  const src = read('src/lib/portable-json.js');
  const list = src.match(/NOT_EXPORTED = new Set\(\[([\s\S]+?)\]\)/)[1];
  for (const k of [...ENCRYPTED_SETTINGS, ...WRITE_ONLY_SETTINGS]) assert.ok(list.includes(`'${k}'`), k);
  for (const k of ['gotifyUrl', 'ntfyUrl', 'aiBaseUrl']) assert.ok(src.includes(`['${k}'`), k);
});

test("a file that isn't a NoteTrace export is told apart", () => {
  for (const v of [null, 5, 'x', [], {}, { hello: 1 }, { notes: 'no' }]) assert.equal(exportTables(v), null, JSON.stringify(v));
  assert.deepEqual(exportTables({ settings: { language: 'en' }, exportedAt: 'x' }), {}, "the web app's exports before this one");
});

test('two alike in the file and one here adds the other', () => {
  const note = { title: 'Milk', body_md: 'buy', kind: 'text', created_at: AT };
  const plan = planImport({ notes: [{ id: 1, ...note }, { id: 2, ...note }] }, { existing: { notes: [{ id: 9, ...note, deleted_at: null }] }, nextId: { notes: 10 } });
  assert.deepEqual([plan.added.notes, plan.already.notes, plan.inserts[0].row.id], [1, 1, 10]);
});

test('notes made in the same second are told apart, titled or not', () => {
  const n = (id, title, body_md) => ({ id, title, body_md, kind: 'text', created_at: AT });
  const plan = (file, here) => planImport({ notes: file }, { existing: { notes: here } });
  assert.deepEqual(plan([n(1, '', 'one'), n(2, '', 'two')], [n(50, '', 'two')]).inserts.map(i => i.row.body_md), ['one']);
  assert.deepEqual(plan([n(1, 'Day', 'one'), n(2, 'Day', 'two')], [n(50, 'Day', 'two')]).inserts.map(i => i.row.body_md), ['one']);
  // An untitled note edited since, in the account it came from, is known by its id.
  assert.deepEqual(titles(plan([n(1, '', 'one')], [n(1, '', 'one, edited')])), []);
  assert.deepEqual(plan([n(1, '', 'one')], [n(50, '', 'something else')]).added, { notes: 1 }, 'never dropped on its date alone');
});

test('pictures of the same second, with no words, are not taken for each other', () => {
  const pic = (id, name) => ({ notes: [{ id, created_at: AT }], note_attachments: [{ id, note_id: id, url: `/uploads/${name}` }] });
  const plan = planImport(pic(1, 'a.png'), { existing: pic(50, 'b.png') });
  assert.equal(plan.added.notes, 1);
  assert.deepEqual(planImport(pic(1, 'a.png'), { existing: pic(50, 'a.png') }).added, {});
});

test('two notes that differ only in their picture are two notes', () => {
  const pic = (id, name, created_at) => ({ notes: [{ id, title: 'Receipt', created_at }], note_attachments: [{ id, note_id: id, url: `/uploads/${name}`, mime: 'image/jpeg', width: 1800, height: 2400 }] });
  const april = pic(50, 'april.jpg', '2026-04-01 10:00:00');
  assert.deepEqual(planImport(pic(1, 'march.jpg', AT), { existing: april }).added, { notes: 1 });
  // Its file renamed on its way through a sync: the same note.
  assert.deepEqual(planImport(pic(1, 'x.jpg', '2026-04-01 10:00:00'), { existing: april }).added, {});
});

test("the file's trash starts its days again, and a note in the trash here is pointed out", () => {
  const notes = [{ id: 1, title: 'A', created_at: AT, trashed_at: AT }, { id: 2, title: 'B', created_at: AT }];
  assert.deepEqual(planImport({ notes }, { now: 'today' }).inserts.map(i => i.row.trashed_at), ['today', undefined]);
  assert.equal(planImport({ notes }, { existing: { notes: notes.map(n => ({ ...n, trashed_at: AT })) } }).inTrash, 1);
});

test("a file that isn't here is left out and counted, and what was said in it stays", () => {
  const file = {
    notes: [{ id: 1, title: 'Call', body_md: 'Notes:', created_at: AT }, { id: 2, created_at: AT }, { id: 3, created_at: AT }],
    note_attachments: [
      { id: 1, note_id: 1, url: '/uploads/v.webm', mime: 'audio/webm', extracted_text: 'Ring the plumber' },
      { id: 2, note_id: 2, url: '/uploads/p.png', mime: 'image/png', extracted_text: 'SALE' },
      { id: 3, note_id: 3, url: '/uploads/w.webm', mime: 'audio/webm', extracted_text: 'Just talking' },
    ],
  };
  const plan = planImport(file, { keep: () => null });
  assert.deepEqual(plan.inserts.map(i => [i.table, i.row.body_md]), [['notes', 'Notes:\n\nRing the plumber'], ['notes', 'Just talking']], 'and no empty note for the picture');
  assert.equal(plan.files, 3);
  assert.deepEqual(planImport(file, { keep: () => null, existing: { notes: plan.inserts.map(i => i.row) } }).inserts, [], 'once');
});

test("someone else's shared note stays theirs, and damaged rows are left out", () => {
  const file = exportTables({
    format: 'notetrace-local-snapshot',
    tables: { notes: [{ id: 1, title: 'Mine', share_role: 'owner' }, { id: 2, title: 'Theirs', share_role: 'edit' }], checklist_items: [{ id: 1, note_id: 2, text: 'x' }, null, 4], note_labels: { error: 'failed' } },
  });
  assert.deepEqual(exportedTables(file), { notes: [{ id: 1, title: 'Mine' }], checklist_items: [] });
  const plan = planImport({
    notes: [{ id: 1, title: { a: 1 }, body_md: 5, pinned: 'true', trashed_at: 'yesterday' }, { id: 'x', title: 'Odd id' }],
    labels: [{ id: 1, name: '  ' }, { id: 2, name: { a: 1 } }], note_versions: [{ note_id: 1, items_json: '{' }], ai_chat_history: [{ role: 'system', content: 'x' }],
  });
  assert.deepEqual(plan.inserts.map(i => i.row), [{ id: 1, body_md: '5', pinned: 1 }, { id: 1, note_id: 1 }, { id: 2, title: 'Odd id' }]);
});

test('thousands of identical notes are matched quickly', () => {
  const notes = Array.from({ length: 30000 }, (_, i) => ({ id: i + 1, title: 'Milk', created_at: AT }));
  const from = Date.now();
  assert.equal(planImport({ notes }, { existing: { notes: notes.map(n => ({ ...n, id: n.id + 90000 })) } }).already.notes, 30000);
  assert.ok(Date.now() - from < 5000, `took ${Date.now() - from} ms`);
});

test("a file's pictures only ever go into uploads", () => {
  const rule = new RegExp(read('src/lib/local-backup.js').match(/UPLOAD_PATH = \/(.+)\/;/)[1]);
  for (const p of ['uploads/a.jpg', 'uploads/img_1_x.png']) assert.ok(rule.test(p), p);
  for (const p of ['../databases/x', 'uploads/../../x', '/uploads/a', 'uploads/a/b', 'uploads\\..\\x']) assert.ok(!rule.test(p), p);
});

// One of everything, linked to each other, as the user `u`.
function fill(d, u) {
  const ins = (t, row) => { const c = Object.keys(row); return Number(d.prepare(`INSERT INTO ${t} (${c.join(', ')}) VALUES (${c.map(() => '?').join(', ')})`).run(...c.map(k => row[k])).lastInsertRowid); };
  const day = { created_at: AT, updated_at: AT };
  const home = ins('labels', { user_id: u, name: 'Home', color: 'moss', icon: 'home', position: 2, hide_from_notes: 1, ...day });
  const garden = ins('labels', { user_id: u, name: 'Home/Garden', position: 3, ...day });
  const list = ins('notes', { user_id: u, title: 'Groceries', kind: 'checklist', color: 'sage', pinned: 1, in_tasks: 1, share_token: 'secret-link-0123456789', client_key: 'ck-1', ...day });
  ins('checklist_items', { uuid: 'it-1', user_id: u, note_id: list, text: 'Milk', position: 1, due_date: '2026-03-01', due_repeat: 'weekly', ...day });
  ins('checklist_items', { uuid: 'it-2', user_id: u, note_id: list, text: 'Eggs', checked: 1, checked_at: AT, position: 2, ...day });
  ins('checklist_items', { uuid: 'it-3', user_id: u, note_id: list, text: 'Thrown out', position: 3, deleted_at: AT, ...day });
  for (const label_id of [home, garden]) ins('note_labels', { user_id: u, note_id: list, label_id, ...day });
  ins('note_versions', { note_id: list, title: 'Shopping', kind: 'checklist', items_json: JSON.stringify([{ uuid: 'it-1', text: 'Milk', checked: false, position: 1, due_date: '2026-03-01' }]), reason: 'edit', created_at: AT });
  const text = ins('notes', { user_id: u, title: 'Trip', body_md: 'See [[Groceries]]', kind: 'text', read_only: 1, reminder_at: '2027-03-04 05:06:07', reminder_rrule: 'yearly', reminder_tz: 'Europe/Rome', ...day });
  ins('note_attachments', { uuid: 'at-1', user_id: u, note_id: text, url: '/uploads/here.png', preview_url: '/uploads/here.png', mime: 'image/png', name: 'map.png', size_bytes: 7, width: 3, height: 4, position: 1, extracted_text: 'Rome', ...day });
  ins('note_attachments', { uuid: 'at-2', user_id: u, note_id: text, url: '/uploads/gone.webm', mime: 'audio/webm', position: 2, duration_ms: 1200, extracted_text: 'Pack light', ...day });
  ins('notes', { user_id: u, title: 'Old', body_md: 'x', archived: 1, ...day });
  ins('notes', { user_id: u, title: 'In the trash', body_md: 'y', trashed_at: AT, ...day });
  ins('notes', { user_id: u, title: 'Due once', body_md: 'z', reminder_at: new Date(Date.now() - 120000).toISOString().replace('T', ' ').slice(0, 19), ...day });
  ins('notes', { user_id: u, title: 'Gone for good', deleted_at: AT, ...day });
  ins('ai_chat_history', { user_id: u, role: 'user', content: 'Hello', ...day });
}

// An account's rows with ids said as names, so two accounts compare.
const IGNORE = ['id', 'uuid', 'user_id', 'synced_at', 'field_times', 'client_key', 'server_id', 'sync_status', 'share_token', 'server_base', 'share_role', 'share_owner', 'share_count'];
function account(all, u) {
  const notes = new Map(all.notes.filter(n => n.user_id === u && n.deleted_at == null).map(n => [n.id, n.title]));
  const labels = new Map(all.labels.map(l => [l.id, l.name]));
  const out = {};
  for (const t of IMPORT_TABLES) {
    out[t] = all[t].filter(r => (t === 'note_versions' ? notes.has(r.note_id) : r.user_id === u) && r.deleted_at == null && (r.note_id == null || notes.has(r.note_id))).map(r => {
      const x = Object.fromEntries(Object.entries(r).filter(([k, v]) => !IGNORE.includes(k) && v != null));
      if (t === 'ai_chat_history') delete x.updated_at; // the database's own
      if ('note_id' in x) x.note_id = notes.get(x.note_id);
      if ('label_id' in x) x.label_id = labels.get(x.label_id);
      if (x.items_json) x.items_json = JSON.parse(x.items_json).map(({ uuid, ...i }) => i);
      return JSON.stringify(x, (k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v));
    }).sort();
  }
  return out;
}
const everything = S => S.sql(d => Object.fromEntries(IMPORT_TABLES.map(t => [t, d.prepare(`SELECT * FROM ${t}`).all()])));
const noTrashDate = r => r.replace(/"trashed_at":"[^"]+"/, '"trashed_at":""');
// What the voice note whose file is gone becomes.
const withoutGone = a => ({
  ...a, note_attachments: a.note_attachments.filter(r => !r.includes('gone.webm')),
  notes: a.notes.map(r => noTrashDate(r).replace('See [[Groceries]]', 'See [[Groceries]]\\n\\nPack light')).sort(),
});

let S, file, tmp;
test.before(async () => {
  if (skip) return;
  tmp = mkdtempSync(join(tmpdir(), 'note-import-'));
  S = server();
  await S.setup();
  mkdirSync(join(S.dir, 'uploads', 'backups'), { recursive: true });
  writeFileSync(join(S.dir, 'uploads', 'here.png'), 'picture');
  S.sql(d => {
    fill(d, S.ids.writer);
    d.prepare(`INSERT INTO notes (user_id, title) VALUES (?, 'Not the writer''s')`).run(S.ids.reader);
    // Ids in the file must not happen to fit the account it goes into.
    for (const t of IMPORT_TABLES) d.prepare('UPDATE sqlite_sequence SET seq = seq + 40 WHERE name = ?').run(t);
  });
  await S.ok('writer', 'PUT', '/api/settings', { key: 'aiApiKey', value: 'sk-very-secret' });
  await S.ok('writer', 'PUT', '/api/settings', { key: 'timeFormat', value: '24h' });
  file = await S.ok('writer', 'GET', '/api/data/export');
});
test.after(async () => { await S?.close(); if (tmp) rmSync(tmp, { recursive: true, force: true }); });

test('the file holds all of the account, none of its secrets and nothing deleted', { skip }, () => {
  for (const t of IMPORT_TABLES) assert.ok(file[t]?.length, `${t} is in the file`);
  const all = JSON.stringify(file);
  for (const s of ['sk-very-secret', 'secret-link', 'Gone for good', 'Thrown out', "Not the writer's", 'field_times']) assert.ok(!all.includes(s), s);
  assert.ok(file.user_settings.some(r => r.key === 'timeFormat'));
});

test('importing into the account it came from adds nothing and changes nothing', { skip }, async () => {
  const before = everything(S);
  const r = await S.ok('writer', 'POST', '/api/data/import', file);
  assert.deepEqual([r.added, r.files], [{}, 0]);
  assert.deepEqual(everything(S), before);
});

test('importing into another account brings everything, linked as it was, once', { skip }, async () => {
  const before = account(everything(S), S.ids.writer);
  const first = await S.ok('admin', 'POST', '/api/data/import', file);
  assert.equal(first.files, 1);
  const all = everything(S);
  const want = withoutGone(before), got = account(all, 1);
  got.notes = got.notes.map(noTrashDate).sort();
  for (const t of IMPORT_TABLES) assert.deepEqual(got[t], want[t], t);
  assert.ok(!all.notes.some(n => n.user_id === 1 && n.share_token), "a public link isn't copied");
  assert.deepEqual(account(all, S.ids.writer), before, "the other account's rows are untouched");
  assert.equal(S.sql(d => d.pragma('foreign_key_check').length), 0);
  const late = all.notes.find(n => n.user_id === 1 && n.title === 'Due once');
  assert.equal(S.sql(d => d.prepare(`SELECT COUNT(*) AS n FROM notification_log WHERE user_id = 1 AND ref_id = ?`).get(late.id).n), 1, 'a reminder already past does not go off');

  assert.deepEqual((await S.ok('admin', 'POST', '/api/data/import', file)).added, {});
  assert.deepEqual(everything(S), all);
  // It's found by search, goes out to phones, and its versions restore.
  assert.ok((await S.ok('admin', 'GET', '/api/notes?q=Milk')).some(n => n.title === 'Groceries'));
  assert.ok((await S.ok('admin', 'GET', '/api/sync/pull?ro=1')).tables.notes.some(n => n.title === 'Groceries'));
  const list = all.notes.find(n => n.user_id === 1 && n.title === 'Groceries').id;
  const [v] = await S.ok('admin', 'GET', `/api/notes/${list}/versions`);
  const back = await S.ok('admin', 'POST', `/api/notes/${list}/versions/${v.id}/restore`);
  assert.deepEqual([back.title, back.items.map(i => i.text)], ['Shopping', ['Milk']]);
  assert.deepEqual(account(everything(S), S.ids.writer), before);
});

test('what was deleted since comes back; what was edited since stays edited', { skip }, async () => {
  S.sql(d => {
    d.prepare(`UPDATE notes SET body_md = 'mine now' WHERE user_id = 1 AND title = 'Trip'`).run();
    d.prepare(`UPDATE notes SET deleted_at = datetime('now') WHERE user_id = 1 AND title = 'Old'`).run();
  });
  // 'Old' was deleted. 'Groceries' is 'Shopping' here since the test before,
  // with other items: nothing says it's the same note, so it comes in again.
  assert.deepEqual((await S.ok('admin', 'POST', '/api/data/import', file)).added, { notes: 2 });
  assert.equal(S.sql(d => d.prepare(`SELECT body_md FROM notes WHERE user_id = 1 AND title = 'Trip' AND deleted_at IS NULL`).get().body_md), 'mine now');
  assert.deepEqual((await S.ok('admin', 'POST', '/api/data/import', file)).added, {});
});

test('a made-up file gets nothing past what the app itself lets in', { skip }, async () => {
  writeFileSync(join(S.dir, 'uploads', 'backups', 'b.zip'), 'x');
  const url = u => ({ note_id: 1, url: u });
  const r = await S.ok('reader', 'POST', '/api/data/import', {
    labels: [{ id: 1, name: 'L', color: 'red;}x', icon: '<b>' }],
    notes: [{ id: 1, title: 'Made up', user_id: 1, color: 'url(x)', reminder_at: '2027-01-01 10:00:00', reminder_rrule: 'hourly', reminder_tz: 'Nowhere/X', share_token: 'chosen-token-0123456789' }],
    note_attachments: ['/uploads/backups/b.zip', '/uploads/../notes.db', 'https://example.com/x.png', 'data:image/png;base64,AAAA', '/uploads/backups', 'javascript:1'].map(url),
    checklist_items: [{ note_id: 1, text: 'i', due_date: 'soon', due_repeat: 'x' }],
  });
  assert.equal(r.files, 6);
  const n = S.sql(d => d.prepare(`SELECT * FROM notes WHERE title = 'Made up'`).get());
  assert.deepEqual([n.user_id, n.color, n.reminder_rrule, n.reminder_tz, n.share_token], [S.ids.reader, null, null, null, null]);
  assert.deepEqual(S.sql(d => d.prepare(`SELECT color, icon FROM labels WHERE name = 'L'`).get()), { color: null, icon: null });
  assert.equal(S.sql(d => d.prepare(`SELECT due_date FROM checklist_items WHERE note_id = ?`).get(n.id).due_date), null);
});

test("a file that isn't an export, or a request that isn't signed in, does nothing", { skip }, async () => {
  assert.equal((await S.call('writer', 'POST', '/api/data/import', { hello: 1 })).status, 400);
  assert.ok((await S.call(null, 'POST', '/api/data/import', file)).status >= 401);
});

function onPhone(code) {
  writeFileSync(join(tmp, 'server.json'), JSON.stringify(file));
  const r = spawnSync(process.execPath, ['--import', './scripts/fixtures/android-sync/register.mjs', '--input-type=module', '-e', `
    const { readFileSync } = await import('node:fs');
    const file = JSON.parse(readFileSync(${JSON.stringify(join(tmp, 'server.json'))}, 'utf8'));
    const dbn = await import('./src/lib/db-native.js');
    await dbn.dbInit();
    const db = await dbn.getDb();
    const { importIntoLocal } = await import('./src/lib/local-backup.js');
    const { buildExport, applyImport } = await import('./src/lib/portable-json.js');
    const { DB } = await import('./src/lib/db.js');
    const { NoteApi: api } = await import('./src/lib/api.js');
    const rows = async () => { const out = {}; for (const t of ${JSON.stringify(IMPORT_TABLES)}) out[t] = (await db.query('SELECT * FROM ' + t, [])).values; return out; };
    ${code}
    process.exit(0);
  `], { cwd: new URL('../', import.meta.url), encoding: 'utf8', maxBuffer: 1 << 26 });
  const line = (r.stdout || '').split('\n').find(l => l.startsWith('RESULT '));
  if (!line) throw new Error(`phone run failed:\n${r.stdout}\n${r.stderr}`);
  return JSON.parse(line.slice(7));
}

let snapshot;
test("a phone in Local mode takes a server's file, keeps what it had, and doubles nothing", { skip }, () => {
  const r = onPhone(`
    globalThis.__files = { 'uploads/mine.png': 'AAAA' };
    const mine = await api.createNote({ title: 'On This Phone', body_md: 'local', labels: [] });
    await api.addAttachments(mine.id, [{ url: 'https://localhost/_capacitor_file_/old/files/uploads/mine.png', mime: 'image/png' }]);
    DB.setSetting('noteTemplates', [{ id: 't1', name: 'Here', kind: 'text', title: 'Here' }]);
    DB.setSetting('aiApiKey', 'sk-on-phone');
    DB.setSetting('noteOrder', ['l1']);
    const first = await applyImport({ ...file, settings: { noteTemplates: [{ id: 't2', name: 'There', kind: 'text', title: 'There' }], noteOrder: ['s9'], aiBaseUrl: 'https://elsewhere.example' } });
    const after = await rows();
    const again = await importIntoLocal(file);
    const snapshot = await buildExport();
    const own = await importIntoLocal(snapshot);
    // A file from before this version: settings as the database's JSON text.
    DB.setSetting('ntfyToken', 'real');
    await applyImport({ format: 'notetrace-local-snapshot', version: 1, tables: {}, settings: { language: '"de"', autoTranscribe: 'false', aiAssistantName: 'plain', ntfyToken: '"\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022"' } });
    const old = ['language', 'autoTranscribe', 'aiAssistantName', 'ntfyToken'].map(k => DB.getSetting(k, null));
    const kept = { t: DB.getSetting('noteTemplates', []).map(t => t.name), o: DB.getSetting('noteOrder', null), u: DB.getSetting('aiBaseUrl', '') };
    console.log('RESULT ' + JSON.stringify({ first, again, own, after, last: await rows(), kept, old, not: await applyImport({ hello: 1 }), snapshot }));
  `);
  assert.ok(r.after.notes.some(x => x.title === 'On This Phone'));
  assert.ok(r.after.notes.every(x => x.sync_status === 'pending'));
  assert.deepEqual([r.first.added, r.first.files, r.again.added, r.own.added, r.not], [5, 2, {}, {}, null]);
  assert.deepEqual(r.last, r.after);
  assert.deepEqual(r.old, ['de', false, 'plain', 'real']);
  assert.deepEqual(r.kept, { t: ['Here', 'There'], o: ['l1'], u: '' });
  const want = withoutGone(account(everything(S), S.ids.writer));
  const got = account(r.after, 1);
  for (const t of ['labels', 'checklist_items', 'note_labels', 'ai_chat_history', 'note_versions']) assert.deepEqual(got[t], want[t], t);
  assert.deepEqual(got.notes.filter(x => !x.includes('On This Phone')).map(noTrashDate).sort(), want.notes);
  assert.ok(!JSON.stringify(r.snapshot).includes('sk-on-phone'));
  assert.equal(r.snapshot.settings.noteOrder, undefined);
  snapshot = r.snapshot;
});

test("another phone takes that phone's file, pictures with it", { skip }, () => {
  file = snapshot;
  const r = onPhone(`
    globalThis.__files = {};
    const first = await applyImport(file);
    const again = await applyImport(file);
    console.log('RESULT ' + JSON.stringify({ first, again, files: globalThis.__files, url: (await rows()).note_attachments.map(a => a.url) }));
  `);
  assert.deepEqual([r.first.added, r.first.files, r.again.added, r.again.changed], [6, 0, 0, false]);
  assert.deepEqual(r.files, { 'uploads/mine.png': 'AAAA' });
  assert.match(r.url[0], /\/files\/uploads\/mine\.png$/);
});

test("a server takes a phone's file", { skip }, async () => {
  const u = (await S.ok('admin', 'POST', '/api/auth/register', { username: 'third', password: 'Str0ng-Pass-77!y', full_name: 'Third', role: 'user' })).user;
  S.tok.third = S.sign(u.id, 'third', u.role);
  const r = await S.ok('third', 'POST', '/api/data/import', snapshot);
  assert.deepEqual([r.added.notes, r.files], [6, 1]);
  assert.ok(!JSON.stringify(everything(S).note_attachments).includes('_capacitor_file_'));
  assert.deepEqual((await S.ok('third', 'POST', '/api/data/import', snapshot)).added, {});
});

test("a picture that isn't there is not found, one that is still shows", { skip }, async () => {
  assert.equal((await fetch(S.base + '/uploads/none.jpg')).status, 404);
  assert.equal((await fetch(S.base + '/uploads/here.png')).status, 200);
});
