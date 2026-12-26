/**
 * Hide from Notes (TraceApps/notetrace#52).
 *
 * A label can keep its notes, and those of labels nested under it, off the
 * Notes page and the Android widget. It's the label's own, so it syncs. The
 * server still lists every note: Tasks, Reminders, search and exports need them.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { hiddenLabelIds, hiddenWith, isLabelHidden } from '../src/lib/label-tree.js';
import { widgetSnapshot } from '../src/lib/widget-snapshot.js';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const root = fileURLToPath(new URL('..', import.meta.url));
const fixtures = new URL('./fixtures/android-sync/', import.meta.url);
const req = createRequire(new URL('../server/package.json', import.meta.url));
let ready = false;
try { req('better-sqlite3'); await import('svelte/store'); ready = true; } catch { /* the server's packages are missing: those cases skip */ }
const skip = (t) => { if (!ready) { t.skip('better-sqlite3 or the app packages are missing'); return true; } return false; };

// ── A scratch server with alice (owner), bob and carol ────────────────────
const dir = ready ? mkdtempSync(join(tmpdir(), 'note-labelhide-')) : null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res) => { const s = createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
let S = null;
async function startServer() {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const secret = 'label-hide-0123456789abcdef-0123456789';
  const proc = spawn(process.execPath, ['index.js'], {
    cwd: join(root, 'server'), stdio: 'ignore',
    env: { ...process.env, PORT: String(port), DB_PATH: join(dir, 'lh.db'), UPLOADS_PATH: join(dir, 'uploads'), JWT_SECRET: secret, INSECURE_COOKIES: '1', NODE_ENV: 'test' },
  });
  for (let i = 0; i < 120; i++) { try { if ((await fetch(base + '/api/auth/status')).ok) break; } catch {} await sleep(250); }
  const jwt = req('jsonwebtoken');
  const reg = (u, tok) => fetch(base + '/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: `Bearer ${tok}` } : {}) }, body: JSON.stringify({ username: u, password: 'Str0ng-Pass-77!x' }) });
  const tokens = {};
  const first = await (await reg('alice')).json();
  tokens.alice = jwt.sign({ id: first.user.id, username: 'alice', role: 'admin', csrf: 'test' }, secret, { expiresIn: '1h' });
  for (const u of ['bob', 'carol']) {
    const made = await (await reg(u, tokens.alice)).json();
    tokens[u] = jwt.sign({ id: made.user.id, username: u, role: 'user', csrf: 'test' }, secret, { expiresIn: '1h' });
  }
  return { base, proc, tokens };
}
async function web(user, method, path, body) {
  const r = await fetch(S.base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${S.tokens[user]}` }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} ${r.status} ${t.slice(0, 200)}`);
  return t ? JSON.parse(t) : null;
}
// One run of the Android app's own sync and storage code (fixtures/android-sync).
// The phone runs as its own process, awaited (never spawnSync): a blocked
// event loop keeps fetch's idle-connection timer from running, so the next
// request here could reuse a connection the server had already closed
// ("other side closed").
function runNode(args, { timeout, ...opts }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.on('close', () => { clearTimeout(timer); resolve({ stdout, stderr }); });
  });
}
async function phone(name, code) {
  const prelude = `const { open } = await import(${JSON.stringify(new URL('app.mjs', fixtures).href)}); const p = await open();\n`;
  const db = join(dir, 'phone-' + name);
  const r = await runNode(['--import', new URL('register.mjs', fixtures).href, '--input-type=module', '-e', prelude + code], {
    cwd: root, timeout: 180_000,
    env: { ...process.env, NOTE_SERVER: S.base, PHONE_DB: db, PHONE_JAR: db + '.cookies.json', PHONE_TOKENS: JSON.stringify({ [S.base]: S.tokens }) },
  });
  const line = (r.stdout || '').split('\n').find((l) => l.startsWith('RESULT '));
  if (!line) throw new Error(`phone ${name} failed:\n${r.stdout}\n${r.stderr}`);
  return JSON.parse(line.slice(7));
}
test.before(async () => { if (ready) S = await startServer(); });
test.after(() => { try { S?.proc.kill(); } catch {} if (dir) rmSync(dir, { recursive: true, force: true }); });

