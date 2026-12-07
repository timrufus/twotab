# Plan: Tab archive for Brave

## Overview

Build a standalone extension for desktop Brave on macOS, compatible with desktop Chrome. Brave is the primary acceptance browser. Users open the extension menu, choose one of three commands and later find their tabs on a persistent archive page. Each archiving command with a nonempty selection creates a separate collection. The archive is shared by regular windows in one profile and survives browser restarts. Provide manual import of OneTab’s text export for existing links, and JSON export/import for backing up this extension’s archive.

This MVP covers the main OneTab scenarios. The first version has no cloud sync, collection publishing or mobile browser support. Private windows are disabled through `"incognito": "not_allowed"`. Archives in different profiles and browsers are independent; transfer them using a backup file.

## Behavior

| Command | Tabs to archive | What the user sees |
| --- | --- | --- |
| Archive all tabs | All eligible tabs in the window, including the active tab | The archive page with a new collection |
| Archive all except this tab | All eligible tabs in the window except the tab active when the menu opened | The source tab remains active |
| Archive tabs from this domain | All eligible tabs in the window matching the active tab’s domain, including that tab | The archive page with a new collection |
| Open archive | Archives nothing | An existing or new archive page |

An eligible tab is a regular or pinned tab with an HTTP(S) URL. Skip browser pages, the archive and other extensions’ pages. “All” includes pinned tabs; restore their pinned state when reopening. Do not affect other windows. For an empty selection, show “No eligible tabs”, keep focus and do not create an empty collection.

In the first version, “this domain” means the hostname without a leading www. Scheme, port, path and parameters do not affect selection; the full URL is still stored. For example, youtube.com and www.youtube.com match, while music.youtube.com and youtu.be are separate sites. Compare normalized hostnames exactly. On a browser page, disable only domain selection. Display the calculated domain next to the command in the menu.

Pinned tabs are intentionally included when archiving, and links opened from the archive intentionally remain in their collection. Only links and titles are saved, not the full session state: navigation history, filled forms, scrolling, player state and browser tab groups are not restored.

When restoring links, “current window” means the window containing the archive page where the button was clicked. A single link opens in a new active tab. A whole collection opens in background tabs while the archive remains active. Add regular tabs at the end of the window and pinned tabs after existing pinned tabs. Preserve collection order within each category. Do not move or reuse existing tabs; duplicate URLs open in separate tabs.

## Implementation

The MVP stack is JavaScript with ES modules, HTML/CSS and Manifest V3. The UI requires no framework or build step; load the extension directly from `extension/`. Node.js is used for development and validation, not inside the extension. TypeScript also works for extensions, but it must be compiled to JavaScript before loading; switching to it requires updating the build, checks and installation instructions.

Permissions are `tabs` and `storage`; `background.type` is `module`. Website content access is unnecessary. The archive page and popup handle the UI; the service worker executes commands through `chrome.tabs` and `chrome.storage.local`. All archive mutations, including deletion and import, go through the worker; the UI must not overwrite an entire collection from its own snapshot. The worker serializes read-modify-write operations in a shared queue. One operation’s failure does not block the next. Opening and closing tabs must not hold the storage write queue.

Each mutation request has a `requestId`; redelivery must not create another collection or repeat an action already completed. Bind the collection ID to its request in advance. A deliberate click after a command finishes is a new operation. Persist request status in `chrome.storage.session` across worker restarts within the browser session, and also check the collection’s key in `storage.local` to confirm it was saved. Release operation locks on failure. After worker restart, mark unfinished operations as interrupted and clear stale locks before accepting new commands. Do not use old operation tab IDs to automatically finish closing or opening tabs.

The archive and its format have a `schemaVersion`, initially `1`. A collection stores `id`, `createdAt`, `sortOrder` and ordered items with `id`, `title`, `url` and `pinned`. `sortOrder` determines collection order independently of dates: new collections appear above old ones, and imported batches keep their order. The worker assigns values in its write queue. Validate data when reading; an unknown version or corrupted record must not clear the archive. Recheck URL schemes before restoration. Render all user data as text.

