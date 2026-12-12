import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { COLOPHON, loadLocale, model, parseStrictJson, read } from '../lib/common.mjs';

const shipped = parseStrictJson(read(path.join(COLOPHON, 'config.json')), 'config.json');
const en = loadLocale('en');
const codes = (raw) => model.resolve(raw).problems.map((p) => `${p.code}:${p.path}`);
const keys = (list) => list.map((e) => e.key);

test('moving a book reuses the queue slots in the affected range', () => {
  const entries = [
    { path: 'Books/A.md', queue: 2 },
    { path: 'Books/B.md', queue: 4 },
    { path: 'Books/C.md', queue: 10 },
    { path: 'Books/D.md', queue: 20 },
  ];
  assert.deepEqual(model.planQueueMove(entries, 2, 0), [
    { entry: entries[2], queue: 2 },
    { entry: entries[0], queue: 4 },
    { entry: entries[1], queue: 10 },
  ]);
  assert.deepEqual(model.planQueueMove(entries, 0, 1), [
    { entry: entries[1], queue: 2 },
    { entry: entries[0], queue: 4 },
  ]);
});

test('moving across tied positions makes enough room and leaves the next gap alone', () => {
  const a = { path: 'Books/Volume 2.md', queue: 4 };
  const b = { path: 'Books/Volume 10.md', queue: 4 };
  const c = { path: 'Books/Volume 11.md', queue: 5 };
  const d = { path: 'Books/Volume 12.md', queue: 12 };
  const entries = [b, a, c, d].sort(model.compareQueue);
  assert.deepEqual(entries, [a, b, c, d]);
  assert.deepEqual(model.planQueueMove(entries, 1, 0), [{ entry: a, queue: 5 }]);
});

test('equivalent natural paths have a stable order even with the same creation time', () => {
  const a = { path: 'Books/Volume 02.md', queue: 2, created: 100 };
  const b = { path: 'Books/Volume 2.md', queue: 2, created: 100 };
  assert.deepEqual([a, b].sort(model.compareQueue), [a, b]);
  assert.deepEqual([b, a].sort(model.compareQueue), [a, b]);
});

test('appends wait for an active queue move and use current Properties despite stale metadata', async () => {
  const files = ['Last', 'First append', 'Second append'].map((name) => ({
    path: `Books/${name}.md`,
    stat: { ctime: 1, mtime: 1, size: 1 },
  }));
  const [last, first, second] = files;
  const disk = new Map(files.map((file) => [file, { type: 'book', status: 'planned' }]));
  const cached = { type: 'book', queue: 5 };
  disk.get(last).queue = cached.queue;
  const app = {
    vault: {
      getMarkdownFiles: () => files,
      adapter: {
        read: (file) => read(path.join(COLOPHON, file)),
        list: () => ({ files: ['locales/en.json'] }),
      },
    },
    metadataCache: {
      getFileCache: (file) => (file === last ? { frontmatter: cached } : null),
    },
    fileManager: {
      processFrontMatter: async (file, change) => {
        const properties = { ...disk.get(file) };
        change(properties);
        disk.set(file, properties);
      },
    },
  };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const load = new AsyncFunction('dv', 'root', 'window', read(path.join(COLOPHON, 'lib.js')));
  const window = {};
  const mover = await load({ app }, '', window);
  const book = await load({ app }, '', window);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const move = mover.writeQueue(async () => {
    await gate;
    disk.get(last).queue = 6;
  });
  const appends = [book.appendQueue(first), book.appendQueue(second)];
  assert.equal(disk.get(first).queue, undefined);
  release();
  await move;
  assert.deepEqual(await Promise.all(appends), [7, 8]);
  assert.deepEqual(
    files.map((file) => disk.get(file).queue),
    [6, 7, 8],
  );
});

test('the shipped config.json has no problems and keeps the built-in lists', () => {
  const settings = model.resolve(shipped);
  assert.deepEqual(settings.problems, []);
  assert.equal(settings.language, 'auto');
  assert.deepEqual(keys(settings.statuses), ['planned', 'in_progress', 'finished', 'abandoned']);
  assert.deepEqual(keys(settings.formats), ['audiobook', 'ebook', 'hardcover', 'paperback']);
  assert.equal(settings.categories.length, 15);
});

