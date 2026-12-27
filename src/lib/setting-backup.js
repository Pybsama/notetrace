/**
 * setting-backup.js: which of the app's settings go into a backup or an
 * export. Left out, and left as they are by a restore: keys and passwords
 * (the file is in the open) and whether this device's key was tested, this
 * phone's own backup schedule and lock, and other accounts' settings.
 */
import { DB } from './db.js';
import { WRITE_ONLY_SETTINGS, ENCRYPTED_SETTINGS } from '../../server/lib/secret-setting-keys.js';

const DEVICE_ONLY = new Set(['aiKeyVerified', 'biometricLoginEnabled', 'appLockEnabled', 'appLockTimeoutMin']);

export const isBackedUpSetting = (key) => !WRITE_ONLY_SETTINGS.has(key) && !ENCRYPTED_SETTINGS.has(key)
  && !DEVICE_ONLY.has(key) && !key.startsWith('localBackup') && !/^u\d+[@_]/.test(key);

/** Every setting this app has that a backup keeps. */
export const settingsToKeep = () => Object.fromEntries(Object.entries(DB.getAllSettings()).filter(([k]) => isBackedUpSetting(k)));
