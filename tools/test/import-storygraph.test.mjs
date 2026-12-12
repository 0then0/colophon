import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { COLOPHON, ROOT, loadLocale, loadSettings, model, read } from '../lib/common.mjs';
import { frontmatterOf, historyCount, validateBookNote } from '../lib/note-validation.mjs';

const script = path.join(ROOT, 'tools', 'user', 'import-storygraph.mjs');

// Column order and empty optional fields follow BookWyrm's public StoryGraph fixture.
const HEADER = [
  'Title',
  'Authors',
  'Contributors',
  'ISBN/UID',
  'Format',
  'Read Status',
  'Date Added',
  'Last Date Read',
  'Dates Read',
  'Read Count',
  'Moods',
  'Pace',
  'Character- or Plot-Driven?',
  'Strong Character Development?',
  'Loveable Characters?',
  'Diverse Characters?',
  'Flawed Characters?',
  'Star Rating',
  'Review',
  'Content Warnings',
  'Content Warning Description',
  'Tags',
  'Owned?',
];

const quote = (value) => `"${value.replaceAll('"', '""')}"`;
const setup = (t, rows) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colophon-storygraph-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const csv = path.join(dir, 'storygraph.csv');
  const out = path.join(dir, 'vault', 'Books', 'Library');
  const body = rows.map((row) => HEADER.map((name) => quote(row[name] ?? '')).join(','));
  fs.writeFileSync(csv, [HEADER.join(','), ...body, ''].join('\r\n'));
  return {
    dir,
    out,
    run: (...args) => {
      const result = spawnSync(process.execPath, [script, csv, '--out', out, ...args], {
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr || result.error?.message);
      return result.stdout;
    },
  };
};

const notes = (out) =>
  fs.readdirSync(out).map((name) => {
    const file = path.join(out, name);
    const text = read(file);
    return { file, text, data: frontmatterOf(text) };
  });

const { settings } = loadSettings();
const english = loadLocale('en');
const catalog = model.catalog(settings, 'en', (key) => english[key]);
const validate = ({ data, text }) =>
  validateBookNote({
    data,
    text,
    catalog,
    coversFolder: settings.paths.covers,
    coverExists: () => false,
  });

// The actual Dataview view and its library run against these small Obsidian API stand-ins.
class Element {
  children = [];
  listeners = {};

  constructor(tag, options = {}) {
    this.tag = tag;
    this.options = options;
  }

  createEl(tag, options) {
    const child = new Element(tag, options);
    this.children.push(child);
    return child;
  }

  createDiv(options) {
    return this.createEl('div', options);
  }

  createSpan(options) {
    return this.createEl('span', options);
  }

  addEventListener(name, handler) {
    this.listeners[name] = handler;
  }

  setAttr(name, value) {
    (this.options.attr ??= {})[name] = value;
  }
  removeAttribute(name) {
    delete this.options.attr?.[name];
  }
  setText(text) {
    this.options.text = text;
  }
  focus() {}
  appendText() {}
  toggle() {}
  toggleClass() {}

  empty() {
    this.children = [];
  }

  find(cls) {
    if (this.options.cls === cls) return this;
    for (const child of this.children) {
      const found = child.find(cls);
      if (found) return found;
    }
  }
}

const dvDate = (iso) => {
  const date = new Date(iso);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    toMillis: () => date.getTime(),
    toFormat: () => iso,
  };
};

