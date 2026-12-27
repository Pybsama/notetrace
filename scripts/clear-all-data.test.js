/**
 * Clear All Data and Clear All Settings (Settings > Backup) do what they
 * say, through the app's own code: on the web with accounts and without, in
 * the Android app without a server, and connected to one. Another person's
 * data stays.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { app, server, skip } from './fixtures/app-and-server.mjs';

const TABLES = ['notes', 'labels', 'checklist_items', 'note_labels', 'note_attachments'];
let S, solo;
test.before(async () => { if (!skip) { S = await server(true); solo = await server(false); } });
test.after(async () => { await S?.close(); await solo?.close(); });

// One of everything a user can have.
const FILL = `const L = await NoteApi.createLabel({ name: 'Home' });
  const n = await NoteApi.createNote({ title: 'List', kind: 'checklist', items: [{ text: 'milk' }], labels: [L.id], attachments: [{ url: '/uploads/a.jpg', mime: 'image/jpeg' }] });
  const t = await NoteApi.createNote({ title: 'Text', body_md: 'one' }); await NoteApi.updateNote(t.id, { body_md: 'two' });
  const b = await NoteApi.createNote({ title: 'Binned' }); await NoteApi.trashNote(b.id);
  if (base) await NoteApi.post('/api/ai/history', { role: 'user', content: 'hello' }); else await NoteApi.appendAiChat('user', 'hello');
  DB.setSetting('accentColor', 'mint'); DB.setSetting('ntfyTopic', 'mine'); DB.setSetting('aiApiKey', 'SECRET');`;
const CLEAR = `const { clearAllData, clearAllSettings } = await import('./src/lib/clear-data.js');`;
const left = (srv, u) => srv.sql((d) => {
  const who = u == null ? 'user_id IS NULL' : `user_id = ${u}`;
  const n = Object.fromEntries(TABLES.map((t) => [t, d.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE deleted_at IS NULL AND ${who}`).get().n]));
  n.chat = d.prepare(`SELECT COUNT(*) AS n FROM ai_chat_history WHERE ${who}`).get().n;
  n.versions = d.prepare(`SELECT COUNT(*) AS n FROM note_versions WHERE note_id IN (SELECT id FROM notes WHERE ${who})`).get().n;
  n.links = d.prepare(`SELECT COUNT(*) AS n FROM notes WHERE share_token IS NOT NULL AND ${who}`).get().n;
  n.shares = d.prepare(`SELECT COUNT(*) AS n FROM note_members WHERE deleted_at IS NULL AND note_id IN (SELECT id FROM notes WHERE ${who})`).get().n;
  return n;
});
const NOTHING = { notes: 0, labels: 0, checklist_items: 0, note_labels: 0, note_attachments: 0, chat: 0, versions: 0, links: 0, shares: 0 };

test('on the web, everything of theirs goes and nobody else\'s', { skip }, async () => {
  await app({ web: true, srv: S, who: 'ben' }, `${FILL} await NoteApi.addMember(t.id, { username: 'ann', role: 'edit' }); done();`);
  const before = left(S, S.ids.ben);
  const r = await app({ web: true, srv: S, who: 'ann' }, `${FILL}
    await NoteApi.createPublicLink(t.id); await NoteApi.addMember(t.id, { username: 'ben', role: 'view' });
    ${CLEAR} await clearAllData();
    done([(await NoteApi.getNotes({ view: 'notes' })).map(n => n.title), (await NoteApi.getNotes({ view: 'trash' })).length, (await NoteApi.getLabels()).length, DB.getSetting('accentColor')]);`);
  assert.deepEqual(left(S, S.ids.ann), NOTHING);
  assert.deepEqual(r, [['Text'], 0, 0, 'mint'], "only the note ben shares with her is left, and her settings");
  assert.deepEqual(left(S, S.ids.ben), before);
});

test('what an older Clear All Data left on its notes goes too', { skip }, async () => {
  S.sql((d) => {
    const id = d.prepare(`INSERT INTO notes (user_id, title, deleted_at, share_token) VALUES (?, 'Old', datetime('now'), 'old-token-0123456789')`).run(S.ids.ann).lastInsertRowid;
    d.prepare(`INSERT INTO note_attachments (uuid, user_id, note_id, url) VALUES ('old-a', ?, ?, '/uploads/old.jpg')`).run(S.ids.ann, id);
    d.prepare(`INSERT INTO note_versions (note_id, title) VALUES (?, 'v')`).run(id);
  });
  await S.call('ann', 'DELETE', '/api/data');
  assert.deepEqual(left(S, S.ids.ann), NOTHING);
});

test('on a server without accounts', { skip }, async () => {
  await app({ web: true, srv: solo }, `${FILL} ${CLEAR} await clearAllData(); done();`);
  assert.deepEqual(left(solo, null), NOTHING);
  solo.sql((d) => d.prepare(`INSERT INTO app_config (key, value) VALUES ('user:cooktraceUrl', '"http://cook.example"'), ('user:cooktraceToken', '"enc"')`).run());
  const s = await app({ web: true, srv: solo }, `DB.setSetting('accentColor', 'mint'); ${CLEAR} await clearAllSettings(); done(DB.getAllSettings());`);
  assert.deepEqual(s, { setupComplete: true });
  assert.equal(solo.sql((d) => d.prepare(`SELECT COUNT(*) AS n FROM app_config WHERE key LIKE 'user:%'`).get().n), 0, 'the CookTrace link is a credential');
});

test('in the Android app without a server', { skip }, async () => {
  const r = await app({}, `${FILL} files.set('uploads/a.jpg', 'x'); files.set('uploads/me.jpg', 'x'); DB.setSetting('localUserAvatar', 'https://app.notetrace.local/_capacitor_file_/x/uploads/me.jpg');
    await new Promise(r => setTimeout(r, 50));
    // The app's own page answers any address it has no server for (Capacitor).
    globalThis.fetch = async () => new Response('<!doctype html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    ${CLEAR} const db = await dbn.getDb();
    const count = async (t) => (await db.query('SELECT COUNT(*) AS n FROM ' + t)).values[0].n;
    await clearAllData();
    const rows = []; for (const t of [${TABLES.map((t) => `'${t}'`)}, 'note_versions', 'ai_chat_history']) rows.push(await count(t));
    const kept = [await count('user_settings') > 0, DB.getSetting('accentColor'), [...files.keys()]];
    await clearAllSettings();
    done({ rows, kept, settings: [await count('user_settings'), DB.getAllSettings()] });`);
  assert.deepEqual(r.rows, [0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(r.kept, [true, 'mint', ['uploads/me.jpg']], 'settings and the profile picture stay');
  assert.deepEqual(r.settings, [0, { setupComplete: true }]);
});

test('in the Android app connected to a server, nothing goes back up', { skip }, async () => {
  S.sql((d) => { for (const t of ['notes', 'labels']) d.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(S.ids.ben); });
  const r = await app({ srv: S, who: 'ben' }, `
    const sync = await import('./src/lib/sync.js'); const { NotesNative } = await import('./src/lib/notes-native.js');
    await NotesNative.createNote({ title: 'Sent', body_md: 'x' }); await sync.fullSync(true, true);
    await NotesNative.createNote({ title: 'Never sent', body_md: 'x' }); await dbn.dbUpsertSetting('ntfyTopic', 'waiting');
    ${CLEAR} await clearAllData(); await sync.fullSync(true, true);
    const titles = (await NotesNative.getNotes({ view: 'notes' })).map(n => n.title);
    await dbn.dbUpsertSetting('ntfyTopic', 'waiting'); await clearAllSettings(); await sync.fullSync(true, true);
    done(titles);`);
  assert.deepEqual(r, []);
  assert.deepEqual(left(S, S.ids.ben), NOTHING);
  assert.equal(S.sql((d) => d.prepare(`SELECT COUNT(*) AS n FROM user_settings WHERE user_id = ? AND deleted_at IS NULL AND key = 'ntfyTopic'`).get(S.ids.ben).n), 0);
});

test('cleared settings are not kept or used by the server', { skip }, async () => {
  const u = S.ids.ann;
  await S.call('ann', 'PUT', '/api/settings/bulk', { settings: { notifPushService: 'ntfy', ntfyTopic: 'mine', ntfyToken: 'SECRET', notifNoteReminders: true } });
  await app({ web: true, srv: S, who: 'ann' }, `${CLEAR} await clearAllSettings(); done();`);
  assert.equal(S.sql((d) => d.prepare(`SELECT COUNT(*) AS n FROM user_settings WHERE user_id = ? AND value IS NOT NULL AND key != 'setupComplete'`).get(u).n), 0, 'no value is left, the token least of all');
  const r = await fetch(`${S.base}/api/settings/push-test`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${S.tok.ann}` }, body: JSON.stringify({ service: 'ntfy' }) });
  assert.equal(r.status, 400, 'nothing to send to');
  // A row cleared before the values went with it isn't read either.
  S.sql((d) => d.prepare(`UPDATE user_settings SET value = '"old-topic"' WHERE user_id = ? AND key = 'ntfyTopic'`).run(u));
  const again = await fetch(`${S.base}/api/settings/push-test`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${S.tok.ann}` }, body: JSON.stringify({ service: 'ntfy' }) });
  assert.equal(again.status, 400);
});
