# TwoTab

A local tab archive for desktop Brave on macOS and Chrome. Features and acceptance criteria are documented in [tab-archive.md](tab-archive.md).

## Current status

A Manifest V3 extension using JavaScript and HTML/CSS, without a build step or external dependencies. Private windows are disabled.

Three archiving commands work in the menu. The popup captures the source window, active tab and displayed domain; the worker validates this context, selects tabs using shared rules (`extension/shared/selection.js`) and stores one collection under `collection:<id>` in `chrome.storage.local` (`schemaVersion`, `id`, `createdAt`, `sortOrder`, and items with `id`, `title`, `url`, `pinned`). Writes run through the worker’s shared queue. Tabs close only after saving succeeds. For “all” and “this domain”, the archive opens or becomes active in the source window before closing tabs. Each tab is checked again before closure: tabs that navigated, are loading or moved stay open. Write failure or insufficient storage closes nothing.

Request statuses and the last result per window are kept in `chrome.storage.session`. Repeating a `requestId` does not create another collection. While a command runs, a second launch for that window is rejected. After a worker restart, unfinished commands are marked interrupted; closing does not resume. Results appear in the popup, on the archive page in that window and when the menu next opens if the popup closed earlier.

The archive page reads collections from `chrome.storage.local`, validates their format (`shared/archive-format.js`) and displays them by descending `sortOrder`: date, tab count, title (or URL if empty) and domain for each link. Corrupted records and unknown versions are not deleted: the page reports the unreadable count and shows readable collections. Changes from another window update the page; storage usage is shown at the top.

The worker (`background/restore-tabs.js`) restores links in the window containing the archive page where the button was clicked. A single link opens in a new active tab. “Open collection” creates tabs sequentially in the background: regular tabs at the end of the window, pinned tabs after existing pinned tabs, preserving collection order. Existing tabs are untouched. While a collection is opening, another launch in the same window is rejected, including from a second archive page. One link’s failure does not stop the rest; the final result shows the opened count and unopened links. Opening stops if the archive window closes. Interrupted opening does not resume after a worker restart.

Opened links remain in the archive. Links or collections can be removed, with confirmation for collection deletion. The page sends only IDs to the worker, which deletes them from a fresh snapshot in its write queue. Collections without links are removed. Repeated deletion of an absent item is safe.

OneTab import: paste “Export URLs” text on the archive page to preview link and collection counts and skipped lines before confirmation. The worker parses it again and writes a batch with preassigned IDs and `sortOrder`.

Backups are available in the archive page’s “Backup” panel. “Export archive” downloads JSON (`format: "twotab-archive"`, `schemaVersion`, `exportedAt`, `collections` in display order: `id`, `createdAt`, and items with `id`, `title`, `url`, `pinned`) through a Blob link without the `downloads` permission. The worker reads a snapshot inside the write queue. Local `sortOrder`, operation statuses and live tab IDs are not exported. If storage contains corrupted records, the file is marked `incomplete: true` with the skipped count (`skippedRecords`), which is also shown on the page. “Import backup” validates the whole file (`shared/backup.js`): format, version, field types, unique IDs and HTTP(S) URLs; failure writes nothing. Only missing collections are added, above existing ones in file order, preserving IDs, dates and content. Collections with the same ID and content are skipped (local `sortOrder` is ignored); those with different content are reported as conflicts and remain unchanged. After partial failure, “Retry” continues the same request with the same `sortOrder` values; a new import of the same file adds only missing records.

The data version is `schemaVersion: 1`. Extension updates do not alter `storage.local`; records with unknown versions are neither read nor deleted. Any schema change requires an explicit migration and a version increment.

## Development setup

Node.js 22 or newer is required. With nvm, run `nvm use`. Node.js is used only for validation; the extension runs inside the browser without a server.

```sh
npm ci
npm run validate
```

Project commands:

- `npm test` — unit and integration tests using `node:test` and browser API mocks.
- `npm run test:watch` — rerun tests when files change.
- `npm run check` — JavaScript syntax, manifest, entry points and local script and stylesheet references.
- `npm run validate` — project checks and tests together.

There are no external npm packages. Validation commands also work without installing dependencies.

## Installing in Brave

1. Open `brave://extensions` in a separate test profile.
2. Enable Developer mode.
3. Click Load unpacked.
4. Select this project’s `extension/` directory, not the repository root.
5. Pin TwoTab to the toolbar, open its menu and click “Open archive”.

Chrome uses the same steps at `chrome://extensions`. Chromium 114 or newer is required; check target behavior in a current Brave release.

After editing files, click Reload on the extension card and refresh open archive pages. Click the service worker link on the card to inspect worker errors. Do not uninstall just to update: uninstalling clears local data. Use “Export archive” before moving the directory or profile, or uninstalling.

## Structure

```text
extension/
  manifest.json               Manifest and permissions
  background/                 Commands and service worker
  popup/                      Extension menu
  archive/                    Persistent archive page
  shared/                     Messages, URLs, archive format and shared styles
scripts/check.mjs             Project validation without a build step
tests/                        Tests using the built-in node:test runner
tab-archive.md                Development and acceptance plan
```

The UI sends commands to the worker with a captured source window. All archive mutations run in the worker (`background/archive-store.js` handles the queue, writes and deletion; `background/archive-tabs.js` runs archiving commands; `background/restore-tabs.js` restores links). For the archive page, `archive/controller.js` reads data and sends worker requests, `archive/view.js` renders through `textContent` only, and `archive/onetab-form.js` and `archive/backup-form.js` implement import and export forms. Result text lives in `shared/results.js`.

Next: end-to-end testing and installation (Task 7). Mocked API tests do not replace manual acceptance testing in Brave.

## Validation

On December 7, 2026, `npm run check` and all 112 `npm test` tests passed on Node.js 26.7.0. Installed Brave was identified as 158.1.100.58. Extension loading and the UI have not yet been checked in a real browser.

For manual validation, load `extension/` and run the acceptance scenarios with fresh tabs: “Archive all tabs”, “all except this tab” and “this domain”. Then open a link and a whole collection from the archive, and delete a link and a collection.
