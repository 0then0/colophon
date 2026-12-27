// Loaded with model.markdownBody and the shared import digest. The schema is KOReader's JSON exporter,
// target/json.lua and clip.lua at v2026.07.1. Export timestamps and device paths are file metadata.
const VERSION = 'json/1.0.0';
const MARKER = /^<!-- colophon:(koreader|kindle):([a-f0-9]{64}) -->$/;
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPosition = (value) => value == null || typeof value === 'string' || Number.isFinite(value);
const isEntry = (entry) =>
  isRecord(entry) &&
  [entry.sort, entry.text, entry.note, entry.chapter].every(
    (v) => v == null || typeof v === 'string',
  ) &&
  isPosition(entry.page) &&
  isPosition(entry.pn_xp) &&
  (entry.time == null || Number.isInteger(entry.time));

const lineBreaks = (text) => (text ?? '').replace(/\r\n?/g, '\n');
const positionValue = (value) =>
  (typeof value === 'string' ? lineBreaks(value).trim() : value) ?? '';
const parseExport = async (json, group = false) => {
  let data;
  try {
    data = JSON.parse(json);
  } catch {
    return { error: 'invalid' };
  }
  if (!isRecord(data) || data.version !== VERSION || !Number.isInteger(data.created_on))
    return { error: 'invalid' };
  if (!group && Object.hasOwn(data, 'documents')) return { error: 'multiple' };
  const books = group ? data.documents : [data];
  if (!Array.isArray(books) || !books.length) return { error: 'invalid' };
  const sha256Hex = await loadSha256();
  const documents = books.map((book) => parseBook(book, sha256Hex, group));
  if (documents.some((book) => !book)) return { error: 'invalid' };
  return group ? { documents } : documents[0];
};

const parseBook = (book, sha256Hex, group) => {
  if (
    !isRecord(book) ||
    typeof book.title !== 'string' ||
    !book.title.trim() ||
    (typeof book.author !== 'string' && !(group && book.author == null))
  )
    return null;

  // RapidJSON encodes an empty Lua table as an object with the exporter's settings.
  const { entries } = book;
  const rows = isRecord(entries) && Object.keys(entries).length === 0 ? [] : entries;
  if (!Array.isArray(rows) || !rows.every(isEntry)) return null;

  const textRows = rows.filter(
    (entry) => (entry.sort == null || entry.sort === 'highlight') && entry.text?.trim(),
  );
  const highlights = textRows.map((entry) => {
    const text = lineBreaks(entry.text);
    const chapter = lineBreaks(entry.chapter).trim();
    const page = positionValue(entry.page);
    const location = positionValue(entry.pn_xp);
    // An EPUB's locator stays the same when reflow changes its page number. On paged documents
    // it can be a number. The annotation time distinguishes occurrences on a page.
    const id = sha256Hex(
      JSON.stringify([text, location === '' ? [page, chapter] : location, entry.time ?? null]),
    );
    return { id, text, note: lineBreaks(entry.note), chapter, page, location };
  });
  return {
    title: book.title,
    author: book.author ?? '',
    highlights: [...new Map(highlights.map((item) => [item.id, item])).values()],
    skipped: rows.length - textRows.length,
  };
};

// KOReader separates authors with newlines. A Colophon author can be a scalar or a list.
// Compare the full set of names, keeping punctuation (including commas) within each name.
const normalize = (text) => text.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
const bookKey = ({ title, author }) => {
  if (typeof title !== 'string' || !title.trim()) return null;
  const values = Array.isArray(author) ? author : [author];
  if (values.some((value) => typeof value !== 'string')) return null;
  const names = values
    .flatMap((value) => lineBreaks(value).split('\n'))
    .map(normalize)
    .filter(Boolean);
  if (!names.length || names.includes('unknown author')) return null;
  return JSON.stringify([normalize(title), [...new Set(names)].sort()]);
};

const planDocuments = (documents, matches) => {
  const claimed = new Set();
  const conflicts = new Set();
  const books = documents.map((book) => {
    const id = bookKey(book);
    const paths = matches.get(id);
    if (!id) return { ...book, reason: 'koreader.noAuthor' };
    if (!paths?.length) return { ...book, reason: 'koreader.noMatch' };
    if (paths.length > 1) return { ...book, reason: 'koreader.ambiguous' };
    const [path] = paths;
    if (claimed.has(path)) conflicts.add(path);
    claimed.add(path);
    return { ...book, id, path };
  });
  for (const book of books) if (conflicts.has(book.path)) book.reason = 'koreader.conflict';
  return books;
};

const importedIds = (note, source = 'koreader') => {
  const ids = new Set();
  for (const [, service, id] of note.matchAll(new RegExp(MARKER.source, 'gm')))
    if (service === source) ids.add(id);
  return ids;
};

