/**
 * data-import.js: an exported JSON file (Settings > Backup > Export JSON)
 * added to what an account already has.
 *
 * Two identical copies: src/lib/data-import.js (Android's Local mode) and
 * server/lib/data-import.js (the server image has no src/). A test checks
 * they match, so edit one and copy it over.
 *
 * Nothing here reads or writes a database. planImport() is given the file
 * and the account's rows, and says which rows to add, with their ids and
 * the ids they point at already worked out: the ids in the file belong to
 * wherever it was made. What's already here is left exactly as it is, so
 * importing a file twice, or into the account it came from, doubles nothing.
 */
const text = v => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : null);
const num = v => (v == null || v === '' || typeof v === 'object' || !Number.isFinite(Number(v)) ? null : Number(v));
const whole = v => { const n = num(v); return n == null ? null : Math.round(n); };
const flag = v => (v == null ? null : v === true || v === 1 || v === '1' || v === 'true' ? 1 : 0);
const parsed = v => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return undefined; } };
const list = v => { const p = parsed(v); return Array.isArray(p) ? JSON.stringify(p) : null; };
const json = v => { const p = parsed(v); return p && typeof p === 'object' ? JSON.stringify(p) : null; };
const id = v => { const n = num(v); return Number.isInteger(n) ? n : null; };
const kind = v => (v === 'checklist' ? 'checklist' : 'text');
const date = v => (typeof v === 'string' && /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(v) && Number.isFinite(Date.parse(v.replace(' ', 'T'))) ? v : null);

/**
 * The columns taken from a file, per table, and how each is read. Anything
 * else in it (whose row it was, public links, sync bookkeeping) is ignored.
 */
export const IMPORT_COLUMNS = {
  labels: { name: text, color: text, icon: text, position: whole, hide_from_notes: flag },
  notes: {
    title: text, body_md: text, kind, color: text, pinned: flag, archived: flag, in_tasks: flag, read_only: flag,
    trashed_at: date, reminder_at: date, reminder_rrule: text, reminder_tz: text,
  },
  checklist_items: { note_id: id, text, checked: flag, checked_at: date, position: num, due_date: text, due_repeat: text },
  note_attachments: {
    note_id: id, url: text, mime: text, name: text, size_bytes: whole, preview_url: text, drawing: json, width: whole,
    height: whole, duration_ms: whole, waveform: json, position: num, extracted_text: text, segments: json, summary: text,
  },
  note_labels: { note_id: id, label_id: id },
  note_versions: { note_id: id, title: text, body_md: text, kind, items_json: list, reason: text },
  ai_chat_history: { role: v => (v === 'user' || v === 'assistant' ? v : null), content: text },
};
export const IMPORT_TABLES = Object.keys(IMPORT_COLUMNS);

const VERSIONS_PER_NOTE = 50, FILES_PER_NOTE = 50;
const _plain = v => String(v ?? '').normalize('NFC').trim().toLowerCase();
const _name = v => String(v ?? '').trim().slice(0, 60);

/**
 * The tables in an exported file: { table: rows }, or null when it isn't a
 * NoteTrace export. Takes a server's export, the Android app's own file,
 * and the web app's older ones (which held only settings). Notes someone
 * else shared with this phone are theirs, and stay out.
 */
export function exportTables(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const from = data.format === 'notetrace-local-snapshot' ? data.tables : data;
  if (!from || typeof from !== 'object') return null;
  const out = {};
  for (const t of IMPORT_TABLES) if (Array.isArray(from[t])) out[t] = from[t].filter(r => r && typeof r === 'object' && !Array.isArray(r));
  if (out.notes) out.notes = out.notes.filter(n => n.share_role == null || n.share_role === 'owner');
  const settings = data.settings && typeof data.settings === 'object' && !Array.isArray(data.settings);
  return Object.keys(out).length || settings ? out : null;
}

/** An exported file's tables with only what an import takes, and no more. */
export function exportedTables(file) {
  const notes = new Set((file.notes || []).filter(n => n.deleted_at == null).map(n => n.id));
  return Object.fromEntries(Object.entries(file).map(([t, rows]) => {
    const cols = ['id', ...(t === 'notes' ? ['server_id'] : []), ...Object.keys(IMPORT_COLUMNS[t]), 'created_at', 'updated_at'];
    return [t, rows
      .filter(r => r.deleted_at == null && (!('note_id' in IMPORT_COLUMNS[t]) || notes.has(r.note_id)))
      .map(r => Object.fromEntries(cols.filter(c => r[c] != null).map(c => [c, r[c]])))];
  }));
}