For the MVP, retain the standard `storage.local` quota of 10 MB in modern Chrome, without `unlimitedStorage`. Show storage usage in the archive; explain insufficient space while keeping export and deletion available. Do not automatically delete old collections. Local storage survives restart but not extension removal: state this in README and next to backup controls. The extension works locally; its features require no network services or sending links to a server.

## Validation Commands

- `npm test` — unit and integration tests using the built-in node:test runner.
- `npm run check` — check JavaScript syntax, manifest validity and declared entry points.
- `npm run validate` — run both checks together.
- `npm run e2e` — end-to-end testing in real Brave/Chromium; requires an installed browser and is not included in `validate`.

### Task 1: Extension scaffold and menu

The scaffold is ready. Opening the archive is wired up; the three archiving commands were connected in Task 3. Source context validation is implemented in the worker and covered by tests. Launching in Brave remains a manual check.

- [x] Create the manifest, a popup with three commands and a separate “Open archive” action, the archive page and the background service worker. Use an English interface.
- [x] When the popup opens, capture the source window ID, active tab ID and displayed normalized hostname. Send them with the mode and `requestId` to the worker. Check that the source window still exists and is a regular, non-private window.
- [x] For “except this tab” and “this domain”, cancel before saving if the source tab disappears or moves to another window. For domain selection, also cancel if its current hostname differs from the one shown in the menu or navigation is pending. Ask the user to reopen the menu. A path change within the same normalized hostname does not itself change the domain selection.
- [x] Set `incognito: not_allowed` and also reject requests from private contexts in the worker.
- [x] Wire up validation commands. Check the manifest and the existence of files it references. Run both commands.

### Task 2: Tab selection for the three commands

- [x] Extract selection into a pure function taking the mode, source tab, captured hostname and a snapshot of the source window’s tabs when the command runs. Preserve left-to-right order, separate instances of duplicate URLs, and full URLs with query strings and fragments.
- [x] Test all three modes, two windows, a single tab, browser pages, pinned tabs, www, subdomains, a lookalike hostname such as youtube.com.example.org, and domain changes after opening the popup.
- [x] Use the same hostname normalization for popup command availability and domain display.

### Task 3: Saving and closing tabs

- [x] Write one collection per command under a unique key in the documented format. Check that saves from two windows do not overwrite each other and that repeating a `requestId` does not create duplicates.
- [x] Wait for the entire collection to be saved successfully before closing tabs. On access failure or insufficient storage, report the error and leave tabs open. Block another command for the same window while one is running.
- [x] For “all” and “this domain”, open or activate the archive in the source window after saving and before closing tabs. If the archive cannot be opened, keep the saved collection and leave tabs open. For “except this tab”, keep focus on the source tab. Closing the popup does not cancel a running command.
- [x] Before closing each tab, recheck its window ID, URL and navigation state, including `pendingUrl`. Skip tabs that navigated, are loading or moved to another window. Keep the entire collection after partial failure. Checking and closing are separate browser operations; do not promise absolute protection against navigation between those calls.
- [x] If the worker or browser stops after saving, keep the saved collection and any tabs still open. On restart, do not automatically resume closing or create a duplicate collection. If the number of tabs closed before interruption is unknown, show “Operation interrupted. The collection was saved.” without inventing a result.
- [x] Show results and errors in the popup while open and on open archive pages. If the popup closes, keep the last result for its source window in `chrome.storage.session` and show it when the menu next opens in that browser session. Distinguish saved, closed and skipped tab counts, and explain errors clearly.
- [x] Add tests for write failure, quota exhaustion, repeated clicks and request delivery, closing the last tab, URL changes, moved tabs, failure to open the archive, partial closing failure and worker interruption after saving. Check that the next command works after any failure.

### Task 4: Persistent archive page and restoration

