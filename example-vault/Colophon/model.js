// Colophon model: pure logic shared by lib.js (inside Obsidian) and the Node tools.
//
// Like lib.js this file is a function body, not a module: it takes no arguments and returns the
// API object at the end. It must not touch Dataview, Obsidian or the DOM. lib.js evaluates it
// with `new Function(source)()`, and the repository tools and their tests do exactly the same,
// so there is one copy of this logic.

// Stable property values are stored in notes and never translated; only labels are.
// A status has a kind, and the kind (not the key) drives the behaviour: dates, queue,
// statistics, "Read again", Library views.
const KINDS = ['planned', 'in_progress', 'finished', 'abandoned'];
const HISTORY_HEADING = '## Reading history';

const DEFAULT_LANGUAGE = 'auto';
const DEFAULT_PATHS = { library: 'Books/Library', notes: 'Books/Notes', covers: 'Books/covers' };
const BUILTIN = {
  statuses: KINDS,
  formats: ['audiobook', 'ebook', 'hardcover', 'paperback'],
  categories: [
    'fiction',
    'non-fiction',
    'fantasy',
    'science-fiction',
    'classics',
    'detective',
    'philosophy',
    'it',
    'psychology',
    'productivity',
    'business',
    'science',
    'health',
    'history',
    'biography',
  ],
};
// Categories that describe a kind of book, not a subject; they are left out of topic statistics.
const NON_TOPICS = ['fiction', 'non-fiction'];
// List name in config.json -> group of the locale keys ("status.planned").
const GROUPS = { statuses: 'status', formats: 'format', categories: 'category' };
const ITEM_FIELDS = {
  statuses: ['key', 'labels', 'kind'],
  formats: ['key', 'labels'],
  categories: ['key', 'labels', 'topic'],
};
const TOP_LEVEL = ['language', 'paths', 'statuses', 'formats', 'categories', 'readingGoals'];
const KEY_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u;
const MAX_KEY_LENGTH = 64;

const trimSlashes = (s) => String(s).replace(/^\/+|\/+$/g, '');
const normalizeTag = (tag) => String(tag).replace(/_/g, '-').toLowerCase();
const isPlainObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const isPositiveInteger = (value) => Number.isSafeInteger(value) && value > 0;

// ---- Settings ------------------------------------------------------------------------------

const defaultEntries = (list) =>
  BUILTIN[list].map((key) => ({
    key,
    labels: {},
    builtin: true,
    ...(list === 'statuses' ? { kind: key } : {}),
    ...(list === 'categories' ? { topic: !NON_TOPICS.includes(key) } : {}),
  }));