function _read(t, raw) {
  const row = {};
  for (const [c, as] of Object.entries(IMPORT_COLUMNS[t])) {
    const v = raw[c] == null ? null : as(raw[c]);
    if (v != null) row[c] = v; // left out, a column takes its default
  }
  const made = date(raw.created_at), edited = date(raw.updated_at);
  if (made) row.created_at = made;
  if (t !== 'note_versions' && (edited || made)) row.updated_at = edited || made;
  return row;
}

// The rows of a table by the note they're on, in order.
function _byNote(rows) {
  const out = new Map();
  for (const r of rows || []) {
    if (r.deleted_at != null || r.note_id == null) continue;
    if (!out.has(Number(r.note_id))) out.set(Number(r.note_id), []);
    out.get(Number(r.note_id)).push(r);
  }
  for (const l of out.values()) l.sort((a, b) => (Number(a.position) || 0) - (Number(b.position) || 0) || (a.id || 0) - (b.id || 0));
  return out;
}

const _fileName = v => String(v || '').split('?')[0].split('/').pop();

/**
 * What importing `file` ({ table: rows }, from exportTables) adds.
 *   existing: { table: the account's rows, deleted ones included }
 *   nextId:   { table: the first unused id }
 *   keep:     a file's address in the export, as it should be kept here, or
 *             null when the file itself isn't here (the export holds none)
 *   now:      when this is: notes in the file's trash start their days there
 *   newUuid:  a new unique name for a list item or a file
 * Returns { inserts: [{ table, row }], added, already: { table: how many },
 * inTrash: how many of the notes already here are in the trash, and not in
 * the file's, files: how many pictures and files were left out }.
 */