- [x] On opening the archive, read and validate collections from local storage, display them by descending `sortOrder` and preserve link order. Show the date, tab count, title and domain of each link, or an empty state when there are no records. Use the URL for an empty title. Do not automatically delete corrupted records; show a read error and any readable collections.
- [x] Update open archive pages when storage changes in another window. “Open archive” reuses the archive page in the current window.
- [x] Implement opening a single link and “Open collection” using the window, focus, order and pinning rules in “Behavior”. If the target window disappears, stop and report it; do not silently switch to another window.
- [x] While a collection is opening, reject another launch for that collection in the same target window, including from a second archive page. Create tabs sequentially. Continue after individual failures, then show the opened count and unopened links. Do not automatically repeat successful opens. Do not automatically resume bulk opening after worker interruption.
- [x] Keep links in the archive after opening them. Allow explicit deletion of an item or collection, confirming deletion of an entire collection. Remove an empty collection after its last link is deleted. Send item IDs to the worker rather than a full collection snapshot. Repeated deletion of an absent item is safe.
- [x] Test title rendering as text, duplicate restoration, pinning with existing pinned tabs, focus, double clicks, partial opening failures and persistence after reopening the page. Add simultaneous deletion of two different links in one collection from two windows: both links must be removed and the rest preserved.

### Task 5: Importing existing OneTab links

- [x] Add “Import from OneTab” on the archive page. Users copy text from OneTab’s Export URLs and paste it into the form. Support “URL | title” lines and plain URLs. Split only at the first ` | ` separator, preserving other `|` characters in the title; use the URL for an empty title. Support LF, CRLF and an initial BOM.
- [x] Treat empty or whitespace-only lines as collection boundaries. Consecutive blank lines do not create empty collections. Accept only absolute HTTP(S) URLs with a hostname; do not guess corrections for invalid URLs. Skip invalid lines while retaining the other lines in their collection; do not import a collection without valid links. Preserve duplicate URL instances and full URLs with query strings and fragments.
- [x] Before confirmation, show counts of recognized links and collections and skipped lines with line numbers and reasons. Import collections above existing ones in source order without closing tabs. Set `createdAt` to import time and `pinned` to `false`: the text export does not contain these values. Use `sortOrder` when dates are equal.
- [x] Run confirmed imports in the worker; closing the page must not cancel an accepted request. Preassign collection IDs and `sortOrder` values for the `requestId`, and save the batch plan in `storage.session`. After a partial failure, keep saved records, show the actual number added, and allow the remaining part to be retried within the browser session with the same IDs and `sortOrder`, without duplicates or reordering. After worker interruption, check assigned keys against storage rather than relying only on a progress counter. A separate import of the same text, including after a full browser restart, may create duplicates; state this clearly in the form.
- [x] Test importing two collections, empty input, unsupported schemes, invalid lines inside a collection, CRLF/BOM, titles containing `|`, URLs with query strings and fragments, duplicate URLs, equal-date ordering, partial write failure and safe request retry.

### Task 6: Backups and data versioning

- [x] Add “Export archive” to a JSON file with `schemaVersion`, `exportedAt` and collections in display order. Preserve IDs, dates, link order, titles, full URLs and pinned state; exclude internal locks, operation results and live tab IDs. Obtain the export snapshot through the worker’s storage queue. Downloading can use a Blob and a `download` link without the additional `downloads` permission.
- [x] Add “Import backup” with a local JSON file picker and preview. Validate the version, structure, field types, unique IDs within the file and HTTP(S) URLs. If the file is invalid or its version unsupported, write nothing and explain why.
- [x] Backup import adds missing collections with their IDs, dates, content and relative order, without replacing existing records. Place new collections above existing ones with newly assigned `sortOrder` values. Skip an existing collection with the same ID and content; ignore local `sortOrder` when comparing. Report matching IDs with different content as conflicts and leave existing collections unchanged. Reimporting the same backup must not create duplicates.
- [x] After a partial backup import, show actual results. Continuing the same request within the browser session reuses assigned IDs and `sortOrder`, preserving batch order. A new import of the same file adds only missing collections above existing ones in their relative order, without moving saved records. Import and export do not open or close tabs. When storage contains corrupted records, explicitly mark exports of readable collections as incomplete and report the skipped count.
- [x] Test “export → empty storage → import”: dates, pinned state, duplicate URLs, order and content must be restored. Test repeated imports, ID conflicts, corrupted files, unknown versions, partial failure and no writes on validation failure. Updating an extension with a supported data version must not clear the archive; future schema changes require an explicit migration.

