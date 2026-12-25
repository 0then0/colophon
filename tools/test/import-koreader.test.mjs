import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { COLOPHON, model, read } from '../lib/common.mjs';

const { sha256Hex } = new Function(read(path.join(COLOPHON, 'storygraph.js')))();
const importer = new Function(
  'markdownBody',
  'loadSha256',
  read(path.join(COLOPHON, 'book/koreader.js')),
)(model.markdownBody, async () => sha256Hex);

const highlight = (fields = {}) => ({
  sort: 'highlight',
  page: 12,
  time: 1784544000,
  text: 'A line from the book.',
  note: 'A comment from KOReader.',
  chapter: 'Chapter One',
  drawer: 'lighten',
  color: 'yellow',
  pn_xp: '/body/DocFragment[1]/body/p[1]/text()[1].0',
  ...fields,
});

const exportBook = (entries, fields = {}) => ({
  title: 'Book in KOReader',
  author: 'First Author\nSecond Author',
  version: 'json/1.0.0',
  created_on: 1784550000,
  file: '/mnt/onboard/books/book.epub',
  number_of_pages: 220,
  entries,
  ...fields,
});
const preview = (entries, fields) =>
  importer.parseExport(JSON.stringify(exportBook(entries, fields)));
const file = { path: 'Books/Library/Existing Note.md' };
const body = [
  '---\ntype: book\ntitle: Existing Note\nreread_count: 1\n---',
  '## Notes\n\nManual notes with **formatting**.',
  '## Quotes\n\n> Existing manual quote.',
  '## Reading history\n\n- 2025-11-01 \u2192 2025-11-10\n',
].join('\n\n');

const format = {
  headings: new Set(['Quotes', 'Citations']),
  quoteHeading: 'Quotes',
  commentLabel: 'Comment',
  positionLabel: 'Position',
  invalidNote: 'Unclosed frontmatter.',
  position: ({ chapter, page, location }) =>
    [chapter, page === '' ? location : `Page ${page}`].filter(Boolean).join(' and '),
};

const makeVault = (text = body) => ({
  text,
  calls: 0,
  writes: 0,
  async process(target, change) {
    assert.equal(target, file);
    this.calls++;
    this.text = change(this.text);
    this.writes++;
  },
});

