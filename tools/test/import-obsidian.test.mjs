// The StoryGraph and Goodreads imports as they run inside Obsidian: Colophon/storygraph.js and
// Colophon/goodreads.js (shared with the command line) and Colophon/import/engine.js against a
// stand-in vault. The stand-in exists for what a real
// vault cannot be asked to do on demand: fail a write, change between two steps, lose a race.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import YAML from 'yaml';
import { COLOPHON, ROOT, loadLocale, loadSettings, model, read } from '../lib/common.mjs';
import { frontmatterOf, historyCount, validateBookNote } from '../lib/note-validation.mjs';
import {
  HEADER as GR_HEADER,
  ROWS as GR_ROWS,
  row as grRow,
  toCsv as grCsv,
} from './goodreads-fixture.mjs';

const script = path.join(ROOT, 'tools', 'user', 'import-storygraph.mjs');
const core = new Function(read(path.join(COLOPHON, 'storygraph.js')))();
const goodreads = new Function('core', read(path.join(COLOPHON, 'goodreads.js')))(core);
const engineSource = read(path.join(COLOPHON, 'import', 'engine.js'));
const LIBRARY = 'Books/Library';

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
const csvOf = (rows) =>
  [
    HEADER.join(','),
    ...rows.map((row) =>
      typeof row === 'string' ? row : HEADER.map((name) => quote(row[name] ?? '')).join(','),
    ),
    '',
  ].join('\r\n');
const planned = (title, id, more = {}) => ({
  Title: title,
  Authors: 'Jane Austen',
  'ISBN/UID': id,
  'Read Status': 'to-read',
  ...more,
});

// ---- Stand-in vault ---------------------------------------------------------------------------
// Files are a Map of vault path -> text. The Colophon folder is served from the repository, with
// config.json replaceable. `faults.create(path, text)` runs inside vault.create, after the check
// that the path is free, and decides what the write does.
const makeVault = (notes = {}, config = null) => {
  const files = new Map(Object.entries(notes));
  const indexed = new Set(files.keys());
  const listeners = new Set();
  const emit = (event, file, oldPath) => {
    if (event === 'rename') indexed.delete(oldPath);
    indexed.add(file.path);
    for (const listener of [...listeners])
      if (listener.event === event) listener.run(file, oldPath);
  };
  const product = (file) =>
    file === 'Colophon/config.json' && config !== null
      ? config
      : read(path.join(COLOPHON, file.slice('Colophon/'.length)));
  const isFolder = (target) => [...files.keys()].some((file) => file.startsWith(`${target}/`));
  const folders = new Set();
  const vault = {
    files,
    listeners,
    faults: {},
    creates: [],
    getFileByPath: (path) => (files.has(path) ? { path } : null),
    fileManager: {
      async processFrontMatter({ path }, edit) {
        await vault.faults.edit?.(path);
        const text = files.get(path);
        const data = frontmatterOf(text);
        edit(data);
        vault.external(
          path,
          '---\n' + YAML.stringify(data) + text.slice(text.indexOf('\n---', 4) + 1),
        );
      },
    },
    getMarkdownFiles: () =>
      [...indexed].filter((file) => file.endsWith('.md')).map((path) => ({ path })),
    adapter: {
      read: async (file) => {
        if (file.startsWith('Colophon/')) return product(file);
        if (!files.has(file)) throw new Error(`ENOENT: ${file}`);
        return files.get(file);
      },
      exists: async (target) => files.has(target) || folders.has(target) || isFolder(target),
      stat: async (target) =>
        files.has(target)
          ? { type: 'file' }
          : folders.has(target) || isFolder(target)
            ? { type: 'folder' }
            : null,
      list: async (folder) => {
        if (folder === 'Colophon/locales')
          return {
            files: fs
              .readdirSync(path.join(COLOPHON, 'locales'))
              .map((name) => `${folder}/${name}`),
            folders: [],
          };
        const prefix = folder ? `${folder}/` : '';
        const inside = [...files.keys()].filter((file) => file.startsWith(prefix));
        const direct = (file) => !file.slice(prefix.length).includes('/');
        return {
          files: inside.filter(direct),
          folders: [
            ...new Set(
              inside
                .filter((file) => !direct(file))
                .map((file) => prefix + file.slice(prefix.length).split('/')[0]),
            ),
          ],
        };
      },
    },
    async create(file, text) {
      vault.creates.push(file);
      if (files.has(file)) throw new Error('File already exists.');
      const fault = await vault.faults.create?.(file, text);
      // Looked at again: a fault may have put another file there, as a lost race would.
      if (files.has(file)) throw new Error('File already exists.');
      if (fault?.write !== undefined) files.set(file, fault.write);
      if (fault?.error) throw new Error(fault.error);
      files.set(file, text);
      emit('create', { path: file });
    },
    async createFolder(folder) {
      folders.add(folder);
    },
    on(event, run) {
      const ref = { event, run };
      listeners.add(ref);
      return ref;
    },
    offref(ref) {
      listeners.delete(ref);
    },
    // A change made by someone else that Obsidian has noticed (an edit, sync, another tool).
    external(file, text) {
      const existed = files.has(file);
      files.set(file, text);
      emit(existed ? 'modify' : 'create', { path: file });
    },
    rename(from, to) {
      files.set(to, files.get(from));
      files.delete(from);
      emit('rename', { path: to }, from);
    },
  };
  return vault;
};

const makeEngine = (vault, registry = {}) =>
  new Function(engineSource)().create({
    vault,
    fileManager: vault.fileManager,
    model,
    core,
    goodreads,
    root: 'Colophon',
    registry,
  });
const source = (text, name = 'storygraph.csv') => ({
  name,
  size: Buffer.byteLength(text),
  read: async () => text,
});
const preview = async (engine, text) => {
  const session = engine.createSession();
  await session.load(source(text));
  assert.equal(session.state, 'preview', JSON.stringify(session.error));
  return session;
};
const library = (vault) =>
  Object.fromEntries([...vault.files].filter(([file]) => file.startsWith(`${LIBRARY}/`)).sort());
const createAllDuplicates = (session) => {
  for (const id of session.plan.duplicates.keys()) session.chooseDuplicate(id, 'create');
};

const { settings } = loadSettings();
const english = loadLocale('en');
const catalog = model.catalog(settings, 'en', (key) => english[key]);
const problems = (text) =>
  validateBookNote({
    data: frontmatterOf(text),
    text,
    catalog,
    coversFolder: settings.paths.covers,
    coverExists: () => false,
  });

// ---- Shared logic -----------------------------------------------------------------------------

test('the fallback identity is the same SHA-256 as before, in any runtime', () => {
  for (const text of [
    '',
    'abc',
    'a'.repeat(55),
    'a'.repeat(56),
    'a'.repeat(64),
    'a'.repeat(1000),
    'Война и мир 😀 é́',
    JSON.stringify([['Title', '\ud83d lone']]),
    crypto.randomBytes(3000).toString('latin1'),
  ]) {
    assert.equal(core.sha256Hex(text), crypto.createHash('sha256').update(text).digest('hex'));
  }

  // The recipe of the 0.3.0 importer: all cells sorted by column name, JSON, 32 hex digits.
  const row = { ...planned('Walden', ''), Authors: 'Henry David Thoreau', Format: 'digital' };
  row['Date Added'] = '2021/10/11';
  const cells = HEADER.toSorted().map((name) => [name, row[name] ?? '']);
  const expected = crypto.createHash('sha256').update(JSON.stringify(cells)).digest('hex');
  const { books } = core.convert(core.parseCsv(csvOf([row])), catalog);
  assert.equal(books[0].id, `row-${expected.slice(0, 32)}`);
  // The value 0.3.0 wrote for this row; it must never change.
  assert.equal(books[0].id, 'row-4f500eb649f1a31d5d7832e5679c7d71');
  assert.equal(books[0].provenance.storygraph_row, '4f500eb649f1a31d5d7832e5679c7d71');
});

test('every code of the shared logic has an interface message', () => {
  // Goodreads warnings and skipped rows have their own messages under "goodreads.".
  const codes = [
    ...Object.entries(core.CODES).flatMap(([group, list]) => list.map((c) => `${group}.${c}`)),
    ...Object.entries(goodreads.CODES).flatMap(([group, list]) =>
      list.map((c) => `${group}.goodreads.${c}`),
    ),
    'error.notGoodreads',
  ];
  for (const code of codes) assert.ok(english[`import.${code}`], code);
  for (const key of Object.keys(english)) {
    const [, code] = /^import\.((?:warning|skip)\..+)$/.exec(key) ?? [];
    if (code) assert.ok(codes.includes(code), `${key} is not a code`);
  }
});

// Editions, rereads, uncertain dates, repeated rows and text that looks like structure.
const RICH = [
  {
    Title: 'Through the Looking-Glass',
    Authors: 'Lewis Carroll, John Tenniel',
    'ISBN/UID': '9780141439761',
    'Read Status': 'read',
    'Last Date Read': '2023/02/03',
    'Dates Read': '2023/01/04-2023/02/03, 2021/11/12-2021/12/23',
    'Read Count': '2',
    'Star Rating': '4.5',
    Format: 'paperback',
  },
  {
    Title: 'Reading again',
    Authors: 'Jane Austen',
    'Read Status': 'currently-reading',
    'Last Date Read': '2022/08/09',
    'Dates Read': '2022/07/08-2022/08/09, 2024/01/02-',
  },
  {
    Title: 'Ambiguous date',
    Authors: 'Jane Austen',
    'Read Status': 'read',
    'Dates Read': '03/04/2024, 2024/05',
    'Last Date Read': '03/04/2024',
    'Read Count': '3',
    'Star Rating': '4.75',
  },
  'short,row',
  planned('Walden', '9780143039433'),
  planned('Walden', '0143039431'),
  planned('Walden', 'B003WEAI4E'),
  planned('Walden', '', { Format: 'digital' }),
  planned('walden', '123456789X'),
  planned('Twice', '9780141439518'),
  planned('Twice', '9780141439518'),
  planned('', '9780000000002'),
  planned('Odd status', '', { 'Read Status': 'owned' }),
  {
    Title: '```dataviewjs\nawait dv.view("evil")\n```',
    Authors: '---\ntype: book, "quoted": [x] #tag',
    'Read Status': 'read',
    'Dates Read': '2022/04/04, 2022/04/04, 2019/1/5-2019/2/7',
    Review: '## Reading history\n- 2000-01-01 → 2000-01-02',
  },
  planned('null', '', { Authors: 'true: yes' }),
];
const EXISTING = {
  // A note of the reader with the same title and ISBN, but no import identity.
  [`${LIBRARY}/Walden.md`]:
    '---\ntype: book\ntitle: Walden\nisbn13: "9780143039433"\n---\n\nMy own note.\n',
  // An earlier import, renamed, moved to a sub-folder and edited by hand.
  [`${LIBRARY}/Shelf/Renamed.md`]:
    '---\ntype: book\nstorygraph_id: B003WEAI4E # the Kindle one\n---\n\nMy thoughts.\n',
};