### Task 7: End-to-end validation and installation

- [x] Run both validation commands and fix failures. Add brief Brave instructions to README: `brave://extensions` → Developer mode → Load unpacked → select `extension/`. Document the equivalent Chrome flow at `chrome://extensions`. Update an unpacked installation using Reload from the same directory; export before moving or uninstalling it. (Completed: `npm run check` and 112 tests pass; Brave and Chrome instructions are in README.)
- [x] In a separate Brave test profile on macOS, check each of the three scenarios below with a fresh set of tabs. Restart with the same profile, open the archive and restore a collection. Also run a basic check in desktop Chrome; Chromium can be used for automation but does not replace acceptance testing in Brave. Record exact browser versions and results. If a browser is unavailable, state which checks remain manual. (Automated with `npm run e2e`: Brave 158.1.100.58 — 14/14; Chromium-Gost 135.0.7049.115 in place of Chrome — 14/14. Chrome is not installed; Chrome acceptance and popup clicks remain manual. See README “Validation”.)
- [x] Test worker interruption after saving but before closing finishes; closing the popup during a command; two open archives; partial failures; import and backup; and reloading the installed extension. Verify incognito is unavailable and that ordinary restarts and updates do not clear the archive. (Browser checks: incognito, two archives, restart, import and backup, and reloading the directory. Worker interruption, popup closure and partial failures use unit tests. The Reload button remains a manual check.)
- [x] Test an archive of 10,000 links within the quota: page loading, scrolling, deletion, import and export. Record load time and check for long UI stalls; render collections in batches if necessary. Test bulk opening on a limited collection rather than opening all 10,000 tabs. (100×100 links, ~2.2 MB: page load ~0.5 s, worst scrolling frame ≤190 ms, deletion ~0.45 s, export ≤0.4 s; batched rendering is unnecessary.)

## Acceptance scenarios

Window A contains GitHub, YouTube #1 (active), Wikipedia and YouTube #2. Window B contains YouTube #3. Each scenario starts from this state.

| Action | New collection | Window A after archiving |
| --- | --- | --- |
| Archive all tabs | GitHub, YouTube #1, Wikipedia, YouTube #2 | Archive |
| Archive all except this tab | GitHub, Wikipedia, YouTube #2 | YouTube #1 remains active |
| Archive tabs from this domain | YouTube #1, YouTube #2 | GitHub, Wikipedia and the active archive |

In every scenario, YouTube #3 remains in window B. Previously archived collections remain visible after restart. Opening the archive page by itself creates no records.

Additional required scenarios:

| Condition | Expected result |
| --- | --- |
| Storage is full when archiving | Tabs remain open, an error is shown and export stays available |
| Source tab changes domain after the popup opens | The domain command is cancelled before saving or closing |
| Worker stops after saving a collection | The collection is saved; remaining tabs are not automatically closed on restart; the next command is available |
| Two windows simultaneously delete different links from one collection | Both links are deleted and the remaining records are preserved |
| Double click on “Open collection” | The second operation does not start while the first is running |
| Export the archive and import into a clean profile | Dates, pinned state, order and separate instances of duplicate URLs are restored |
| Import the same JSON backup again | No duplicate collections; existing changes are not overwritten |

## After the MVP

- Search titles and URLs, including hostnames.
- Editable collection names.
- Keyboard shortcuts and a context menu for common commands.
- Drag and drop for links and collections, and additional restoration options.

These features are outside first-version acceptance and will be added in a separate phase.

## Platform references and constraints

- [Chrome extension support in Brave](https://support.brave.app/hc/en-us/articles/360017909112-How-can-I-add-extensions-to-Brave).
- [Chrome extension technologies: HTML, CSS, JavaScript](https://developer.chrome.com/docs/extensions/get-started).
- [Local storage quotas and lifecycle](https://developer.chrome.com/docs/extensions/reference/api/storage).
- [Service worker lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle).
- [Extensions in incognito](https://developer.chrome.com/docs/extensions/reference/manifest/incognito).
