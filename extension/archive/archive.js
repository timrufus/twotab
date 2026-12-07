import { resultKey } from "../shared/messages.js";
import { showResult } from "../shared/results.js";
import { deleteEntry, exportArchive, formatUsage, importBackup, importOneTab, loadArchive, restore, storageUsage, watchArchive } from "./controller.js";
import { attachImportForm } from "./onetab-form.js";
import { attachBackupForm, attachExport, downloadBackup } from "./backup-form.js";
import { countLabel, displayTitle, renderArchive } from "./view.js";

const status = document.querySelector("#status");
const list = document.querySelector("#collections");
const usage = document.querySelector("#usage");

const state = { collections: [], invalidKeys: [], invalidCount: 0, readError: false, opening: new Set(), results: new Map() };

const handlers = {
  async openItem(collection, item) {
    try {
      const result = await restore(chrome, collection.id, item.id);
      if (result.notOpened.length || result.windowGone) {
        showResult(status, { error: { message: `Could not open link: ${displayTitle(item)}` } });
      }
    } catch (error) {
      showResult(status, { error: { message: error.message } });
    }
  },

  async openCollection(collection) {
    if (state.opening.has(collection.id)) return;
    state.opening.add(collection.id);
    state.results.delete(collection.id);
    render();
    try {
      state.results.set(collection.id, await restore(chrome, collection.id));
    } catch (error) {
      state.results.set(collection.id, { error: { message: error.message } });
    } finally {
      state.opening.delete(collection.id);
      render();
    }
  },

  async deleteItem(collection, item) {
    try {
      await deleteEntry(chrome, collection.id, item.id);
    } catch (error) {
      showResult(status, { error: { message: error.message } });
    }
  },

  async deleteCollection(collection) {
    if (!window.confirm(`Delete this collection (${countLabel(collection.items.length)})? This cannot be undone.`)) return;
    try {
      await deleteEntry(chrome, collection.id);
    } catch (error) {
      showResult(status, { error: { message: error.message } });
    }
  },
};

function render() {
  renderArchive(document, list, state, handlers);
}

// Reloads are serialized; a change arriving during a load schedules one more load.
let loading = null;
let reloadRequested = false;
async function reload() {
  if (loading) {
    reloadRequested = true;
    return loading;
  }
  loading = (async () => {
    do {
      reloadRequested = false;
      try {
        const { collections, invalidKeys } = await loadArchive(chrome);
        Object.assign(state, { collections, invalidKeys, invalidCount: invalidKeys.length, readError: false });
      } catch {
        state.readError = true;
      }
      render();
      backupForm.refresh();
      const bytes = await storageUsage(chrome).catch(() => null);
      usage.textContent = bytes ? formatUsage(bytes) : "";
    } while (reloadRequested);
  })();
  try {
    await loading;
  } finally {
    loading = null;
  }
}

attachImportForm(document, {
  textarea: document.querySelector("#onetab-text"),
  preview: document.querySelector("#onetab-preview"),
  skipped: document.querySelector("#onetab-skipped"),
  confirm: document.querySelector("#onetab-confirm"),
  retry: document.querySelector("#onetab-retry"),
  result: document.querySelector("#onetab-result"),
}, { send: (text, requestId) => importOneTab(chrome, text, requestId) });

attachExport(document.querySelector("#backup-export"), document.querySelector("#backup-export-result"), {
  request: () => exportArchive(chrome),
  save: (backup) => downloadBackup(document, backup),
});

const backupForm = attachBackupForm(document, {
  file: document.querySelector("#backup-file"),
  preview: document.querySelector("#backup-preview"),
  conflicts: document.querySelector("#backup-conflicts"),
  confirm: document.querySelector("#backup-confirm"),
  retry: document.querySelector("#backup-retry"),
  result: document.querySelector("#backup-result"),
}, {
  send: (text, requestId) => importBackup(chrome, text, requestId),
  readFile: (file) => file.text(),
  getArchive: () => ({ collections: state.collections, invalidKeys: state.invalidKeys }),
});

watchArchive(chrome, reload);
await reload();

// Shows the latest send command result of this page's window, including progress after the popup closed.
const tab = await chrome.tabs.getCurrent().catch(() => null);
if (tab && Number.isInteger(tab.windowId)) {
  const key = resultKey(tab.windowId);
  let changed = false;
  chrome.storage.session.onChanged.addListener((changes) => {
    if (!(key in changes)) return;
    changed = true;
    showResult(status, changes[key].newValue);
  });
  const stored = (await chrome.storage.session.get(key).catch(() => ({})))[key];
  if (!changed) showResult(status, stored);
}
