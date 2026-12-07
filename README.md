# TwoTab

A local tab archive for desktop Brave on macOS and Chrome. Features and acceptance criteria are documented in [tab-archive.md](tab-archive.md).

## Current status

A Manifest V3 extension using JavaScript and HTML/CSS, without a build step or external dependencies. Private windows are disabled.

Three archiving commands work in the menu. The popup captures the source window, active tab and displayed domain; the worker validates this context, selects tabs using shared rules (`extension/shared/selection.js`) and stores one collection under `collection:<id>` in `chrome.storage.local` (`schemaVersion`, `id`, `createdAt`, `sortOrder`, and items with `id`, `title`, `url`, `pinned`). Writes run through the worker’s shared queue. Tabs close only after saving succeeds. For “all” and “this domain”, the archive opens or becomes active in the source window before closing tabs. Each tab is checked again before closure: tabs that navigated, are loading or moved stay open. Write failure or insufficient storage closes nothing.

Request statuses and the last result per window are kept in `chrome.storage.session`. Repeating a `requestId` does not create another collection. While a command runs, a second launch for that window is rejected. After a worker restart, unfinished commands are marked interrupted; closing does not resume. Results appear in the popup, on the archive page in that window and when the menu next opens if the popup closed earlier. If the popup or archive page sees a command stuck at “Closing tabs…”, it wakes the worker with a service message, and the stopped command is marked interrupted. If the worker stops before replying, the popup keeps and displays the saved result and waits for completion, even if the result has not yet been written because the worker stopped while saving. An open archive page wakes the worker every 30 seconds while a command is in progress, at most 10 times per command. If the final result does not fit in `storage.session`, the worker frees unfinished import plans and retries the write.

The archive page reads collections from `chrome.storage.local`, validates their format (`shared/archive-format.js`) and displays them by descending `sortOrder`: date, tab count, title (or URL if empty) and domain for each link. Corrupted records and unknown versions are not deleted: the page reports the unreadable count and shows readable collections. Changes from another window update the page; storage usage is shown at the top.

The worker (`background/restore-tabs.js`) restores links in the window containing the archive page where the button was clicked. A single link opens in a new active tab. “Open collection” creates tabs sequentially in the background: regular tabs at the end of the window, pinned tabs after existing pinned tabs, preserving collection order. Existing tabs are untouched. While a collection is opening, another launch in the same window is rejected, including from a second archive page. One link’s failure does not stop the rest; the final result shows the opened count and unopened links. Opening stops if the archive window closes. Interrupted opening does not resume after a worker restart.

Opened links remain in the archive. Links or collections can be removed, with confirmation for collection deletion. The page sends only IDs to the worker, which deletes them from a fresh snapshot in its write queue. Collections without links are removed. Repeated deletion of an absent item is safe.