// Reads one list of config.json. Problems are pushed to `problems` as { code, path, value?, other? };
// the caller turns them into messages (locale keys "config.error.<code>"). A list with any problem
// is replaced by the default list as a whole, so behaviour never depends on a half-read list.
const parseList = (list, raw, problems) => {
  if (!Array.isArray(raw)) {
    problems.push({ code: 'notArray', path: list });
    return defaultEntries(list);
  }
  const before = problems.length;
  const defaults = new Set(BUILTIN[list]);
  const entries = [];
  const seen = new Map();
  raw.forEach((item, index) => {
    const path = `${list}[${index}]`;
    const object = typeof item === 'string' ? { key: item } : item;
    if (!isPlainObject(object)) {
      problems.push({ code: 'badItem', path });
      return;
    }
    for (const field of Object.keys(object)) {
      if (!ITEM_FIELDS[list].includes(field)) {
        problems.push({ code: 'unknownField', path: `${path}.${field}` });
      }
    }
    const keyPath = typeof item === 'string' ? path : `${path}.key`;
    const key = object.key;
    if (typeof key !== 'string') {
      problems.push({ code: key === undefined ? 'empty' : 'notString', path: keyPath });
      return;
    }
    if (key === '') {
      problems.push({ code: 'empty', path: keyPath });
      return;
    }
    if (
      key.length > MAX_KEY_LENGTH ||
      !KEY_PATTERN.test(key) ||
      key !== key.toLocaleLowerCase('en')
    ) {
      problems.push({ code: 'badKey', path: keyPath, value: key });
      return;
    }
    if (seen.has(key)) {
      problems.push({ code: 'duplicateKey', path: keyPath, value: key, other: seen.get(key) });
      return;
    }
    seen.set(key, keyPath);

    const entry = { key, labels: {}, builtin: defaults.has(key) };
    if (object.labels !== undefined) {
      if (!isPlainObject(object.labels)) {
        problems.push({ code: 'notObject', path: `${path}.labels` });
      } else {
        for (const [tag, text] of Object.entries(object.labels)) {
          const labelPath = `${path}.labels.${tag}`;
          try {
            Intl.getCanonicalLocales(tag);
          } catch {
            problems.push({ code: 'badLabelTag', path: labelPath, value: tag });
            continue;
          }
          if (typeof text !== 'string') problems.push({ code: 'notString', path: labelPath });
          else if (!text.trim()) problems.push({ code: 'empty', path: labelPath });
          // Library bases write labels inside double-quoted expressions.
          else if (/["\\]/.test(text)) problems.push({ code: 'labelChars', path: labelPath });
          else entry.labels[tag] = text.trim();
        }
      }
    }
    if (list === 'statuses') {
      const kindPath = `${path}.kind`;
      if (object.kind === undefined) {
        if (entry.builtin) entry.kind = key;
        else problems.push({ code: 'missingKind', path });
      } else if (typeof object.kind !== 'string' || !KINDS.includes(object.kind)) {
        problems.push({ code: 'badKind', path: kindPath, value: String(object.kind) });
      } else if (entry.builtin && object.kind !== key) {
        problems.push({ code: 'builtinKind', path: kindPath, value: key });
      } else {
        entry.kind = object.kind;
      }
    }
    if (list === 'categories') {
      if (object.topic === undefined) entry.topic = !NON_TOPICS.includes(key);
      else if (typeof object.topic !== 'boolean') {
        problems.push({ code: 'notBoolean', path: `${path}.topic` });
      } else entry.topic = object.topic;
    }
    entries.push(entry);
  });
  if (list === 'statuses') {
    for (const key of KINDS) {
      if (!seen.has(key)) problems.push({ code: 'missingBuiltin', path: list, value: key });
    }
  }
  return problems.length > before ? defaultEntries(list) : entries;
};

const parseReadingGoals = (raw = {}, problems) => {
  const goals = {};
  if (!isPlainObject(raw)) {
    problems.push({ code: 'notObject', path: 'readingGoals' });
    return goals;
  }
  for (const [year, target] of Object.entries(raw)) {
    const path = `readingGoals.${year}`;
    if (!/^(?:0|[1-9]\d{0,3})$/.test(year)) problems.push({ code: 'badGoalYear', path });
    else if (!isPositiveInteger(target)) problems.push({ code: 'notPositiveInteger', path });
    else goals[year] = target;
  }
  return goals;
};

// Turns the parsed content of config.json into settings. Never throws: whatever is invalid is
// reported in `problems` and replaced by its default value, so a page can still be drawn.
const resolve = (raw) => {
  const problems = [];
  let user = raw;
  if (!isPlainObject(user)) {
    problems.push({ code: 'notObject', path: 'config.json' });
    user = {};
  }
  for (const name of Object.keys(user)) {
    // "$schema" and "_comment" style names are allowed for the user's own notes.
    if (!TOP_LEVEL.includes(name) && !/^[$_]/.test(name)) {
      problems.push({ code: 'unknownField', path: name });
    }
  }

  let language = DEFAULT_LANGUAGE;
  if (user.language !== undefined) {
    if (typeof user.language === 'string') language = user.language;
    else problems.push({ code: 'notString', path: 'language' });
  }

  const paths = { ...DEFAULT_PATHS };
  if (user.paths !== undefined) {
    if (!isPlainObject(user.paths)) {
      problems.push({ code: 'notObject', path: 'paths' });
    } else {
      for (const [name, value] of Object.entries(user.paths)) {
        const path = `paths.${name}`;
        if (!(name in DEFAULT_PATHS)) problems.push({ code: 'unknownField', path });
        else if (typeof value !== 'string') problems.push({ code: 'notString', path });
        else if (!trimSlashes(value)) problems.push({ code: 'empty', path });
        else paths[name] = trimSlashes(value);
      }
    }
  }

  const lists = {};
  for (const list of Object.keys(GROUPS)) {
    lists[list] =
      user[list] === undefined ? defaultEntries(list) : parseList(list, user[list], problems);
  }
  const readingGoals = parseReadingGoals(user.readingGoals, problems);
  return { language, paths, ...lists, readingGoals, problems };
};

// Message key and parameters of a problem; the caller has the translation function.
const problemMessage = (problem) => ({
  key: `config.error.${problem.code}`,
  params: {
    path: problem.path,
    value: problem.value === undefined ? '' : problem.value,
    other: problem.other === undefined ? '' : problem.other,
  },
});

// ---- Labels --------------------------------------------------------------------------------

// Label of a value for a language. Order: the label the user wrote for that language (or its base
// language), the translation shipped with Colophon, the user's English label, the key itself.
// `lookup(messageKey)` returns a translation or undefined.
const labelOf = (entry, group, locale, lookup) => {
  const own = Object.entries(entry.labels).map(([tag, text]) => [normalizeTag(tag), text]);
  const pick = (tag) => own.find(([name]) => name === tag)?.[1];
  const wanted = normalizeTag(locale);
  return (
    pick(wanted) ??
    pick(wanted.split('-')[0]) ??
    lookup(`${group}.${entry.key}`) ??
    pick('en') ??
    entry.key
  );
};

// The lists of settings with labels for one language, plus lookups used by the views, the
// Library generator and the checks.
const catalog = (settings, locale, lookup) => {
  const build = (list) =>
    settings[list].map((entry) => ({
      ...entry,
      label: labelOf(entry, GROUPS[list], locale, lookup),
    }));
  const statuses = build('statuses');
  const formats = build('formats');
  const categories = build('categories');
  const maps = {
    status: new Map(statuses.map((e) => [e.key, e])),
    format: new Map(formats.map((e) => [e.key, e])),
    category: new Map(categories.map((e) => [e.key, e])),
  };
  return {
    statuses,
    formats,
    categories,
    kindOf: (status) => maps.status.get(status)?.kind ?? null,
    keysOfKind: (kind) => statuses.filter((e) => e.kind === kind).map((e) => e.key),
    isTopic: (category) => maps.category.get(category)?.topic === true,
    has: (group, value) => maps[group].has(value),
    // A value that is not in the settings keeps its shipped translation, or is shown as it is.
    label: (group, value) => {
      const entry = maps[group]?.get(value);
      if (entry) return entry.label;
      const message = lookup(`${group}.${value}`);
      return message ?? String(value ?? '');
    },
  };
};

// An omitted position is valid. Only a positive whole page count sets an upper bound.
const readingPageError = (position, pages) => {
  if (position == null) return null;
  if (!isPositiveInteger(position)) return 'integer';
  if (isPositiveInteger(pages) && position > pages) return 'pastEnd';
  return null;
};

// Read again can start on the same date, so both Properties identify the read being edited.
const sameReading = (previous, current) =>
  (previous.started ?? null) === (current.started ?? null) &&
  (Number(previous.reread_count) || 0) === (Number(current.reread_count) || 0);

// ---- Dates ---------------------------------------------------------------------------------

// Accepts a Luxon DateTime (Dataview), a Date, or a "YYYY-MM-DD" string.
const toUtcDate = (value) => {
  if (!value) return null;
  if (value instanceof Date) return value;
  if (typeof value.year === 'number' && typeof value.month === 'number') {
    return new Date(Date.UTC(value.year, value.month - 1, value.day));
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
  return match ? new Date(Date.UTC(+match[1], +match[2] - 1, +match[3])) : null;
};

// Whole days from `started` to `finished` (any form toUtcDate accepts), or null when either date is
// missing or not a date. The result is signed: 0 is a read that began and ended on the same day,
// a negative number means the dates are the wrong way round. Callers decide what to show; the
// book header and the statistics both use this one function.
const readingDays = (started, finished) => {
  const from = toUtcDate(started);
  const to = toUtcDate(finished);
  return from && to ? Math.round((to - from) / 864e5) : null;
};

const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
// CommonMark HTML blocks that can start without a preceding blank line.
const HTML_BLOCK_TAGS = new Set(
  (
    'address article aside base basefont blockquote body caption center col colgroup dd details dialog ' +
    'dir div dl dt fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header ' +
    'hr html iframe legend li link main menu menuitem nav noframes ol optgroup option p param search ' +
    'section summary table tbody td tfoot th thead title tr track ul'
  ).split(' '),
);
const HTML_TAG = /^ {0,3}<\/?([a-z][\w-]*)(?=[ \t]|\/?>|$)/i;
const STANDALONE_HTML_TAG = /^ {0,3}<\/?[a-z][\w-]*(?:[ \t]+[^<>]*)?\/?>[ \t]*$/i;

// Find body lines that can contain headings and the last position safe for inserting Markdown.
const markdownBody = (lines) => {
  const hasFrontmatter = /^\uFEFF?---[ \t]*$/.test(lines[0]);
  const frontmatterEnd = hasFrontmatter
    ? lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(line))
    : -1;
  let fence = '';
  let blockEnd = null;
  let htmlUntilBlank = false;
  let openAt = null;
  const content = [];
  for (let i = frontmatterEnd + 1; i < lines.length; i++) {
    const line = lines[i];
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (
        marker &&
        marker[1][0] === fence[0] &&
        marker[1].length >= fence.length &&
        !marker[2].trim()
      ) {
        fence = '';
        openAt = null;
      }
      continue;
    }
    if (blockEnd) {
      if (blockEnd.test(line)) {
        blockEnd = null;
        openAt = null;
      }
      continue;
    }
    if (htmlUntilBlank && line.trim()) continue;
    htmlUntilBlank = false;
    const opaque = /^ {0,3}(<!--|%%|<(pre|script|style|textarea)(?=[ \t>]|$))(.*)$/i.exec(line);
    if (opaque) {
      const close = opaque[2]
        ? new RegExp(`</${opaque[2]}>`, 'i')
        : opaque[1] === '%%'
          ? /%%/
          : /-->/;
      if (!close.test(opaque[3])) {
        blockEnd = close;
        openAt = i;
      }
      continue;
    }
    if (marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
      fence = marker[1];
      openAt = i;
      continue;
    }
    const tag = HTML_TAG.exec(line);
    if (tag) {
      const previous = content.at(-1);
      const startsBlock =
        previous !== i - 1 || !lines[previous].trim() || ATX_HEADING.test(lines[previous]);
      if (
        HTML_BLOCK_TAGS.has(tag[1].toLowerCase()) ||
        (startsBlock && STANDALONE_HTML_TAG.test(line))
      ) {
        htmlUntilBlank = true;
        continue;
      }
    }
    content.push(i);
  }
  return { content, end: hasFrontmatter && frontmatterEnd < 0 ? null : (openAt ?? lines.length) };
};

// The reader and "Read again" use the same section so examples in notes stay out of the history.
const readingHistorySection = (lines) => {
  let heading = -1;
  const listLines = [];
  for (const i of markdownBody(lines).content) {
    const line = lines[i];
    if (ATX_HEADING.test(line)) {
      if (heading >= 0) break;
      if (line.trim() === HISTORY_HEADING) heading = i;
    } else if (heading >= 0 && /^\s*- /.test(line)) listLines.push(i);
  }
  return { heading, listLines };
};

const HISTORY_ENTRY =
  /^- (\S+?)[ \t]*(?:\u2192|->|\u2014|\u2013|-)[ \t]*(\d{4}-\d{2}-\d{2}|\?)[ \t]*$/;

// Keep unknown endpoints ("?") so callers can distinguish undated entries from confirmed dates.
const parseReadingHistory = (text) => {
  const lines = text.split(/\r?\n/);
  const { listLines } = readingHistorySection(lines);
  return listLines.flatMap((index) => {
    const match = HISTORY_ENTRY.exec(lines[index]);
    return match ? [{ started: match[1], finished: match[2] }] : [];
  });
};

const archiveReading = (text, { started, finished, rating }, rereadCount) => {
  const from = String(started || '?');
  const to = String(finished || '?');
  const line = `- ${from} \u2192 ${to}`;
  const score = typeof rating === 'number' && rating > 0 ? `  - rating: ${rating}` : null;
  const entry = score ? [line, score] : [line];
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const { heading, listLines } = readingHistorySection(lines);
  if (heading < 0)
    return text.trimEnd() + ['', '', HISTORY_HEADING, '', ...entry, ''].join(newline);

  // A failed Properties write can leave the new range at the end of history but still uncounted.
  const reads = listLines.filter((index) => HISTORY_ENTRY.test(lines[index]));
  const last = reads.at(-1);
  const dates = HISTORY_ENTRY.exec(lines[last] ?? '');
  if (reads.length === rereadCount + 1 && dates?.[1] === from && dates[2] === to) {
    if (score && !/^\s+- rating:/.test(lines[last + 1] ?? '')) lines.splice(last + 1, 0, score);
  } else {
    lines.splice((listLines.at(-1) ?? heading) + 1, 0, ...entry);
  }
  return lines.join(newline);
};

const queuePosition = (properties) =>
  properties?.type === 'book' && Number.isFinite(properties.queue) && properties.queue >= 1
    ? properties.queue
    : null;

// Match the Queue base. Separating characters distinguishes numeric runs such as 02 and 2.
const queuePaths = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
const queuePathKey = (path) =>
  path
    .split('')
    .map((char) => (char === char.toLowerCase() ? 'a' : 'b') + char)
    .join('');
const compareQueue = (a, b) =>
  a.queue - b.queue ||
  queuePaths.compare(a.path, b.path) ||
  queuePaths.compare(queuePathKey(a.path), queuePathKey(b.path)) ||
  a.created - b.created;

const planQueueMove = (entries, from, to) => {
  const ordered = entries.slice();
  ordered.splice(to, 0, ordered.splice(from, 1)[0]);
  const first = Math.min(from, to);
  const last = Math.max(from, to);
  const changes = [];
  let previous = entries[first - 1];
  for (let i = first; i < ordered.length; i++) {
    const entry = ordered[i];
    // Keep the existing slots. If a tie puts two books out of order, make room on the right.
    let queue = Math.max(entries[i].queue, previous?.queue ?? 1);
    if (previous && compareQueue(previous, { ...entry, queue }) >= 0) {
      queue = Math.floor(queue) + 1;
      if (queue <= previous.queue) throw new RangeError('Queue position is too large.');
    }
    if (queue === entry.queue && i > last) break;
    if (queue !== entry.queue) changes.push({ entry, queue });
    previous = { ...entry, queue };
  }
  return changes;
};

return {
  KINDS,
  HISTORY_HEADING,
  BUILTIN,
  DEFAULT_PATHS,
  normalizeTag,
  trimSlashes,
  resolve,
  problemMessage,
  labelOf,
  catalog,
  isPlainObject,
  isPositiveInteger,
  isPageNumber: isPositiveInteger,
  readingPageError,
  sameReading,
  toUtcDate,
  readingDays,
  markdownBody,
  readingHistorySection,
  parseReadingHistory,
  archiveReading,
  queuePosition,
  compareQueue,
  planQueueMove,
};