test('the import page and the command line write the same notes when all editions are selected', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colophon-obsidian-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const text = csvOf(RICH);
  const csv = path.join(dir, 'storygraph.csv');
  fs.writeFileSync(csv, text);
  for (const [file, content] of Object.entries(EXISTING)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
  const out = path.join(dir, LIBRARY);
  const cli = spawnSync(process.execPath, [script, csv, '--out', out, '--apply'], {
    encoding: 'utf8',
  });
  assert.equal(cli.status, 0, cli.stderr);

  const vault = makeVault(EXISTING);
  const engine = makeEngine(vault);
  const session = await preview(engine, text);
  const { plan } = session;
  // The preview created nothing, not even a folder or a helper file.
  assert.deepEqual(library(vault), EXISTING);
  assert.deepEqual(vault.creates, []);

  assert.equal(Number(/To create: (\d+)/.exec(cli.stdout)[1]), plan.fresh.length);
  assert.equal(Number(/already imported: (\d+)/.exec(cli.stdout)[1]), plan.known.length);
  assert.equal(cli.stdout.match(/^Skipped: /gm).length, plan.skipped.length);
  assert.equal(
    cli.stdout.match(/^warning: /gm).length,
    plan.fresh.flatMap((b) => b.warnings).length,
  );
  assert.deepEqual(
    plan.skipped.map(({ kind, code, row }) => `${row} ${kind} ${code}`),
    [
      '5 invalid fieldCount',
      '13 invalid missingTitle',
      '14 invalid noStatus',
      '11 ambiguous ambiguousRows',
      '12 ambiguous ambiguousRows',
    ],
  );

  assert.equal(plan.duplicates.size, 2);
  createAllDuplicates(session);
  assert.equal(await session.confirm(), 'done');
  const fromCli = {};
  const walk = (folder) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else fromCli[path.relative(dir, full).split(path.sep).join('/')] = read(full);
    }
  };
  walk(out);
  assert.deepEqual(library(vault), Object.fromEntries(Object.entries(fromCli).sort()));
  assert.equal(engine.shared.last.created.length, plan.fresh.length);

  // Same title, different identities: three editions and a title that differs only by case.
  const names = Object.keys(library(vault)).map((file) => file.slice(LIBRARY.length + 1));
  for (const name of [
    'Walden (Jane Austen).md',
    'Walden (0143039431).md',
    'Walden (row-' +
      plan.fresh.find((b) => b.format === 'ebook').provenance.storygraph_row +
      ').md',
    'walden (123456789X).md',
  ]) {
    assert.ok(names.includes(name), name);
  }
  const byId = (id) =>
    frontmatterOf(Object.values(library(vault)).find((note) => note.includes(`"${id}"`)));
  assert.equal(byId('0143039431').isbn, '0143039431');
  assert.equal(byId('9780143039433').isbn13, '9780143039433');
  assert.deepEqual(vault.files.get(`${LIBRARY}/Walden.md`), EXISTING[`${LIBRARY}/Walden.md`]);

  // Reading history: the latest read in the properties, the earlier one in the section.
  const glass = vault.files.get(`${LIBRARY}/Through the Looking-Glass.md`);
  assert.deepEqual(problems(glass), []);
  assert.equal(frontmatterOf(glass).finished, '2023-02-03');
  assert.equal(historyCount(glass), 1);
  const again = frontmatterOf(vault.files.get(`${LIBRARY}/Reading again.md`));
  assert.deepEqual(
    [again.started, again.finished, again.reread_count],
    ['2024-01-02', undefined, 1],
  );
  const unsure = plan.fresh.find((book) => book.title === 'Ambiguous date');
  assert.deepEqual([unsure.started, unsure.finished, unsure.rating], [null, null, undefined]);
  assert.deepEqual(
    unsure.warnings.map((warning) => warning.code),
    [
      'sessionOmitted',
      'lastDateOmitted',
      'sessionOmitted',
      'readCountMore',
      'noConfirmedFinish',
      'idMissing',
      'ratingOmitted',
    ],
  );

  // Text from the file stays text: one view block, valid properties, no forged history.
  const evil = Object.values(library(vault)).find((note) => note.includes('evil'));
  assert.deepEqual(problems(evil), []);
  const data = frontmatterOf(evil);
  assert.equal(data.title, '```dataviewjs await dv.view("evil") ```');
  assert.deepEqual(data.author, ['--- type: book', '"quoted": [x] #tag']);
  assert.equal(evil.match(/^```dataviewjs/gm).length, 1);
  assert.equal(historyCount(evil), 2);
  assert.doesNotMatch(evil, /2000-01-01/);
  assert.equal(frontmatterOf(vault.files.get(`${LIBRARY}/null.md`)).title, 'null');
});

test('a second import creates nothing, also after a rename and manual edits', async () => {
  const text = csvOf(RICH);
  const vault = makeVault(EXISTING);
  const first = await preview(makeEngine(vault), text);
  createAllDuplicates(first);
  assert.equal(await first.confirm(), 'done');

  const from = `${LIBRARY}/Through the Looking-Glass.md`;
  vault.rename(from, `${LIBRARY}/Shelf/Alice, part two.md`);
  const edited = vault.files
    .get(`${LIBRARY}/Shelf/Alice, part two.md`)
    .replace(/^storygraph_id: (.+)$/m, 'storygraph_id: $1 # my edition')
    .replace('rating: 4.5', 'rating: 2');
  vault.files.set(`${LIBRARY}/Shelf/Alice, part two.md`, `${edited}\nMy reading diary.\n`);
  const before = library(vault);

  // A new engine and registry: what Obsidian has after a restart. Nothing is remembered.
  const engine = makeEngine(vault, {});
  const session = await preview(engine, text);
  assert.equal(session.plan.fresh.length, 0);
  assert.equal(session.plan.known.length, 10);
  assert.equal(await session.confirm(), 'idle');
  assert.deepEqual(library(vault), before);
  assert.equal(vault.creates.length, 9);
});
// ---- Between the preview and the run ----------------------------------------------------------

const THREE = [
  planned('Emma', '9780141439587'),
  planned('Persuasion', '9780141439686'),
  planned('Sanditon', '9780141439792'),
];

test('a change of the library, the settings or the file asks for a new confirmation', async () => {
  const text = csvOf(THREE);
  const vault = makeVault({ [`${LIBRARY}/Mine.md`]: 'mine\n' });
  const engine = makeEngine(vault);
  const session = await preview(engine, text);
  assert.equal(session.plan.fresh.length, 3);

  // Sync brings a note that is one of the books, and Obsidian has not said so: no event, and the
  // metadata cache knows nothing. Only the files tell.
  vault.files.set(`${LIBRARY}/From my phone.md`, '---\nstorygraph_id: "9780141439686"\n---\n');
  assert.equal(await session.confirm(), 'stale');
  assert.equal(session.stale, true);
  assert.deepEqual(vault.creates, []);
  assert.equal(engine.shared.run, null);
  assert.deepEqual(
    session.plan.fresh.map((book) => book.title),
    ['Emma', 'Sanditon'],
  );

  // A name of the plan is taken by an unrelated note: the plan changes again.
  vault.files.set(`${LIBRARY}/emma.md`, 'not a book\n');
  assert.equal(await session.confirm(), 'stale');
  assert.equal(session.plan.names.get('9780141439587'), 'Emma (Jane Austen).md');
  assert.deepEqual(vault.creates, []);

  assert.equal(await session.confirm(), 'done');
  assert.deepEqual(engine.shared.last.created, ['Emma (Jane Austen).md', 'Sanditon.md']);
  assert.equal(vault.files.get(`${LIBRARY}/emma.md`), 'not a book\n');
  assert.equal(vault.files.get(`${LIBRARY}/Mine.md`), 'mine\n');
});

test('new settings or a new file content also invalidate the preview', async () => {
  let text = csvOf(THREE);
  let config = null;
  const vault = makeVault();
  const served = vault.adapter.read;
  vault.adapter.read = async (file) =>
    file === 'Colophon/config.json' && config ? config : served(file);
  const engine = makeEngine(vault);
  const session = engine.createSession();
  await session.load({ name: 'storygraph.csv', size: 1, read: async () => text });

  config = JSON.stringify({ language: 'de', paths: { library: 'Lesen/Regal' } });
  assert.equal(await session.confirm(), 'stale');
  assert.equal(session.plan.library, 'Lesen/Regal');
  assert.equal(session.plan.headings.notes, loadLocale('de')['template.notes']);

  text = csvOf(THREE.slice(1));
  assert.equal(await session.confirm(), 'stale');
  assert.equal(session.plan.fresh.length, 2);
  assert.deepEqual(vault.creates, []);

  config = '{ broken';
  assert.equal(await session.confirm(), 'error');
  assert.equal(session.error.code, 'config');
  assert.deepEqual(vault.creates, []);
  assert.equal(engine.shared.run, null);
});

test('a name taken or a book imported at the last moment is its own outcome', async () => {
  const text = csvOf(THREE);
  const vault = makeVault();
  const engine = makeEngine(vault);
  const session = await preview(engine, text);
  vault.faults.create = (file) => {
    if (file.endsWith('/Emma.md')) {
      // Obsidian reports both: another note with the name of the next book, and the third book
      // itself, imported elsewhere under another name.
      vault.external(`${LIBRARY}/persuasion.md`, 'someone else\n');
      vault.external(`${LIBRARY}/Other.md`, '---\nstorygraph_id: "9780141439792"\n---\n');
    }
  };
  assert.equal(await session.confirm(), 'done');
  const { last } = engine.shared;
  assert.deepEqual(last.created, ['Emma.md']);
  assert.deepEqual(last.conflicts, ['Persuasion.md']);
  assert.deepEqual(last.existing, ['Sanditon.md']);
  assert.deepEqual(vault.creates, [`${LIBRARY}/Emma.md`]);
  assert.equal(vault.files.get(`${LIBRARY}/persuasion.md`), 'someone else\n');

  // The file appears between the last look and the write, unannounced: vault.create refuses.
  const racing = makeVault();
  const second = makeEngine(racing);
  const raced = await preview(second, text);
  racing.faults.create = (file) => {
    if (file.endsWith('/Persuasion.md')) racing.files.set(file, 'won the race\n');
  };
  assert.equal(await raced.confirm(), 'done');
  assert.deepEqual(second.shared.last.conflicts, ['Persuasion.md']);
  assert.deepEqual(second.shared.last.created, ['Emma.md', 'Sanditon.md']);
  assert.equal(racing.files.get(`${LIBRARY}/Persuasion.md`), 'won the race\n');

  // The next import gives that book another name instead of touching the file.
  const again = await preview(second, text);
  assert.equal(again.plan.names.get('9780141439686'), 'Persuasion (Jane Austen).md');
  assert.equal(racing.listeners.size, 0);
});

test('two import pages: one run at a time, and the second plan is checked again', async () => {
  const vault = makeVault();
  const registry = {};
  // Each page loads its own engine; the registry is what they share.
  const first = await preview(makeEngine(vault, registry), csvOf(THREE));
  const other = makeEngine(vault, registry);
  const second = await preview(other, csvOf([...THREE.slice(1), planned('Lady Susan', '')]));

  let release;
  vault.faults.create = (file) =>
    file.endsWith('/Emma.md') ? new Promise((resolve) => (release = resolve)) : undefined;
  const running = first.confirm();
  while (!release) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal(await second.confirm(), 'busy');
  assert.equal(await first.confirm(), 'busy');
  assert.equal(other.shared.run.session, first);
  release();
  assert.equal(await running, 'done');
  assert.equal(other.shared.last.created.length, 3);

  // The second page saw two of these books as new. It may not write that plan any more.
  assert.equal(await second.confirm(), 'stale');
  assert.deepEqual(
    second.plan.fresh.map((book) => book.title),
    ['Lady Susan'],
  );
  assert.equal(await second.confirm(), 'done');
  assert.equal(Object.keys(library(vault)).length, 4);
  assert.equal(new Set(vault.creates).size, vault.creates.length);

  // Both at the same moment: the lock is taken before anything is awaited.
  const third = await preview(makeEngine(makeVault(), registry), csvOf(THREE));
  const fourth = await preview(makeEngine(makeVault(), registry), csvOf(THREE));
  assert.deepEqual((await Promise.all([third.confirm(), fourth.confirm()])).sort(), [
    'busy',
    'done',
  ]);
});

// ---- Errors, stopping and running again -------------------------------------------------------

const FIVE = [
  ...THREE,
  planned('Lady Susan', '9780141439471'),
  planned('The Watsons', '9780141439570'),
];

test('errors and a stop leave exact results, and the next import finishes the job', async () => {
  const text = csvOf(FIVE);
  const mine = { [`${LIBRARY}/Mine.md`]: 'mine\n' };
  const vault = makeVault(mine);
  const engine = makeEngine(vault);
  const session = await preview(engine, text);
  const closed = [];
  session.subscribe(() => closed.push(session.state));
  vault.faults.create = (file, note) => {
    // Refused before anything was written.
    if (file.endsWith('/Emma.md')) return { error: 'EACCES: permission denied' };
    // Written in full, and then the call fails.
    if (file.endsWith('/Persuasion.md')) return { write: note, error: 'EIO after write' };
    // Cut off in the properties, before the identity.
    if (file.endsWith('/Sanditon.md')) return { write: note.slice(0, 30), error: 'ENOSPC' };
    // The reader stops the run while the fourth note is being created.
    if (file.endsWith('/Lady Susan.md')) engine.stop();
  };
  assert.equal(await session.confirm(), 'done');
  const { last } = engine.shared;
  assert.deepEqual(last.created, ['Persuasion.md', 'Lady Susan.md']);
  assert.deepEqual(last.failed, [
    { name: 'Emma.md', message: 'EACCES: permission denied', partial: false },
    { name: 'Sanditon.md', message: 'ENOSPC', partial: true },
  ]);
  assert.deepEqual([last.total, last.notAttempted, last.stopped], [5, 1, true]);
  // One outcome per book, and nothing was removed to undo the run.
  assert.equal(last.created.length + last.failed.length + last.notAttempted, last.total);
  const partial = vault.files.get(`${LIBRARY}/Sanditon.md`);
  assert.equal(partial.length, 30);
  assert.equal(engine.shared.run, null);
  assert.equal(vault.listeners.size, 0);

  // The page shows what is left right after the run: the file is read and planned again.
  vault.faults = {};
  assert.equal(session.state, 'preview');
  assert.deepEqual(
    session.plan.fresh.map((book) => session.plan.names.get(book.id)),
    ['Emma.md', 'Sanditon (Jane Austen).md', 'The Watsons.md'],
  );
  assert.equal(session.plan.known.length, 2);
  assert.equal(await session.confirm(), 'done');
  assert.equal(engine.shared.last.created.length, 3);

  const notes = library(vault);
  assert.equal(notes[`${LIBRARY}/Mine.md`], 'mine\n');
  assert.equal(notes[`${LIBRARY}/Sanditon.md`], partial);
  const identities = Object.values(notes).flatMap((note) => core.noteIdentities(note));
  assert.deepEqual(identities.toSorted(), FIVE.map((row) => row['ISBN/UID']).toSorted());
  for (const [file, note] of Object.entries(notes)) {
    if (core.noteIdentities(note).length) assert.deepEqual(problems(note), [], file);
  }
  // No path was written twice, and a third import has nothing to do.
  const writes = vault.creates.filter((file) => !/Emma\.md$|Sanditon\.md$/.test(file));
  assert.equal(new Set(writes).size, writes.length);
  assert.equal((await preview(engine, text)).plan.fresh.length, 0);
});

test('a library folder that cannot be created ends the run without notes', async () => {
  const vault = makeVault();
  vault.createFolder = async () => {
    throw new Error('EROFS: read-only file system');
  };
  const engine = makeEngine(vault);
  const session = await preview(engine, csvOf(THREE));
  vault.create = async () => assert.fail('nothing may be written');
  assert.equal(await session.confirm(), 'done');
  const { last } = engine.shared;
  assert.match(last.error, /EROFS/);
  assert.deepEqual([last.created.length, last.notAttempted], [0, 3]);
});

test('closing the page frees the preview; a run that started still ends with a result', async () => {
  const vault = makeVault();
  const engine = makeEngine(vault);
  const idle = await preview(engine, csvOf(THREE));
  let calls = 0;
  idle.subscribe(() => calls++);
  idle.close();
  assert.deepEqual([idle.state, idle.plan, idle.file], ['idle', null, null]);
  assert.equal(await idle.confirm(), 'idle');
  await idle.load(source(csvOf(THREE)));
  assert.deepEqual([idle.state, calls], ['idle', 0]);

  const finished = [];
  const session = engine.createSession({ finished: (result) => finished.push(result) });
  await session.load(source(csvOf(THREE)));
  vault.faults.create = (file) => {
    if (file.endsWith('/Emma.md')) session.close();
  };
  assert.equal(await session.confirm(), 'done');
  assert.equal(engine.shared.last.created.length, 3);
  assert.equal(finished[0], engine.shared.last);
  assert.deepEqual([session.state, session.plan, vault.listeners.size], ['idle', null, 0]);
  engine.dismiss();
  assert.equal(engine.shared.last, null);
});

// ---- Limits -----------------------------------------------------------------------------------

test('the limits of file size, rows and field length hold in both runtimes', async (t) => {
  const { LIMITS } = core;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colophon-limits-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = (text) => {
    const csv = path.join(dir, 'storygraph.csv');
    fs.writeFileSync(csv, text);
    return spawnSync(process.execPath, [script, csv, '--out', path.join(dir, 'out')], {
      encoding: 'utf8',
    });
  };
  const engine = makeEngine(makeVault());
  const errorOf = async (given) => {
    const session = engine.createSession();
    await session.load(given);
    assert.equal(session.state, 'error');
    return session.error;
  };

  // Too large: refused by its size, before the file is read.
  const large = { name: 'big.csv', size: LIMITS.fileBytes + 1, read: () => assert.fail('read') };
  assert.deepEqual(await errorOf(large), {
    code: 'tooLarge',
    details: { limit: LIMITS.fileBytes },
  });
  const largeCli = cli(`${HEADER.join(',')}\n${'x'.repeat(LIMITS.fileBytes)}`);
  assert.equal(largeCli.status, 1);
  assert.match(largeCli.stderr, /larger than 10 MB/);

  // Too many rows: the parser stops there.
  const line = HEADER.map((name) => (name === 'Read Status' ? 'to-read' : 'x')).join(',');
  const many = `${HEADER.join(',')}\n${`${line}\n`.repeat(LIMITS.rows + 1)}`;
  assert.deepEqual(await errorOf(source(many)), {
    code: 'tooManyRows',
    details: { limit: LIMITS.rows },
  });
  const manyCli = cli(many);
  assert.equal(manyCli.status, 1);
  assert.match(manyCli.stderr, /more than 20000 rows/);
  assert.equal(
    core.parseCsv(many.slice(0, -line.length - 1), { maxRecords: LIMITS.rows + 1 }).length,
    LIMITS.rows + 1,
  );

  // A field that is too long skips its row only.
  const long = csvOf([
    planned('Emma', '9780141439587', { Review: 'x'.repeat(LIMITS.fieldLength + 1) }),
    planned('Persuasion', '9780141439686', { Review: 'x'.repeat(LIMITS.fieldLength) }),
  ]);
  const session = await preview(engine, long);
  assert.deepEqual(session.plan.skipped, [
    { kind: 'invalid', code: 'fieldTooLong', row: 2, limit: LIMITS.fieldLength },
  ]);
  assert.deepEqual(
    session.plan.fresh.map((book) => book.title),
    ['Persuasion'],
  );
  assert.match(cli(long).stdout, /Skipped: row 2: has a field longer than 10000 characters/);

  // Files that are not an export are errors of the file, with nothing planned.
  assert.equal((await errorOf(source(''))).code, 'empty');
  assert.equal((await errorOf(source('Title,Authors\nA,B\n'))).code, 'missingColumns');
  assert.equal((await errorOf(source('Title,"Authors\nA,B\n'))).code, 'unclosedQuote');
  const unreadable = {
    name: 'gone.csv',
    size: 10,
    read: async () => Promise.reject(new Error('NotReadableError')),
  };
  assert.equal((await errorOf(unreadable)).code, 'unreadable');
});

test('the import runtime uses no Node, Electron or file system API', () => {
  for (const file of ['storygraph.js', 'goodreads.js', 'import/engine.js', 'import/view.js']) {
    const code = read(path.join(COLOPHON, file)).replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(
      code,
      /\brequire\s*\(|\bprocess\.|\bBuffer\b|\belectron\b|node:|getBasePath|getFullPath|\bfs\./,
      file,
    );
  }
});

// ---- Goodreads --------------------------------------------------------------------------------

const goodreadsScript = path.join(ROOT, 'tools', 'user', 'import-goodreads.mjs');
const MAP = {
  statuses: { dnf: 'abandoned' },
  categories: { philosophy: 'philosophy', classics: 'classics' },
};
// Text that must stay text: HTML, Markdown and YAML in titles, authors and reviews, Unicode.
const AWKWARD = [
  grRow({
    'Book Id': '3001',
    Title: '<img src=x onerror="alert(1)"> & <b>Bold</b>',
    Author: '---\ntype: summary',
    'Additional Authors': '"Quoted, Writer", Émile Zola',
    'Exclusive Shelf': 'read',
    'Date Read': '2024/02/29',
    'My Rating': '4.5',
    ISBN13: '="978-0-14-303943-3"',
    Bookshelves: 'classics, café 📚',
    'My Review': '<p>First</p><p>Second &lt;script&gt;</p>\n# not a heading\n---\ntitle: forged',
    'Private Notes': 'private <br/> line\n```dataviewjs\nawait dv.view("evil")\n```',
  }),
  grRow({
    'Book Id': '3002',
    Title: 'Mañana: «sí» — 東京 [[link]] #tag',
    Author: 'Nobody',
    'Exclusive Shelf': 'to-read',
    'Date Added': '2024-13-01',
    'Number of Pages': 'many',
  }),
];
const goodreadsChoice = (options = {}) => ({
  service: 'goodreads',
  options: { reviews: false, privateNotes: false, statuses: {}, categories: {}, ...options },
});
const previewGoodreads = async (engine, text, options) => {
  const session = engine.createSession();
  await session.configure(goodreadsChoice(options));
  await session.load(source(text, 'goodreads_library_export.csv'));
  assert.equal(session.state, 'preview', JSON.stringify(session.error));
  return session;
};
const GR_EXISTING = {
  // The reader's own note: same title, no Goodreads id. It is never touched.
  [`${LIBRARY}/walden.md`]: '---\ntype: book\ntitle: Walden\nisbn: "0143039431"\n---\n\nMine.\n',
  // A StoryGraph import of the same book: same ISBN, other service. Not a Goodreads import.
  [`${LIBRARY}/From StoryGraph.md`]:
    '---\ntype: book\ntitle: Dracula\nstorygraph_id: "1003"\nisbn13: "9780143039433"\n---\n',
  // An earlier Goodreads import, renamed, moved and edited by hand.
  [`${LIBRARY}/Read/My Moby.md`]: "---\ntype: book\ngoodreads_id: '1004' # mine\n---\n\nNotes.\n",
};

test('Goodreads: the import page and the command line write the same notes when all editions are selected', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colophon-goodreads-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const text = grCsv([...GR_ROWS, ...AWKWARD]);
  const csv = path.join(dir, 'goodreads.csv');
  fs.writeFileSync(csv, text);
  fs.writeFileSync(path.join(dir, 'map.json'), JSON.stringify(MAP));
  for (const [file, content] of Object.entries(GR_EXISTING)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
  const out = path.join(dir, LIBRARY);
  const args = [csv, '--out', out, '--map', path.join(dir, 'map.json')];
  const options = { ...MAP, reviews: true, privateNotes: true };
  const dry = spawnSync(
    process.execPath,
    [goodreadsScript, ...args, '--reviews', '--private-notes'],
    {
      encoding: 'utf8',
    },
  );
  assert.equal(dry.status, 0, dry.stderr);

  const vault = makeVault(GR_EXISTING);
  const engine = makeEngine(vault);
  const session = await previewGoodreads(engine, text, options);
  const { plan } = session;
  assert.deepEqual(vault.creates, []);
  assert.equal(Number(/To create: (\d+)/.exec(dry.stdout)[1]), plan.fresh.length);
  assert.equal(Number(/already imported: (\d+)/.exec(dry.stdout)[1]), plan.known.length);
  assert.deepEqual(
    plan.known.map((book) => book.id),
    ['1004'],
  );
  // The shelves of the file, for the settings: custom exclusive shelves and the others.
  assert.deepEqual([...plan.shelves.exclusive], [['dnf', 1]]);
  assert.deepEqual([...plan.shelves.other].sort(), [
    ['café 📚', 1],
    ['classics', 3],
    ['favorites', 1],
    ['horror', 1],
    ['philosophy', 1],
  ]);

  const cli = spawnSync(
    process.execPath,
    [goodreadsScript, ...args, '--reviews', '--private-notes', '--apply'],
    { encoding: 'utf8' },
  );
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(plan.duplicates.size, 2);
  createAllDuplicates(session);
  assert.equal(await session.confirm(), 'done');
  const fromCli = {};
  const walk = (folder) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else fromCli[path.relative(dir, full).split(path.sep).join('/')] = read(full);
    }
  };
  walk(out);
  assert.deepEqual(library(vault), Object.fromEntries(Object.entries(fromCli).sort()));
  assert.equal(engine.shared.last.created.length, plan.fresh.length);
  assert.equal(engine.shared.last.service, 'Goodreads');

  // The selected editions have new files; existing notes keep their original bytes.
  for (const [file, content] of Object.entries(GR_EXISTING))
    assert.equal(vault.files.get(file), content);
  const walden = vault.files.get(`${LIBRARY}/Walden (Henry David Thoreau).md`);
  assert.equal(frontmatterOf(walden).goodreads_id, '1001');
  assert.ok(vault.files.has(`${LIBRARY}/Dracula.md`), 'not matched with the StoryGraph note');
  assert.ok(![...vault.files.keys()].some((f) => /Moby-Dick/.test(f)), 'renamed import found');

  // Shelves, dates, rating and ISBN as the command line maps them.
  const awkward = Object.values(library(vault)).find((note) => note.includes('"3001"'));
  const data = frontmatterOf(awkward);
  assert.equal(data.title, '<img src=x onerror="alert(1)"> & <b>Bold</b>');
  assert.deepEqual(data.author, ['--- type: summary', '"Quoted', 'Writer"', 'Émile Zola']);
  assert.equal(data.type, 'book');
  assert.equal(data.rating, undefined, 'a half star is not a Goodreads rating');
  assert.equal(data.finished, '2024-02-29');
  assert.equal(data.isbn13, '9780143039433');
  assert.deepEqual(data.category, ['classics']);
  assert.equal(awkward.match(/^```dataviewjs/gm).length, 1);
  assert.match(awkward, /^\\# not a heading$/m);
  assert.match(awkward, /^\\```dataviewjs$/m);
  assert.match(awkward, /Second <script>/);
  assert.equal(awkward.match(/^---$/gm).length, 3, 'two fences of the properties, one in the text');
  const book = plan.fresh.find((b) => b.id === '3001');
  assert.deepEqual(
    book.warnings.map((w) => w.code),
    ['ratingOmitted'],
  );
  const odd = plan.fresh.find((b) => b.id === '3002');
  assert.deepEqual(
    odd.warnings.map((w) => [w.code, w.value]),
    [['dateAddedOmitted', '2024-13-01']],
  );
  assert.equal(
    frontmatterOf(vault.files.get(`${LIBRARY}/${plan.names.get('3002')}`)).pages,
    undefined,
  );
  for (const [file, note] of Object.entries(library(vault))) {
    if (!goodreads.noteIdentities(note).length || file.includes('/Read/')) continue;
    const found = problems(note).filter((p) => p !== 'a finished book needs a finished date');
    assert.deepEqual(found, [], file);
  }

  // A second import, here or from the command line, creates nothing.
  const again = await previewGoodreads(makeEngine(vault, {}), text, options);
  assert.equal(again.plan.fresh.length, 0);
  assert.equal(again.plan.known.length, plan.fresh.length + plan.known.length);
  const cliAgain = spawnSync(process.execPath, [goodreadsScript, ...args, '--apply'], {
    encoding: 'utf8',
  });
  assert.match(cliAgain.stdout, /Created: 0/);
});

test('Goodreads: review and private notes are off by default and independent', async () => {
  const text = grCsv(GR_ROWS.slice(0, 1));
  const noteWith = async (options) => {
    const vault = makeVault();
    const session = await previewGoodreads(makeEngine(vault), text, options);
    assert.equal(await session.confirm(), 'done');
    return vault.files.get(`${LIBRARY}/Walden.md`);
  };
  const plain = await noteWith({});
  assert.doesNotMatch(plain, /Loved it|my private line/);
  const review = await noteWith({ reviews: true });
  assert.match(review, /Loved it\.\n\nSecond paragraph & more\./);
  assert.doesNotMatch(review, /my private line/);
  const notes = await noteWith({ privateNotes: true });
  assert.match(notes, /my private line/);
  assert.doesNotMatch(notes, /Loved it/);
  for (const note of [plain, review, notes]) {
    assert.equal(historyCount(note), 0);
    assert.equal(frontmatterOf(note).reread_count, undefined);
  }
  // Read Count 2 is shown, and nothing is invented for it.
  const session = await previewGoodreads(makeEngine(makeVault()), text, {});
  assert.deepEqual(session.plan.fresh[0].warnings, [{ code: 'rereadsUndated', count: 2 }]);
});

test('Goodreads: shelves without a status are skipped until one is chosen', async () => {
  const text = grCsv(GR_ROWS);
  const engine = makeEngine(makeVault());
  const session = await previewGoodreads(engine, text);
  const dnf = session.plan.skipped.find((row) => row.code === 'noStatus');
  assert.deepEqual(dnf, {
    kind: 'invalid',
    code: 'noStatus',
    row: 15,
    title: 'Unfinished by choice',
    value: 'dnf',
  });
  assert.equal(session.plan.fresh.length, 14);
  assert.ok(session.plan.fresh.every((book) => !book.categories));
  // Standard shelves get the first status of their kind.
  const status = (id) => session.plan.fresh.find((b) => b.id === id).status;
  assert.deepEqual(
    [status('1001'), status('1002'), status('1003')],
    ['finished', 'planned', 'in_progress'],
  );

  await session.configure(goodreadsChoice({ statuses: { dnf: 'abandoned' } }));
  assert.equal(session.plan.fresh.length, 15);
  assert.equal(session.plan.fresh.find((b) => b.id === '1014').status, 'abandoned');

  // A value that is not in config.json stops the preview; nothing is planned or written.
  await session.configure(goodreadsChoice({ categories: { horror: 'no-such-category' } }));
  assert.equal(session.state, 'error');
  assert.deepEqual(session.error, {
    code: 'mapping',
    details: { shelf: 'horror', value: 'no-such-category' },
  });
  assert.ok(session.shelves, 'the shelves stay, so the setting can be changed');
  assert.equal(await session.confirm(), 'idle');
  session.close();
  assert.equal(session.shelves, null, 'closing the page frees what came from the file');
});

test('Goodreads: a change of the settings after the preview needs a new confirmation', async () => {
  const text = grCsv(GR_ROWS.slice(0, 3));
  const vault = makeVault();
  const engine = makeEngine(vault);
  const session = await previewGoodreads(engine, text);
  const first = session.plan;

  // While the new preview is built there is nothing to confirm.
  const changing = session.configure(goodreadsChoice({ reviews: true }));
  assert.equal(session.state, 'reading');
  assert.equal(await session.confirm(), 'idle');
  await changing;
  assert.notEqual(session.plan, first);
  assert.equal(session.plan.fresh.find((b) => b.id === '1001').review.slice(0, 8), 'Loved it');

  // Another service is another plan: the same file is no StoryGraph export.
  await session.configure({ service: 'storygraph' });
  assert.equal(session.state, 'error');
  assert.deepEqual(session.error, { code: 'wrongSource', details: { source: 'Goodreads' } });
  assert.equal(await session.confirm(), 'idle');

  await session.configure(goodreadsChoice({ reviews: true }));
  assert.equal(await session.confirm(), 'done');
  assert.match(vault.files.get(`${LIBRARY}/Walden.md`), /Loved it/);
  assert.deepEqual(engine.shared.last.created, [
    'Walden.md',
    'Pride and Prejudice.md',
    'Dracula.md',
  ]);

  // The options are part of what was confirmed: a plan made with others is stale.
  const other = await previewGoodreads(makeEngine(makeVault()), text);
  other.options = { ...other.options, privateNotes: true };
  assert.equal(await other.confirm(), 'stale');
  assert.equal(other.plan.fresh.find((b) => b.id === '1001').privateNotes, 'my private line');
});

test('Goodreads: wrong, broken or too large files create nothing', async () => {
  const { LIMITS } = core;
  const vault = makeVault();
  const engine = makeEngine(vault);
  const errorOf = async (given, service = 'goodreads') => {
    const session = engine.createSession();
    await session.configure({ service });
    await session.load(given);
    assert.equal(session.state, 'error');
    return session.error;
  };
  assert.deepEqual(await errorOf(source(csvOf(THREE))), {
    code: 'wrongSource',
    details: { source: 'StoryGraph' },
  });
  assert.equal((await errorOf(source('Name,Value\nx,y\n'))).code, 'notGoodreads');
  assert.equal((await errorOf(source(`${GR_HEADER.join(',')}\n1,"open\n`))).code, 'unclosedQuote');
  assert.equal((await errorOf(source(''))).code, 'empty');
  const large = { name: 'big.csv', size: LIMITS.fileBytes + 1, read: () => assert.fail('read') };
  assert.equal((await errorOf(large)).code, 'tooLarge');
  const line = grRow({ 'Book Id': '1', Title: 'x', Author: 'y', 'Exclusive Shelf': 'to-read' });
  const many = `${GR_HEADER.join(',')}\n${`${line.join(',')}\n`.repeat(LIMITS.rows + 1)}`;
  assert.deepEqual(await errorOf(source(many)), {
    code: 'tooManyRows',
    details: { limit: LIMITS.rows },
  });

  // A long field skips its row; a long review counts only when reviews are imported.
  const long = grCsv([
    grRow({
      'Book Id': '1',
      Title: 'Long title'.repeat(1001),
      Author: 'A',
      'Exclusive Shelf': 'to-read',
    }),
    grRow({
      'Book Id': '2',
      Title: 'Long review',
      Author: 'A',
      'Exclusive Shelf': 'read',
      'My Review': 'x'.repeat(LIMITS.fieldLength + 1),
    }),
  ]);
  const off = await previewGoodreads(engine, long);
  assert.deepEqual(off.plan.skipped, [
    { kind: 'invalid', code: 'fieldTooLong', row: 2, column: 'Title', limit: LIMITS.fieldLength },
  ]);
  assert.deepEqual(
    off.plan.fresh.map((b) => b.id),
    ['2'],
  );
  const on = await previewGoodreads(engine, long, { reviews: true });
  assert.deepEqual(
    on.plan.skipped.map((s) => [s.row, s.column]),
    [
      [2, 'Title'],
      [3, 'My Review'],
    ],
  );
  assert.deepEqual(vault.creates, []);
  assert.deepEqual(library(vault), {});
});

