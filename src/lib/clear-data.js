/**
 * clear-data.js: Clear All Data and Clear All Settings (Settings > Backup),
 * on the server when there is one and in the Android app's own copy.
 */
import { NoteApi } from './api.js';
import { DB } from './db.js';
import { isNative, getServerUrl } from './platform.js';
import { settingPrefix } from './setting-key.js';

// Nothing the phone still holds goes back up: no sync runs until `fn` is done.
async function _withoutSync(fn) {
  const la = await import('./local-account.js');
  await la.beforeRestore();
  try { return await fn(); } finally { la.endRestore(); }
}

/** Every note, label and Trace chat message. Settings stay. */
export async function clearAllData() {
  if (!isNative) {
    await NoteApi.del('/api/data');
    // The browser's copy for working offline, and edits still waiting in it.
    await (await import('./offline-api.js')).clearOfflineData();
    return;
  }
  await _withoutSync(async () => {
    if (getServerUrl()) await NoteApi.del('/api/data');
    const { dbClearUserData } = await import('./db-native.js');
    await dbClearUserData({ settings: false });
  });
  // The files that were on them; the profile picture is a setting.
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  const avatar = String(DB.getSetting('localUserAvatar', '') || '').split('/').pop();
  const { files = [] } = await Filesystem.readdir({ path: 'uploads', directory: Directory.Data }).catch(() => ({}));
  for (const f of files) {
    const name = typeof f === 'string' ? f : f.name;
    if (name && name !== avatar) await Filesystem.deleteFile({ path: `uploads/${name}`, directory: Directory.Data });
  }
  await (await import('./note-reminders.js')).clearReminders();
  await (await import('./home-widget.js')).clearHomeWidget();
}

/** Every setting, key and password, back to its default. */
export async function clearAllSettings() {
  if (!isNative) await NoteApi.del('/api/settings');
  else await _withoutSync(async () => {
    if (getServerUrl()) await NoteApi.del('/api/settings');
    await (await (await import('./db-native.js')).getDb()).run(`DELETE FROM user_settings`, []);
  });
  const prefix = settingPrefix();
  const keys = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith(prefix)) keys.push(k);
  }
  keys.forEach(k => localStorage.removeItem(k));
  // Keep the wizard from running again: this isn't a fresh install.
  DB.setSetting('setupComplete', true);
}
