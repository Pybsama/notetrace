/**
 * An exported file (lib/data-import.js) written into an account: all of it,
 * or, if anything fails, none of it. No webhooks fire, as for other imports.
 */
import fs from 'fs';
import path from 'path';
import db from '../db.js';
import { IMPORT_TABLES, planImport } from './data-import.js';
import { cleanAttachmentUrl, cleanDueDate, cleanFileName, cleanNoteRow, now } from './notes.js';
import { cleanLabelIcon } from './label-icons.js';
import { cleanTaskRepeat } from './task-rules.js';
import { drawingText } from './drawing-meta.js';
import { waveformText, segmentsText } from './voice-meta.js';
import { skipDueReminder } from './reminder-delivery.js';

const UPLOADS_DIR = path.resolve(process.env.UPLOADS_PATH || './uploads');

// The export says where a file was, and doesn't hold it: one still on this
// server is kept, one that was elsewhere would only show as broken.
function _keep(v) {
  if (!/^\/?uploads\//.test(v)) return null;
  const url = cleanAttachmentUrl(v);
  try { return url && fs.statSync(path.join(UPLOADS_DIR, path.basename(url))).isFile() ? url : null; } catch { return null; }
}

// What the app's own ways in let through (lib/notes.js).
const _cut = (v, n) => (v == null ? v : String(v).slice(0, n));
const CLEAN = {
  notes: cleanNoteRow,
  labels: r => ({ ...r, icon: cleanLabelIcon(r.icon), color: /^#?[a-z0-9]{1,20}$/i.test(r.color || '') ? r.color : null }),
  checklist_items: r => {
    const due_date = cleanDueDate(r.due_date);
    return { ...r, text: _cut(r.text, 5000), due_date, due_repeat: due_date ? cleanTaskRepeat(r.due_repeat) : null, checked_at: r.checked ? r.checked_at ?? null : null };
  },
  note_attachments: r => ({
    ...r, name: cleanFileName(r.name), mime: _cut(r.mime, 100), extracted_text: _cut(r.extracted_text, 50000), summary: _cut(r.summary, 8000),
    drawing: r.drawing == null ? null : drawingText(r.drawing), waveform: waveformText(r.waveform), segments: segmentsText(r.segments),
  }),
  note_versions: r => ({ ...r, title: _cut(r.title, 1000), body_md: _cut(r.body_md, 1_000_000) }),
};

export function importData(file, u) {
  const mine = u == null ? 'user_id IS NULL' : 'user_id = ?';
  const args = u == null ? [] : [u];
  return db.transaction(() => {
    const existing = {}, nextId = {};
    for (const t of IMPORT_TABLES) {
      existing[t] = t === 'note_versions' ? [] : db.prepare(`SELECT * FROM ${t} WHERE ${mine}`).all(...args);
      // Never an id used before, even by a row since deleted: a phone may
      // still know it as that row.
      const seq = db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(t)?.seq || 0;
      const max = db.prepare(`SELECT MAX(id) AS id FROM ${t}`).get().id || 0;
      nextId[t] = Math.max(seq, max) + 1;
    }
    const plan = planImport(file, { existing, nextId, keep: _keep, now: now() });
    for (const { table, row } of plan.inserts) {
      const full = { ...(CLEAN[table]?.(row) ?? row), ...(table === 'note_versions' ? {} : { user_id: u }) };
      const cols = Object.keys(full).filter(c => full[c] !== undefined);
      db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map(c => full[c]));
    }
    // One that came due before the import doesn't go off now.
    for (const { table, row } of plan.inserts) if (table === 'notes' && row.reminder_at) skipDueReminder(row.id);
    return { added: plan.added, already: plan.already, inTrash: plan.inTrash, files: plan.files };
  })();
}