const statistics = async (
  bookNotes,
  configFile,
  { window = {}, container = new Element('div') } = {},
) => {
  const pages = bookNotes.map(({ file, data }) => ({
    ...data,
    file: { path: file },
    started: data.started && dvDate(data.started),
    finished: data.finished && dvDate(data.finished),
  }));
  const config = { path: 'Colophon/config.json' };
  const readColophon = (file) =>
    configFile && file === config.path
      ? read(configFile)
      : read(path.join(COLOPHON, file.replace(/^Colophon\//, '')));
  container.empty();
  const dv = {
    container,
    component: { register() {} },
    app: {
      metadataCache: {
        getFirstLinkpathDest: (file) => ({ path: file, parent: { path: 'Colophon' } }),
      },
      vault: {
        adapter: {
          read: readColophon,
          list: () => ({ files: ['Colophon/locales/en.json'] }),
        },
        read: (file) => readColophon(file.path),
        getMarkdownFiles: () => [],
        getAbstractFileByPath: () => null,
        getFileByPath: (file) => (configFile && file === config.path ? config : null),
        process: async (file, edit) => {
          assert.equal(file, config);
          fs.writeFileSync(configFile, edit(read(configFile)));
        },
      },
    },
    date: () => dvDate('2025-01-01'),
    pages: () => ({ where: (predicate) => ({ array: () => pages.filter(predicate) }) }),
    io: { load: (file) => read(file) },
    fileLink: (file) => file,
    table() {},
  };
  await vm.runInNewContext(`(async () => {\n${readColophon('statistics/view.js')}\n})()`, {
    dv,
    window,
    document: { getElementById: () => ({}) },
  });
  return container;
};

test('two completed reads appear once each in the annual statistics', async (t) => {
  const { dir, out, run } = setup(t, [
    {
      Title: 'Through the Looking-Glass',
      Authors: 'Lewis Carroll, John Tenniel',
      'ISBN/UID': '9780141439761',
      'Read Status': 'read',
      'Last Date Read': '2023/01/03',
      'Dates Read': '2022/12/04-2023/01/03, 2021/11/12-2021/12/23',
      'Read Count': '2',
      'Star Rating': '4.5',
    },
  ]);
  run('--apply');
  const bookNotes = notes(out);
  assert.equal(bookNotes.length, 1);
  const [{ data, text }] = bookNotes;
  assert.deepEqual(validate(bookNotes[0]), []);
  assert.equal(data.type, 'book');
  assert.equal(data.title, 'Through the Looking-Glass');
  assert.deepEqual(data.author, ['Lewis Carroll', 'John Tenniel']);
  assert.equal(data.isbn13, '9780141439761');
  assert.equal(data.rating, 4.5);
  assert.equal(data.status, 'finished');
  assert.equal(data.started, '2022-12-04');
  assert.equal(data.finished, '2023-01-03');
  assert.equal(data.reread_count, 1);
  assert.equal(historyCount(text), 1);
  assert.match(text, /^## Reading history\n\n- 2021-11-12 → 2021-12-23$/m);

  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({ readingGoals: { 2021: 1, 2022: 1, 2023: 2 } }));
  const view = await statistics(bookNotes, configFile);
  const selector = view.find('rb-head').children.find(({ tag }) => tag === 'select');
  assert.deepEqual(
    selector.children.map((option) => option.options.text),
    ['2026', '2025', '2023', '2022', '2021'],
  );
  for (const [year, count, progress] of [
    ['2021', 1, '1 of 1 · Goal reached'],
    ['2022', 0, 'Reading goal: 0 of 1'],
    ['2023', 1, 'Reading goal: 1 of 2'],
  ]) {
    selector.value = year;
    selector.listeners.change();
    const [reads] = view.find('rb-summary').children;
    assert.equal(reads.children[0].options.text, String(count), year);
    assert.equal(view.find('rb-goal-progress').options.text, progress, year);
    assert.deepEqual(
      view.find('rb-wall').children.map((button) => button.children[0].options.text),
      count ? [data.title] : [],
      year,
    );
  }
});

test('reading goals can be set for an empty year, edited independently and removed', async (t) => {
  const { dir, out, run } = setup(t, [
    {
      Title: 'Through the Looking-Glass',
      Authors: 'Lewis Carroll',
      'Read Status': 'read',
      'Last Date Read': '2025/03/20',
      'Dates Read': '2025/03/15-2025/03/20, 2025/01/07-2025/01/12',
      'Read Count': '2',
    },
    { Title: 'Alice’s Adventures in Wonderland', Authors: 'Lewis Carroll', 'Read Status': 'read' },
  ]);
  run('--apply');
  const bookNotes = notes(out);
  assert.equal(bookNotes.length, 2);
  const configFile = path.join(dir, 'config.json');
  const settings = { language: 'en', paths: { covers: 'Custom covers' }, _comment: 'Keep this' };
  fs.writeFileSync(configFile, JSON.stringify(settings));
  const view = await statistics(bookNotes, configFile);
  const select = view.find('rb-head').children.find(({ tag }) => tag === 'select');
  const [reads] = view.find('rb-summary').children;
  const progress = view.find('rb-goal-progress');
  const form = view.find('rb-goal-form');
  const input = form.children.find(({ tag }) => tag === 'input');
  const remove = form.children.find(({ options }) => options.text === english['stats.goal.remove']);
  const chooseYear = (year) => {
    select.value = year;
    select.listeners.change();
  };
  const submit = (value) => {
    input.value = value;
    input.listeners.input();
    return form.listeners.submit({ preventDefault() {}, stopPropagation() {} });
  };
  const saved = () => JSON.parse(read(configFile));

  assert.equal(select.value, '2025');
  assert.equal(progress.options.text, '');
  chooseYear('2026');
  assert.equal(reads.children[0].options.text, '0');
  assert.equal(remove.hidden, true);
  await submit('4');
  assert.equal(progress.options.text, 'Reading goal: 0 of 4');
  assert.deepEqual(saved(), { ...settings, readingGoals: { 2026: 4 } });

  const before = read(configFile);
  for (const invalid of [
    '',
    'words',
    '0',
    '-1',
    '1.5',
    '1.0000000000000001',
    '1e2',
    '9007199254740992',
  ]) {
    await submit(invalid);
    assert.equal(input.options.attr['aria-invalid'], 'true', invalid);
    assert.equal(view.find('rb-goal-message').options.text, english['stats.goal.invalid'], invalid);
    assert.equal(read(configFile), before, invalid);
  }

  chooseYear('2025');
  assert.equal(reads.children[0].options.text, '2');
  await submit('3');
  assert.equal(progress.options.text, 'Reading goal: 2 of 3');
  const changedSettings = { ...settings, _comment: 'Changed since Statistics opened' };
  fs.writeFileSync(configFile, JSON.stringify({ ...saved(), ...changedSettings }));
  await submit('1');
  assert.equal(progress.options.text, '2 of 1 · Goal reached');
  assert.deepEqual(saved(), { ...changedSettings, readingGoals: { 2025: 1, 2026: 4 } });

  chooseYear('2026');
  assert.equal(input.value, '4');
  await remove.listeners.click();
  assert.equal(progress.options.text, '');
  assert.equal(remove.hidden, true);
  assert.deepEqual(saved(), { ...changedSettings, readingGoals: { 2025: 1 } });
  chooseYear('2025');
  assert.equal(progress.options.text, '2 of 1 · Goal reached');
  for (const note of bookNotes) assert.equal(read(note.file), note.text);
});

test('open Statistics views show goal changes and keep their draft through a refresh', async (t) => {
  const { dir } = setup(t, []);
  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({ readingGoals: { 2025: 2, 2026: 3 } }));
  const window = {};
  const left = await statistics([], configFile, { window });
  const right = await statistics([], configFile, { window });
  const selectYear = (view, year) => {
    const select = view.find('rb-head').children.find(({ tag }) => tag === 'select');
    select.value = year;
    select.listeners.change();
  };
  const typeGoal = (view, value) => {
    view.find('rb-goal-editor').open = true;
    const form = view.find('rb-goal-form');
    const input = form.children.find(({ tag }) => tag === 'input');
    input.value = value;
    input.listeners.input();
    return form;
  };

  selectYear(left, '2026');
  selectYear(right, '2026');
  const rightForm = typeGoal(right, '19');
  const leftForm = typeGoal(left, '6');
  await leftForm.listeners.submit({ preventDefault() {}, stopPropagation() {} });
  assert.equal(right.find('rb-goal-progress').options.text, 'Reading goal: 0 of 6');
  assert.equal(rightForm.children.find(({ tag }) => tag === 'input').value, '19');

  selectYear(left, '2025');
  await statistics([], configFile, { window, container: right });
  const rightYear = right.find('rb-head').children.find(({ tag }) => tag === 'select');
  assert.equal(rightYear.value, '2026');
  assert.equal(right.find('rb-goal-editor').open, true);
  assert.equal(right.find('rb-goal-form').children.find(({ tag }) => tag === 'input').value, '19');
  assert.equal(right.find('rb-goal-progress').options.text, 'Reading goal: 0 of 6');
});

test('keeps confirmed dates for open and end-only reads and reports missing or incompatible data', (t) => {
  const { out, run } = setup(t, [
    {
      Title: 'Reading again',
      Authors: 'Jane Austen',
      'Read Status': 'currently-reading',
      'Last Date Read': '2022/08/09',
      'Dates Read': '2022/07/08-2022/08/09, 2024/01/02-',
      'Read Count': '1',
    },
    {
      Title: 'End only',
      Authors: 'Tim Hwang',
      'ISBN/UID': '0374538654',
      'Read Status': 'read',
      'Last Date Read': '2024/02/29',
      'Read Count': '1',
      'Star Rating': '4.75',
    },
    {
      Title: 'Count only',
      Authors: 'Jane Austen',
      'Read Status': 'read',
      'Read Count': '3',
    },
    {
      Title: 'Ambiguous date',
      Authors: 'Jane Austen',
      'Read Status': 'read',
      'Dates Read': '03/04/2024',
      'Last Date Read': '03/04/2024',
      'Read Count': '1',
    },
    {
      Title: 'Conflicting dates',
      Authors: 'Jane Austen',
      'Read Status': 'read',
      'Dates Read': '2023/01/04-2023/02/03',
      'Last Date Read': '2022/01/02',
      'Read Count': '1',
    },
    {
      Title: 'Stopped reading',
      Authors: 'Jane Austen',
      'Read Status': 'did-not-finish',
    },
  ]);
  const report = run('--apply');
  assert.match(report, /Read Count/i);
  assert.match(report, /03\/04\/2024/);
  assert.match(report, /2022\/01\/02|2022-01-02/);
  assert.match(report, /4\.75/);
  const byTitle = new Map(notes(out).map((note) => [note.data.title, note]));
  assert.equal(byTitle.size, 6);
  const reading = byTitle.get('Reading again');
  assert.deepEqual(validate(reading), []);
  assert.equal(reading.data.status, 'in_progress');
  assert.equal(reading.data.started, '2024-01-02');
  assert.equal(reading.data.finished, undefined);
  assert.equal(reading.data.reread_count, 1);
  assert.equal(historyCount(reading.text), 1);
  assert.match(reading.text, /^- 2022-07-08 → 2022-08-09$/m);
  const endOnly = byTitle.get('End only');
  assert.deepEqual(validate(endOnly), []);
  assert.equal(endOnly.data.isbn, '0374538654');
  assert.equal(endOnly.data.started, undefined);
  assert.equal(endOnly.data.finished, '2024-02-29');
  assert.equal(endOnly.data.rating, undefined);
  for (const title of ['Count only', 'Ambiguous date']) {
    const note = byTitle.get(title);
    assert.equal(note.data.status, 'finished');
    assert.equal(note.data.started, undefined);
    assert.equal(note.data.finished, undefined);
    assert.equal(note.data.reread_count, undefined);
    assert.equal(historyCount(note.text), 0);
    assert.deepEqual(validate(note), ['a finished book needs a finished date']);
  }
  const conflicting = byTitle.get('Conflicting dates');
  assert.deepEqual(validate(conflicting), []);
  assert.equal(conflicting.data.finished, '2023-02-03');
  assert.equal(historyCount(conflicting.text), 0);
  assert.equal(byTitle.get('Stopped reading').data.status, 'abandoned');
});

test('preview writes nothing and a repeated apply preserves separate editions and manual edits', (t) => {
  const edition = {
    Title: 'Walden',
    Authors: 'Henry David Thoreau',
    'Read Status': 'to-read',
  };
  const { out, run } = setup(t, [
    { ...edition, 'ISBN/UID': '9780143039433' },
    { ...edition, 'ISBN/UID': '0143039431' },
    { ...edition, 'ISBN/UID': 'B003WEAI4E' },
    { ...edition, 'Date Added': '2021/10/11', Format: 'digital' },
    { ...edition, 'Date Added': '2021/10/12', Format: 'audio' },
  ]);
  assert.match(run(), /To create: 5/i);
  assert.ok(!fs.existsSync(out));

  fs.mkdirSync(out, { recursive: true });
  const existing = path.join(out, 'Walden.md');
  const manual = '---\ntype: book\ntitle: Walden\nisbn13: "9780143039433"\n---\n\nMy own note.\n';
  fs.writeFileSync(existing, manual);
  run('--apply');
  const imported = notes(out).filter(({ file }) => file !== existing);
  assert.equal(imported.length, 5);
  assert.deepEqual(
    imported
      .map(({ data }) => data.isbn13 ?? data.isbn)
      .filter(Boolean)
      .sort(),
    ['0143039431', '9780143039433'],
  );
  assert.deepEqual(imported.map(({ data }) => data.storygraph_uid).filter(Boolean), ['B003WEAI4E']);
  for (const note of imported) {
    assert.deepEqual(validate(note), []);
    assert.equal(note.data.status, 'planned');
  }
  assert.equal(read(existing), manual);

  const note = imported.find(({ data }) => data.isbn13);
  const renamed = path.join(out, 'Renamed by the reader.md');
  fs.renameSync(note.file, renamed);
  fs.writeFileSync(
    renamed,
    note.text.replace(/^storygraph_id: (.+)$/m, 'storygraph_id: $1 # imported edition') +
      '\nMy personal reading plan.\n',
  );
  const before = notes(out);
  assert.match(run('--apply'), /Skipped, already imported: 5/i);
  assert.deepEqual(notes(out), before);
});

test('a partial latest finish constrains the exact fallback and keeps older reads in history', (t) => {
  const book = {
    Authors: 'Jane Austen',
    'Read Status': 'read',
    'Dates Read': '2020/01/01, 2024/05',
    'Read Count': '2',
  };
  const { out, run } = setup(t, [
    { ...book, Title: 'Conflicting month', 'Last Date Read': '2023/06/01' },
    { ...book, Title: 'Matching month', 'Last Date Read': '2024/05/20' },
  ]);
  const report = run('--apply');
  assert.match(report, /2023-06-01.*predates.*omitted/);
  const [conflict, match] = notes(out);
  assert.equal(conflict.data.finished, undefined);
  assert.equal(match.data.finished, '2024-05-20');
  for (const note of [conflict, match]) {
    assert.equal(note.data.reread_count, 1);
    assert.match(note.text, /^- \? → 2020-01-01$/m);
  }
});

test('ambiguous matches against existing imported notes are reported without writes', (t) => {
  const { out, run } = setup(t, [
    {
      Title: 'Walden',
      Authors: 'Henry David Thoreau',
      'Read Status': 'to-read',
      'ISBN/UID': '9780143039433',
    },
  ]);
  run('--apply');
  const [imported] = notes(out);
  const copy = path.join(out, 'Walden copy.md');
  fs.copyFileSync(imported.file, copy);
  fs.appendFileSync(copy, '\nAn edit to the copy.\n');
  const before = notes(out);
  const report = run('--apply');
  assert.match(report, /ambiguous|multiple.*match/i);
  assert.match(report, /Wrote 0 note\(s\)/i);
  assert.deepEqual(notes(out), before);
});
