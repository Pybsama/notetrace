/**
 * Export JSON on a phone connected to a server: what it holds is never less
 * than what's on the phone. The rest of Export JSON and Import JSON is in
 * data-import.test.js.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { app, server, skip } from './fixtures/app-and-server.mjs';

let S;
test.before(async () => { if (!skip) S = await server(true); });
test.after(async () => { await S?.close(); });

test('a note not sent yet is in the file, and imports into the account once', { skip }, async () => {
  const [file, ahead] = await app({ srv: S, who: 'ann' }, `
    await dbn.dbInit();
    const db = await dbn.getDb();
    await db.run("INSERT INTO notes (user_id, title, body_md, kind, created_at, updated_at, sync_status) VALUES (?, 'Only here', 'x', 'text', '2026-01-01 00:00:00', '2026-01-01 00:00:00', 'pending')", [uid]);
    done([await buildExport(), await dbn.dbCountUnsynced({ settings: false })]);`);
  assert.equal(ahead, 1);
  assert.deepEqual(file.tables.notes.map((n) => n.title), ['Only here']);
  const take = `const r = await applyImport(${JSON.stringify(file)}); done([r.added, r.already]);`;
  assert.deepEqual(await app({ web: true, srv: S, who: 'ann' }, take), [1, 0]);
  assert.deepEqual(await app({ web: true, srv: S, who: 'ann' }, take), [0, 1]);
});

test("the phone's copy when the server can't be reached; the server's own when it can", { skip }, async () => {
  const run = (down) => app({ srv: S, who: 'ben' }, `
    const db = await dbn.getDb();
    await db.run("INSERT INTO notes (user_id, server_id, title, body_md, kind, sync_status) VALUES (?, 9, 'Copy', 'x', 'text', 'synced')", [uid]);
    if (${down}) platform.setServerUrl('http://127.0.0.1:9');
    const f = await buildExport(); done([f.format, (f.tables || f).notes.map(n => n.title)]);`);
  assert.deepEqual(await run(true), ['notetrace-local-snapshot', ['Copy']]);
  assert.deepEqual(await run(false), ['notetrace-export', []]);
});