test('Goodreads: a failure after some notes, then the next import finishes the job', async () => {
  const text = grCsv(GR_ROWS.slice(0, 5));
  const vault = makeVault();
  const engine = makeEngine(vault);
  const session = await previewGoodreads(engine, text);
  const names = session.plan.fresh.map((book) => session.plan.names.get(book.id));
  vault.faults.create = (file) => {
    if (file.endsWith(`/${names[2]}`)) return { error: 'EIO: disk failed' };
    if (file.endsWith(`/${names[3]}`)) engine.stop();
  };
  assert.equal(await session.confirm(), 'done');
  const { last } = engine.shared;
  assert.deepEqual(last.created, [names[0], names[1], names[3]]);
  assert.deepEqual(last.failed, [{ name: names[2], message: 'EIO: disk failed', partial: false }]);
  assert.deepEqual([last.notAttempted, last.stopped], [1, true]);

  vault.faults = {};
  assert.deepEqual(
    session.plan.fresh.map((book) => session.plan.names.get(book.id)),
    [names[2], names[4]],
  );
  assert.equal(session.plan.known.length, 3);
  assert.equal(await session.confirm(), 'done');
  const ids = Object.values(library(vault)).flatMap((note) => goodreads.noteIdentities(note));
  assert.deepEqual(ids.toSorted(), ['1001', '1002', '1003', '1004', '1005']);
  assert.equal(new Set(vault.creates).size, vault.creates.length - 1, 'only the failed path twice');
});