test('a config without the new sections works as before', () => {
  const settings = model.resolve({ language: 'de', paths: { covers: '/Img/' } });
  assert.deepEqual(settings.problems, []);
  assert.equal(settings.language, 'de');
  assert.deepEqual(settings.paths, {
    library: 'Books/Library',
    notes: 'Books/Notes',
    covers: 'Img',
  });
  assert.equal(settings.statuses.length, 4);
  assert.deepEqual(settings.readingGoals, {});
  assert.deepEqual(model.resolve({}).problems, []);
});

test('reading goals keep valid years when another entry is invalid', () => {
  const raw = { readingGoals: { 2025: 1.5, 2026: '20', 2027: 24, next: 15 } };
  const { readingGoals, problems } = model.resolve(raw);
  assert.deepEqual(readingGoals, { 2027: 24 });
  assert.deepEqual(problems, [
    { code: 'notPositiveInteger', path: 'readingGoals.2025' },
    { code: 'notPositiveInteger', path: 'readingGoals.2026' },
    { code: 'badGoalYear', path: 'readingGoals.next' },
  ]);
  assert.deepEqual(codes({ readingGoals: [] }), ['notObject:readingGoals']);
});

test('fiction and non-fiction are not topics, other categories are', () => {
  const catalog = model.catalog(model.resolve({}), 'en', (key) => en[key]);
  assert.equal(catalog.isTopic('fiction'), false);
  assert.equal(catalog.isTopic('non-fiction'), false);
  assert.equal(catalog.isTopic('philosophy'), true);
  assert.equal(catalog.isTopic('unknown'), false);
});

test('custom values: strings, objects, kinds and topic flags', () => {
  const settings = model.resolve({
    statuses: [
      'planned',
      'in_progress',
      { key: 'on_hold', kind: 'in_progress', labels: { en: 'On hold', ru: 'Отложена' } },
      'finished',
      { key: 'abandoned' },
    ],
    formats: ['paperback', { key: 'comics', labels: { en: 'Comics' } }],
    categories: ['fiction', { key: 'memoir', topic: true }, { key: 'reference', topic: false }],
  });
  assert.deepEqual(settings.problems, []);
  const catalog = model.catalog(settings, 'en', (key) => en[key]);
  assert.equal(catalog.kindOf('on_hold'), 'in_progress');
  assert.deepEqual(catalog.keysOfKind('in_progress'), ['in_progress', 'on_hold']);
  assert.equal(catalog.kindOf('missing'), null);
  assert.deepEqual(keys(catalog.formats), ['paperback', 'comics']);
  assert.equal(catalog.isTopic('memoir'), true);
  assert.equal(catalog.isTopic('reference'), false);
  assert.equal(catalog.has('format', 'ebook'), false);
});

test('labels: own language, base language, shipped translation, own English, key', () => {
  const settings = model.resolve({
    statuses: [
      { key: 'planned', labels: { en: 'Backlog' } },
      'in_progress',
      {
        key: 'on_hold',
        kind: 'in_progress',
        labels: { en: 'On hold', ru: 'Отложена', pt: 'Em pausa' },
      },
      'finished',
      'abandoned',
    ],
    formats: [{ key: 'zine' }],
  });
  assert.deepEqual(settings.problems, []);
  const label = (locale, group, value) => {
    const messages =
      locale === 'ru' ? loadLocale('ru') : { ...en, ...(locale === 'de' ? loadLocale('de') : {}) };
    return model.catalog(settings, locale, (key) => messages[key]).label(group, value);
  };
  assert.equal(label('ru', 'status', 'on_hold'), 'Отложена');
  assert.equal(label('pt-BR', 'status', 'on_hold'), 'Em pausa');
  assert.equal(label('de', 'status', 'on_hold'), 'On hold');
  // The English label of a built-in value replaces the shipped English text only.
  assert.equal(label('en', 'status', 'planned'), 'Backlog');
  assert.equal(label('ru', 'status', 'planned'), loadLocale('ru')['status.planned']);
  assert.equal(label('en', 'format', 'zine'), 'zine');
  // A value that is not in the settings is shown as it is, or with its shipped translation.
  assert.equal(label('en', 'format', 'vinyl'), 'vinyl');
  assert.equal(label('en', 'category', 'fantasy'), 'Fantasy');
});

