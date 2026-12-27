/**
 * local-backup.js: the Android app's own backup, made and restored on the
 * phone (Settings > Backup without a server, and the scheduled ones).
 *
 * exportLocalZip makes a zip: database.json, manifest.json, and every file
 * under uploads/. database.json:
 *   {
 *     format: 'notetrace-local-snapshot',
 *     version: 2,
 *     created_at: 'ISO',
 *     account: whose copy it is (lib/local-account.js),
 *     tables: { notes: [...rows], user_settings: [...], ... },
 *     settings: { key: value, ... }
 *   }
 * `settings` is everything the app keeps in localStorage, where it reads its
 * settings from (user_settings only has the ones a server would keep). In a
 * version 1 backup it's just the table's rows again.
 *
 * Restoring replaces everything with the backup, or (anything wrong with
 * the file, storage full) changes nothing.
 */

import { isNative, getServerUrl, resolveAssetUrl } from './platform.js';
import { getDb, dbExec, LOCAL_USER_ID } from './db-native.js';
import { DB } from './db.js';
import { isBackedUpSetting, settingsToKeep } from './setting-backup.js';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Capacitor } from '@capacitor/core';
import { IMPORT_TABLES, exportTables, planImport } from './data-import.js';

// Every table the local database has, less sync bookkeeping (sync_log,
// sync_meta), which belongs to this device rather than to the data.
const TABLES = ['notes', 'labels', 'checklist_items', 'note_labels', 'note_attachments', 'note_versions', 'user_settings', 'ai_chat_history'];

async function _selectAll(db, table) {
  const r = await db.query(`SELECT * FROM ${table}`, []);
  // server_base is this device's sync bookkeeping (the server's copy of a
  // row), not data: left out, so a backup restores into an app without it.
  return (r?.values || []).map(({ server_base, ...row }) => row);
}

/**
 * The phone's tables and settings as one object (a zip's database.json).
 * With `includeImages`, its files too, as Export JSON has them.
 */
export async function exportLocalSnapshot({ includeImages = false } = {}) {
  if (!isNative) throw new Error('Local snapshot is only available in the Android app');
  const db = await getDb();

  const tables = {};
  for (const t of TABLES) tables[t] = await _selectAll(db, t);
  tables.user_settings = tables.user_settings.filter(r => isBackedUpSetting(r.key));

  // Whose copy this is (server, account, when it was made), so a restore
  // knows whether its ids mean anything there (lib/local-account.js).
  let account = null;
  try { account = await (await import('./local-account.js')).copyTag(); } catch { /* untagged */ }

  const images = {};
  if (includeImages) for await (const { path, data } of _uploads()) if (data != null) images[path] = data;

  return {
    format: 'notetrace-local-snapshot',
    version: 2,
    created_at: new Date().toISOString(),
    account,
    tables,
    settings: settingsToKeep(),
    ...(includeImages ? { images } : {}),
  };
}

/** Every file in the app's uploads folder, one at a time: { path: 'uploads/<name>', data: base64 | null }. */
async function* _uploads() {
  let entries;
  try {
    const list = await Filesystem.readdir({ path: 'uploads', directory: Directory.Data });
    entries = list?.files || [];
  } catch {
    return; // no folder yet: nothing was ever attached
  }
  for (const f of entries) {
    // f may be a string (older plugin) or { name, type } object.
    const name = typeof f === 'string' ? f : (f.name || '');
    if (!name || f.type === 'directory') continue;
    const path = `uploads/${name}`;
    let data = null;
    try {
      const r = await Filesystem.readFile({ path, directory: Directory.Data });
      if (typeof r?.data === 'string') data = r.data;
    } catch { /* reported by the caller */ }
    yield { path, data };
  }
}

/**
 * The backup as a zip blob. A file that couldn't be read is left out and
 * named in the blob's `missed`, so whoever saves it can say so.
 */
export async function exportLocalZip() {
  if (!isNative) throw new Error('Local backup ZIP is only available in the Android app');
  const JSZipMod = await import('jszip');
  const JSZip = JSZipMod.default || JSZipMod;
  const zip = new JSZip();

  const snapshot = await exportLocalSnapshot();
  zip.file('database.json', JSON.stringify(snapshot, null, 2));

  // Manifest with format identity + app version so future importers
  // can detect / migrate.
  zip.file('manifest.json', JSON.stringify({
    format: 'notetrace-local-zip',
    version: 1,
    created_at: snapshot.created_at,
    tables: Object.keys(snapshot.tables),
  }, null, 2));

  const missed = [];
  for await (const { path, data } of _uploads()) {
    if (data == null) missed.push(path);
    else zip.file(path, data, { base64: true });
  }

  const blob = await zip.generateAsync({ type: 'blob' });
  blob.missed = missed;
  return blob;
}

