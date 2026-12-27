# Adding, importing and exporting books

A new book is a note with the [book properties](NOTES.md): use the template, or write the properties yourself. The edit form on the
book page accepts a comma-separated list for authors and translators and a file name for the cover.

A whole library can be imported from a CSV export of [Goodreads](#import-from-goodreads) or
[StoryGraph](#import-from-storygraph), [inside Obsidian](#import-inside-obsidian) on the Import page or from a terminal.

The importers work locally, and covers are [added by you](#covers). Earlier imports are recognised in the library folder
by `goodreads_id` for Goodreads and by `storygraph_id` or `storygraph_row` for StoryGraph. Inside Obsidian, the preview
also flags possible duplicate editions by ISBN before creating new notes.

Use the Import page to add [Kindle highlights](#import-kindle-highlights) or
[KOReader highlights](#import-koreader-highlights) to existing book notes. For a single-book KOReader export,
use the book page.

To take your Colophon library to StoryGraph, use [Export to StoryGraph](#export-to-storygraph).

## Import Kindle highlights

1. Copy `My Clippings.txt` from the Kindle’s `documents` folder. Open `Books/Import` in Obsidian, select
   **Kindle** and choose the file (up to 10 MB). Dataview reads it locally. No Kindle plugin or account is needed.
2. Compare the original book header with the parsed title, author and note path. Colophon treats the final
   parenthesized group as the author and keeps earlier parentheses and subtitles in the title. It keeps commas
   within the name, so `Lake, Dana` and `Dana Lake` are different names.
3. Expand a book to see the text, Kindle location and optional page. Select the highlights you want. All start
   unchecked. **Close the preview** discards your choices without writing anything.
4. Choose **Add selected quotes**. Colophon checks each match again and reads the current markers before
   appending to [Quotes](#where-the-quotes-go). It preserves properties, manual quotes, comments and other
   sections. If a match or the note’s properties change, or a write fails, the result lists the affected path.
   Successful writes stay in place. Select the remaining highlights in the refreshed preview to retry.

A book needs exactly one matching `type: book` note in the vault by title and author. Case and extra whitespace
do not matter. Identical file headers group together. If distinct headers match the same note, both are
skipped. You can inspect skipped books and the reasons in the preview.

Use UTF-8 with or without a BOM and LF or CRLF line breaks. The text can span several lines in any language.
The last entry needs no closing `==========` line. Only English highlight labels with a location are supported,
including `Your Highlight at location 81`, `Your Highlight on Location 42-45`,
`Your Highlight on page 12 | Location 42-45` and older `Highlight Loc. 1234-36` (1234-1236).
The preview counts notes, bookmarks, empty highlights, missing or invalid locations (including page-only
entries), unrecognized records and duplicates separately. If two entries share a block because the separator
is missing, Colophon skips the block to keep text from different entries apart. Files with invalid UTF-8 are
rejected before import.

Keep the hidden `colophon:kindle` marker with each quote. It identifies the book, location and highlighted text
independently of KOReader. A changed date, page number, file order or line ending does not create another quote.
The same words at different locations remain separate choices.

## Import KOReader highlights

Enable JSON export in KOReader. Colophon reads the file locally and accepts the `json/1.0.0` format from the
[KOReader exporter](https://github.com/koreader/koreader/blob/v2026.07.1/plugins/exporter.koplugin/target/json.lua#L31-L68).
Both previews report skipped entries without a text highlight, including image-only entries.

### Several books

1. Export notes from several books together in KOReader. The JSON file has one `version` and `created_on` at
   the top level and a `documents` array with the books and their entries.
2. Open `Books/Import` in Obsidian, select **KOReader** and choose the JSON file (up to 10 MB).
3. Check each title, author list and matching note path. The preview counts new and previously imported quotes.
   Expand a book to see the highlights, comments and positions. Check the quotes you want. All start unchecked.
4. Choose **Add selected quotes**. Colophon checks the matches again and reads the current markers when saving
   each note. A changed or ambiguous match is skipped. A failed write is listed with its path and error.
   Other books can still be saved. Review the refreshed preview and select the remaining quotes to retry.

Colophon looks throughout the vault for a single note with `type: book`, a matching `title` and the same authors.
The `author` property can be a name or a list. KOReader separates names with line breaks. Case, extra whitespace
and author order do not matter. A missing author, no match or several matches prevent an import for that book.
If several exported books match the same note, all are skipped. The preview explains each skip.
This import never creates notes or changes properties.

### One book

1. With the book open in KOReader, choose **Export all notes in current book**.
2. Open the target book in Obsidian and choose **Import KOReader highlights**. Select the `.json` file exported by KOReader.
3. Check the exported title and author against the target note path. Review the selected highlights, their comments
   and their positions. Clear the checkboxes for any quotes you want to leave out, then choose **Add selected quotes**.

### Where the quotes go

The `Quotes` heading follows the book's template if present. If the note has no quotes heading, Colophon creates one
using the current interface language. Each highlight is a Markdown blockquote with its comment and position alongside it.
Manual quotes and other sections stay intact. Both import paths use the same hidden marker for each highlight.
Keep the marker with its quote so later imports recognise it even after you edit the quote or comment.
Highlights you left unchecked remain available in either preview.

## Import inside Obsidian

The Import page needs only Dataview. For Kindle, follow [Import Kindle highlights](#import-kindle-highlights).
For KOReader JSON, follow [Several books](#several-books).
For CSV files it uses the same Goodreads and StoryGraph conversion code as the terminal commands
(`Colophon/goodreads.js` and `Colophon/storygraph.js`).

1. Open the `Import` note (installed next to `Statistics`; the statistics page links to it at the bottom). Any note
   with a `dataviewjs` block that calls `await dv.view("Colophon/import")` works.
2. Choose where the export comes from: Goodreads or StoryGraph. The file picker waits for this choice.
3. Choose the CSV file. It is read on your device; nothing is uploaded and nothing is written yet.
4. For Goodreads, set what you need under **Goodreads settings** (see [below](#goodreads-settings)). Every change reads
   the file again and builds a new preview.
5. Check the preview: the source, the file and the library folder from `Colophon/config.json`, how many rows are new,
   already imported or unusable (for StoryGraph also ambiguous), and for every new note its file name, title, authors,
   status, rating, reads, categories and warnings. Books that are already imported are listed with the note that has
   them, and skipped rows with the reason. Long lists show the first 50 entries with the total; "Show more" opens the rest.
6. Under **Possible duplicate editions**, review the paths of all vault book notes with a matching ISBN. For each flagged
   row, choose **Skip** to leave it out or **Create separately** to create a note at a free path. Equivalent ISBN-10 and
   ISBN-13 values count as one ISBN. The warning requires a valid ISBN on both the CSV row and the existing book note.
7. For Goodreads, review [updates to existing notes](#update-existing-notes-from-goodreads) and check the books you
   want to mark as finished. All updates start unchecked.
8. Confirm. The import updates the selected notes and then creates new ones. You can stop after the current note.
9. Check the separate lists of created, updated and skipped notes, conflicts, failures and unattempted changes.
   The page then shows a new preview of what is left.

### Update existing notes from Goodreads

After marking a book as read in Goodreads, export the CSV again. Under **Update existing notes**, check the title,
the current note path and the old and new values of `status` and `finished`. Clear the checkbox or close the preview
to leave the note alone. You can select updates and create new books in the same import.

The book must have a unique `Book Id` in the CSV, a single matching `goodreads_id` in the vault and a book note
inside the library folder. Renaming the note or moving it within the library is fine. Only the `read` exclusive shelf
with a valid `Date Read` can change a status of kind `planned` or `in_progress` to the first configured status of kind
`finished`. A missing or invalid date, a different finish date already in the note or a duplicate ID prevents the
update. The preview explains these skips.

Colophon checks the match and both properties again before saving. If they change, review the refreshed preview
before trying again. Only `status` and `finished` are written through Obsidian Properties. Other properties, notes,
quotes and reading history stay intact. The dated completion counts towards that year's reading goal. Importing the
same CSV again skips the finished book.

### Goodreads settings

- **Add “My Review” to the notes** and **Add “Private Notes” to the notes**: off by default, each on its own. The text
  goes under the notes heading of each new note, with its HTML reduced to plain text (see "Reviews" below).
- **Exclusive shelves**: `read`, `currently-reading` and `to-read` always get the first status of their kind. Every
  other exclusive shelf of the file (for example `dnf`) is listed with a status picker; its books are skipped until you
  choose a status.
- **Other shelves**: every other shelf of the file is listed with a category picker. A shelf becomes a category only if
  you choose one; otherwise it is not written.

These settings are those of the `--map`, `--reviews` and `--private-notes` options of the command line. They are kept
while the page is open and are not saved to `config.json`. Changing the source, the file or a setting replaces the
preview, so a preview made with other settings can never be confirmed.

### What to expect

- **Limits**: a file of up to 10 MB, 20,000 rows and 10,000 characters in one field. A larger file is refused before it
  is converted; a row with a longer field is skipped and listed. For Goodreads only the columns that are imported
  count, so a long "My Review" matters only when reviews are imported. `import-storygraph.mjs` applies the same limits;
  `import-goodreads.mjs` does not.
- **Wrong file**: a file of the other service is named as such, and a file without the required columns is refused
  before anything is planned.
- **New notes need a free path.** If a file takes the planned name between
  the preview and the creation, that book is reported as "not created" and gets another name on the next import. The
  page has no counterpart of `--overwrite`.
- **The plan is checked again when you confirm.** The file, `config.json` and the notes of the library are read again
  (the notes themselves, not Obsidian's cache). If the source or creation plan changes, nothing is written and the new
  plan waits for a new confirmation. Rows with a changed set of matches need a new choice before they can be created
  as duplicates. Skipped rows stay skipped in the current preview, and you can change that choice even if the matches
  are gone. Problems in `config.json`, or a shelf setting whose status or category is no longer in it, block the import.
- **Not all or nothing.** If the import fails or you stop it, completed updates and creations stay. Nothing is deleted to undo
  a run. Import again: existing notes are recognised by `goodreads_id`, `storygraph_id` or `storygraph_row`, also after
  a rename, a move inside the library or a restart of Obsidian. If a write was cut off, the result names the incomplete
  file; check or delete it by hand.
- **One import at a time per Obsidian window**, however many Import pages are open. Closing the page drops the
  preview; an import that has started runs to its end and its result is shown when the page is opened again.
- **Sync.** Colophon cannot see an import that runs on another device at the same moment. Import on one device and
  let the sync finish before importing elsewhere, otherwise both devices can create the same book.
- Headings of the created notes follow `language` in `config.json` (`auto` writes English headings, like the
  installed template). Covers are not imported.

The page uses Obsidian's public Vault and FileManager APIs and the standard file picker. The
StoryGraph import has been tested on Obsidian 1.15.0 and the Goodreads import on Obsidian 1.15.1, both on macOS with
Dataview 0.5.68. Goodreads updates were tested on Obsidian 1.16.2 on macOS with Dataview 0.5.68.
Neither import has been tested on Obsidian Mobile.

## Import from Goodreads

Export your library in Goodreads under My Books, Import and export, Export Library; you get a `.csv` file. Import it
[inside Obsidian](#import-inside-obsidian) or from a terminal.

### From a terminal

`import-goodreads.mjs` has no dependencies and no network access (it does not download covers) and needs Node 20 or
newer. It is in the release archive and in `tools/user/`; keep it next to the `Colophon` folder (as in the archive),
because it loads the conversion from there. **Run it on a copy of your vault first.**

```bash
# Report only: nothing is written, not even the folder
node import-goodreads.mjs goodreads_library_export.csv --out "/path/to/vault/Books/Library"

# Write the notes
node import-goodreads.mjs goodreads_library_export.csv --out "/path/to/vault/Books/Library" --apply
```

Options: `--config <file>` (your `Colophon/config.json`, so that your own statuses, formats and categories are used),
`--map <file>` (see below), `--reviews` and `--private-notes` (copy "My Review" and "Private Notes" under the notes
heading of the note), `--language <code>` (language of the headings), `--overwrite`.

### What is mapped

Both ways follow the same rules:

- **Status** from "Exclusive Shelf": `read` is the first status of kind `finished`, `currently-reading` of kind
  `in_progress`, `to-read` of kind `planned`. A custom exclusive shelf (for example `dnf`) needs a mapping, or the book is
  skipped and listed in the report.
- **Rating**: 0 means no rating, 1 to 5 become `rating`.
- **Format** from "Binding", by a fixed table: `Hardcover` is `hardcover`; `Paperback` and `Mass Market Paperback` are
  `paperback`; `Kindle Edition`, `ebook`, `e-book`, `Nook` and `Kindle` are `ebook`; `Audiobook`, `Audible Audio`,
  `Audio CD`, `Audio Cassette`, `Audio` and `Audible` are `audiobook`. Anything else sets no format and is listed in the
  report, as is a format that is not in your config.
- **Pages** from "Number of Pages". **Year**: `publication_year` is the "Original Publication Year" (1854 for Walden),
  because that is the year of the work. "Year Published" is the year of the edition you shelved and is used only when the
  original year is missing; the report says how often.
- **Dates**: "Date Read" becomes `finished` (only for read books) and "Date Added" becomes `date_added`, as `YYYY-MM-DD`.
  The export has no start dates. A read book without a "Date Read" gets no `finished` date (none is invented) and is
  reported; Colophon wants a finish date there.
- **Authors**: "Author" and "Additional Authors" become the `author` list. Goodreads does not say who is a translator
  or an illustrator, so all of them are authors.
- **ISBN** and **ISBN13** become the text properties `isbn` and `isbn13` (text, so a leading zero stays; the `="..."`
  spreadsheet wrapper is removed). The Goodreads "Book Id" becomes `goodreads_id`, the stable identifier the importer
  uses to recognise an earlier Goodreads import.
- **Categories**: shelves are written as categories only through a map file. Shelves without a mapping are listed in the
  report and are not written. The map file:

  ```json
  {
    "categories": { "sci-fi": "science-fiction", "history": "history" },
    "statuses": { "dnf": "abandoned" }
  }
  ```

  Targets must exist in your config; the importer checks that. On the Import page the same mapping is set with the
  pickers under Goodreads settings.
- **Rereads**: "Read Count" above 1 is reported only. Goodreads does not export the dates of earlier reads, and
  `reread_count` must match the lines of the Reading history section, so the importer creates neither. Use "Read again"
  or write the history by hand for the books you care about.
- **Title** is kept as Goodreads has it (a series often sits in it, "Title (Series, #1)"). Edit it afterwards.
- **Reviews** ("My Review", and "Private Notes" in the same way) are imported only when you ask for it. Their HTML is
  reduced to plain text. Lines that would act as Markdown structure (headings, quotes, code
  fences) get a backslash, so imported text cannot become a code block that runs or a fake "Reading history".

File names are made from the title: characters that file systems or Obsidian links do not allow are removed, long names
are shortened, and names are compared without regard to case or Unicode form. If a name is taken, by an earlier import,
another new book or one of your own notes, `Title (Author)` and then `Title (id)` are tried. Existing files are never
overwritten.

The terminal importer skips a book whose `goodreads_id` is already in the folder or its sub-folders, even after a
rename. Its `--overwrite` option replaces the whole file, including anything you wrote in it, so use it only on a copy.
Selective status and finish date updates are available only in Obsidian.

The report lists what was created, skipped, shelves and bindings that were not recognised, rereads and warnings. The
Import page shows the same per book.

## Import from StoryGraph

Export your library in StoryGraph under **Manage Account → Manage Your Data → Export StoryGraph Library**. Import the
CSV [inside Obsidian](#import-inside-obsidian) or from a terminal.

### From a terminal

Use Node 20 or newer to run the importer from the release archive or from `tools/user/`. Keep it next to the `Colophon`
folder (as in the archive): it loads the import logic from there. It reads the CSV locally.

```bash
# Preview which notes will be created or skipped
node import-storygraph.mjs storygraph.csv --out "/path/to/vault/Books/Library"

# Create the notes
node import-storygraph.mjs storygraph.csv --out "/path/to/vault/Books/Library" --apply
```

Use your configured library folder for `--out`. Pass `--config <file>` with your vault's `Colophon/config.json` to use
your own statuses and formats. `--language <code>` sets the note headings.

Writing requires a filesystem that supports hard links. If the process is killed, remove the
`.colophon-storygraph-import` folder in the library after confirming the import has stopped, then run the command again.

### What is imported

Both ways follow the same rules:

- The CSV supplies the title, authors, format, date added and reading status. `read`, `currently-reading`, `to-read` and
  `did-not-finish` use the first configured status of the corresponding kind. `paused` is treated as in progress.
  Half-star ratings are imported as given. Ratings between those steps, such as 4.25, are listed in the report.
- For a finished book, the latest confirmed reading supplies `started` and `finished`. Earlier completions go in
  `Reading history`. For a book being reread, all confirmed completions go in the history and `finished` stays
  empty. Each history line counts towards `reread_count`. A `?` marks an unknown start in the history.
- An exact `Last Date Read` can supply a missing finish. The report lists omitted ambiguous dates, conflicting fields
  and reads without dates. `Read Count` alone supplies no dates. A book marked read with no confirmed finish keeps its
  status and has no dated entry in the statistics.
- The importer recognises its own notes by `storygraph_id`, based on a valid ISBN or an ASIN from `ISBN/UID`.
  ISBN-10 and ISBN-13 are kept distinct because StoryGraph can use them for separate editions. The exported ISBN goes
  in `isbn` or `isbn13` and a non-ISBN value in `storygraph_uid`. For a blank or unrecognised ID, it stores a fingerprint
  of all the CSV cells in `storygraph_row`. Repeating the same row skips it. Changes to those cells can create a new note
  on a later import.
- Rows with ambiguous source identities are reported and skipped. Renamed notes inside the library still match by their
  import properties. Inside Obsidian, the ISBN warning lets you decide whether to create a separate note. The importer
  leaves existing notes intact.

## Export to StoryGraph

1. Open **Export to StoryGraph** from `Statistics` or `Import`, or open `Export.md` directly. A note with
   `await dv.view("Colophon/export-storygraph")` in a `dataviewjs` block also works.
2. Check the counts, the values in the preview and the warnings. Like Statistics, the export finds notes with
   `type: book` throughout the vault. Each eligible note gives one row.
3. Choose **Download CSV**. The file contains the snapshot shown on screen. Colophon reads the vault locally and
   leaves the notes intact.
4. Upload the CSV directly through StoryGraph's [Goodreads import](https://app.thestorygraph.com/import-goodreads).
   Spreadsheet editors can reinterpret dates and ISBNs when opening the file.

The CSV follows the exact headings and order of the [StoryGraph Bulk Import Template](https://thestorygraph.freshdesk.com/support/solutions/articles/79000146300-bulk-import-template).

- `Title` uses the title property or the note name. The first author goes in `Author` and any others go in
  `Additional Authors`, separated by commas. A title or author cell that could run as a spreadsheet formula causes
  the row to be skipped, so exported matching text keeps its original characters.
- `Date Added` needs a full `date_added` in the note, exported as `yyyy/mm/dd`. Books with no author, no valid
  added date or no configured status are listed as skipped.
- Statuses of kind `planned`, `in_progress`, `finished` and `abandoned` become `to-read`, `currently-reading`,
  `read` and `did-not-finish`. Custom statuses use their configured kind and the preview shows the mapping.
- A `read` row carries `Read Count` of `1` and the latest confirmed finish date, if available. The preview lists
  the other finish dates kept in the vault. For any other shelf, `Read Count` is `0` and `Date Read` is empty,
  including while rereading a book you previously finished.
- On `read` rows, `My Rating` keeps ratings from 0.5 to 5 in half-star increments. The CSV uses `0` for unrated
  books and other shelves. If a stored rating is omitted, the preview says why.
- Valid ISBNs are stored as plain text digits (or `X` for an ISBN-10 check digit). A valid ISBN-10 also supplies its
  equivalent ISBN-13 for edition matching. If the two identifiers disagree, the export uses the value from
  `isbn13` and shows a warning. Some rows may require edition matching by title and author.

Personal notes, reviews, covers, start dates and the full reading history stay in the vault.

## Covers

Covers are ordinary image files that you provide; nothing downloads them for you. Put them in the covers folder from
[Settings](SETTINGS.md) and set the `cover` property of the book, by hand or in the edit form.

The cover script needs Python 3.11 or newer and Pillow. Download `compress-book-covers.py` separately from
[release v0.15.0](https://github.com/0then0/colophon/releases/tag/v0.15.0) or run it from a repository clone:

```bash
# Dry run: prints what would be saved, changes nothing
uv run --group covers tools/user/compress-book-covers.py path/to/covers

# Estimate savings including JPEGs that already fit
uv run --group covers tools/user/compress-book-covers.py path/to/covers --recompress --quality 95 --min-saving-percent 20

# Shrink in place; each original is copied to the folder given in --originals first
uv run --group covers tools/user/compress-book-covers.py path/to/covers --apply --originals path/to/originals
```

The script uses [Pillow](https://pillow.readthedocs.io/), which `uv` installs for you; without uv run `pip install pillow`
and start the script with Python. No ffmpeg or other program is needed. It works on macOS, Linux and Windows, keeps every
file name, by default skips images that fit within 800 by 1200 pixels, and refuses to keep the originals inside the covers
folder. CMYK files are reported and left alone. Only `.jpg` and `.jpeg` files are processed.

With `--recompress`, the script also considers covers within the size limit if their JPEG quantization is finer
than the requested quality. This is a lossy operation. The script preserves chroma sampling, skips unsupported
sampling and requires at least 16 KiB of savings per file in this mode. The optional `--min-saving-percent`
threshold applies to all replacements. Review the dry run before adding `--apply --originals path/to/originals`.