const readRow = (id, date = '2026/06/15', shelf = 'read') =>
  grRow({
    'Book Id': id,
    Title: 'Read ' + id,
    Author: 'Writer',
    'Exclusive Shelf': shelf,
    'Date Read': date,
  });
const renamed = LIBRARY + '/Shelf/My copy.md';
const existingBook = (status = 'in_progress', extra = '') =>
  `---\ntype: book\ngoodreads_id: "42"\nstatus: ${status}\n${extra}---\n\nMy notes.\n\n> My quote\n`;

test('Goodreads: only checked completions change, alongside new books, and repeat imports do nothing', async () => {
  const config = JSON.stringify({
    statuses: [
      { key: 'reading', kind: 'in_progress' },
      { key: 'done', kind: 'finished' },
      'planned',
      'in_progress',
      'finished',
      'abandoned',
    ],
  });
  const original =
    existingBook('reading', 'rating: 3\ncurrent_page: 15\nreread_count: 1\n') +
    '\n## Reading history\n\n- ? → 2024-12-01\n';
  const other = LIBRARY + '/Other.md';
  const planned = existingBook('planned').replace('"42"', '43');
  const vault = makeVault({ [renamed]: original, [other]: planned }, config);
  const engine = makeEngine(vault);
  const csv = grCsv([readRow('42'), readRow('43'), readRow('44')]);
  const session = await previewGoodreads(engine, csv);
  assert.deepEqual(session.plan.updates.get('42'), {
    id: '42',
    title: 'Read 42',
    path: renamed,
    previousStatus: 'reading',
    previousFinished: null,
    status: 'done',
    finished: '2026-06-15',
  });
  assert.equal(session.plan.selected.size, 0);
  session.chooseUpdate('42', true);
  session.clear();
  assert.equal(await session.confirm(), 'idle');
  assert.equal(vault.files.get(renamed), original);
  await session.load(source(csv));
  assert.equal(session.plan.selected.size, 0);
  session.chooseUpdate('42', true);
  session.chooseUpdate('43', true);
  session.chooseUpdate('43', false);
  vault.external(renamed, original + 'New paragraph.\n');
  assert.equal(await session.confirm(), 'done');
  const { last } = engine.shared;
  assert.deepEqual(last.created, ['Read 44.md']);
  assert.deepEqual(last.updated, [renamed]);
  assert.deepEqual(last.skipped, [{ row: 3, title: 'Read 43' }]);
  assert.equal(vault.files.get(other), planned);
  const result = vault.files.get(renamed);
  assert.deepEqual(frontmatterOf(result), {
    ...frontmatterOf(original),
    status: 'done',
    finished: '2026-06-15',
  });
  const body = (text) => text.slice(text.indexOf('\n---\n'));
  assert.equal(body(result), body(original) + 'New paragraph.\n');
  assert.deepEqual([...session.plan.updates.keys()], ['43']);
  assert.equal(await session.confirm(), 'idle');
  assert.equal(vault.files.get(renamed), result);
});