OneTab import: paste “Export URLs” text on the archive page to preview link and collection counts and skipped lines before confirmation. The worker parses it again and writes a batch with preassigned IDs and `sortOrder` (`background/import-collections.js`, shared with backup import). Collection dates use import time; pinned state is not transferred. After partial failure, only “Retry” is available: it resumes the same request without duplicates. A separate import of the same text creates copies; edit the text to start one. Imports accept up to 32 MB of text or a file, above the archive quota so that a full archive backup fits (indented JSON is larger than the archive itself). Only a compact plan is stored in `storage.session`: IDs, `sortOrder` and a text hash. The worker rebuilds collection content from the text sent again by Retry, rejecting different text. This allows backups of archives of any supported size to be restored. A batch plan larger than half of `storage.session` is immediately rejected as “Import too large” without touching other import plans. When `storage.session` is full, the worker frees unfinished import plans before new imports and tab archiving. It leaves a short marker in place of the plan: retrying that import reports that it cannot be resumed instead of creating collections again with new IDs.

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
- `npm run e2e` — end-to-end testing in a real browser (Brave in `/Applications` on macOS by default; use `npm run e2e -- /path/to/binary` or `TWOTAB_BROWSER` for another Chromium browser). Launches a temporary profile, loads `extension/` using a command-line flag, serves test sites at `*.test` through a local HTTP server and controls the browser through the DevTools Protocol. The main profile is untouched. The browser window is visible during the run; each check prints `ok` or `FAIL`, and any failure returns a nonzero exit code. Branded Chrome disables extension loading through this flag, so use Brave or Chromium.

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
scripts/e2e-brave.mjs         End-to-end testing in real Brave/Chromium through the DevTools Protocol
tests/                        Tests using the built-in node:test runner
tests/helpers/                chrome.* API and DOM mocks for tests
tab-archive.md                Development and acceptance plan
```

The UI sends commands to the worker with a captured source window. `background/commands.js` validates senders and routes messages; `background/errors.js` supplies coded errors for the UI. All archive mutations run in the worker: `background/archive-store.js` handles the queue, writes and deletion; `background/archive-tabs.js` runs archiving commands; `background/restore-tabs.js` restores links; `background/import-collections.js` imports batches planned in `storage.session`. Parsing and validation are shared by the page and worker in `shared/selection.js`, `shared/onetab.js` and `shared/backup.js`. Popup logic is in `popup/controller.js`. For the archive page, `archive/controller.js` reads data and sends worker requests, `archive/view.js` renders through `textContent` only, and `archive/onetab-form.js` and `archive/backup-form.js` implement import and export forms. Result text lives in `shared/results.js`.

All planned MVP stages are complete. Mocked API tests and the automated run do not replace manual acceptance testing through the extension menu in Brave.

## Validation

On December 7, 2026, `npm run check` and all `npm test` tests passed on Node.js 26.7.0.

End-to-end run of `npm run e2e` (14 checks, all passed):

| Browser | Version | Result |
| --- | --- | --- |
| Brave (macOS 15.7.7, M1 Pro) | Brave 158.1.100.58, Chromium 158.0.8127.42 | 14/14 |
| Chromium-Gost (in place of Chrome) | 135.0.7049.115 | 14/14 |

Desktop Chrome is not installed on this machine; basic validation used Chromium-Gost. Chrome still needs manual testing.

Automatically checked in a separate temporary profile:

- The three acceptance scenarios: “Archive all tabs” (including a pinned tab), “all except this tab” and “this domain”; window B is untouched and opening the archive creates no records;
- Domain selection is cancelled if the source tab changes domain; an empty selection does not create a collection;
- Collections remain after restarting the browser with the same profile; restoration preserves pinned state and keeps the archive page active;
- Repeating “Open collection” while it is already running is rejected;
- Two archive pages simultaneously delete different links from one collection: both are removed, the others remain and both pages rerender;
- Export, import into a clean profile (matching IDs, dates, pinned state and order), a repeated import that adds nothing, and OneTab text import;
- Loading the same directory again in the same profile models an update: the archive remains and the worker responds;
- Incognito access is forbidden (`isAllowedIncognitoAccess() === false`);
- An archive with 10,000 links (100 collections of 100, about 2.2 MB of the 10 MB quota): import ~0.4–0.7 s, archive page load ~0.5 s, worst scrolling frame 16–190 ms, deletion with rerendering ~0.45 s, export 0.1–0.4 s. No long stalls; batched rendering was unnecessary. Bulk opening was tested on a four-link collection.

Worker interruption between saving and completing tab closure, popup closure during a command, storage exhaustion and partial opening, closing and import failures are covered by mocked API unit tests (`tests/archive-tabs.test.js`, `tests/restore.test.js`, `tests/popup.test.js`, `tests/onetab.test.js`, `tests/backup.test.js`), because their timing cannot be reproduced reliably in a real browser.

Remaining manual checks:

- Clicking popup buttons (the automated run sends equivalent messages from an extension page);
- The Reload button at `brave://extensions`: for extensions loaded by command-line flag, `chrome.runtime.reload()` is unreliable under automation in Brave 158, so the script models an update by restarting with the same directory;
- Acceptance testing in desktop Chrome;
- Checking in an incognito window that the extension is unavailable in the UI.