const invalid = [
  ['root is not an object', [], ['notObject:config.json']],
  ['top-level typo', { format: [] }, ['unknownField:format']],
  ['underscore names are allowed for notes', { _comment: 'x', $schema: 'y' }, []],
  ['language is not text', { language: 5 }, ['notString:language']],
  ['paths is not an object', { paths: [] }, ['notObject:paths']],
  ['unknown path', { paths: { shelf: 'x' } }, ['unknownField:paths.shelf']],
  ['empty path', { paths: { library: '//' } }, ['empty:paths.library']],
  ['formats is not a list', { formats: 'ebook' }, ['notArray:formats']],
  ['item is a number', { formats: [5] }, ['badItem:formats[0]']],
  ['object without key', { formats: [{ labels: {} }] }, ['empty:formats[0].key']],
  ['key is not text', { formats: [{ key: 5 }] }, ['notString:formats[0].key']],
  ['empty key', { formats: [''] }, ['empty:formats[0]']],
  ['key with a space', { formats: ['a b'] }, ['badKey:formats[0]']],
  ['key with uppercase', { categories: ['Memoir'] }, ['badKey:categories[0]']],
  ['key with a comma', { categories: ['a,b'] }, ['badKey:categories[0]']],
  ['key with a quote', { categories: ['a"b'] }, ['badKey:categories[0]']],
  ['key starting with a dash', { formats: ['-a'] }, ['badKey:formats[0]']],
  ['key that is too long', { formats: ['a'.repeat(65)] }, ['badKey:formats[0]']],
  ['duplicate key', { formats: ['ebook', { key: 'ebook' }] }, ['duplicateKey:formats[1].key']],
  ['typo in an item', { formats: [{ key: 'a', lable: {} }] }, ['unknownField:formats[0].lable']],
  [
    'kind on a format',
    { formats: [{ key: 'a', kind: 'finished' }] },
    ['unknownField:formats[0].kind'],
  ],
  [
    'topic on a format',
    { formats: [{ key: 'a', topic: true }] },
    ['unknownField:formats[0].topic'],
  ],
  ['labels is a list', { formats: [{ key: 'a', labels: [] }] }, ['notObject:formats[0].labels']],
  [
    'label is a number',
    { formats: [{ key: 'a', labels: { en: 1 } }] },
    ['notString:formats[0].labels.en'],
  ],
  [
    'label is empty',
    { formats: [{ key: 'a', labels: { en: ' ' } }] },
    ['empty:formats[0].labels.en'],
  ],
  [
    'label with a quote',
    { formats: [{ key: 'a', labels: { en: 'My "a"' } }] },
    ['labelChars:formats[0].labels.en'],
  ],
  [
    'label language is wrong',
    { formats: [{ key: 'a', labels: { 'e n': 'x' } }] },
    ['badLabelTag:formats[0].labels.e n'],
  ],
  [
    'topic is not a boolean',
    { categories: [{ key: 'a', topic: 'no' }] },
    ['notBoolean:categories[0].topic'],
  ],
];
for (const [name, raw, expected] of invalid) {
  test(`invalid config: ${name}`, () => assert.deepEqual(codes(raw), expected));
}

const all = ['planned', 'in_progress', 'finished', 'abandoned'];
test('invalid statuses', () => {
  assert.deepEqual(codes({ statuses: [...all, { key: 'x' }] }), ['missingKind:statuses[4]']);
  assert.deepEqual(codes({ statuses: [...all, { key: 'x', kind: 'done' }] }), [
    'badKind:statuses[4].kind',
  ]);
  assert.deepEqual(codes({ statuses: [...all, { key: 'x', kind: 7 }] }), [
    'badKind:statuses[4].kind',
  ]);
  assert.deepEqual(
    codes({
      statuses: [{ key: 'planned', kind: 'finished' }, 'in_progress', 'finished', 'abandoned'],
    }),
    ['builtinKind:statuses[0].kind'],
  );
  assert.deepEqual(codes({ statuses: ['planned', 'finished', 'abandoned'] }), [
    'missingBuiltin:statuses',
  ]);
  assert.deepEqual(codes({ statuses: [{ key: 'planned', kind: 'planned' }, ...all.slice(1)] }), []);
});

test('a list with a problem falls back to the defaults as a whole, other lists are kept', () => {
  const settings = model.resolve({ formats: ['a b', 'zine'], categories: ['memoir'] });
  assert.deepEqual(keys(settings.formats), ['audiobook', 'ebook', 'hardcover', 'paperback']);
  assert.deepEqual(keys(settings.categories), ['memoir']);
  assert.equal(settings.problems.length, 1);
});