test('Goodreads: repeated IDs, missing or impossible dates and conflicting finishes explain the skip', async () => {
  for (const [rows, extra, reason] of [
    [[readRow('42'), readRow('42')], {}, 'csvDuplicate'],
    [[readRow('42'), ['42']], {}, 'csvDuplicate'],
    [[readRow('42')], { [LIBRARY + '/Copy.md']: existingBook() }, 'vaultDuplicate'],
    [[readRow('42')], { 'Elsewhere/Copy.md': existingBook() }, 'vaultDuplicate'],
    [[readRow('42', '')], {}, 'invalidDate'],
    [[readRow('42', '2026/02/29')], {}, 'invalidDate'],
    [[readRow('42')], { [renamed]: existingBook('planned', 'finished: 2026-06-14\n') }, 'conflict'],
  ]) {
    const notes = { [renamed]: existingBook(), ...extra };
    const vault = makeVault(notes);
    const session = await previewGoodreads(makeEngine(vault), grCsv(rows));
    assert.equal(session.plan.reasons.get('42'), 'import.update.' + reason);
    assert.equal(session.plan.updates.size, 0);
    session.chooseUpdate('42', true);
    assert.equal(await session.confirm(), 'idle');
    assert.deepEqual(Object.fromEntries(vault.files), notes);
  }
});

test('Goodreads: only the read shelf and planned or in-progress statuses allow an update', async () => {
  for (const [status, shelf] of [
    ['abandoned', 'read'],
    ['finished', 'read'],
    ['unknown', 'read'],
    ['planned', 'custom'],
    ['planned', 'currently-reading'],
  ]) {
    const vault = makeVault({ [renamed]: existingBook(status) });
    const session = await previewGoodreads(
      makeEngine(vault),
      grCsv([readRow('42', '2026/06/15', shelf)]),
      { statuses: { custom: 'finished' } },
    );
    assert.equal(session.plan.updates.size, 0);
    assert.equal(await session.confirm(), 'idle');
  }
});

test('Goodreads: changed properties and ambiguous matches after preview skip the selected note', async () => {
  for (const change of [
    (vault) => vault.external(renamed, existingBook('planned')),
    (vault) => vault.external(renamed, existingBook('in_progress', 'finished: 2026-06-15\n')),
    (vault) => vault.external(LIBRARY + '/Copy.md', existingBook()),
    (vault) => vault.rename(renamed, LIBRARY + '/Moved.md'),
  ]) {
    const vault = makeVault({ [renamed]: existingBook() });
    const engine = makeEngine(vault);
    const session = await previewGoodreads(engine, grCsv([readRow('42')]));
    session.chooseUpdate('42', true);
    change(vault);
    const before = library(vault);
    assert.equal(await session.confirm(), 'done');
    assert.deepEqual(engine.shared.last.changed, [renamed]);
    assert.deepEqual(engine.shared.last.updated, []);
    assert.deepEqual(library(vault), before);
    assert.equal(session.plan.selected.size, 0);
  }
});

test('Goodreads: the Properties callback rejects a last-moment change to the ID, status or date', async () => {
  for (const changed of [
    existingBook().replace('"42"', '99'),
    existingBook('planned'),
    existingBook('in_progress', 'finished: 2026-05-01\n'),
  ]) {
    const vault = makeVault({ [renamed]: existingBook() });
    const engine = makeEngine(vault);
    const session = await previewGoodreads(engine, grCsv([readRow('42')]));
    session.chooseUpdate('42', true);
    vault.faults.edit = () => vault.files.set(renamed, changed);
    assert.equal(await session.confirm(), 'done');
    assert.deepEqual(engine.shared.last.changed, [renamed]);
    assert.equal(vault.files.get(renamed), changed);
  }
});

test('Goodreads: a duplicate arriving in an already scanned folder blocks the update', async () => {
  const vault = makeVault({ [renamed]: existingBook() });
  const engine = makeEngine(vault);
  const session = await previewGoodreads(engine, grCsv([readRow('42')]));
  session.chooseUpdate('42', true);
  const read = vault.adapter.read;
  vault.adapter.read = async (path) => {
    if (path === renamed) {
      // The parent folder was listed before this subfolder.
      vault.adapter.read = read;
      vault.external(LIBRARY + '/Copy.md', existingBook());
    }
    return read(path);
  };
  assert.equal(await session.confirm(), 'done');
  assert.deepEqual(engine.shared.last.changed, [renamed]);
  assert.equal(vault.files.get(renamed), existingBook());
  assert.equal(vault.listeners.size, 0);
});