const LABELS = [
  { id: 1, name: 'Work', hide_from_notes: true }, { id: 2, name: 'work/Clients' },
  { id: 3, name: 'Workshop' }, { id: 4, name: 'Home' }, { id: 5, name: 'Home/Bills', hide_from_notes: true },
];

test('a hidden label hides its nested labels too, never its parent or a name that only starts the same', () => {
  assert.deepEqual([...hiddenLabelIds(LABELS)].sort(), [1, 2, 5]);
  assert.equal(hiddenWith(LABELS, LABELS[1]).id, 1);
  assert.equal(hiddenWith(LABELS, LABELS[0]), null);
  assert.equal(hiddenWith(LABELS, LABELS[3]), null);
});

test('one hidden label is enough to hide a note; a note without one stays', () => {
  const ids = hiddenLabelIds(LABELS);
  assert.equal(isLabelHidden({ labels: [4, 2] }, ids), true);
  assert.equal(isLabelHidden({ labels: [3, 4] }, ids), false);
  assert.equal(isLabelHidden({}, ids), false);
  assert.equal(isLabelHidden({ labels: [1] }, hiddenLabelIds([])), false);
});

test('the Android widget leaves hidden notes out, pinned ones too', () => {
  const notes = [{ id: 1, title: 'Payroll', labels: [2], pinned: true, updated_at: '2' }, { id: 2, title: 'Shelf', labels: [4], updated_at: '1' }];
  assert.deepEqual(widgetSnapshot(notes, { t: (k) => k, labels: LABELS }).notes.map((n) => n.id), [2]);
  assert.deepEqual(widgetSnapshot(notes, { t: (k) => k }).notes.map((n) => n.id), [1, 2]);
});

const mk = async (who, name) => (await web(who, 'POST', '/api/labels', { name })).id;
const get = async (who, id) => (await web(who, 'GET', '/api/labels')).find((l) => l.id === id);
const EPOCH = encodeURIComponent('1970-01-01 00:00:00');

test('the switch is saved on the server, and other changes to the label leave it', async (t) => {
  if (skip(t)) return;
  const id = await mk('alice', 'Clippings');
  assert.equal((await get('alice', id)).hide_from_notes, false);
  assert.equal((await web('alice', 'PATCH', `/api/labels/${id}`, { hide_from_notes: true })).hide_from_notes, true);
  await web('alice', 'PATCH', `/api/labels/${id}`, { color: 'mint' });
  await web('alice', 'PATCH', `/api/labels/${id}`, { name: 'Cuttings' });
  assert.equal((await get('alice', id)).hide_from_notes, true);
  const n = await web('alice', 'POST', '/api/notes', { title: 'Kept', labels: [id] });
  assert.ok((await web('alice', 'GET', '/api/notes')).some((x) => x.id === n.id), 'the server still lists it');
  assert.equal((await web('alice', 'PATCH', `/api/labels/${id}`, { hide_from_notes: false })).hide_from_notes, false);
});