test('previews the source and imports only the selected highlights into the target note', async () => {
  const vault = makeVault();
  const result = await preview([highlight(), highlight({ text: 'The other quote.' })]);
  assert.equal(result.title, 'Book in KOReader');
  assert.equal(result.author, 'First Author\nSecond Author');
  assert.equal(result.highlights[0].note, 'A comment from KOReader.');
  assert.equal(result.highlights[0].page, 12);
  assert.equal(vault.calls, 0);
  assert.equal(await importer.importQuotes(vault, file, [], format), 0);
  assert.equal(vault.calls, 0);

  assert.equal(await importer.importQuotes(vault, file, [result.highlights[1]], format), 1);
  assert.match(vault.text, /## Quotes\n\n> Existing manual quote\.[\s\S]+> The other quote\./);
  assert.doesNotMatch(vault.text, /A line from the book\./);
  assert.equal(importer.importedIds(vault.text).size, 1);
  assert.equal(
    vault.text.replace(/<!-- colophon:koreader:[\s\S]+?(?=## Reading history)/, ''),
    body,
  );
});

test('repeat import keeps identical bytes after the file moves and the page numbers change', async () => {
  const vault = makeVault(body.replaceAll('\n', '\r\n'));
  const original = highlight();
  const first = await preview([original]);
  assert.equal(await importer.importQuotes(vault, file, first.highlights, format), 1);
  const saved = Buffer.from(vault.text);
  const later = await preview([{ ...original, page: 39, note: 'Updated reader comment.' }], {
    created_on: 1784650000,
    file: '/mnt/sd/moved.epub',
    exported: 1784650001,
  });
  assert.equal(first.highlights[0].id, later.highlights[0].id);
  assert.equal(await importer.importQuotes(vault, file, later.highlights, format), 0);
  assert.deepEqual(Buffer.from(vault.text), saved);
  assert.equal(vault.calls, 2);
  assert.equal(vault.writes, 1);
  assert.equal(vault.text.replace(/\r\n/g, '').includes('\n'), false);
});

test('a later export adds only the new selected highlight', async () => {
  const vault = makeVault();
  const first = highlight();
  const next = highlight({ text: 'A later highlight.', time: 1784640000 });
  await importer.importQuotes(vault, file, (await preview([first])).highlights, format);
  const later = await preview([next, first, next], { created_on: 1784650000 });
  assert.equal(await importer.importQuotes(vault, file, later.highlights, format), 1);
  assert.equal(
    (vault.text.match(/^> A (?:later highlight|line from the book)\.$/gm) ?? []).length,
    2,
  );
  assert.equal(importer.importedIds(vault.text).size, 2);
});

test('identical text remains separate when the XPointer or the paged highlight position differs', async () => {
  const { highlights } = await preview([
    highlight(),
    highlight({ pn_xp: '/body/DocFragment[1]/body/p[2]/text()[1].0' }),
    highlight({ pn_xp: 12 }),
    highlight({ pn_xp: 12, time: 1784544010 }),
    highlight({ pn_xp: undefined, page: 'xii' }),
    highlight({ pn_xp: undefined, page: 'xiii' }),
  ]);
  const vault = makeVault();
  assert.equal(await importer.importQuotes(vault, file, highlights, format), 6);
  assert.equal(importer.importedIds(vault.text).size, 6);
  assert.equal((vault.text.match(/^> A line from the book\.$/gm) ?? []).length, 6);
});

test('preserves quote and comment line breaks while treating Obsidian syntax as text', async () => {
  const text = 'First line & [brackets].\nSecond line.\n\nAnother paragraph.';
  const note =
    'First comment line.\r\nSecond comment line.\r\n\r\n```dataviewjs\r\nconst example = 1;\r\n```\r\n![[Other note]]\r\ntype:: example';
  const { highlights } = await preview([highlight({ text, note })]);
  const vault = makeVault();
  await importer.importQuotes(vault, file, highlights, format);
  const saved = vault.text;
  assert.match(
    saved,
    /^> First line &#38; &#91;brackets&#93;\. {2}\n> Second line\.\n>\n> Another paragraph\./m,
  );
  assert.match(
    saved,
    /\*\*Comment:\*\* First comment line\. {2}\nSecond comment line\.\n\n&#96;&#96;&#96;dataviewjs/,
  );
  assert.match(saved, /^\*\*Position:\*\* Chapter One and Page 12$/m);
  assert.doesNotMatch(saved, /```|!\[\[|type::/);

  const start = saved.indexOf('> First line');
  const end = saved.indexOf('\n\n**Comment', start);
  assert.equal(importer.quoteText(saved, { start: { offset: start }, end: { offset: end } }), text);
});

test('rejects malformed, unsupported and multiple-book JSON before an import can be planned', async () => {
  for (const json of [
    'not JSON',
    '[{"text":"Wrong shape"}]',
    JSON.stringify(exportBook([], { version: 'json/2.0.0' })),
    JSON.stringify(exportBook([{ text: ['Wrong field type'] }])),
    JSON.stringify(exportBook({ first: highlight() })),
  ]) {
    assert.deepEqual(await importer.parseExport(json), { error: 'invalid' });
  }
  const { version, created_on } = exportBook([]);
  const documents = [
    exportBook([highlight()]),
    exportBook([highlight()], { title: 'Another Book' }),
  ];
  assert.deepEqual(await importer.parseExport(JSON.stringify({ version, created_on, documents })), {
    error: 'multiple',
  });
});

test('reports textless entries and accepts an empty Lua entries table', async () => {
  const result = await preview([
    highlight(),
    highlight({ text: '  \n\t' }),
    { sort: 'highlight', image: { png: '', hash: '0' } },
    { sort: 'bookmark', text: 'Page bookmark' },
  ]);
  assert.equal(result.skipped, 3);
  assert.equal(result.highlights.length, 1);
  assert.deepEqual((await preview({})).highlights, []);
});

test('checks current markers and preserves edits made after the preview', async () => {
  const vault = makeVault();
  const { highlights } = await preview([
    highlight(),
    highlight({ text: 'Only this one is still new.' }),
  ]);
  assert.equal(importer.importedIds(vault.text).size, 0);

  // Another import and a hand edit reach the note before this preview is confirmed.
  await importer.importQuotes(vault, file, [highlights[0]], format);
  vault.text = vault.text
    .replace('## Quotes', '## Citations')
    .replace('Manual notes', 'Edited manual notes')
    .replace('> A line from the book.', '> Edited imported quote.');
  const latest = vault.text;
  assert.equal(await importer.importQuotes(vault, file, highlights, format), 1);
  assert.match(
    vault.text,
    /## Citations[\s\S]+> Edited imported quote\.[\s\S]+> Only this one is still new\./,
  );
  assert.doesNotMatch(vault.text, /## Quotes|> A line from the book\./);
  assert.equal(importer.importedIds(vault.text).size, 2);
  const newMarker = `<!-- colophon:koreader:${highlights[1].id} -->`;
  const newQuote = vault.text.indexOf(newMarker);
  assert.equal(
    vault.text.slice(0, newQuote) + vault.text.slice(vault.text.indexOf('## Reading history')),
    latest,
  );
});

test('creates a Quotes heading outside comments and fences when no template heading exists', async () => {
  const original =
    '## Notes\n\n```md\n## Quotes\n```\n\n<!--\n## Quotes\n-->\n\n```md\nAn open code fence';
  const vault = makeVault(original);
  const { highlights } = await preview([highlight()]);
  await importer.importQuotes(vault, file, highlights, format);
  assert.match(vault.text, /-->\n\n## Quotes\n\n<!-- colophon:koreader:/);
  assert.ok(vault.text.endsWith('```md\nAn open code fence'));
});

test('uses the top-level Quotes section when handmade notes contain example headings', async () => {
  const examples = [
    '## Notes',
    '<pre>\n## Quotes\n```md\n</pre>',
    '<div>\n## Quotes\nA copied heading.\n</div>',
    '- A Markdown example\n\n  ## Quotes\n\n  > Quote nested inside the example.',
  ].join('\n\n');
  const quotes = '## Quotes\n\n> Existing manual quote.\n\n';
  const history = '## Reading history\n\n- 2025-11-01 \u2192 2025-11-10\n';
  const prefix = `${examples}\n\n${quotes}`;
  const vault = makeVault(prefix + history);
  const { highlights } = await preview([highlight()]);

  assert.equal(await importer.importQuotes(vault, file, highlights, format), 1);
  const marker = vault.text.indexOf('<!-- colophon:koreader:');
  assert.equal(vault.text.slice(0, marker), prefix);
  assert.ok(vault.text.endsWith(history));
});

test('reuses a Setext Quotes heading and inserts before the next heading’s first line', async () => {
  const prefix = '## Notes\n\nNotes.\n\nQuotes\n------\n\n> Existing manual quote.\n\n';
  const nextSection = 'Further notes\non a second line\n----------------\n\nA manual paragraph.\n';
  const vault = makeVault(prefix + nextSection);
  const { highlights } = await preview([highlight()]);

  assert.equal(await importer.importQuotes(vault, file, highlights, format), 1);
  const marker = vault.text.indexOf('<!-- colophon:koreader:');
  assert.equal(vault.text.slice(0, marker), prefix);
  assert.ok(vault.text.endsWith(nextSection));
  assert.doesNotMatch(vault.text, /^## Quotes$/m);
});

test('group exports use one version and timestamp and keep single-book highlight IDs', async () => {
  const { version, created_on, ...book } = exportBook([highlight(), { sort: 'bookmark' }]);
  const documents = [book, { title: 'Untitled author', entries: {} }];
  const group = { version, created_on, documents };
  const parse = (data) => importer.parseExport(JSON.stringify(data), true);
  const result = await parse(group);
  assert.deepEqual(result.documents[0], await preview(book.entries));
  assert.equal(result.documents[0].skipped, 1);
  assert.equal(result.documents[1].author, '');
  assert.deepEqual(result.documents[1].highlights, []);
  for (const data of [
    { documents },
    { ...group, version: 'json/2.0.0' },
    { ...group, created_on: 'yesterday' },
    exportBook([highlight()]),
    { ...group, documents: [] },
    { ...group, documents: { book } },
    { ...group, documents: [book, null] },
    { ...group, documents: [book, { ...book, entries: [{ note: 12 }] }] },
  ])
    assert.deepEqual(await parse(data), { error: 'invalid' });
});
