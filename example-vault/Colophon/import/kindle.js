// My Clippings.txt repeats the book header for each entry, often interleaved with other books.
// Only the last balanced pair can be the author. Keep subtitles and earlier parentheses intact.
const bookOf = (header) => {
  if (header.endsWith(')')) {
    let depth = 0;
    for (let i = header.length - 1; i >= 0; i--) {
      if (header[i] === ')') depth++;
      if (header[i] === '(') depth--;
      if (depth === 0) {
        const title = header.slice(0, i).trim();
        if (title) return { title, author: header.slice(i + 1, -1).trim() };
        break;
      }
    }
  }
  return { title: header, author: '' };
};

const pageField = /^page\s+((?:\d+|[ivxlcdm]+)(?:-(?:\d+|[ivxlcdm]+))?)$/i;
const positionOf = (details) => {
  // A page is optional. A page alone cannot identify a Kindle highlight.
  const fields = details.split('|').map((field) => field.trim());
  const page = pageField.exec(fields[0])?.[1] ?? '';
  if (page) fields.shift();
  if (fields.length !== 1) return null;
  const match = /^(?:location|loc\.)\s+#?([\d,]+)(?:\s*-\s*([\d,]+))?$/i.exec(fields[0]);
  if (!match) return null;
  const [, start, end = start] = match;
  if (![start, end].every((value) => /^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(value))) return null;
  const first = start.replaceAll(',', '');
  const last = end.replaceAll(',', '');
  // Older Kindles omit repeated leading digits, e.g. Loc. 1234-36.
  const from = Number(first);
  const to = Number(first.slice(0, Math.max(0, first.length - last.length)) + last);
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from > to) return null;
  return { page, location: from === to ? String(from) : `${from}-${to}` };
};

const metadataOf = (line) => {
  const match = /^-\s*(?:Your\s+)?(Highlight|Note|Bookmark)\b(.*)$/i.exec(line.trim());
  if (!match) return null;
  const [details, date] = match[2].split(/\|\s*Added on\b/i, 2);
  const location = details.trim().replace(/^(?:on|at)\s+/i, '');
  const position = positionOf(location);
  // An ordinary bullet starting with "Note" is not a Kindle record.
  if (date === undefined && !position && !pageField.test(location)) return null;
  return { kind: match[1].toLowerCase(), position };
};

return (source, sha256Hex, bookKey) => {
  const books = new Map();
  const skipped = { notes: 0, bookmarks: 0, empty: 0, position: 0, invalid: 0, duplicates: 0 };
  let recognized = false;
  for (const block of source.replace(/\r\n?/g, '\n').split(/^==========[ \t]*$/m)) {
    const record = block.trim();
    if (!record) continue;
    const [header, metadata = '', ...lines] = record.split('\n');
    const entry = metadataOf(metadata);
    // Without a separator there is no safe boundary between the quote and another book's note.
    if (!entry || lines.some((line) => metadataOf(line))) {
      skipped.invalid++;
      continue;
    }
    recognized = true;
    const { kind, position } = entry;
    if (kind !== 'highlight') {
      if (kind === 'note') skipped.notes++;
      else skipped.bookmarks++;
      continue;
    }
    if (!position) {
      skipped.position++;
      continue;
    }
    const text = lines.join('\n').trim();
    if (!text) {
      skipped.empty++;
      continue;
    }

    // Distinct headers that normalize to the same target must reach the shared conflict check.
    if (!books.has(header)) {
      const book = bookOf(header.trimEnd());
      books.set(header, { ...book, header, key: bookKey(book), entries: new Map() });
    }
    const { entries, key } = books.get(header);
    const id = sha256Hex(JSON.stringify([key ?? header, position.location, text]));
    if (entries.has(id)) {
      skipped.duplicates++;
      continue;
    }
    entries.set(id, { id, source: 'kindle', text, note: '', ...position });
  }
  if (!recognized) return { error: 'invalid' };
  const documents = Array.from(books.values(), ({ title, author, header, entries }) => ({
    title,
    author,
    header,
    highlights: [...entries.values()],
  }));
  return { documents, skipped };
};
