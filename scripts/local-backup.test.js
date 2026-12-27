/**
 * The Android app's own backup, without a server: everything it keeps comes
 * back, through the app's real code (local-backup.js, db-native.js) on the
 * SQLite stand-in from scripts/fixtures/android-sync.
 *
 * - A round trip brings back every row, file and setting; twice adds nothing.
 * - An older backup restores, one that can't be read changes nothing.
 * - No key or password is in the file.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const TABLES = [...readFileSync(new URL('../src/lib/local-backup.js', import.meta.url), 'utf8')
  .match(/const TABLES = \[([^\]]+)\]/)[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
let ready = true;
try { const D = createRequire(new URL('../server/package.json', import.meta.url))('better-sqlite3'); new D(':memory:').close(); } catch { ready = false; }

const run = (script) => {
  const env = { ...process.env }; delete env.PHONE_DB;
  const out = execFileSync(process.execPath, ['--import', './scripts/fixtures/android-sync/register.mjs', '--input-type=module', '-e', `
    localStorage.setItem('note:nativeMode', 'local'); localStorage.setItem('wl:userId', '1');
    const { Filesystem, Capacitor } = await import('@capacitor/core');
    // This phone's address for a file; another phone's (or another copy of the app's) differs.
    globalThis.home = '/data/user/0/app/files';
    Capacitor.convertFileSrc = u => u.replace('file://', 'https://app.notetrace.local/_capacitor_file_');
    const files = new Map();
    Filesystem.readdir = async ({ path }) => ({ files: [...files.keys()].filter(f => f.startsWith(path + '/')).map(f => ({ name: f.slice(path.length + 1), type: 'file' })) });
    Filesystem.readFile = async ({ path }) => { if (globalThis.unreadable === path) throw new Error('cannot read'); return { data: files.get(path) }; };
    Filesystem.writeFile = async ({ path, data }) => { if (globalThis.full) throw new Error('No space left'); files.set(path, data); return { uri: 'file://' + home + '/' + path }; };
    // As Android's: a folder, or a missing file without an extension, ends in /.
    Filesystem.getUri = async ({ path }) => ({ uri: 'file://' + home + '/' + path + (files.has(path) || /\\.[^/]+$/.test(path) ? '' : '/') });
    const dbn = await import('./src/lib/db-native.js');
    const { exportLocalZip, importLocalZip, exportLocalSnapshot, importLocalSnapshot } = await import('./src/lib/local-backup.js');
    const { DB } = await import('./src/lib/db.js');
    await dbn.dbInit();
    const db = await dbn.getDb();
    const TABLES = ${JSON.stringify(TABLES)};
    const q = async (sql, v = []) => (await db.query(sql, v)).values;
    const all = async () => { const o = {}; for (const t of TABLES) o[t] = (await q('SELECT * FROM ' + t)).map(({ server_base, ...r }) => (t === 'user_settings' ? { ...r, id: 0 } : r)).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)); return JSON.stringify(o); };
    const at = (name) => 'https://app.notetrace.local/_capacitor_file_' + home + '/uploads/' + name;
    const zip = async () => (await exportLocalZip()).arrayBuffer();
    const { default: JSZip } = await import('jszip');
    const edit = async (z, fn) => { const x = await JSZip.loadAsync(z); const d = JSON.parse(await x.file('database.json').async('string')); fn(d); x.file('database.json', JSON.stringify(d)); return x.generateAsync({ type: 'arraybuffer' }); };
    // Two rows of every table, every column filled.
    for (const t of TABLES) {
      const cols = await q('PRAGMA table_info(' + t + ')');
      for (const n of [1, 2]) await db.run('INSERT INTO ' + t + ' (' + cols.map(c => c.name) + ') VALUES (' + cols.map(() => '?') + ')',
        cols.map(c => (c.name === 'deleted_at' ? null : /INT|REAL/i.test(c.type) ? n : c.name + n)));
    }
    await db.run('DELETE FROM user_settings');
    await db.run('UPDATE note_attachments SET url = ? WHERE id = 1', [at('a.jpg')]);
    await db.run('UPDATE note_attachments SET preview_url = NULL, url = ? WHERE id = 2', ['https://example.com/uploads/a.jpg']);
    files.set('uploads/a.jpg', 'QUJD');
    const set = async (k, v) => { DB.setSetting(k, v); await dbn.dbUpsertSetting(k, v); };
    ${script}
    process.exit(0);
  `], { cwd: new URL('..', import.meta.url), encoding: 'utf8', env });
  return JSON.parse(out.trim().split('\n').pop());
};

test('a backup brings back everything the phone had', { skip: !ready }, () => {
  const out = run(`
    await set('accentColor', 'mint'); await set('aiApiKey', 'SECRET-1'); await set('ntfyToken', 'SECRET-2'); await set('noteTemplates', [{ id: 'x', name: 'T' }]);
    for (const [k, v] of Object.entries({ appearance: 'dark', localUserName: 'Ada', dob: '1990-01-02', cardDensity: 'compact', localBackupSchedule: 'daily', appLockEnabled: false, localUserAvatar: at('a.jpg') })) DB.setSetting(k, v);
    const had = await all();
    const bytes = await zip();
    const text = await (await JSZip.loadAsync(bytes)).file('database.json').async('string');
    const out = { secrets: /SECRET|localBackup|appLock/.test(text), counts: Object.values(JSON.parse(had)).map(r => r.length) };

    // Changed since: rows gone, others changed and added, settings changed, the file gone.
    await db.run('DELETE FROM notes WHERE id = 1'); await db.run("UPDATE labels SET name = 'other'");
    await db.run("INSERT INTO note_versions (note_id, title) VALUES (1, 'later')");
    await set('accentColor', 'rose'); await set('startPage', 'tasks'); await set('aiApiKey', 'SECRET-NEW');
    for (const [k, v] of Object.entries({ appearance: 'light', localUserName: 'Bob', navStyle: 'rail', localBackupSchedule: 'weekly', appLockEnabled: true })) DB.setSetting(k, v);
    files.clear();
    await importLocalZip(bytes);
    const strip = (s) => { const o = JSON.parse(s); o.user_settings = o.user_settings.filter(r => !/Key|Token/.test(r.key)); return JSON.stringify(o); };
    out.back = strip(await all()) === strip(had);
    out.file = files.get('uploads/a.jpg');
    const keys = ['accentColor', 'noteTemplates', 'appearance', 'localUserName', 'dob', 'cardDensity', 'startPage', 'navStyle', 'aiApiKey', 'localBackupSchedule', 'appLockEnabled'];
    out.settings = keys.map(k => DB.getSetting(k, null));
    out.key = (await q("SELECT value FROM user_settings WHERE key = 'aiApiKey'"))[0]?.value;
    const once = await all();
    await importLocalZip(bytes);
    out.twice = (await all()) === once;
    console.log(JSON.stringify(out));`);
  assert.equal(out.secrets, false, 'no key, password, app lock or backup schedule in the file');
  assert.ok(out.counts.every((n) => n >= 2), 'every table had rows');
  assert.equal(out.back, true, 'every row came back as it was');
  assert.equal(out.file, 'QUJD', 'and the files');
  assert.deepEqual(out.settings, ['mint', [{ id: 'x', name: 'T' }], 'dark', 'Ada', '1990-01-02', 'compact', null, null, 'SECRET-NEW', 'weekly', true],
    "settings as they were; this phone's own keys, schedule and lock stay");
  assert.equal(out.key, '"SECRET-NEW"');
  assert.equal(out.twice, true, 'a second restore adds nothing');
});

test('on another phone, pictures point at that phone', { skip: !ready }, () => {
  const out = run(`
    DB.setSetting('localUserAvatar', at('a.jpg'));
    const bytes = await zip();
    home = '/data/user/10/app/files'; files.clear();
    await importLocalZip(bytes);
    console.log(JSON.stringify([...(await q('SELECT url FROM note_attachments ORDER BY id')).map(r => r.url), DB.getSetting('localUserAvatar')]));`);
  const there = 'https://app.notetrace.local/_capacitor_file_/data/user/10/app/files/uploads/a.jpg';
  assert.deepEqual(out, [there, 'https://example.com/uploads/a.jpg', there]);
});

test('a restore that fails says so and changes nothing', { skip: !ready }, () => {
  const out = run(`
    await set('accentColor', 'mint');
    const bytes = await zip();
    await db.run("UPDATE notes SET title = 'newer'"); await set('accentColor', 'rose');
    const now = await all();
    const refused = async (z) => { try { await importLocalZip(z); return 'restored'; } catch (e) { return e.code === 'NOT_A_BACKUP' ? e.code : 'error'; } };
    const other = new JSZip(); other.file('database.json', JSON.stringify({ users: [], recipes: [] }));
    const none = new JSZip(); none.file('x.txt', 'x');
    const out = { refused: [
      await refused(new TextEncoder().encode('not a zip')),
      await refused(await other.generateAsync({ type: 'arraybuffer' })),
      await refused(await none.generateAsync({ type: 'arraybuffer' })),
      await refused(await edit(bytes, d => { d.tables.labels[1].name = null; })),
    ] };
    globalThis.full = true; out.refused.push(await refused(bytes)); globalThis.full = false;
    out.kept = (await all()) === now; out.setting = DB.getSetting('accentColor');
    console.log(JSON.stringify(out));`);
  assert.deepEqual(out, { refused: ['NOT_A_BACKUP', 'NOT_A_BACKUP', 'NOT_A_BACKUP', 'error', 'error'], kept: true, setting: 'rose' });
});

test('a backup from another version restores', { skip: !ready }, () => {
  const out = run(`
    await set('accentColor', 'mint');
    // As 1.2 made it: settings only as the table's rows, keys among them.
    const old = await edit(await zip(), d => {
      d.version = 1; d.settings = { accentColor: '"mint"' }; delete d.tables.note_versions;
      d.tables.user_settings.push({ id: 77, user_id: 1, key: 'gotifyToken', value: '"SECRET-OLD"', sync_status: 'synced' });
      d.tables.notes[0].from_the_future = 1;
    });
    await set('accentColor', 'rose'); DB.setSetting('appearance', 'dark');
    await importLocalZip(old);
    console.log(JSON.stringify([(await q('SELECT * FROM notes')).length, (await q('SELECT * FROM note_versions')).length, DB.getSetting('accentColor'), DB.getSetting('appearance'), DB.getSetting('gotifyToken', null), (await q("SELECT 1 FROM user_settings WHERE key = 'gotifyToken'")).length]));`);
  assert.deepEqual(out, [2, 0, 'mint', 'dark', null, 0], 'a newer column is left out, not its table; versions of replaced notes go; no old key comes back');
});

test('a file that cannot be read is reported', { skip: !ready }, () => {
  const out = run(`
    files.set('uploads/b.jpg', 'QkJC'); globalThis.unreadable = 'uploads/a.jpg';
    const blob = await exportLocalZip();
    const names = Object.keys((await JSZip.loadAsync(await blob.arrayBuffer())).files).filter(f => f.endsWith('.jpg'));
    console.log(JSON.stringify([names, blob.missed]));`);
  assert.deepEqual(out, [['uploads/b.jpg'], ['uploads/a.jpg']]);
});

test('Import JSON brings a picture back to a phone without it', { skip: !ready }, () => {
  const out = run(`
    const { importIntoLocal } = await import('./src/lib/local-backup.js');
    for (const t of TABLES) await db.run('DELETE FROM ' + t);
    await db.run("INSERT INTO notes (id, title) VALUES (1, 'With a picture')");
    await db.run("INSERT INTO note_attachments (uuid, note_id, url, mime) VALUES ('p1', 1, ?, 'image/jpeg')", [at('a.jpg')]);
    const file = await exportLocalSnapshot({ includeImages: true });
    for (const t of TABLES) await db.run('DELETE FROM ' + t);
    files.clear();
    await importIntoLocal(file);
    console.log(JSON.stringify({ url: (await q('SELECT url FROM note_attachments')).map(r => r.url), was: at('a.jpg'), files: [...files] }));
  `);
  assert.deepEqual(out.url, [out.was]);
  assert.deepEqual(out.files, [['uploads/a.jpg', 'QUJD']]);
});