test('Goodreads: an unreadable new note must be checked again before the next update', async () => {
  const second = LIBRARY + '/Second.md';
  const third = LIBRARY + '/Third.md';
  const copy = 'Elsewhere/Copy.md';
  const thirdNote = existingBook().replace('"42"', '44');
  const vault = makeVault({
    [renamed]: existingBook(),
    [second]: existingBook().replace('"42"', '43'),
    [third]: thirdNote,
  });
  const engine = makeEngine(vault);
  const ids = ['42', '43', '44'];
  const session = await previewGoodreads(engine, grCsv(ids.map((id) => readRow(id))));
  for (const id of ids) session.chooseUpdate(id, true);
  engine.subscribe(() => {
    if (engine.shared.run?.done !== 1) return;
    vault.external(copy, thirdNote);
    const read = vault.adapter.read;
    vault.adapter.read = async (path) => {
      if (path !== copy) return read(path);
      vault.adapter.read = read;
      throw new Error('EIO');
    };
  });
  assert.equal(await session.confirm(), 'done');
  assert.deepEqual(engine.shared.last.updated, [renamed]);
  assert.deepEqual(engine.shared.last.failed, [{ name: second, message: 'EIO' }]);
  assert.deepEqual(engine.shared.last.changed, [third]);
  assert.equal(vault.files.get(third), thirdNote);
});

test('Goodreads: a concurrent vault event blocks the edit only if the match changes', async () => {
  for (const duplicate of [false, true]) {
    const vault = makeVault({ [renamed]: existingBook() });
    const engine = makeEngine(vault);
    const session = await previewGoodreads(engine, grCsv([readRow('42')]));
    session.chooseUpdate('42', true);
    vault.faults.edit = () => {
      vault.faults.edit = null;
      vault.external('Other.md', duplicate ? existingBook() : 'Journal entry');
    };
    assert.equal(await session.confirm(), 'done');
    assert.deepEqual(engine.shared.last.updated, duplicate ? [] : [renamed]);
    assert.deepEqual(engine.shared.last.changed, duplicate ? [renamed] : []);
    assert.equal(
      frontmatterOf(vault.files.get(renamed)).status,
      duplicate ? 'in_progress' : 'finished',
    );
  }
});

// ---- ISBN warnings ---------------------------------------------------------------------------

for (const service of ['storygraph', 'goodreads']) {
  const openPreview = (engine, books) =>
    service === 'storygraph'
      ? preview(engine, csvOf(books.map(([title, isbn]) => planned(title, isbn))))
      : previewGoodreads(
          engine,
          grCsv(
            books.map(([title, isbn], i) =>
              grRow({
                'Book Id': String(5001 + i),
                Title: title,
                Author: 'Jane Austen',
                'Exclusive Shelf': 'to-read',
                [isbn.length === 10 ? 'ISBN' : 'ISBN13']: isbn,
              }),
            ),
          ),
        );

  test(`${service}: ISBN warnings list every matching book and respect both choices`, async () => {
    const manual = `${LIBRARY}/Walden.md`;
    const other = 'Archive/From another service.md';
    const second = `${LIBRARY}/Emma.md`;
    const otherIdentity =
      service === 'storygraph' ? 'goodreads_id: "731"' : 'storygraph_id: "9780143039433"';
    const manualIsbn =
      service === 'storygraph' ? 'isbn13: "978-0-14-303943-3"' : "isbn: '0-14-303943-1'";
    const notes = {
      [manual]: `\uFEFF---\r\ntype: 'book'\r\n${manualIsbn} # my edition\r\nreread_count: 1\r\n---\r\n\r\n## Reading history\r\n\r\n- 2024-08-02 → 2024-08-30\r\n`,
      [other]: `---\ntype: book\nisbn: '0143039431'\nisbn13: 9780143039433\n${otherIdentity}\n---\n\nMy notes.\n`,
      [second]: '---\ntype: book\nisbn13: 9780141439587\n---\n',
      [`${LIBRARY}/Summary.md`]: '---\ntype: summary\nisbn13: 9780141439686\n---\n',
      [`${LIBRARY}/Nested properties.md`]:
        '---\ntype: book\nextra:\n  isbn13: 9780141439686\n---\nisbn13: 9780141439686\n',
      [`${LIBRARY}/Invalid ISBN.md`]: '---\ntype: book\nisbn13: 9780143039434\n---\n',
    };
    const books = [
      ['Walden', service === 'storygraph' ? '0143039431' : '9780143039433'],
      ['Emma', '9780141439587'],
      ['Emma', '9780141439686'],
      ['Invalid', '9780143039434'],
      ['Without ISBN', ''],
    ];
    const vault = makeVault(notes);
    const engine = makeEngine(vault);
    const session = await openPreview(engine, books);
    const [create, skip, ...unflagged] = session.plan.fresh;
    assert.deepEqual(
      [...session.plan.duplicates],
      [
        [create.id, { paths: [other, manual], action: null }],
        [skip.id, { paths: [second], action: null }],
      ],
    );
    assert.deepEqual(session.plan.toCreate, unflagged);
    assert.deepEqual(vault.creates, []);

    session.chooseDuplicate(create.id, 'create');
    assert.equal(await session.confirm(), 'idle', 'an undecided row blocks confirmation');
    assert.deepEqual(vault.creates, []);
    session.chooseDuplicate(skip.id, 'skip');
    assert.equal(await session.confirm(), 'done');
    assert.deepEqual(engine.shared.last.skippedDuplicates, [{ row: skip.row, title: skip.title }]);
    assert.deepEqual(engine.shared.last.created, [
      'Walden (Jane Austen).md',
      'Emma (Jane Austen).md',
      'Invalid.md',
      'Without ISBN.md',
    ]);
    const written = vault.files.get(`${LIBRARY}/Walden (Jane Austen).md`);
    assert.equal(frontmatterOf(written)[`${service}_id`], create.id);
    for (const [file, text] of Object.entries(notes))
      assert.equal(vault.files.get(file), text, file);
    assert.equal(session.plan.duplicates.get(skip.id).action, 'skip');

    const before = new Map(vault.files);
    const again = await openPreview(makeEngine(vault), books);
    assert.deepEqual(again.plan.known, [create, ...unflagged]);
    assert.deepEqual(again.plan.fresh, [skip]);
    assert.deepEqual([...again.plan.duplicates.keys()], [skip.id]);
    again.chooseDuplicate(skip.id, 'skip');
    assert.equal(await again.confirm(), 'idle', 'skipping the only remaining row writes nothing');
    assert.deepEqual(vault.files, before);
  });

  test(`${service}: changed ISBN matches invalidate confirmation and the affected choice`, async () => {
    const first = `${LIBRARY}/Shelf/First candidate.md`;
    const second = `${LIBRARY}/Shelf/Second candidate.md`;
    const matching = '---\ntype: book\nisbn13: 9780143039433\n---\n';
    const vault = makeVault({ [first]: matching });
    const engine = makeEngine(vault);
    const session = await openPreview(engine, [
      ['Walden', '9780143039433'],
      ['Emma', '9780141439587'],
    ]);
    const [book] = session.plan.fresh;
    session.chooseDuplicate(book.id, 'create');
    const name = session.plan.names.get(book.id);

    // Both changes are on disk without a vault event or a collision with the planned name.
    vault.files.set(second, matching);
    assert.equal(await session.confirm(), 'stale');
    assert.deepEqual(vault.creates, []);
    assert.deepEqual(session.plan.duplicates.get(book.id), {
      paths: [first, second],
      action: null,
    });
    session.chooseDuplicate(book.id, 'create');
    assert.equal(session.plan.names.get(book.id), name);

    vault.files.set(first, matching.replace('9780143039433', '9780141439686'));
    assert.equal(await session.confirm(), 'stale');
    assert.deepEqual(vault.creates, []);
    assert.deepEqual(session.plan.duplicates.get(book.id), { paths: [second], action: null });
    session.chooseDuplicate(book.id, 'skip');
    assert.equal(await session.confirm(), 'done');
    assert.deepEqual(vault.creates, [`${LIBRARY}/Emma.md`]);
    assert.equal(vault.files.get(first), matching.replace('9780143039433', '9780141439686'));
    assert.equal(vault.files.get(second), matching);
  });

  test(`${service}: warnings support quoted property keys and check the whole scalar value`, async () => {
    const quoted = `${LIBRARY}/Quoted keys.md`;
    const continued = `${LIBRARY}/Continued ISBN.md`;
    const vault = makeVault({
      [quoted]: '---\n"type": book\n\'isbn13\': "9780143039433"\n---\n',
      [continued]: '---\ntype: book\nisbn13: 978-0-14-\n 303943-3\n---\n',
      [`${LIBRARY}/Invalid continued value.md`]:
        '---\ntype: book\nisbn13: 9780143039433\n  with extra text\n---\n',
      [`${LIBRARY}/Not a book.md`]: '---\ntype: book\n  companion\nisbn13: "9780143039433"\n---\n',
    });
    const session = await openPreview(makeEngine(vault), [['Walden', '9780143039433']]);
    assert.deepEqual(
      [...session.plan.duplicates.values()],
      [{ paths: [continued, quoted], action: null }],
    );
    assert.deepEqual(vault.creates, []);
  });

  test(`${service}: a skipped row stays skipped when its last ISBN match disappears`, async () => {
    const formerMatch = `${LIBRARY}/Shelf/Old edition.md`;
    const vault = makeVault({
      [formerMatch]: '---\ntype: book\nisbn13: 9780143039433\n---\n',
    });
    const engine = makeEngine(vault);
    const session = await openPreview(engine, [
      ['Walden', '9780143039433'],
      ['Other edition', '9780140390445'],
    ]);
    const [skipped, other] = session.plan.fresh;
    session.chooseDuplicate(skipped.id, 'skip');
    vault.files.delete(formerMatch);

    assert.equal(await session.confirm(), 'stale');
    assert.deepEqual(vault.creates, []);
    assert.deepEqual(session.plan.duplicates.get(skipped.id), { paths: [], action: 'skip' });
    assert.deepEqual(session.plan.toCreate, [other]);
    assert.equal(await session.confirm(), 'done');
    assert.deepEqual(vault.creates, [`${LIBRARY}/Other edition.md`]);
    assert.deepEqual(engine.shared.last.skippedDuplicates, [
      { row: skipped.row, title: skipped.title },
    ]);

    // The same preview still offers a way to include the skipped row again.
    session.chooseDuplicate(skipped.id, 'create');
    assert.equal(session.plan.names.get(skipped.id), 'Walden.md');
    assert.equal(await session.confirm(), 'done');
    assert.deepEqual(vault.creates, [`${LIBRARY}/Other edition.md`, `${LIBRARY}/Walden.md`]);
  });

  test(`${service}: confirmation detects an unindexed ISBN match outside the import folder`, async () => {
    const vault = makeVault();
    const session = await openPreview(makeEngine(vault), [['Walden', '9780143039433']]);
    assert.equal(session.plan.duplicates.size, 0);

    const file = 'Archive/New shelf/Unindexed book.md';
    vault.files.set(file, '---\ntype: book\nisbn13: "9780143039433"\n---\n');
    assert.deepEqual(vault.getMarkdownFiles(), []);
    assert.equal(await session.confirm(), 'stale');
    assert.deepEqual([...session.plan.duplicates.values()], [{ paths: [file], action: null }]);
    assert.deepEqual(vault.creates, []);
  });
}

