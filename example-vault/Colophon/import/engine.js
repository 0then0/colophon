// Colophon import engine: the part of the imports that talks to the vault.
//
// A function body like model.js: no arguments, returns the API object. It gets everything it uses
// from create(...), and of Obsidian it uses the public Vault and FileManager APIs. No file system paths, no Node, no
// Electron, no DOM: the same code runs on desktop, on mobile and, with a stand-in vault, in the tests.
//
//   vault     app.vault
//   fileManager app.fileManager
//   model     Colophon/model.js, evaluated
//   core      Colophon/storygraph.js, evaluated
//   goodreads Colophon/goodreads.js, evaluated with core
//   koreader  Colophon/book/koreader.js, evaluated
//   parseKindle  Colophon/import/kindle.js, evaluated
//   quoteFormat, readProperties  shared with the book page and reading queue
//   root      vault path of the Colophon folder
//   registry  an object shared by every import view of this Obsidian instance
const SCAN_BATCH = 8;

const create = ({
  vault,
  fileManager,
  model,
  core,
  goodreads,
  koreader,
  parseKindle,
  quoteFormat,
  readProperties,
  root,
  registry,
}) => {
  const adapter = vault.adapter;
  const { LIMITS } = core;
  // One run at a time for the whole instance, whatever number of import views is open. `last` is
  // the result of the latest run; it stays until a view dismisses it or the next run ends.
  const shared = (registry.storygraphImport ??= { run: null, last: null, listeners: new Set() });
  const announce = () => {
    for (const listener of [...shared.listeners]) listener();
  };

  class ImportError extends Error {
    constructor(code, details = {}) {
      super(code);
      this.code = code;
      this.details = details;
    }
  }

  // Each service converts the records and recognises earlier imports by its own identities.
  //   options of goodreads: { reviews, privateNotes, statuses: { shelf: status }, categories: { shelf: category } }
  const SERVICES = {
    storygraph: {
      label: 'StoryGraph',
      columns: core.REQUIRED_COLUMNS,
      convert: (records, catalog) => core.convert(records, catalog),
      identities: core.noteIdentities,
      plan: core.plan,
    },
    goodreads: {
      label: 'Goodreads',
      columns: goodreads.REQUIRED_COLUMNS,
      convert: (records, catalog, options = {}) => {
        const map = { statuses: options.statuses ?? {}, categories: options.categories ?? {} };
        const [problem] = goodreads.checkMap(map, catalog);
        if (problem)
          throw new ImportError('mapping', { shelf: problem.shelf, value: problem.value });
        return goodreads.convert(records, goodreads.settingsOf(catalog), {
          reviews: !!options.reviews,
          privateNotes: !!options.privateNotes,
          statusMap: map.statuses,
          categoryMap: map.categories,
          maxFieldLength: LIMITS.fieldLength,
        });
      },
      identities: (text, data = bookProperties(text)) =>
        /^\d+$/.test(data?.goodreads_id) ? [data.goodreads_id] : goodreads.noteIdentities(text),
      plan: goodreads.plan,
    },
    koreader: {
      label: 'KOReader',
      accept: '.json,application/json',
      parseQuotes: (text) => koreader.parseExport(text, true),
    },
    kindle: {
      label: 'Kindle',
      accept: '.txt,text/plain',
      parseQuotes: (text) => parseKindle(text, core.sha256Hex, koreader.bookKey),
    },
  };

  const describe = (error) =>
    error instanceof ImportError || error instanceof core.CsvError
      ? { code: error.code, details: error.details }
      : { code: 'unexpected', details: { message: String(error?.message ?? error) } };

  const baseName = (path) => path.slice(path.lastIndexOf('/') + 1);
  const isMarkdown = (path) => path.toLowerCase().endsWith('.md');
  const readJson = async (path) => JSON.parse(await adapter.read(path));

  // ---- Settings ------------------------------------------------------------------------------
  // Read from the files every time: the preview and the run must not trust what a page loaded
  // earlier. The rules are those of the command line: a config with problems stops the import,
  // "auto" writes English headings, and a language needs its locale file.
  const context = async () => {
    let settings;
    try {
      settings = model.resolve(await readJson(`${root}/config.json`));
    } catch {
      throw new ImportError('config');
    }
    if (settings.problems.length) throw new ImportError('config');
    const english = await readJson(`${root}/locales/en.json`);
    const catalog = model.catalog(settings, 'en', (key) => english[key]);
    const wanted = settings.language === 'auto' ? 'en' : settings.language;
    const code = (await adapter.list(`${root}/locales`)).files
      .map((path) => baseName(path))
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length))
      .find((name) => model.normalizeTag(name) === model.normalizeTag(wanted));
    if (!code) throw new ImportError('language', { language: wanted });
    const messages =
      code === 'en' ? english : { ...english, ...(await readJson(`${root}/locales/${code}.json`)) };
    const library = settings.paths.library;
    if (library.split('/').some((part) => !part || part.startsWith('.')))
      throw new ImportError('libraryPath', { path: library });
    return {
      catalog,
      library,
      headings: { notes: messages['template.notes'], quotes: messages['template.quotes'] },
    };
  };

  // ---- Library -------------------------------------------------------------------------------
  const editionIsbns = ({ isbn, isbn13 }) => [
    ...new Set(
      [isbn, isbn13].filter(Boolean).map(core.validatedIsbn).filter(Boolean).map(core.toIsbn13),
    ),
  ];

  const frontmatter = (text) => {
    const opening = /^\uFEFF?---[ \t]*\r?\n/.exec(text);
    if (!opening) return null;
    const rest = text.slice(opening[0].length);
    const end = rest.search(/^---[ \t]*$/m);
    return end < 0 ? null : rest.slice(0, end);
  };

  const bookProperties = (text) => {
    const yaml = frontmatter(text);
    if (!yaml) return null;
    // Read the book properties from the top-level mapping. A plain scalar can continue on
    // indented lines, so include those lines when checking its value.
    const lines = yaml.split(/\r?\n/).filter((line) => !/^[ \t]*(?:#.*)?$/.test(line));
    const indent = /^ */.exec(lines[0] ?? '')[0];
    const fields =
      /^(["']?)(type|isbn|isbn13|status|finished|goodreads_id)\1[ \t]*:[ \t]*(?:"([^"]*)"|'([^']*)'|([^#'"]*?))(?:[ \t]+#.*)?[ \t]*$/;
    const properties = {};
    for (const [i, line] of lines.entries()) {
      if (!line.startsWith(indent)) continue;
      const property = fields.exec(line.slice(indent.length));
      if (!property) continue;
      const [, , key, double, single, plain] = property;
      let value = double ?? single ?? plain;
      if (plain !== undefined) {
        for (let j = i + 1; lines[j]?.startsWith(`${indent} `); j++)
          value += ` ${lines[j].replace(/[ \t]+#.*$/, '').trim()}`;
      }
      properties[key] =
        key === 'finished' && plain !== undefined && /^(?:null|~)?$/i.test(value) ? null : value;
    }
    return properties.type === 'book' ? properties : null;
  };

  const readNotes = async (paths, visit) => {
    for (let i = 0; i < paths.length; i += SCAN_BATCH) {
      await Promise.all(
        paths.slice(i, i + SCAN_BATCH).map(async (path) => {
          let text;
          try {
            text = await adapter.read(path);
          } catch (error) {
            // A note that was removed while its folder was read is no longer there to match.
            if (await adapter.exists(path)) throw error;
            return;
          }
          await visit(path, text);
        }),
      );
    }
  };

  const scanFolders = async (start, visit, excluded) => {
    const pending = [start];
    while (pending.length) {
      const folder = pending.pop();
      const listing = await adapter.list(folder);
      await visit(folder, listing);
      for (const sub of listing.folders)
        if (sub !== excluded && !baseName(sub).startsWith('.')) pending.push(sub);
    }
  };

  // The identities come from the text of the notes as the adapter reads them now, not from the
  // metadata cache, which can be behind the files. Like the command line: every Markdown file of
  // the library folder and its sub-folders, except hidden folders.
  const scan = async (library, identitiesOf, indexBook) => {
    const identities = new Map(); // path -> identities
    const top = []; // names in the library folder itself, without ".md"
    if (!(await adapter.exists(library))) return { identities, top };
    if ((await adapter.stat(library))?.type !== 'folder')
      throw new ImportError('libraryPath', { path: library });
    await scanFolders(library, async (folder, listing) => {
      if (folder === library) {
        for (const path of [...listing.files, ...listing.folders])
          if (isMarkdown(path)) top.push(baseName(path).slice(0, -3));
      }
      await readNotes(listing.files.filter(isMarkdown), (path, text) => {
        identities.set(path, identitiesOf(text, indexBook(path, text)));
      });
    });
    return { identities, top };
  };

  const applyDecisions = (plan, allNames) => {
    const toCreate = plan.fresh.filter((book) => {
      const duplicate = plan.duplicates.get(book.id);
      return !duplicate || duplicate.action === 'create';
    });
    return {
      ...plan,
      toCreate,
      pending: [...plan.duplicates.values()].some(({ action }) => !action),
      names:
        allNames && toCreate.length === plan.fresh.length
          ? allNames
          : core.planNames(toCreate, plan.found.top),
    };
  };

  // A file of the other service is named as such instead of as a list of missing columns.
  const convert = (records, catalog, choice) => {
    const service = SERVICES[choice.service];
    try {
      return service.convert(records, catalog, choice.options);
    } catch (error) {
      if (!(error instanceof core.CsvError) || !/^(missingColumns|notGoodreads)$/.test(error.code))
        throw error;
      const header = new Set((records[0] ?? []).map((name) => name.trim()));
      const other = Object.entries(SERVICES).find(
        ([name, { columns }]) =>
          name !== choice.service && columns?.every((column) => header.has(column)),
      );
      if (other) throw new ImportError('wrongSource', { source: other[1].label });
      throw error;
    }
  };

  // Let Obsidian parse type as well as title and authors. Filtering by a single-line
  // type first could hide a second match written with a YAML block scalar.
  const quoteIdentity = async (path, text) => {
    if (!frontmatter(text)) return null;
    const file = vault.getFileByPath(path);
    if (!file) {
      // A file not indexed yet could make an otherwise unique match ambiguous.
      if (await adapter.exists(path)) throw new ImportError('unreadable', { message: path });
      return null;
    }
    try {
      const data = await readProperties(file);
      return data?.type === 'book' ? koreader.bookKey(data) : null;
    } catch (error) {
      // Obsidian exposes no Properties for malformed YAML. Keep failing closed for
      // apparent book notes and for any I/O failure that could hide a second match.
      if (error?.name === 'YAMLParseError' && !bookProperties(text)) return null;
      throw error;
    }
  };

  const buildQuotes = async (service, text, library, headings) => {
    const { documents, skipped } = await SERVICES[service].parseQuotes(text);
    if (!documents) throw new ImportError(service);
    const wanted = new Set(documents.map(koreader.bookKey).filter(Boolean));
    const matches = new Map();
    const identities = new Map();
    const notes = new Map();
    // Like Statistics, consider type: book notes throughout the vault.
    await scanFolders('', (_, { files }) =>
      readNotes(files.filter(isMarkdown), async (path, note) => {
        const id = await quoteIdentity(path, note);
        if (!wanted.has(id)) return;
        identities.set(path, [id]);
        if (!matches.has(id)) matches.set(id, []);
        matches.get(id).push(path);
        notes.set(path, note);
      }),
    );
    const books = koreader.planDocuments(documents, matches);
    const updates = new Map();
    for (const book of books) {
      const note = notes.get(book.path);
      book.selected = new Set();
      book.known = note ? koreader.importedIds(note, service) : new Set();
      if (!book.path) continue;
      book.fresh = book.highlights.filter(({ id }) => !book.known.has(id)).length;
      if (book.reason) continue;
      book.yaml = frontmatter(note);
      updates.set(book.id, book);
    }
    return {
      service,
      label: SERVICES[service].label,
      skipped,
      digest: core.sha256Hex(text),
      library,
      headings,
      books,
      updates,
      selected: new Set(),
      toCreate: [],
      found: { identities, top: [] },
    };
  };

  // choice: { service, options } as the page set it when the file was read.
  const build = async (text, choice, previous) => {
    if (!Object.hasOwn(SERVICES, choice.service))
      throw new ImportError('unexpected', { message: choice.service });
    if (text.length > LIMITS.fileBytes)
      throw new core.CsvError('tooLarge', { limit: LIMITS.fileBytes });
    const { catalog, library, headings } = await context();
    const service = SERVICES[choice.service];
    if (service.parseQuotes) return buildQuotes(choice.service, text, library, headings);
    const input = convert(core.parseCsv(text, { maxRecords: LIMITS.rows + 1 }), catalog, choice);
    const byIsbn = new Map();
    const properties = new Map();
    const indexBook = (path, text) => {
      const data = bookProperties(text);
      if (!data) return null;
      if (choice.service === 'goodreads' && data.goodreads_id) properties.set(path, data);
      for (const isbn of editionIsbns(data)) {
        if (!byIsbn.has(isbn)) byIsbn.set(isbn, []);
        byIsbn.get(isbn).push(path);
      }
      return data;
    };
    const found = await scan(library, service.identities, indexBook);
    const existing = new Map();
    for (const [path, ids] of found.identities) {
      for (const id of ids) existing.set(id, [...(existing.get(id) ?? []), path]);
    }
    const plan = service.plan(input, existing, found.top);
    const editions = plan.fresh.map((book) => [book.id, editionIsbns(book)]);
    const updates = new Map();
    const reasons = new Map();
    for (const book of choice.service === 'goodreads' ? plan.known : []) {
      const { id, title, shelf, status, finished } = book;
      const paths = existing.get(id);
      const path = paths[0];
      const data = properties.get(path);
      if (input.idCounts.get(id) !== 1) reasons.set(id, 'import.update.csvDuplicate');
      else if (paths.length !== 1) reasons.set(id, 'import.update.vaultDuplicate');
      else if (shelf !== 'read') continue;
      else if (!finished) reasons.set(id, 'import.update.invalidDate');
      else if (data?.finished && data.finished !== finished)
        reasons.set(id, 'import.update.conflict');
      else if (
        data?.goodreads_id === id &&
        ['planned', 'in_progress'].includes(catalog.kindOf(data.status))
      ) {
        updates.set(id, {
          id,
          title,
          path,
          status,
          finished,
          previousStatus: data.status,
          previousFinished: data.finished ?? null,
        });
      }
    }
    if (updates.size || editions.some(([, isbns]) => isbns.length)) {
      // A copy outside the library can block an update, but cannot become its target.
      await scanFolders(
        '',
        (_, { files }) =>
          readNotes(files.filter(isMarkdown), (path, text) => {
            const id = indexBook(path, text)?.goodreads_id;
            if (updates.has(id)) {
              found.identities.set(path, [id]);
              reasons.set(id, 'import.update.vaultDuplicate');
            }
          }),
        library,
      );
      for (const id of reasons.keys()) updates.delete(id);
    }
    const duplicates = new Map();
    for (const [id, isbns] of editions) {
      const paths = [...new Set(isbns.flatMap((isbn) => byIsbn.get(isbn) ?? []))].sort();
      const prior = previous?.duplicates.get(id);
      if (!paths.length && prior?.action !== 'skip') continue;
      const same =
        prior?.paths.length === paths.length && paths.every((path, i) => path === prior.paths[i]);
      duplicates.set(id, { paths, action: same || prior?.action === 'skip' ? prior.action : null });
    }
    return applyDecisions(
      {
        ...plan,
        updates,
        reasons,
        selected: new Set(),
        duplicates,
        service: choice.service,
        label: service.label,
        options: choice.options,
        shelves: input.shelves ?? null,
        library,
        headings,
        found,
      },
      plan.names,
    );
  };

  // Source and creation changes invalidate the whole preview. A changed update target
  // is skipped individually in write(), so other confirmed notes can still be saved.
  const signature = (plan) =>
    SERVICES[plan.service].parseQuotes
      ? JSON.stringify([plan.service, plan.digest, plan.library, plan.headings])
      : JSON.stringify([
          plan.service,
          plan.options,
          plan.library,
          plan.headings,
          plan.rows,
          plan.fresh.map((book) => [plan.names.get(book.id), book, plan.duplicates.get(book.id)]),
          plan.known.map((book) =>
            plan.service === 'goodreads'
              ? [book.id, book.title, book.shelf, book.status, book.finished]
              : book.id,
          ),
          plan.skipped,
        ]);

  // ---- Run -----------------------------------------------------------------------------------
  // Start before the confirmation scan: sync can add a duplicate to a folder already listed.
  const watchChanges = (plan) => {
    const dirty = new Set();
    const own = new Set();
    const touch = (path) => {
      if ((plan.selected.size || path.startsWith(plan.library + '/')) && isMarkdown(path))
        dirty.add(path);
    };
    const refs = [
      vault.on('create', (file) => own.has(file.path) || touch(file.path)),
      vault.on('modify', (file) => touch(file.path)),
      vault.on('delete', (file) => touch(file.path)),
      vault.on('rename', (file, oldPath) => {
        touch(oldPath);
        touch(file.path);
      }),
    ];
    return { dirty, own, close: () => refs.forEach((ref) => vault.offref(ref)) };
  };

  // Write one note at a time. Completed writes stay if the import stops.
  const write = async (plan, run, preview, { dirty, own }) => {
    const selected = [...preview.selected].map((id) => preview.updates.get(id));
    const quotes = !!SERVICES[plan.service].parseQuotes;
    const identitiesOf = SERVICES[plan.service].identities;
    const format = quotes ? await quoteFormat() : null;
    const result = {
      service: plan.label,
      file: run.file,
      library: plan.library,
      total: run.total,
      updated: [],
      ...(quotes ? { added: 0 } : {}),
      changed: [],
      skipped:
        plan.service === 'goodreads'
          ? [...plan.known.filter(({ id }) => !preview.selected.has(id)), ...plan.skipped].map(
              ({ row, title }) => ({ row, title }),
            )
          : [],
      created: [],
      skippedDuplicates: quotes
        ? []
        : plan.fresh
            .filter((book) => plan.duplicates.get(book.id)?.action === 'skip')
            .map(({ row, title }) => ({ row, title })),
      existing: [],
      conflicts: [],
      failed: [],
      notAttempted: 0,
      stopped: false,
      error: null,
    };
    const prefix = `${plan.library}/`;
    const inLibrary = (path) => path.startsWith(prefix);
    const isTop = (path) => inLibrary(path) && !path.slice(prefix.length).includes('/');

    // What the library holds, kept current while the run goes on.
    const byPath = new Map(plan.found.identities);
    const byIdentity = new Map();
    const taken = new Set(plan.found.top.map(core.nameKey));
    const learn = (path, ids) => {
      byPath.set(path, ids);
      for (const id of ids) byIdentity.set(id, (byIdentity.get(id) ?? new Set()).add(path));
      if (isTop(path)) taken.add(core.nameKey(baseName(path).slice(0, -3)));
    };
    const forget = (path) => {
      for (const id of byPath.get(path) ?? []) byIdentity.get(id)?.delete(path);
      byPath.delete(path);
      if (isTop(path)) taken.delete(core.nameKey(baseName(path).slice(0, -3)));
    };
    for (const [path, ids] of plan.found.identities) learn(path, ids);

    const refreshPath = async (path) => {
      forget(path);
      if (!(await adapter.exists(path))) return;
      let ids = [];
      try {
        const text = await adapter.read(path);
        if (quotes) ids = [await quoteIdentity(path, text)].filter(Boolean);
        else if (inLibrary(path)) ids = identitiesOf(text);
        else {
          const id = bookProperties(text)?.goodreads_id;
          if (preview.selected.has(id)) ids = [id];
        }
      } catch (error) {
        // A folder named like a note takes the name but has no identity.
        if (selected.length && (await adapter.stat(path))?.type !== 'folder') throw error;
      }
      learn(path, ids);
    };
    const refresh = async () => {
      for (const path of [...dirty]) {
        dirty.delete(path);
        try {
          await refreshPath(path);
        } catch (error) {
          // A later update must not assume an unreadable note has no matching ID.
          dirty.add(path);
          throw error;
        }
      }
    };

    const createNote = async (book, name) => {
      const path = prefix + name;
      await refresh();
      if (byIdentity.get(book.id)?.size) return { type: 'existing' };
      if (taken.has(core.nameKey(name.slice(0, -3))) || (await adapter.exists(path)))
        return { type: 'conflict' };
      const note = core.renderNote(book, plan.headings, book.provenance);
      own.add(path);
      try {
        // vault.create refuses a path that exists; it never replaces a file.
        await vault.create(path, note);
      } catch (error) {
        // The error can come after the file was written, so the file decides, not the message.
        own.delete(path);
        dirty.add(path);
        const message = String(error?.message ?? error);
        let found;
        try {
          if (!(await adapter.exists(path))) return { type: 'failed', message };
          found = await adapter.read(path);
        } catch {
          return { type: 'failed', message };
        }
        if (found === note) {
          own.add(path);
          dirty.delete(path);
        } else if (note.startsWith(found)) return { type: 'failed', message, partial: true };
        else if (identitiesOf(found).includes(book.id)) return { type: 'existing' };
        else return { type: 'conflict' };
      }
      learn(path, [book.id]);
      return { type: 'created' };
    };

    const updateQuotes = async (book, retry = true) => {
      const { id, path } = book;
      const current = plan.updates.get(id);
      if (current?.path !== path) return false;
      if (plan.service === 'kindle' && current.yaml !== book.yaml) return false;
      await refresh();
      const matches = byIdentity.get(id);
      const file = vault.getFileByPath(path);
      if (!file || matches?.size !== 1 || !matches.has(path)) return false;
      const highlights = book.highlights.filter((item) => book.selected.has(item.id));
      try {
        const added = await koreader.importQuotes(vault, file, highlights, format, (note) => {
          if (file.path !== path || frontmatter(note) !== current.yaml)
            throw new ImportError('changed');
          // Recheck other candidates outside the atomic edit, just as for Goodreads.
          if (dirty.size) throw new ImportError('recheck');
        });
        result.added += added;
        if (added) result.updated.push(path);
        else result.existing.push(path);
        return true;
      } catch (error) {
        if (!(error instanceof ImportError)) throw error;
        if (error.code === 'recheck' && retry) return updateQuotes(book, false);
        if (error.code === 'changed' || error.code === 'recheck') return false;
        throw error;
      }
    };

    // Compare the confirmed snapshot with the new scan, then check the target again inside
    // the same Properties edit. Throwing aborts the edit without reserializing a changed note.
    const updateNote = async (book, retry = true) => {
      const { id, path, previousStatus, previousFinished } = book;
      const current = plan.updates.get(id);
      if (
        !current ||
        current.path !== path ||
        current.previousStatus !== previousStatus ||
        current.previousFinished !== previousFinished
      )
        return false;
      await refresh();
      const matches = byIdentity.get(id);
      const file = vault.getFileByPath(path);
      if (!file || matches?.size !== 1 || !matches.has(path)) return false;
      try {
        await fileManager.processFrontMatter(file, (data) => {
          if (
            file.path !== path ||
            data.type !== 'book' ||
            (typeof data.goodreads_id !== 'string' && typeof data.goodreads_id !== 'number') ||
            String(data.goodreads_id) !== id ||
            data.status !== previousStatus ||
            (data.finished ?? null) !== previousFinished
          )
            throw new ImportError('changed');
          // An event alone does not mean the match changed. Recheck once outside this edit.
          if (dirty.size) throw new ImportError('recheck');
          data.status = book.status;
          data.finished = book.finished;
        });
      } catch (error) {
        if (!(error instanceof ImportError)) throw error;
        if (error.code === 'recheck' && retry) return updateNote(book, false);
        if (error.code === 'changed' || error.code === 'recheck') return false;
        throw error;
      }
      return true;
    };

    let done = 0;
    try {
      if (!quotes && !(await adapter.exists(plan.library))) {
        try {
          await vault.createFolder(plan.library);
        } catch (error) {
          if (!(await adapter.exists(plan.library))) throw error;
        }
      }
      for (const book of selected) {
        if (run.stopping) break;
        try {
          if (quotes) {
            if (!(await updateQuotes(book))) result.changed.push(book.path);
          } else if (await updateNote(book)) result.updated.push(book.path);
          else result.changed.push(book.path);
        } catch (error) {
          result.failed.push({ name: book.path, message: String(error?.message ?? error) });
        }
        run.done = ++done;
        announce();
      }
      for (const book of plan.toCreate) {
        if (run.stopping) break;
        const name = plan.names.get(book.id);
        let outcome;
        try {
          outcome = await createNote(book, name);
        } catch (error) {
          outcome = { type: 'failed', message: String(error?.message ?? error) };
        }
        if (outcome.type === 'created') result.created.push(name);
        else if (outcome.type === 'existing') result.existing.push(name);
        else if (outcome.type === 'conflict') result.conflicts.push(name);
        else result.failed.push({ name, message: outcome.message, partial: !!outcome.partial });
        run.done = ++done;
        announce();
      }
    } catch (error) {
      result.error = String(error?.message ?? error);
    }
    result.notAttempted = result.total - done;
    result.stopped = run.stopping && result.notAttempted > 0;
    return result;
  };

  // ---- Sessions ------------------------------------------------------------------------------
  // A session is the state of one import view: the service, its options, the chosen file and its
  // preview. Any change of them builds a new preview, which has to be confirmed again.
  //   source  { name, size, read() }: current file text or, for Kindle, UTF-8 bytes
  //   finished(result)  called when a run of this session ends, even after the view was closed
  const pause = () => new Promise((resolve) => setTimeout(resolve, 0));

  const createSession = ({ finished } = {}) => {
    const listeners = new Set();
    let token = 0;
    let closed = false;
    let source = null;
    const notify = () => {
      for (const listener of [...listeners]) listener();
    };
    const reset = (state) =>
      Object.assign(session, { state, file: null, plan: null, error: null, stale: false });
    const choice = () => ({ service: session.service, options: session.options });
    const readSource = async () => {
      let input;
      try {
        input = await source.read();
      } catch (error) {
        throw new ImportError('unreadable', { message: String(error?.message ?? error) });
      }
      if (session.service !== 'kindle' || typeof input === 'string') return input;
      // File.text() silently substitutes replacement characters, changing both quotes and IDs.
      try {
        return new globalThis.TextDecoder('utf-8', { fatal: true }).decode(input);
      } catch {
        throw new ImportError('kindle');
      }
    };

    const session = {
      state: 'idle', // idle | reading | preview | error
      file: null, // { name, size }
      plan: null,
      error: null, // { code, details }
      stale: false, // the plan was recalculated at confirmation and needs a new one
      service: 'storygraph', // a key of SERVICES
      options: {}, // options of the service
      shelves: null, // the shelves of the last Goodreads preview of this file, kept while it is rebuilt
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },

      // Reads the file and builds the preview. Creates nothing in the vault.
      async load(next) {
        if (closed || shared.run?.session === session) return;
        const mine = ++token;
        const previous =
          next === source && session.plan?.service === session.service ? session.plan : null;
        if (next !== source) session.shelves = null;
        source = next;
        reset('reading');
        session.file = { name: next.name, size: next.size };
        notify();
        try {
          if (next.size > LIMITS.fileBytes)
            throw new core.CsvError('tooLarge', { limit: LIMITS.fileBytes });
          await pause(); // let the page show that the file is being read
          const plan = await build(await readSource(), choice(), previous);
          if (mine !== token) return;
          session.plan = plan;
          session.shelves = plan.shelves;
          session.state = 'preview';
        } catch (error) {
          if (mine !== token) return;
          session.state = 'error';
          session.error = describe(error);
        }
        notify();
      },

      chooseQuote(book, id, checked) {
        if (
          closed ||
          shared.run ||
          session.plan?.updates.get(book.id) !== book ||
          book.known.has(id)
        )
          return;
        if (checked) book.selected.add(id);
        else book.selected.delete(id);
        if (book.selected.size) session.plan.selected.add(book.id);
        else session.plan.selected.delete(book.id);
      },

      chooseUpdate(id, checked) {
        if (closed || shared.run || !session.plan?.updates.has(id)) return;
        if (checked) session.plan.selected.add(id);
        else session.plan.selected.delete(id);
        notify();
      },

      chooseDuplicate(id, action) {
        if (closed || shared.run || session.state !== 'preview') return;
        const duplicate = session.plan.duplicates?.get(id);
        if (!duplicate || (action !== 'skip' && action !== 'create')) return;
        if (!duplicate.paths.length && action === 'create') session.plan.duplicates.delete(id);
        else duplicate.action = action;
        session.plan = applyDecisions(session.plan);
        notify();
      },

      // Runs the previewed plan. Returns "busy" when another run holds the lock, "stale" when the
      // file, the settings or the library changed (the new plan is shown and must be confirmed
      // again), "error", or "done".
      async confirm() {
        const plan = session.plan;
        if (
          closed ||
          session.state !== 'preview' ||
          plan.pending ||
          (!plan.toCreate.length && !plan.selected.size)
        )
          return 'idle';
        if (shared.run) return 'busy';
        const run = { session, phase: 'checking', file: session.file.name, total: 0, done: 0 };
        run.stopping = false;
        shared.run = run; // taken before the first await: this is the lock
        const mine = ++token;
        announce();
        let result = null;
        let outcome = 'done';
        let changes;
        try {
          changes = watchChanges(plan);
          const current = await build(await readSource(), choice(), plan);
          if (signature(current) !== signature(plan)) {
            if (mine === token) Object.assign(session, { plan: current, stale: true });
            outcome = 'stale';
          } else {
            run.phase = 'writing';
            run.total = current.toCreate.length + plan.selected.size;
            announce();
            result = await write(current, run, plan, changes);
          }
        } catch (error) {
          if (mine === token) Object.assign(session, { state: 'error', error: describe(error) });
          outcome = 'error';
        } finally {
          changes?.close();
          shared.run = null;
          if (result) shared.last = result;
          announce();
          notify();
        }
        if (!result) return outcome;
        try {
          finished?.(result);
        } catch {
          // A notice that cannot be shown must not hide the result.
        }
        // Show what is left to import, from the library as it is after the run.
        if (!closed && mine === token) await session.load(source);
        return outcome;
      },

      // Sets the service and its options. A file that was chosen is read and planned again, so a
      // preview made with other settings can no longer be confirmed. Returns false during a run.
      async configure({ service = session.service, options } = {}) {
        if (closed || shared.run?.session === session) return false;
        if (!Object.hasOwn(SERVICES, service)) return false;
        const changed = service !== session.service;
        if (changed && (SERVICES[service].parseQuotes || SERVICES[session.service].parseQuotes))
          session.clear();
        if (changed) session.shelves = null;
        session.options = { ...(options ?? (changed ? {} : session.options)) };
        session.service = service;
        if (source) await session.load(source);
        else notify();
        return true;
      },

      // Closes the preview and frees the file and the plan.
      clear() {
        if (shared.run?.session === session) return;
        token++;
        source = null;
        session.shelves = null;
        reset('idle');
        notify();
      },

      // The view is gone. A run that has started goes on to its end; its result stays in `last`.
      close() {
        closed = true;
        token++;
        source = null;
        session.shelves = null;
        listeners.clear();
        reset('idle');
      },
    };
    return session;
  };

  return {
    shared,
    LIMITS,
    SERVICES: Object.fromEntries(
      Object.entries(SERVICES).map(([name, { label, accept }]) => [name, { label, accept }]),
    ),
    createSession,
    subscribe(listener) {
      shared.listeners.add(listener);
      return () => shared.listeners.delete(listener);
    },
    // Stops after the current note.
    stop() {
      if (!shared.run || shared.run.stopping) return;
      shared.run.stopping = true;
      announce();
    },
    dismiss() {
      shared.last = null;
      announce();
    },
  };
};

return { create };