// Character references render as literal text. Escape line starts as well, so quotes and comments
// cannot create lists, indented code, callouts, embeds, or Dataview fields or code blocks.
const entity = (char) => `&#${char.charCodeAt(0)};`;
const literalMarkdown = (text, prefix = '') => {
  const lines = text.split('\n').map((line) =>
    line
      .replace(/[&\\`~<>%[\]$|*_#=^]|:(?=:)/g, entity)
      .replace(/^[ \t]+/, (space) => space.replace(/./g, entity))
      .replace(
        /^(?:[-+]|\d{1,9}[.)](?=[ \t]|$))/,
        (start) => start.slice(0, -1) + entity(start.at(-1)),
      ),
  );
  return lines
    .map((line, index) =>
      line ? prefix + line + (lines[index + 1] ? '  ' : '') : prefix.trimEnd(),
    )
    .join('\n');
};

const quoteText = (note, { start, end }) => {
  const precedingLine = /[^\r\n]*$/.exec(note.slice(0, start.offset).trimEnd())[0];
  const isImported = MARKER.test(precedingLine);
  const raw = note.slice(start.offset, end.offset);
  const text = raw.replace(isImported ? /^>[ \t]?/gm : /^>\s?/gm, '').trim();
  if (text.startsWith('[!')) return '';
  // Quote of the day inserts text directly instead of rendering the Markdown again.
  return isImported
    ? text.replace(/ {2}$/gm, '').replace(/&#(\d{1,3});/g, (_, code) => String.fromCharCode(code))
    : text;
};

const highlightMarkdown = (highlight, format) => {
  const position = format.position(highlight);
  return [
    `<!-- colophon:${highlight.source ?? 'koreader'}:${highlight.id} -->`,
    literalMarkdown(highlight.text, '> '),
    highlight.note.trim() && `**${format.commentLabel}:** ${literalMarkdown(highlight.note)}`,
    position && `**${format.positionLabel}:** ${literalMarkdown(position)}`,
  ]
    .filter(Boolean)
    .join('\n\n');
};

// Look at headings outside list items. Setext underlines apply to the whole preceding
// paragraph, so an insertion before a heading must leave all of its lines together.
const topLevelHeadings = function* (lines, content) {
  let listIndent = 0;
  let paragraphStart = null;
  let previous = -2;
  for (const index of content) {
    const line = lines[index];
    if (index !== previous + 1) paragraphStart = null;
    previous = index;
    const padding = /^[ \t]*/.exec(line)[0];
    const indent = padding.length;
    const text = line.slice(indent);
    const trimmed = text.trimEnd();
    if (!trimmed || indent >= 4 || padding.includes('\t') || (listIndent && indent >= listIndent)) {
      paragraphStart = null;
      continue;
    }
    listIndent = 0;

    const atx = /^(#{1,6})(?:[ \t]+(.*)|$)/.exec(trimmed);
    if (atx) {
      const title = (atx[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim();
      yield { index, level: atx[1].length, title };
      paragraphStart = null;
      continue;
    }
    if (paragraphStart !== null && /^(?:=+|-+)$/.test(trimmed)) {
      const title = lines
        .slice(paragraphStart, index)
        .map((text) => text.trim())
        .join(' ');
      yield { index: paragraphStart, level: trimmed[0] === '=' ? 1 : 2, title };
      paragraphStart = null;
      continue;
    }
    if (/^(?:>|\[[^\]]+\]:|(?:-\s*){3,}$|(?:\*\s*){3,}$|(?:_\s*){3,}$)/.test(trimmed)) {
      paragraphStart = null;
      continue;
    }
    const item = /^([-+*]|\d{1,9}[.)])([ \t]+|$)/.exec(text);
    if (item) {
      const spaces = item[2].length;
      listIndent = indent + item[1].length + (spaces >= 1 && spaces <= 4 ? spaces : 1);
      paragraphStart = null;
      continue;
    }
    paragraphStart ??= index;
  }
};

const appendQuotes = (note, highlights, format) => {
  const chunks = note.match(/[^\r\n]*(?:\r\n|[\r\n])|[^\r\n]+$/g) ?? [];
  const lines = chunks.map((line) => line.replace(/[\r\n]+$/, ''));
  const { content, end } = markdownBody(lines);
  if (end === null) throw new Error(format.invalidNote);

  let inQuotes = false;
  let insertAt = end;
  for (const { index, level, title } of topLevelHeadings(lines, content)) {
    if (inQuotes) {
      insertAt = index;
      break;
    }
    if (level === 2 && format.headings.has(title)) inQuotes = true;
  }

  const newline = note.match(/\r\n|[\r\n]/)?.[0] ?? '\n';
  const before = chunks.slice(0, insertAt).join('');
  const after = chunks.slice(insertAt).join('');
  const padding =
    before.endsWith(newline + newline) || !before
      ? ''
      : before.endsWith(newline)
        ? newline
        : newline + newline;
  const section = inQuotes ? [] : [`## ${format.quoteHeading}`];
  const addition = section.concat(
    highlights.map((highlight) => highlightMarkdown(highlight, format)),
  );
  return (
    before +
    padding +
    addition.join('\n\n').replaceAll('\n', newline) +
    newline +
    (after ? newline : '') +
    after
  );
};

const importQuotes = async (vault, file, selected, format, validate) => {
  if (!selected.length) return 0;
  const noChanges = Symbol();
  let added = 0;
  try {
    await vault.process(file, (note) => {
      validate?.(note);
      const seen = importedIds(note, selected[0].source);
      const newQuotes = selected.filter(({ id }) => {
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      added = newQuotes.length;
      // Exit before the adapter writes the note when every selected quote is already there.
      if (!added) throw noChanges;
      return appendQuotes(note, newQuotes, format);
    });
  } catch (error) {
    if (error !== noChanges) throw error;
  }
  return added;
};

return { parseExport, bookKey, planDocuments, importedIds, importQuotes, quoteText };
