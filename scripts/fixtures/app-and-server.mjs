/**
 * A real NoteTrace server on a scratch database, and the app itself (web, or
 * Android with or without a server) running its own modules against it, for
 * tests of what crosses between them.
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer as netServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const serverRequire = createRequire(new URL('../../server/package.json', import.meta.url));
let ready = true;
try { const D = serverRequire('better-sqlite3'); new D(':memory:').close(); } catch { ready = false; }
export const skip = !ready && 'server packages missing';
const JWT_SECRET = 'portable-json-test-0123456789abcdef01234567';
const root = fileURLToPath(new URL('../../', import.meta.url));
const PW = 'Str0ng-Pass-77!x';

/** `accounts`: admin, ann and ben (tok, ids); without, a server with no accounts. */
export async function server(accounts) {
  const s = { dir: mkdtempSync(join(tmpdir(), 'note-portable-')), tok: {}, ids: {} };
  const port = await new Promise((res) => { const n = netServer(); n.listen(0, () => { const p = n.address().port; n.close(() => res(p)); }); });
  s.base = `http://127.0.0.1:${port}`;
  mkdirSync(join(s.dir, 'uploads'));
  s.proc = spawn(process.execPath, ['index.js'], {
    cwd: join(root, 'server'), stdio: ['ignore', 'ignore', process.env.SRV_LOG ? 'inherit' : 'ignore'],
    env: { PATH: process.env.PATH, HOME: s.dir, DB_PATH: join(s.dir, 'notes.db'), UPLOADS_PATH: join(s.dir, 'uploads'), PORT: String(port), JWT_SECRET, INSECURE_COOKIES: '1', NODE_ENV: 'test', LOG_LEVEL: 'error', UPDATE_CHECK: 'off' },
  });
  for (let i = 0; ; i++) {
    try { if ((await fetch(s.base + '/api/auth/status')).ok) break; } catch { /* not up yet */ }
    if (i > 300) throw new Error('server did not start');
    await new Promise((r) => setTimeout(r, 100));
  }
  s.sql = (fn) => { const d = new (serverRequire('better-sqlite3'))(join(s.dir, 'notes.db')); try { return fn(d); } finally { d.close(); } };
  s.call = async (who, method, path, body) => {
    const r = await fetch(s.base + path, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${s.tok[who]}` } : {}) }, body: body == null ? undefined : JSON.stringify(body) });
    const data = await r.json().catch(() => null);
    assert.ok(r.ok, `${method} ${path} -> ${r.status} ${JSON.stringify(data)}`);
    return data;
  };
  if (accounts) {
    await s.call(null, 'POST', '/api/auth/register', { username: 'admin', password: PW });
    s.tok.admin = (await s.call(null, 'POST', '/api/auth/login', { username: 'admin', password: PW })).token;
    s.ids.admin = 1;
    for (const name of ['ann', 'ben']) {
      const { user } = await s.call('admin', 'POST', '/api/auth/register', { username: name, password: PW, role: 'user' });
      s.ids[name] = user.id;
      s.tok[name] = serverRequire('jsonwebtoken').sign({ id: user.id, username: name, role: 'user' }, JWT_SECRET, { expiresIn: '1h' });
    }
  } else s.sql((d) => d.prepare(`INSERT OR REPLACE INTO app_config (key, value) VALUES ('single_user_mode', '1')`).run());
  s.close = async () => { await new Promise((r) => { s.proc.once('exit', r); s.proc.kill(); }); rmSync(s.dir, { recursive: true, force: true }); };
  return s;
}

/** The app itself, in one place: `web` in a browser, else the Android app; `srv` its server, `who` signed in. */
export async function app({ web = false, srv = null, who = null }, script) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME || '/tmp' };
  const out = await new Promise((res, rej) => execFile(process.execPath, ['--import', './scripts/fixtures/android-sync/register.mjs', '--input-type=module', '-e', `
    const { Filesystem, Capacitor } = await import('@capacitor/core');
    const base = ${JSON.stringify(srv?.base || null)}, token = ${JSON.stringify(who ? srv.tok[who] : null)}, uid = ${JSON.stringify(who ? srv.ids[who] : null)};
    if (${web}) {
      Capacitor.isNativePlatform = () => false;
      const real = globalThis.fetch;
      globalThis.fetch = (u, i = {}) => real(String(u).startsWith('/') ? base + u : u, { ...i, headers: { ...i.headers, ...(token ? { Authorization: 'Bearer ' + token } : {}) } });
      if (uid) localStorage.setItem('wl:userId', String(uid));
    } else {
      localStorage.setItem('note:nativeMode', base ? 'server' : 'local'); localStorage.setItem('wl:userId', String(uid || 1));
    }
    const files = new Map();
    Capacitor.convertFileSrc = u => u.replace('file://', 'https://app.notetrace.local/_capacitor_file_');
    Filesystem.readdir = async ({ path }) => ({ files: [...files.keys()].filter(f => f.startsWith(path + '/')).map(f => ({ name: f.slice(path.length + 1) })) });
    Filesystem.deleteFile = async ({ path }) => { files.delete(path); return {}; };
    Filesystem.stat = async ({ path }) => { if (!files.has(path)) throw new Error('none'); return {}; };
    Filesystem.writeFile = async ({ path, data }) => { files.set(path, data); return {}; };
    Filesystem.getUri = async ({ path }) => ({ uri: 'file:///data/user/0/app/files/' + path });
    const fs = await import('node:fs');
    const platform = await import('./src/lib/platform.js');
    const dbn = await import('./src/lib/db-native.js');
    if (!${web}) await dbn.dbInit();
    if (!${web} && base) { platform.setServerUrl(base); platform.setAuthToken(token); }
    const { DB } = await import('./src/lib/db.js');
    const { NoteApi } = await import('./src/lib/api.js');
    const { buildExport, applyImport } = await import('./src/lib/portable-json.js');
    await import('./src/stores/settings.js');
    const save = (f, d) => fs.writeFileSync(f, JSON.stringify(d));
    const load = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
    const done = (x) => { console.log('RESULT ' + JSON.stringify(x ?? null)); process.exit(0); };
    ${script}
  `], { cwd: root, env, encoding: 'utf8', maxBuffer: 1e8 }, (e, stdout, stderr) => (e ? rej(new Error(stderr || e.message)) : res(stdout))));
  return JSON.parse(out.split('RESULT ').pop());
}
