/**
 * Settings > Backup > Portable JSON: the file Export JSON makes, and what
 * Import JSON does with one. The rows come from wherever the data is: the
 * server, or this phone in Local mode.
 */
import { NoteApi } from './api.js';
import { DB } from './db.js';
import { isNative, getServerUrl } from './platform.js';
import { exportTables, exportedTables } from './data-import.js';
import { cleanTemplates } from './note-templates.js';
import { SECRET_SET } from './secret-set.js';
import { USER_PREFS, DEVICE_PREFS, bulkSet } from '../stores/settings.js';

// Lists of note ids, which mean nothing in another account.
const HOLDS_IDS = ['noteOrder', 'watchNotes'];

// Tokens and keys, and what they'd be said to work with. The file is for
// passing on, so they stay here. A test checks every secret the server
// knows (server/lib/secret-setting-keys.js) is listed.
export const NOT_EXPORTED = new Set([
  'aiApiKey', 'ntfyToken', 'gotifyToken',
  // Whoever knows these can send there, or read along.
  'appriseUrl', 'ntfyTopic',
  'aiKeyVerified', ...HOLDS_IDS,
]);

const SENT_TO = [['gotifyUrl', 'gotifyToken'], ['ntfyUrl', 'ntfyToken'], ['aiBaseUrl', 'aiApiKey']];

const _local = () => isNative && !getServerUrl();

export async function buildExport() {
  const settings = Object.fromEntries(Object.entries(DB.getAllSettings() || {}).filter(([k]) => USER_PREFS.has(k) && !NOT_EXPORTED.has(k)));
  // Only what an import takes: no public links, nobody else's ids.
  let data = null;
  // A connected phone's own copy, when it has changes the server doesn't,
  // or the server can't be reached.
  const connected = isNative && !!getServerUrl();
  const ahead = connected && await (await import('./db-native.js')).dbCountUnsynced({ settings: false });
  if (!_local() && !ahead) {
    try { data = await NoteApi.exportData(); } catch (e) { if (!connected || e.status) throw e; }
  }
  if (data) {
    return { format: data.format, version: data.version, exportedAt: data.exportedAt, ...exportedTables(exportTables(data)), settings };
  }
  const { exportLocalSnapshot } = await import('./local-backup.js');
  const { account, ...copy } = await exportLocalSnapshot({ includeImages: true });
  return { ...copy, tables: exportedTables(exportTables(copy)), settings };
}

// A file's settings. The Android app's own files before version 2 hold them
// as its database does, as JSON text. A token this app never showed (all
// dots) says nothing.
function _fileSettings(data) {
  const old = data.format === 'notetrace-local-snapshot' && !(data.version >= 2);
  const read = v => { if (!old || typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return v; } };
  return Object.fromEntries(Object.entries(data.settings || {}).map(([k, v]) => [k, read(v)]).filter(([, v]) => v !== SECRET_SET));
}

/**
 * Adds a file to what's here. Returns { added, already (how many notes),
 * inTrash (how many of those are in the trash here), files (how many
 * pictures and files were left out), changed, settingsOnly },
 * or null when it isn't a NoteTrace export.
 */
export async function applyImport(data) {
  const file = exportTables(data);
  if (!file) return null;
  let done = { added: {}, already: {}, files: 0 };
  const settingsOnly = !Object.values(file).some(rows => rows.length);
  if (!settingsOnly) {
    if (_local()) {
      const { importIntoLocal } = await import('./local-backup.js');
      done = await importIntoLocal(data);
    } else {
      done = await NoteApi.importData({ format: 'notetrace-export', version: 1, ...exportedTables(file) });
    }
  }
  const settings = Object.fromEntries(Object.entries(_fileSettings(data)).filter(([k]) => (USER_PREFS.has(k) || DEVICE_PREFS.has(k)) && !HOLDS_IDS.includes(k)));
  // A file never gets to send a token or key kept here to an address of its
  // own: the address stays too, unless the file brings its own secret.
  for (const [address, secret] of SENT_TO) {
    if (DB.getSetting(secret, '') && !settings[secret]) delete settings[address];
  }
  // Note templates are added to the ones here, never put in their place.
  if ('noteTemplates' in settings) settings.noteTemplates = cleanTemplates([...cleanTemplates(DB.getSetting('noteTemplates', [])), ...cleanTemplates(settings.noteTemplates)]);
  await bulkSet(settings);
  return {
    added: done.added.notes || 0, already: done.already.notes || 0, inTrash: done.inTrash || 0, files: done.files || 0,
    changed: Object.keys(done.added).length > 0, settingsOnly,
  };
}