test('every problem code has a message in en.json', () => {
  const sample = model.resolve({
    format: 1,
    formats: [5, 'a b', 'ebook', 'ebook'],
    statuses: [{ key: 'x' }],
  });
  for (const problem of sample.problems) {
    const { key } = model.problemMessage(problem);
    assert.equal(typeof en[key], 'string', key);
  }
  const used = new Set(
    read(path.join(COLOPHON, 'model.js'))
      .match(/code: '(\w+)'/g)
      ?.map((m) => /'(\w+)'/.exec(m)[1]),
  );
  for (const code of used)
    assert.equal(typeof en[`config.error.${code}`], 'string', `config.error.${code}`);
});

test('toUtcDate accepts strings, dates and Luxon-like objects', () => {
  const expected = Date.UTC(2026, 2, 15);
  assert.equal(model.toUtcDate('2026-03-15').getTime(), expected);
  assert.equal(model.toUtcDate({ year: 2026, month: 3, day: 15 }).getTime(), expected);
  assert.equal(model.toUtcDate(new Date(expected)).getTime(), expected);
  assert.equal(model.toUtcDate('March'), null);
  assert.equal(model.toUtcDate(null), null);
});

test('reading positions are optional and can be set without a page count', () => {
  assert.equal(model.readingPageError(undefined, 352), null);
  assert.equal(model.readingPageError(null, 352), null);
  assert.equal(model.readingPageError(128, undefined), null);
  assert.equal(model.readingPageError(128, 0), null);
});

test('reading positions must be positive whole numbers within the known page count', () => {
  for (const position of [0, -1, 1.5, NaN, Infinity, '128', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(model.readingPageError(position, 352), 'integer');
  }
  assert.equal(model.readingPageError(128, 352), null);
  assert.equal(model.readingPageError(352, 352), null);
  assert.equal(model.readingPageError(353, 352), 'pastEnd');
});

test('a page draft does not belong to a new read, even on the same day', () => {
  assert.equal(model.sameReading({}, { started: null, reread_count: 0 }), true);
  const first = { started: '2026-11-23', reread_count: 0 };
  assert.equal(model.sameReading(first, { ...first, current_page: 128, pages: 352 }), true);
  assert.equal(model.sameReading(first, { ...first, started: '2026-11-24' }), false);
  assert.equal(model.sameReading(first, { ...first, reread_count: 1 }), false);
});

test('history keeps readings with the same finish date and different starts', () => {
  const before = '## Reading history\n\n- 2026-10-17 → 2026-11-23\n  - rating: 4\n';
  const complete = { started: '2026-11-01', finished: '2026-11-23', rating: 4.5 };
  const after = model.archiveReading(before, complete, 1);
  assert.equal(after, before + '- 2026-11-01 → 2026-11-23\n  - rating: 4.5\n');
  assert.deepEqual(model.parseReadingHistory(after), [
    { started: '2026-10-17', finished: '2026-11-23' },
    { started: '2026-11-01', finished: '2026-11-23' },
  ]);
});

test('history keeps same-day rereads and reuses an entry left by a failed Properties write', () => {
  const complete = { started: '2026-11-23', finished: '2026-11-23', rating: 5 };
  const before = '---\r\ncurrent_page: 352\r\n---\r\n\r\nNotes\r\n';
  const once = model.archiveReading(before, complete, 0);
  assert.equal(model.archiveReading(once, complete, 0), once);
  const twice = model.archiveReading(once, { ...complete, rating: 3 }, 1);
  assert.equal(
    twice,
    before +
      '\r\n## Reading history\r\n\r\n' +
      '- 2026-11-23 → 2026-11-23\r\n  - rating: 5\r\n' +
      '- 2026-11-23 → 2026-11-23\r\n  - rating: 3\r\n',
  );
});

test('readingDays: signed whole days, null for missing or invalid dates', () => {
  assert.equal(model.readingDays('2026-02-20', '2026-03-15'), 23);
  assert.equal(model.readingDays('2026-03-15', '2026-03-15'), 0);
  assert.equal(model.readingDays('2026-03-15', '2026-03-14'), -1);
  assert.equal(model.readingDays('2026-03-28', '2026-03-30'), 2); // across the spring DST change
  assert.equal(model.readingDays('2025-12-31', '2026-01-01'), 1);
  assert.equal(
    model.readingDays({ year: 2024, month: 2, day: 28 }, { year: 2024, month: 3, day: 1 }),
    2,
  );
  assert.equal(model.readingDays(null, '2026-03-15'), null);
  assert.equal(model.readingDays('2026-03-15', undefined), null);
  assert.equal(model.readingDays('soon', '2026-03-15'), null);
});