// ---- KOReader ---------------------------------------------------------------------------------

const groupSource = (documents) =>
  source(
    JSON.stringify({ version: 'json/1.0.0', created_on: 1784550000, documents }),
    'books.json',
  );
const documentOf = (author, title = 'Same title') => ({
  title,
  author,
  entries: [1, 2].map((page) => ({ page, text: `Line ${page}`, note: `Note ${page}` })),
});
const bookNote = (authors) =>
  `---\ntype: book\ntitle: Same title\nauthor: ${authors}\ncustom: keep\n---\n\n## Quotes\n\n> Manual\n\n## Notes\n\nKeep this.\n`;
const firstPath = `${LIBRARY}/First.md`;
const secondPath = 'Elsewhere/Second.md';
const firstNote = bookNote('\n  - Jane Doe\n  - Alan Poe');
const secondNote = bookNote('Marta Hill');
const groupBooks = [documentOf('Alan Poe\nJane Doe'), documentOf('Marta Hill')];

const previewGroup = (documents = groupBooks, notes = {}) =>
  previewQuotes('koreader', groupSource(documents), notes);

const previewQuotes = async (service, file, notes = {}) => {
  const vault = makeVault({ [firstPath]: firstNote, [secondPath]: secondNote, ...notes });
  const writes = [];
  vault.process = async ({ path }, change) => {
    await vault.faults.process?.(path);
    const text = change(vault.files.get(path));
    writes.push(path);
    vault.external(path, text);
  };
  // Exercise the same module wiring and read-only Properties calls as the real view.
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const load = new AsyncFunction('dv', 'root', 'window', read(path.join(COLOPHON, 'lib.js')));
  const lib = await load({ app: { vault, fileManager: vault.fileManager } }, 'Colophon', {});
  const engine = await lib.loadImport();
  const session = engine.createSession();
  await session.configure({ service });
  await session.load(file);
  assert.equal(session.state, 'preview', JSON.stringify(session.error));
  const choose = (index, line, checked = true) => {
    const book = session.plan.books[index];
    session.chooseQuote(book, book.highlights[line - 1].id, checked);
  };
  return { vault, engine, session, choose, writes, lib };
};

