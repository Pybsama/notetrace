/**
 * What a phone connected to a server hands it.
 *
 * Push All (Settings > Server Connection) sends everything on the phone, the
 * pictures too: a server that lost its data gets the whole library back.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { app, server, skip } from './fixtures/app-and-server.mjs';

let S;
test.before(async () => { if (!skip) S = await server(true); });
test.after(async () => { await S?.close(); });

test('a server that lost everything gets the notes, labels and pictures again', { skip }, async () => {
  const n = await app({ srv: S, who: 'ann' }, `
    const { fullSync, pushAllFromDevice } = await import('./src/lib/sync.js');
    const L = await NoteApi.createLabel({ name: 'Home' });
    await NoteApi.createNote({ title: 'List', kind: 'checklist', items: [{ text: 'milk' }], labels: [L.id], attachments: [{ url: '/uploads/a.jpg', mime: 'image/jpeg' }] });
    await fullSync(true);
    const D = (await import('./server/node_modules/better-sqlite3/lib/index.js')).default;
    const d = new D(${JSON.stringify(S && S.dir)} + '/notes.db');
    const T = ['notes', 'labels', 'checklist_items', 'note_labels', 'note_attachments'];
    const count = () => T.map(t => d.prepare('SELECT COUNT(*) AS n FROM ' + t + ' WHERE deleted_at IS NULL AND user_id = ' + uid).get().n);
    const before = count();
    d.pragma('foreign_keys = OFF');
    for (const t of T) d.exec('DELETE FROM ' + t);
    const r = await pushAllFromDevice();
    done([before, r?.ok, count()]);`);
  assert.deepEqual(n, [[1, 1, 1, 1, 1], true, [1, 1, 1, 1, 1]]);
});

test('the notes chosen on a connected phone are the ones the watch gets', { skip }, async () => {
  const titles = await app({ srv: S, who: 'ben' }, `
    const { fullSync } = await import('./src/lib/sync.js');
    const { watchNoteId } = await import('./src/lib/watch-relay.js');
    for (const title of ['One', 'Two', 'Three']) await NoteApi.createNote({ title });
    await fullSync(true);
    const two = (await NoteApi.getNotes({ view: 'notes' })).find(n => n.title === 'Two');
    if (two.id === two.server_id) throw new Error('the ids have to differ for this test');
    const { watchNotes } = await import('./src/stores/settings.js');
    watchNotes.set([watchNoteId(two, true)]);
    let got;
    for (let i = 0; i < 40; i++) { // until the setting is saved there
      await new Promise(r => setTimeout(r, 500)); await fullSync(true);
      got = (await (await fetch(base + '/api/notes?slim=1&watch=1', { headers: { Authorization: 'Bearer ' + token } })).json()).map(n => n.title);
      if (got.length < 3) break;
    }
    done(got);`);
  assert.deepEqual(titles, ['Two']);
});