const _notABackup = () => Object.assign(new Error('Not a NoteTrace backup file'), { code: 'NOT_A_BACKUP' });

/** Restore from a zip exportLocalZip made. */
export async function importLocalZip(zipBlob) {
  if (!isNative) throw new Error('Local backup import is only available in the Android app');
  const JSZipMod = await import('jszip');
  const JSZip = JSZipMod.default || JSZipMod;
  let zip, snapshot;
  try {
    zip = await JSZip.loadAsync(zipBlob);
    snapshot = JSON.parse(await zip.file('database.json').async('string'));
  } catch { throw _notABackup(); }

  const images = { ...(snapshot?.images || {}) };
  for (const entry of Object.values(zip.files)) {
    if (!entry.dir && entry.name.startsWith('uploads/')) images[entry.name] = await entry.async('base64');
  }
  return importLocalSnapshot({ ...snapshot, images });
}

// A file's address holds where this app keeps its files, which another
// phone may keep elsewhere: the backup's own files get their address here.
async function _addressesHere(paths) {
  const names = new Set(paths.map(p => p.slice('uploads/'.length)));
  if (!names.size) return v => v;
  const { uri } = await Filesystem.getUri({ path: 'uploads', directory: Directory.Data });
  const here = String(Capacitor.convertFileSrc(uri)).replace(/\/+$/, '');
  const fix = v => {
    if (typeof v === 'string') {
      if (!v.includes('/_capacitor_file_/')) return v;
      return v.replace(/https?:\/\/[^\s"'()<>\\]+?\/_capacitor_file_\/[^\s"'()<>\\]*?\/uploads\/([^\s"'()<>\\/?#]+)/g,
        (all, name) => (names.has(name) ? `${here}/${name}` : all));
    }
    if (Array.isArray(v)) return v.map(fix);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fix(x)]));
    return v;
  };
  return fix;
}