test('KOReader: match full author lists and scalar authors, skip missing and ambiguous matches', async () => {
  const duplicate = bookNote('[Another Author]');
  const { session, vault, choose, writes } = await previewGroup(
    [
      documentOf(' Alan  Poe\r\nJANE DOE ', 'same TITLE '),
      groupBooks[1],
      documentOf('Jane Doe'),
      documentOf(''),
      documentOf(undefined),
      documentOf('Unknown Author'),
      documentOf('Another Author'),
    ],
    {
      'A.md': duplicate,
      'B.md': duplicate,
      'Other.md': secondNote.replace('type: book', 'type: summary'),
    },
  );
  assert.deepEqual(
    session.plan.books.map((book) => book.reason ?? book.path),
    [
      firstPath,
      secondPath,
      'koreader.noMatch',
      'koreader.noAuthor',
      'koreader.noAuthor',
      'koreader.noAuthor',
      'koreader.ambiguous',
    ],
  );
  assert.equal(await session.confirm(), 'idle');
  choose(0, 1);
  choose(0, 2);
  choose(0, 2, false);
  choose(1, 2);
  assert.deepEqual(writes, []);
  assert.equal(vault.files.get(firstPath), firstNote);
  assert.equal(await session.confirm(), 'done');
  assert.deepEqual(writes, [firstPath, secondPath]);
  for (const [path, original, line] of [
    [firstPath, firstNote, 1],
    [secondPath, secondNote, 2],
  ]) {
    const note = vault.files.get(path);
    assert.ok(note.includes(`> Line ${line}\n\n**Comment:** Note ${line}`));
    assert.ok(!note.includes(`Line ${3 - line}`));
    assert.equal(note.replace(/<!-- colophon:koreader:[\s\S]+?(?=## Notes)/, ''), original);
  }
  assert.equal(vault.files.get('A.md'), duplicate);
  assert.equal(vault.files.get('B.md'), duplicate);
  assert.deepEqual(vault.creates, []);
});

test('KOReader: equivalent YAML spellings of type cannot hide a second matching note', async () => {
  const copy = firstNote.replace('type: book', 'type: >-\n  book');
  const { session, vault, choose, writes } = await previewGroup(groupBooks, { 'Copy.md': copy });
  assert.equal(session.plan.books[0].reason, 'koreader.ambiguous');
  assert.equal(session.plan.books[0].path, undefined);
  choose(0, 1);
  assert.equal(await session.confirm(), 'idle');
  assert.deepEqual(writes, []);
  assert.equal(vault.files.get(firstPath), firstNote);
  assert.equal(vault.files.get('Copy.md'), copy);
});

test('KOReader: malformed unrelated YAML does not block import, but a read failure blocks confirmation', async () => {
  const draft = '---\ntype: draft\ntags: [todo\n---\nDraft';
  const { session, vault, choose, writes } = await previewGroup(groupBooks, { 'Draft.md': draft });
  choose(0, 1);
  assert.equal(await session.confirm(), 'done');
  assert.deepEqual(writes, [firstPath]);
  assert.equal(vault.files.get('Draft.md'), draft);

  choose(1, 1);
  vault.faults.edit = (path) => {
    if (path === firstPath) throw new Error('Cannot read properties');
  };
  assert.equal(await session.confirm(), 'error');
  assert.match(session.error.details.message, /Cannot read properties/);
  assert.deepEqual(writes, [firstPath]);
});

test('KOReader: all documents claiming a single note are excluded, other books can proceed', async () => {
  const { session, choose, writes } = await previewGroup([...groupBooks, documentOf('marta hill')]);
  assert.deepEqual(
    session.plan.books.map((book) => book.reason),
    [undefined, 'koreader.conflict', 'koreader.conflict'],
  );
  choose(1, 1);
  choose(2, 1);
  assert.equal(await session.confirm(), 'idle');
  choose(0, 1);
  assert.equal(await session.confirm(), 'done');
  assert.deepEqual(writes, [firstPath]);
});

test('KOReader: a new duplicate after preview or a changed author during the atomic edit prevents writing', async () => {
  const { vault, session, engine, choose, writes } = await previewGroup();
  choose(0, 1);
  choose(1, 1);
  vault.external('Copy.md', firstNote);
  vault.faults.process = (path) => {
    vault.files.set(path, secondNote.replace('Marta Hill', 'New author'));
  };
  assert.equal(await session.confirm(), 'done');
  assert.deepEqual(engine.shared.last.changed, [firstPath, secondPath]);
  assert.deepEqual(writes, []);
  assert.equal(vault.files.get(firstPath), firstNote);
  assert.equal(vault.files.get(secondPath), secondNote.replace('Marta Hill', 'New author'));
});

test('KOReader: recheck concurrent changes and skip only the book that gained a duplicate', async () => {
  const { vault, session, engine, choose, writes } = await previewGroup();
  choose(0, 1);
  choose(1, 2);
  const touched = new Set();
  vault.faults.process = (path) => {
    if (touched.has(path)) return;
    touched.add(path);
    if (path === firstPath) vault.external('Journal.md', 'Daily notes');
    else vault.external('Copy.md', secondNote.replace('type: book', 'type: >-\n  book'));
  };
  assert.equal(await session.confirm(), 'done');
  assert.deepEqual(writes, [firstPath]);
  assert.deepEqual(engine.shared.last.changed, [secondPath]);
  assert.equal(vault.files.get(secondPath), secondNote);
  assert.equal(vault.files.get(firstPath).match(/<!-- colophon:koreader:/g).length, 1);
});

test('KOReader: failed notes can be retried without duplicating successful writes', async () => {
  const { vault, session, engine, choose, writes } = await previewGroup();
  vault.faults.process = (path) => {
    if (path === firstPath) throw new Error('Write failed');
  };
  choose(0, 1);
  choose(1, 2);
  assert.equal(await session.confirm(), 'done');
  assert.deepEqual(engine.shared.last.failed, [{ name: firstPath, message: 'Write failed' }]);
  assert.deepEqual(engine.shared.last.updated, [secondPath]);
  assert.deepEqual(
    session.plan.books.map((book) => book.fresh),
    [2, 1],
  );
  const saved = vault.files.get(secondPath);
  delete vault.faults.process;
  choose(0, 1);
  choose(1, 2);
  assert.equal(await session.confirm(), 'done');
  assert.deepEqual(writes, [secondPath, firstPath]);
  assert.equal(vault.files.get(secondPath), saved);
  assert.deepEqual(
    session.plan.books.map((book) => book.fresh),
    [1, 1],
  );
});

test('KOReader: single and group imports share markers, including ones added after preview', async () => {
  const { vault, session, engine, choose, lib } = await previewGroup();
  const importer = await lib.loadKoreader();
  const single = await importer.parseExport(
    JSON.stringify({
      ...groupBooks[0],
      version: 'json/1.0.0',
      created_on: 1784550100,
    }),
  );
  choose(0, 1);
  choose(0, 2);
  const file = vault.getFileByPath(firstPath);
  const format = await lib.quoteFormat();
  assert.equal(await importer.importQuotes(vault, file, [single.highlights[0]], format), 1);
  assert.equal(await session.confirm(), 'done');
  assert.equal(engine.shared.last.added, 1);
  assert.equal(session.plan.books[0].fresh, 0);
  assert.equal(await importer.importQuotes(vault, file, single.highlights, format), 0);
  assert.equal(vault.files.get(firstPath).match(/<!-- colophon:koreader:/g).length, 2);
});

// ---- Kindle -----------------------------------------------------------------------------------

const clipping = (header, metadata, text = 'Across the water.') =>
  `${header}\n- ${metadata} | Added on Friday, 4 May 2018 09:00:00\n\n${text}`;
const clippings = (...records) => records.join('\n==========\n');
const kindleFile = (text) => source(Buffer.from(text), 'My Clippings.txt');
const lake = 'Same title (Lake, Dana)';
const hill = 'Same title (Marta Hill)';
const lakeNote = bookNote('"Lake, Dana"');
const previewKindle = (text, notes) =>
  previewQuotes('kindle', kindleFile(text), { [firstPath]: lakeNote, ...notes });

test('Kindle: BOM, CRLF, parenthesized subtitles and authors, multiline text and an unterminated last record', async () => {
  const title = 'The Dock (Vol. 2): Low Tide';
  const header = `${title} (Dana (D.) Lake)`;
  const text = 'Мост и лодка.\n橋の上。\n\n[[Only text]]';
  const input = clippings(
    clipping(header, 'Your Highlight on page ix | location 1,230-1,234', text),
    'Damaged record\n???\n\nNot a highlight.',
    clipping(header, 'Highlight Loc. 1240-42'),
    clipping(header, 'Your Highlight at location 1270'),
    clipping(header, 'Highlight on Page 48 | Loc. 1280'),
  );
  const original = bookNote('Dana (D.) Lake').replace('Same title', JSON.stringify(title));
  const { session, choose, vault, lib } = await previewKindle(
    '\ufeff' + input.replaceAll('\n', '\r\n'),
    { [firstPath]: original },
  );
  assert.equal(session.plan.skipped.invalid, 1);
  const [book] = session.plan.books;
  assert.equal(book.header, header);
  assert.equal(book.title, title);
  assert.equal(book.author, 'Dana (D.) Lake');
  assert.equal(book.highlights[0].text, text);
  assert.deepEqual(
    book.highlights.map(({ page, location }) => [page, location]),
    [
      ['ix', '1230-1234'],
      ['', '1240-1242'],
      ['', '1270'],
      ['48', '1280'],
    ],
  );
  choose(0, 1);
  assert.equal(await session.confirm(), 'done');
  const saved = vault.files.get(firstPath);
  assert.match(saved, /\*\*Position:\*\* Kindle Location 1230-1234 and Page ix/);
  assert.doesNotMatch(saved, /\[\[Only text\]\]|Damaged|Across the water/);
  const importer = await lib.loadKoreader();
  assert.equal(
    importer.quoteText(saved, {
      start: { offset: saved.indexOf('> Мост') },
      end: { offset: saved.indexOf('\n\n**Position') },
    }),
    text,
  );
});

test('Kindle: report skips by reason and reject unrecognized files before confirmation', async () => {
  const { session, writes } = await previewKindle(
    clippings(
      clipping(lake, 'Your Note at location 34'),
      clipping(hill, 'Your Bookmark on page 2 | Location 7', ''),
      clipping(lake, 'Highlight on Location 35', '   \n\t'),
      clipping(lake, 'Your Highlight on page 35'),
      clipping(lake, 'Your Highlight on Location 12-'),
      clipping(lake, 'Your Highlight on Location 42-38'),
      clipping(lake, 'Your Highlight on Location 8oops'),
      'Broken',
      '',
    ),
  );
  assert.deepEqual(session.plan.skipped, {
    notes: 1,
    bookmarks: 1,
    empty: 1,
    position: 4,
    invalid: 1,
    duplicates: 0,
  });
  assert.deepEqual(session.plan.books, []);
  assert.equal(await session.confirm(), 'idle');
  for (const input of [
    '',
    'Books,Authors',
    'List\n- Note that this is a draft.',
    clipping(hill, 'Выделение на странице 2'),
    Buffer.concat([
      Buffer.from(clipping(hill, 'Your Highlight on Location 8')),
      Buffer.from([0x92]),
    ]),
  ]) {
    await session.load(kindleFile(input));
    assert.equal(session.state, 'error');
    assert.equal(session.error.code, 'kindle');
    assert.equal(await session.confirm(), 'idle');
  }
  assert.deepEqual(writes, []);
});

test('Kindle: import a subset, count repeats by book, position and text, then add exactly one new highlight', async () => {
  const one = clipping(lake, 'Your Highlight on page 5 | Location 90-92', 'Rain.\nRain again.');
  const two = clipping(hill, 'Your Highlight on Location 90-92', 'Rain.\nRain again.');
  const otherPosition = one.replace('90-92', '180');
  const otherText = one.replace('Rain again.', 'Now sunshine.');
  const duplicate = one.replace('2018', '2020');
  const ambiguous = clipping('Same title (Another Author)', 'Highlight on Location 90');
  const copy = bookNote('Another Author');
  const input = clippings(one, two, otherPosition, otherText, duplicate, ambiguous);
  const { session, engine, vault, choose, writes, lib } = await previewKindle(input, {
    'A.md': copy,
    'B.md': copy,
  });
  const [first, second, third] = session.plan.books;
  assert.equal(first.fresh, 3);
  assert.equal(second.fresh, 1);
  assert.equal(third.reason, 'koreader.ambiguous');
  assert.equal(session.plan.skipped.duplicates, 1);
  assert.notEqual(first.highlights[0].id, second.highlights[0].id);
  choose(0, 1);
  choose(0, 2);
  choose(0, 2, false);
  choose(1, 1);
  choose(2, 1);
  assert.deepEqual(writes, []);
  assert.equal(await session.confirm(), 'done');
  assert.equal(engine.shared.last.added, 2);
  assert.deepEqual(writes, [firstPath, secondPath]);
  for (const [file, original] of [
    [firstPath, lakeNote],
    [secondPath, secondNote],
  ]) {
    const saved = vault.files.get(file);
    assert.match(saved, /<!-- colophon:kindle:[a-f0-9]{64} -->/);
    assert.equal(saved.replace(/<!-- colophon:kindle:[\s\S]+?(?=## Notes)/, ''), original);
    assert.doesNotMatch(saved, /sunshine|Location 180/);
    assert.equal((await lib.loadKoreader()).importedIds(saved).size, 0);
  }
  assert.equal(vault.files.get('A.md'), copy);
  assert.equal(vault.files.get('B.md'), copy);
  const later = clippings(
    two,
    otherText,
    otherPosition,
    duplicate.replace('on page 5 | Location', 'at location'),
  ).replaceAll('\n', '\r\n');
  await session.load(kindleFile(later));
  assert.deepEqual(
    session.plan.books.map((book) => [book.known.size, book.fresh]),
    [
      [1, 0],
      [1, 2],
    ],
  );
  choose(0, 1);
  choose(1, 3);
  assert.equal(await session.confirm(), 'idle');
  await session.load(
    kindleFile(clippings(later, clipping(lake, 'Your Highlight on Location 220'))),
  );
  assert.equal(session.plan.books[1].fresh, 3);
  choose(1, 4);
  session.clear();
  assert.equal(await session.confirm(), 'idle');
  assert.deepEqual(writes, [firstPath, secondPath]);
});

test('Kindle: distinct source headers claiming one note, missing authors and unmatched books cannot be selected', async () => {
  const { session, choose, writes } = await previewKindle(
    clippings(
      ...[lake, lake.toLowerCase(), 'Same title', 'Same title (Someone Else)'].map((header) =>
        clipping(header, 'Highlight on Location 1'),
      ),
    ),
  );
  assert.deepEqual(
    session.plan.books.map((book) => book.reason),
    ['koreader.conflict', 'koreader.conflict', 'koreader.noAuthor', 'koreader.noMatch'],
  );
  for (let i = 0; i < 4; i++) choose(i, 1);
  assert.equal(await session.confirm(), 'idle');
  await session.configure({ service: 'koreader' });
  assert.equal(session.state, 'idle');
  assert.deepEqual(writes, []);
});

test('Kindle: recheck the match and source-specific markers, isolate write failures and retry', async () => {
  const input = clippings(
    clipping(lake, 'Highlight on Location 5'),
    clipping(hill, 'Highlight on Location 9'),
    clipping(hill, 'Highlight on Location 15'),
  );
  const { vault, session, engine, choose, writes } = await previewKindle(input);
  choose(0, 1);
  choose(1, 1);
  choose(1, 2);
  vault.external(firstPath, bookNote('Changed author'));
  const [seen, other] = session.plan.books[1].highlights;
  const concurrent =
    secondNote +
    `\n<!-- colophon:kindle:${seen.id} -->\n\n> Edited.\n\n<!-- colophon:koreader:${other.id} -->\n\n> Other.\n`;
  vault.faults.process = (path) => vault.files.set(path, concurrent);
  assert.equal(await session.confirm(), 'done');
  assert.deepEqual(engine.shared.last.changed, [firstPath]);
  assert.deepEqual(writes, [secondPath]);
  assert.equal(engine.shared.last.added, 1);
  const saved = vault.files.get(secondPath);
  assert.ok(saved.endsWith(concurrent.slice(concurrent.indexOf('## Notes'))));
  assert.match(saved, /Kindle Location 15/);
  assert.doesNotMatch(saved, /Kindle Location 9/);
  vault.external(firstPath, lakeNote);
  await session.load(kindleFile(clippings(input, clipping(hill, 'Highlight on Location 20'))));
  vault.faults.process = (path) => {
    if (path === firstPath) throw new Error('Write failed');
  };
  choose(0, 1);
  choose(1, 3);
  assert.equal(await session.confirm(), 'done');
  assert.deepEqual(engine.shared.last.failed, [{ name: firstPath, message: 'Write failed' }]);
  assert.deepEqual(engine.shared.last.updated, [secondPath]);
  delete vault.faults.process;
  choose(0, 1);
  choose(1, 3);
  assert.equal(await session.confirm(), 'done');
  assert.deepEqual(writes, [secondPath, secondPath, firstPath]);
  assert.deepEqual(
    session.plan.books.map((book) => book.fresh),
    [0, 0],
  );
});

test('Kindle: changed properties require another preview even if the title and author still match', async () => {
  const { session, engine, vault, choose, writes } = await previewKindle(
    clipping(lake, 'Your Highlight at location 72'),
  );
  choose(0, 1);
  const changed = lakeNote.replace('custom: keep', 'custom: edited');
  vault.external(firstPath, changed);
  assert.equal(await session.confirm(), 'done');
  assert.deepEqual(engine.shared.last.changed, [firstPath]);
  assert.deepEqual(writes, []);
  assert.equal(vault.files.get(firstPath), changed);
  choose(0, 1);
  assert.equal(await session.confirm(), 'done');
  assert.deepEqual(writes, [firstPath]);
  assert.match(vault.files.get(firstPath), /custom: edited/);
});

test('Kindle: a missing separator cannot append a note from another book to a highlight', async () => {
  const input = clippings(
    clipping(
      lake,
      'Your Highlight on Location 3',
      'A list.\n- Note that the tide is low.\n- Note on page layouts',
    ),
    clipping(lake, 'Your Highlight on Location 4') +
      '\n' +
      clipping(hill, 'Your Note at location 5', 'Private journal entry.'),
    clipping(hill, 'Your Highlight at location 6', 'Next passage.'),
  );
  const { session, choose, vault } = await previewKindle(input);
  assert.equal(session.plan.skipped.invalid, 1);
  assert.deepEqual(
    session.plan.books.map((book) => book.fresh),
    [1, 1],
  );
  choose(0, 1);
  choose(1, 1);
  assert.equal(await session.confirm(), 'done');
  assert.match(vault.files.get(firstPath), /Note that the tide is low/);
  assert.match(vault.files.get(firstPath), /Note on page layouts/);
  assert.doesNotMatch(vault.files.get(firstPath), /Private journal entry|Location 4/);
  assert.match(vault.files.get(secondPath), /Next passage/);
});