test('an older app never gets the new column, and what it sends leaves the switch as it is', async (t) => {
  if (skip(t)) return;
  const id = await mk('alice', 'Old phone');
  await web('alice', 'PATCH', `/api/labels/${id}`, { hide_from_notes: true });
  const old = (await web('alice', 'GET', `/api/sync/pull?since=${EPOCH}&keys=1&ro=1`)).tables.labels.find((r) => r.id === id);
  assert.ok(old && !('hide_from_notes' in old));
  assert.equal((await web('alice', 'GET', `/api/sync/pull?since=${EPOCH}&keys=1&ro=1&lh=1`)).tables.labels.find((r) => r.id === id).hide_from_notes, 1);
  await web('alice', 'POST', '/api/sync/push', { tables: { labels: [
    { client_id: 9, server_id: id, name: 'Renamed there', color: null, icon: null, position: 1, updated_at: '2999-01-01 00:00:00', deleted_at: null },
    // One the server doesn't have still goes in whole.
    { client_id: 10, server_id: 999999, name: 'Made there', color: null, icon: null, position: 2, updated_at: '2999-01-01 00:00:00', deleted_at: null }] } });
  const after = await get('alice', id);
  assert.equal(after.name, 'Renamed there');
  assert.equal(after.hide_from_notes, true);
  assert.equal((await web('alice', 'GET', '/api/labels')).find((l) => l.name === 'Made there')?.hide_from_notes, false);
});

test('it comes down to the Android app and goes back up from it', async (t) => {
  if (skip(t)) return;
  const id = await mk('bob', 'Recipes');
  await web('bob', 'PATCH', `/api/labels/${id}`, { hide_from_notes: true });
  const r = await phone('lh', `
    await p.setupSignIn('bob');
    await p.sync();
    const mine = (await p.NotesNative.getLabels()).find(l => l.name === 'Recipes');
    await p.offline(async () => {
      await p.NotesNative.updateLabel(mine.id, { hide_from_notes: false });
      await p.NotesNative.createLabel({ name: 'Made here', hide_from_notes: true });
    });
    await p.sync();
    p.done({ pulled: mine.hide_from_notes, now: (await p.NotesNative.getLabels()).find(l => l.id === mine.id).hide_from_notes });`);
  assert.deepEqual(r, { pulled: true, now: false });
  assert.equal((await get('bob', id)).hide_from_notes, false);
  assert.equal((await web('bob', 'GET', '/api/labels')).find((l) => l.name === 'Made here').hide_from_notes, true);
});

test('an app updated to know it never turns it off, and keeps what was changed before its first sync', async (t) => {
  if (skip(t)) return;
  const a = await mk('carol', 'Hidden on the web');
  const b = await mk('carol', 'Hidden on the phone');
  await phone('lh-up', `
    await p.setupSignIn('carol');
    await p.sync();
    await p.db.run('DROP TRIGGER IF EXISTS et_labels_hide_from_notes', []);
    await p.db.run('ALTER TABLE labels DROP COLUMN hide_from_notes', []);
    p.done({});`);
  await web('carol', 'PATCH', `/api/labels/${a}`, { hide_from_notes: true });
  const r = await phone('lh-up', `
    await p.dbn.dbInit();
    const marker = await p.dbn.dbGetMeta('label_hide_unknown');
    const by = async (n) => (await p.NotesNative.getLabels()).find(l => l.name === n);
    await p.offline(async () => {
      await p.NotesNative.updateLabel((await by('Hidden on the web')).id, { color: 'sky' });
      await p.NotesNative.updateLabel((await by('Hidden on the phone')).id, { hide_from_notes: true });
    });
    await p.sync();
    p.done({ marker, after: await p.dbn.dbGetMeta('label_hide_unknown'), a: (await by('Hidden on the web')).hide_from_notes, b: (await by('Hidden on the phone')).hide_from_notes });`);
  assert.deepEqual(r, { marker: '1', after: null, a: true, b: true });
  const la = await get('carol', a);
  assert.equal(la.hide_from_notes, true, 'the color went up without turning it off');
  assert.equal(la.color, 'sky');
  assert.equal((await get('carol', b)).hide_from_notes, true);
});

test('the Notes page hides only on the main list, and never while searching or filtering', () => {
  const page = read('../src/routes/Notes.svelte');
  assert.match(page, /view === 'notes' && labelId == null && !loadedQuery && !filtering \? hiddenLabelIds/);
  assert.match(page, /mergeOrder\(ordered\.map\(keyOf\), keys\)/, 'a first drag keeps the place of notes not on screen');
});