export function planImport(file, { existing = {}, nextId = {}, keep = v => v, now = null, newUuid = () => globalThis.crypto.randomUUID() } = {}) {
  const inserts = [], added = {}, already = {};
  let files = 0, inTrash = 0;
  const next = { ...nextId };
  const count = (o, t) => { o[t] = (o[t] || 0) + 1; };
  const live = t => (existing[t] || []).filter(r => r.deleted_at == null);
  const put = (t, row) => {
    row.id = next[t] ?? 1;
    next[t] = row.id + 1;
    inserts.push({ table: t, row });
    return row.id;
  };

  // A label is known by its name.
  const labelHere = new Map(live('labels').map(l => [_plain(_name(l.name)), l.id]));
  const labelIds = new Map();
  for (const raw of file.labels || []) {
    if (raw.deleted_at != null) continue;
    const row = _read('labels', raw);
    row.name = _name(row.name);
    if (!row.name) continue;
    const at = _plain(row.name);
    if (labelHere.has(at)) count(already, 'labels');
    else { labelHere.set(at, put('labels', row)); count(added, 'labels'); }
    if (raw.id != null) labelIds.set(Number(raw.id), labelHere.get(at));
  }

  // Each note of the file with what's on it, as it would be kept here.
  const on = Object.fromEntries(['checklist_items', 'note_attachments', 'note_labels', 'note_versions'].map(t => [t, _byNote(file[t])]));
  const notes = [];
  for (const raw of file.notes || []) {
    if (raw.deleted_at != null) continue;
    const row = _read('notes', raw);
    const of = t => (raw.id == null ? [] : on[t].get(Number(raw.id)) || []);
    const items = of('checklist_items').map(r => _read('checklist_items', r)).filter(i => i.text != null);
    let left = 0;
    const attachments = [];
    for (const r of of('note_attachments')) {
      const a = _read('note_attachments', r);
      const url = a.url ? keep(a.url) : null;
      if (url) {
        const preview = a.preview_url ? keep(a.preview_url) : null;
        const { preview_url, ...rest } = a;
        attachments.push({ ...rest, url, ...(preview ? { preview_url: preview } : {}) });
        continue;
      }
      left++;
      // What was said in a voice note is text, and stays.
      if (/^audio\//i.test(a.mime || '') && a.extracted_text?.trim() && row.kind !== 'checklist') {
        row.body_md = [row.body_md, a.extracted_text.trim()].filter(s => s?.trim()).join('\n\n');
      }
    }
    notes.push({ raw, row, items, attachments, left, same: null });
  }

  // What makes a note of the file the same as one here, best sign first:
  // it's just as it was; it's that very note, edited since; it has the
  // title and the moment it was made; or it says the same, and only its
  // date changed on its way through a sync, or only the names of its files.
  // An untitled note needs more than its date: a second can hold several.
  // One with files needs its date: the words don't say which picture it is.
  const words = (n, items) => [n.title || '', n.kind || 'text', n.kind === 'checklist' ? '' : n.body_md || '', items.map(i => i.text || '')];
  const says = (n, items) => n.title?.trim() || n.body_md?.trim() || items.length;
  const signs = [
    (n, items, atts) => [words(n, items), atts.map(a => _fileName(a.url)), n.created_at || ''],
    (n, items, atts, key) => key != null && n.created_at && [key, n.created_at],
    n => n.title?.trim() && n.created_at && [n.title, n.created_at],
    (n, items, atts) => !atts.length && says(n, items) && words(n, items),
    (n, items, atts) => atts.length && n.created_at && says(n, items) && [words(n, items), atts.map(a => [a.mime, a.width, a.height, a.duration_ms].map(v => v ?? '')), n.created_at],
  ];
  // A phone that was connected knows a note by the server's id too.
  const ids = n => [...new Set([n.id, n.server_id].map(id))].filter(v => v != null);
  const itemsHere = _byNote(existing.checklist_items), filesHere = _byNote(existing.note_attachments);
  const seen = signs.map(() => new Map());
  for (const n of live('notes')) {
    signs.forEach((sign, i) => {
      for (const key of i === 1 ? ids(n) : [null]) {
        const s = sign(n, itemsHere.get(n.id) || [], filesHere.get(n.id) || [], key);
        if (!s) continue;
        const at = JSON.stringify(s);
        if (!seen[i].has(at)) seen[i].set(at, { rows: [], from: 0 });
        seen[i].get(at).rows.push(n);
      }
    });
  }
  // Each note here stands for one of the file, so with two alike in the
  // file and one here, the other is added.
  const used = new Set();
  signs.forEach((sign, i) => {
    for (const n of notes) {
      if (n.same) continue;
      for (const key of i === 1 ? ids(n.raw) : [null]) {
        const s = sign(n.row, n.items, n.attachments, key);
        const held = s && seen[i].get(JSON.stringify(s));
        if (!held) continue;
        while (held.from < held.rows.length && used.has(held.rows[held.from])) held.from++;
        if (held.from < held.rows.length) { n.same = held.rows[held.from]; used.add(n.same); break; }
      }
    }
  });

  for (const { raw, row, items, attachments, left, same } of notes) {
    if (same) {
      count(already, 'notes');
      if (same.trashed_at && !row.trashed_at) inTrash++;
      continue;
    }
    if (row.trashed_at && now) row.trashed_at = now;
    files += left + Math.max(0, attachments.length - FILES_PER_NOTE);
    // Nothing of it but a file that isn't here: no empty note for it.
    if (!row.title?.trim() && !row.body_md?.trim() && !items.length && !attachments.length) continue;
    if (row.kind === 'checklist') row.body_md = '';
    if (!row.reminder_at) { delete row.reminder_rrule; delete row.reminder_tz; }
    const note_id = put('notes', row);
    count(added, 'notes');
    for (const it of items) put('checklist_items', { ...it, note_id, uuid: newUuid() });
    for (const a of attachments.slice(0, FILES_PER_NOTE)) put('note_attachments', { ...a, note_id, uuid: newUuid() });
    const of = t => (raw.id == null ? [] : on[t].get(Number(raw.id)) || []);
    const worn = new Set(of('note_labels').map(l => labelIds.get(Number(l.label_id))).filter(l => l != null));
    for (const label_id of worn) put('note_labels', { note_id, label_id, ...(row.updated_at ? { created_at: row.updated_at, updated_at: row.updated_at } : {}) });
    for (const v of of('note_versions').slice(-VERSIONS_PER_NOTE)) {
      const version = { ..._read('note_versions', v), note_id };
      if (!/^[a-z]{1,20}$/.test(version.reason || '')) delete version.reason;
      if (version.items_json) {
        version.items_json = JSON.stringify(JSON.parse(version.items_json).filter(i => i && typeof i === 'object')
          .map(({ uuid, ...i }) => i));
      }
      put('note_versions', version);
    }
  }

  // Trace's chat: each message here stands for one of the file.
  const said = new Map();
  const chat = m => JSON.stringify([m.role, m.content]);
  for (const m of existing.ai_chat_history || []) said.set(chat(m), (said.get(chat(m)) || 0) + 1);
  for (const raw of file.ai_chat_history || []) {
    const row = _read('ai_chat_history', raw);
    if (!row.role || row.content == null) continue;
    const n = said.get(chat(row)) || 0;
    if (n) { said.set(chat(row), n - 1); count(already, 'ai_chat_history'); continue; }
    put('ai_chat_history', row);
    count(added, 'ai_chat_history');
  }
  return { inserts, added, already, inTrash, files };
}
