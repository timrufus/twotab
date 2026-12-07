# TwoTab

A local tab archive for desktop Brave on macOS and Chrome. Features and acceptance criteria are documented in [tab-archive.md](tab-archive.md).

## Current status

A Manifest V3 extension scaffold in JavaScript and HTML/CSS, without a build step or external dependencies. Opening the archive from the extension menu works, including reusing a page in the source window. Command context validation, domain normalization and background messaging are in place. Private windows are disabled.

Saving and closing tabs, archive content, restoration, import and backup have not been implemented yet. The three menu commands send the captured context (window, active tab and displayed domain), mode and `requestId` to the worker. The worker validates the context, snapshots the source window and selects tabs using shared rules (`extension/shared/selection.js`). An empty selection returns “No eligible tabs”; otherwise it currently returns “Saving tabs is not available yet” without closing anything. The scaffold does not modify the local archive.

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

After editing files, click Reload on the extension card and refresh open archive pages. Click the service worker link on the card to inspect worker errors. Do not uninstall just to update: uninstalling clears local data. Once export is available, make a backup before moving the directory or profile, or uninstalling.

## Structure

```text
extension/
  manifest.json               Manifest and permissions
  background/                 Commands and service worker
  popup/                      Extension menu
  archive/                    Persistent archive page
  shared/                     Messages, URLs and shared styles
scripts/check.mjs             Project validation without a build step
tests/                        Tests using the built-in node:test runner
tab-archive.md                Development and acceptance plan
```

The UI sends commands to the worker with a captured source window. All future archive mutations run in the worker. Do not add tab closing until saving the entire collection successfully to `chrome.storage.local` is implemented and tested.

Next: tab selection in Task 2, followed by saving and closing in Task 3. Mocked API tests do not replace manual acceptance testing in Brave.

## Scaffold validation

On December 7, 2026, `npm run check` and all 11 `npm test` tests passed on Node.js 26.7.0. Installed Brave was identified as 158.1.100.58. An automated launch with a separate temporary profile exited before opening its debugging port; extension loading and the UI have not yet been checked in a real browser.

For manual validation, load `extension/`, open the archive twice and confirm there is only one archive page in the source window. Another regular window should get its own page. The three archive commands should still be unavailable, with no errors in the popup or service worker. End-to-end saving can be checked after Task 3.