/** Restore a snapshot (exportLocalSnapshot), with its files in `images`. */
export async function importLocalSnapshot(snapshot) {
  if (!isNative) throw new Error('Local snapshot import is only available in the Android app');
  if (snapshot?.format !== 'notetrace-local-snapshot' || !snapshot.tables || typeof snapshot.tables !== 'object') throw _notABackup();
  const db = await getDb();
  // Nothing still syncing writes into the copy while it's replaced.
  const la = await import('./local-account.js');
  if (getServerUrl()) await la.beforeRestore();
  let here;
  try {
    // Files first (only into the uploads folder): with the storage full it
    // stops here, and nothing was replaced.
    const files = Object.entries(snapshot.images || {})
      .map(([p, b64]) => [p.replace(/^\/+/, ''), b64])
      .filter(([p, b64]) => typeof b64 === 'string' && UPLOAD_PATH.test(p));
    for (const [path, data] of files) {
      await Filesystem.writeFile({ path, data, directory: Directory.Data, recursive: true });
    }
    here = await _addressesHere(files.map(([p]) => p));

    // Then every table in one go: all of it or none. Each row keeps its id,
    // so what points at it still does.
    const statements = [];
    for (const t of TABLES) {
      const rows = Array.isArray(snapshot.tables[t]) ? snapshot.tables[t] : [];
      if (t === 'user_settings') {
        for (const { key } of (await db.query(`SELECT DISTINCT key FROM user_settings`, []))?.values || []) {
          if (isBackedUpSetting(key)) statements.push({ statement: `DELETE FROM user_settings WHERE key = ?`, values: [key] });
        }
      } else statements.push({ statement: `DELETE FROM ${t}`, values: [] });
      // Only this version's columns: a backup from a newer one may have others.
      const known = new Set(((await db.query(`PRAGMA table_info(${t})`, []))?.values || []).map(c => c.name));
      for (const row of rows) {
        // A setting is known by its key; its id could be a kept one's.
        const cols = Object.keys(row).filter(c => known.has(c) && !(t === 'user_settings' && c === 'id'));
        if (!cols.length || (t === 'user_settings' && !isBackedUpSetting(row.key))) continue;
        statements.push({
          statement: `INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
          values: cols.map(c => {
            const v = here(row[c] ?? null);
            return v !== null && typeof v === 'object' ? JSON.stringify(v) : v;
          }),
        });
      }
    }
    await dbExec(statements);
  } catch (e) {
    la.endRestore();
    throw e;
  }
  // The settings the app reads, without a server (connected, they come from
  // the account).
  if (!getServerUrl()) _restoreSettings(snapshot, here);
  // Connected to a server: the backup's ids are kept only when it was made
  // from this same account there; otherwise its rows go up as new, once.
  // In local mode, where the data came from is no longer known.
  const as = await la.afterRestore(snapshot.account);
  return { ok: true, as };
}

function _restoreSettings(snapshot, here) {
  if (snapshot.version >= 2 && snapshot.settings) {
    // One that isn't in the backup wasn't set then.
    for (const key of Object.keys(settingsToKeep())) if (!(key in snapshot.settings)) DB.removeSetting(key);
    for (const [key, value] of Object.entries(snapshot.settings)) if (isBackedUpSetting(key)) DB.setSetting(key, here(value));
    return;
  }
  for (const r of Array.isArray(snapshot.tables.user_settings) ? snapshot.tables.user_settings : []) {
    if (!isBackedUpSetting(r.key) || r.deleted_at || r.value == null) continue;
    let value; try { value = JSON.parse(r.value); } catch { value = r.value; }
    DB.setSetting(r.key, here(value));
  }
}

// Files of an import, never over one that's here. With the storage full it
// throws, before anything else of the import is written.
async function _writeUploads(images, keep) {
  for (const [path, data] of Object.entries(images)) {
    if (!data || !UPLOAD_PATH.test(path) || keep.has(path.slice('uploads/'.length))) continue;
    await Filesystem.writeFile({ path, data, directory: Directory.Data, recursive: true });
  }
}
const UPLOAD_PATH = /^uploads\/(?!\.{1,2}$)[^/\\]+$/;

/**
 * Import JSON in Local mode: the file is added to what's on the phone
 * (lib/data-import.js), all of it or none of it, and nothing here is
 * changed or removed. Replacing everything is Restore From ZIP. Takes a
 * phone's own file or a server's. Settings are the caller's to apply.
 * Returns { added, already, inTrash, files }, or null when it isn't an export.
 */
export async function importIntoLocal(data) {
  if (!isNative) throw new Error('Local import is only available in the Android app');
  const file = exportTables(data);
  if (!file) return null;
  const db = await getDb();
  const existing = {}, nextId = {};
  const seq = Object.fromEntries(((await db.query(`SELECT name, seq FROM sqlite_sequence`, []))?.values || []).map(r => [r.name, r.seq]));
  for (const t of IMPORT_TABLES) {
    existing[t] = await _selectAll(db, t);
    nextId[t] = existing[t].reduce((n, r) => Math.max(n, r.id || 0), seq[t] || 0) + 1;
  }
  // A phone's own file brings its pictures and files; a server's only says
  // where they were on that server.
  const images = data.format === 'notetrace-local-snapshot' && data.images && typeof data.images === 'object' ? data.images : {};
  let here = new Set();
  try {
    here = new Set((await Filesystem.readdir({ path: 'uploads', directory: Directory.Data })).files.map(f => (typeof f === 'string' ? f : f.name)));
  } catch { /* none yet */ }
  // The folder's address ends in / on Android, whichever way it's asked for.
  const { uri } = await Filesystem.getUri({ path: 'uploads', directory: Directory.Data });
  const at = `${resolveAssetUrl(uri).replace(/\/+$/, '')}/`;
  const keep = v => {
    const name = v.split('?')[0].split('/').pop();
    return UPLOAD_PATH.test(`uploads/${name}`) && (images[`uploads/${name}`] || here.has(name)) ? at + name : null;
  };
  const plan = planImport(file, { existing, nextId, keep, now: new Date().toISOString().replace('T', ' ').replace('Z', '') });

  const writes = plan.inserts.map(({ table, row }) => {
    const full = { ...row, ...(table === 'note_versions' ? {} : { user_id: LOCAL_USER_ID, sync_status: 'pending' }) };
    const cols = Object.keys(full);
    return { statement: `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, values: cols.map(c => full[c]) };
  });
  // Only the files of what's being added, and never over one that's here.
  const wanted = new Set(plan.inserts.filter(i => i.table === 'note_attachments').flatMap(i => [i.row.url, i.row.preview_url]).filter(Boolean).map(v => `uploads/${v.split('/').pop()}`));
  await _writeUploads(Object.fromEntries(Object.entries(images).filter(([p]) => wanted.has(p))), here);
  if (writes.length) await db.executeSet(writes);
  return { added: plan.added, already: plan.already, inTrash: plan.inTrash, files: plan.files };
}
