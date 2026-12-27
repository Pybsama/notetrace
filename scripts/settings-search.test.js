/**
 * Every setting can be found by its own name in the Settings search, in the
 * language the app is in.
 *
 * The search looks through the labels listed in src/lib/setting-labels.js and
 * the extra words in SECTION_KEYWORDS. This reads every label and heading in
 * each section's component, and in the components inside it, and checks the
 * list holds it, so a new setting can't be left out of the search.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SETTING_LABELS, settingFound } from '../src/lib/setting-labels.js';
import { foldText } from '../src/lib/search-text.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(root, p), 'utf8');
const lookup = (dict, key) => key.split('.').reduce((o, k) => o?.[k], dict);
const en = JSON.parse(read('src/i18n/en.json'));
const PAGE = 'src/routes/Settings.svelte';
const page = read(PAGE);

const imports = (file) => Object.fromEntries([...read(file).matchAll(/import\s+(\w+)\s+from\s+'(\.[^']+\.svelte)'/g)]
  .map((m) => [m[1], path.join(path.dirname(file), m[2])]));

/** A component's own source and that of the settings components inside it. */
function sources(file) {
  const inside = Object.entries(imports(file)).filter(([name]) => /^Settings\w+$|^TwoStepSettings$/.test(name));
  return [read(file), ...inside.flatMap(([, f]) => sources(f))];
}

/** Section to the source of everything it shows. */
function sections() {
  const files = imports(PAGE);
  const block = page.slice(page.indexOf('const SECTION_COMPONENTS = {'));
  return [...block.slice(0, block.indexOf('\n  };')).matchAll(/^\s{4}([a-z]+):\s*(\w+),/gm)]
    .map(([, section, name]) => [section, sources(files[name])]);
}

const LABEL = /class="(?:[^"]*\s)?(?:setting-label|settings-group-heading|sub-label|form-label|auto-bk-title|auto-bk-label|label-main|row-label|security-label|editor-card-title|um-role-label|um-section-label|merge-option-title|support-row-title)(?:\s[^"]*)?"[^>]*>([^<]*)/g;

/** The keys of the labels on screen, and the ones written straight into the page. */
function labels(src) {
  const keys = [], written = [];
  for (const [, text] of src.matchAll(LABEL)) {
    for (const m of text.matchAll(/\$_\('([\w.]+)'\)/g)) keys.push(m[1]);
    // One label per entry of a list: $_(`some.group.${h.key}`)
    for (const m of text.matchAll(/\$_\(`([\w.]+\.)\$\{\w+\.key\}`\)/g)) {
      for (const k of src.matchAll(/\bkey: '(\w+)'/g)) keys.push(m[1] + k[1]);
    }
    const rest = text.replace(/\{[^}]*\}/g, '').replace(/&\w+;/g, '').trim();
    if (/[a-z]{2}/i.test(rest)) written.push(rest);
  }
  // Rows built from a list: { key: 'language', label: $_('...') }
  for (const m of src.matchAll(/\{ key: '\w+', label: \$_\('([\w.]+)'\)/g)) keys.push(m[1]);
  return { keys, written };
}

test('the search knows the name of every setting', () => {
  const found = sections();
  assert.ok(found.length >= 20, 'found the sections');
  const inUse = new Set(), missing = [], written = [];
  for (const [section, srcs] of found) for (const src of srcs) {
    const on = labels(src);
    written.push(...on.written.map((text) => `${section}: ${text}`));
    for (const key of on.keys) {
      inUse.add(`${section} ${key}`);
      if (!SETTING_LABELS[section]?.includes(key)) missing.push(`${section}: '${key}'`);
    }
  }
  assert.ok(inUse.size > 100, 'found the labels');
  assert.deepEqual(written, [], 'These labels are not in src/i18n/en.json, so the search cannot know them');
  assert.deepEqual([...new Set(missing)], [], 'Add these to src/lib/setting-labels.js');
  for (const [section, keys] of Object.entries(SETTING_LABELS)) for (const key of keys) {
    assert.ok(inUse.has(`${section} ${key}`), `${section}: ${key} is no longer a setting there, take it out of src/lib/setting-labels.js`);
    assert.equal(typeof lookup(en, key), 'string', `${key} is in en.json`);
  }
});

test('typing a setting\'s full name finds it, in every language', () => {
  assert.match(page, /settingFound\(\[SECTION_META\[key\]\?\.titleKey, \.\.\.\(SETTING_LABELS\[key\] \|\| \[\]\)\], query, \$_\)/);
  const langs = readdirSync(path.join(root, 'src/i18n')).filter((f) => f.endsWith('.json'));
  assert.ok(langs.length > 1);
  for (const f of langs) {
    const dict = JSON.parse(read(`src/i18n/${f}`));
    const t = (key) => lookup(dict, key) || lookup(en, key);
    for (const keys of Object.values(SETTING_LABELS)) for (const key of keys) {
      assert.ok(settingFound(keys, foldText(t(key)).trim(), t), `${f}: ${t(key)}`);
    }
  }
  assert.ok(!settingFound(SETTING_LABELS.appearance, 'no such setting', (key) => lookup(en, key)));
});
