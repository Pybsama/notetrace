/**
 * local-backup.js — local-mode snapshot export/import for the Android
 * native app. When `getNativeMode() === 'local'` and no server is set,
 * the existing "Portable JSON Export" UI in Settings → Backup needs
 * to dump the on-device SQLite database (db-native.js), not the empty
 * IndexedDB shim. This module is the bridge.
 *
 * Snapshot shape:
 *   {
 *     format: 'notetrace-local-snapshot',
 *     version: 1,
 *     created_at: 'ISO',
 *     tables: { notes: [...rows], user_settings: [...], ... },
 *     settings: { key: value, ... },
 *     images: { 'uploads/img_123.jpg': '<base64>', ... }   // optional
 *   }
 *
 * Images are walked out of @capacitor/filesystem's Data directory and
 * base64-encoded inline so a single .json file is fully portable. Large
 * libraries can opt out via { includeImages: false }.
 *
 * Round-trip is best-effort: import re-inserts every row with its
 * original id where possible (so cross-FK references survive), and
 * rewrites image paths if the platform reassigns file URIs.
 */

import { isNative, getServerUrl, resolveAssetUrl } from './platform.js';
import { getDb, LOCAL_USER_ID } from './db-native.js';
import { Filesystem, Directory } from '@capacitor/filesystem';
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
 * Dump the entire local DB to a single JSON object. Caller decides what
 * to do with it (download, share-sheet, save to Filesystem, etc.).
 *
 * @param {object} [opts]
 * @param {boolean} [opts.includeImages=true] base64-inline every file in
 *        the Data/uploads directory. Disable for a smaller dump.
 */
export async function exportLocalSnapshot(opts = {}) {
  if (!isNative) throw new Error('Local snapshot is only available in the Android app');
  const includeImages = opts.includeImages !== false;
  const db = await getDb();

  const tables = {};
  for (const t of TABLES) {
    try { tables[t] = await _selectAll(db, t); }
    catch (e) { tables[t] = { error: e.message || 'failed' }; }
  }

  // user_settings is in `tables` already (keyed list); also surface a
  // settings map for convenience.
  const settingsMap = {};
  for (const row of tables.user_settings || []) {
    if (row && row.key) settingsMap[row.key] = row.value;
  }

  // Whose copy this is (server, account, when it was made), so a restore
  // knows whether its ids mean anything there (lib/local-account.js).
  let account = null;
  try { account = await (await import('./local-account.js')).copyTag(); } catch { /* untagged */ }

  const out = {
    format: 'notetrace-local-snapshot',
    version: 1,
    created_at: new Date().toISOString(),
    account,
    tables,
    settings: settingsMap,
  };

  if (includeImages) {
    out.images = await _readUploads();
  }
  return out;
}

async function _readUploads() {
  const images = {};
  let entries;
  try {
    const list = await Filesystem.readdir({ path: 'uploads', directory: Directory.Data });
    entries = list?.files || [];
  } catch {
    return images;
  }
  for (const f of entries) {
    // f may be a string (older plugin) or { name, type } object.
    const name = typeof f === 'string' ? f : (f.name || '');
    if (!name) continue;
    try {
      const data = await Filesystem.readFile({
        path: `uploads/${name}`,
        directory: Directory.Data,
      });
      images[`uploads/${name}`] = typeof data?.data === 'string' ? data.data : '';
    } catch {}
  }
  return images;
}

/**
 * Apply a previously-exported snapshot to the local DB. Existing rows
 * with the same id are overwritten; new rows are inserted with their
 * original id where possible so cross-FK references in the dump
 * remain valid.
 *
 * Images: written back to Filesystem in the Data/uploads directory at
 * their original relative path. Existing files with the same name are
 * overwritten.
 */
/**
 * Build a ZIP backup of the local DB. Same data as exportLocalSnapshot
 * but split: `database.json` with every table, plus a real `uploads/`
 * directory with the image files (not base64-inlined). Easier to
 * inspect and to restore selectively than the single-JSON form.
 */
export async function exportLocalZip() {
  if (!isNative) throw new Error('Local backup ZIP is only available in the Android app');
  const JSZipMod = await import('jszip');
  const JSZip = JSZipMod.default || JSZipMod;
  const zip = new JSZip();

  // Tables + settings → database.json. Strip the images field so the
  // single-file fallback (JSON snapshot) and this ZIP form share the
  // same tables payload.
  const snapshot = await exportLocalSnapshot({ includeImages: false });
  zip.file('database.json', JSON.stringify({
    format: snapshot.format,
    version: snapshot.version,
    created_at: snapshot.created_at,
    account: snapshot.account,
    tables: snapshot.tables,
    settings: snapshot.settings,
  }, null, 2));

  // Manifest with format identity + app version so future importers
  // can detect / migrate.
  zip.file('manifest.json', JSON.stringify({
    format: 'notetrace-local-zip',
    version: 1,
    created_at: snapshot.created_at,
    tables: Object.keys(snapshot.tables || {}),
  }, null, 2));

  // Images as real files inside uploads/. Each entry's filename in
  // the snapshot.images map is already prefixed with `uploads/` so
  // we just write them through.
  let entries;
  try {
    const list = await Filesystem.readdir({ path: 'uploads', directory: Directory.Data });
    entries = list?.files || [];
  } catch {
    entries = [];
  }
  for (const f of entries) {
    const name = typeof f === 'string' ? f : (f.name || '');
    if (!name) continue;
    try {
      const data = await Filesystem.readFile({
        path: `uploads/${name}`,
        directory: Directory.Data,
      });
      const b64 = typeof data?.data === 'string' ? data.data : '';
      if (b64) zip.file(`uploads/${name}`, b64, { base64: true });
    } catch {}
  }

  return zip.generateAsync({ type: 'blob' });
}

/**
 * Restore from a ZIP previously produced by exportLocalZip. Inverse
 * of that function — reads database.json + every file under uploads/
 * back into the local DB and Filesystem.
 */
export async function importLocalZip(zipBlob) {
  if (!isNative) throw new Error('Local backup import is only available in the Android app');
  const JSZipMod = await import('jszip');
  const JSZip = JSZipMod.default || JSZipMod;
  const zip = await JSZip.loadAsync(zipBlob);

  const dbFile = zip.file('database.json');
  if (!dbFile) throw new Error('Not a NoteTrace local backup ZIP (missing database.json)');
  const dbText = await dbFile.async('string');
  const snapshot = JSON.parse(dbText);
  if (snapshot.format !== 'notetrace-local-snapshot') {
    throw new Error('Unrecognised backup format');
  }

  // Hydrate images sub-map back to base64 inlined (importLocalSnapshot
  // expects that shape).
  snapshot.images = snapshot.images || {};
  const imageFiles = [];
  zip.forEach((path) => { if (path.startsWith('uploads/')) imageFiles.push(path); });
  for (const path of imageFiles) {
    const entry = zip.file(path);
    if (!entry) continue;
    try { snapshot.images[path] = await entry.async('base64'); }
    catch {}
  }
  return importLocalSnapshot(snapshot);
}

export async function importLocalSnapshot(snapshot) {
  if (!isNative) throw new Error('Local snapshot import is only available in the Android app');
  if (!snapshot || snapshot.format !== 'notetrace-local-snapshot') {
    throw new Error('Not a NoteTrace local snapshot');
  }
  const db = await getDb();
  // Nothing still syncing writes into the copy while it's replaced.
  const la = await import('./local-account.js');
  if (getServerUrl()) await la.beforeRestore();
  try {

    // Tables — clear + bulk insert. Each row keeps its id so cross-FK
    // references inside the snapshot remain valid after import.
    for (const t of TABLES) {
      const rows = snapshot.tables?.[t];
      if (!Array.isArray(rows)) continue;
      await db.run(`DELETE FROM ${t}`, []);
      for (const row of rows) {
        const cols = Object.keys(row);
        const values = cols.map(k => {
          const v = row[k];
          if (v === undefined) return null;
          if (typeof v === 'object' && v !== null) return JSON.stringify(v);
          return v;
        });
        const ph = cols.map(() => '?').join(', ');
        try {
          await db.run(`INSERT INTO ${t} (${cols.join(', ')}) VALUES (${ph})`, values);
        } catch {}
      }
    }

    await _writeUploads(snapshot.images);

    // Connected to a server: the backup's ids are kept only when it was made
    // from this same account there; otherwise its rows go up as new, once.
    // In local mode, where the data came from is no longer known.
  } catch (e) {
    la.endRestore();
    throw e;
  }
  const as = await la.afterRestore(snapshot.account);
  return { ok: true, as };
}

// Images and files: write each base64 blob back to Data/uploads.
async function _writeUploads(images, { keep = new Set() } = {}) {
  if (!images || typeof images !== 'object') return;
  for (const [path, b64] of Object.entries(images)) {
    // Only ever a file in uploads: a backup can name any path.
    if (!b64 || !UPLOAD_PATH.test(path) || keep.has(path.slice(8))) continue;
    try { await Filesystem.writeFile({ path, data: b64, directory: Directory.Data, recursive: true }); } catch {}
  }
}
const UPLOAD_PATH = /^uploads\/[^/\\]+$/;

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
  const { uri } = await Filesystem.getUri({ path: 'uploads/x', directory: Directory.Data });
  const at = resolveAssetUrl(uri).slice(0, -1);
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
  await _writeUploads(Object.fromEntries(Object.entries(images).filter(([p]) => wanted.has(p))), { keep: here });
  if (writes.length) await db.executeSet(writes);
  return { added: plan.added, already: plan.already, inTrash: plan.inTrash, files: plan.files };
}
